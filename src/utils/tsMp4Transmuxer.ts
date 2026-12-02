import muxjs, { type Transmuxer, type TransmuxerOptions } from 'mux.js';
import { stripDisguisedTsHeader } from './tsSync.ts';
export { stripDisguisedTsHeader };

const BOX_TEXT_DECODER = typeof TextDecoder !== 'undefined' ? new TextDecoder('latin1') : null;

function readUint32BE(buf: Uint8Array, off: number): number {
  return (
    ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>>
    0
  );
}

function readInt32BE(buf: Uint8Array, off: number): number {
  return (buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3];
}

function readUint64BE(buf: Uint8Array, off: number): number {
  const hi = readUint32BE(buf, off);
  const lo = readUint32BE(buf, off + 4);
  return hi * 4294967296 + lo;
}

function writeUint32BE(buf: Uint8Array, off: number, value: number): void {
  const v = value >>> 0;
  buf[off] = (v >>> 24) & 0xff;
  buf[off + 1] = (v >>> 16) & 0xff;
  buf[off + 2] = (v >>> 8) & 0xff;
  buf[off + 3] = v & 0xff;
}

function writeInt32BE(buf: Uint8Array, off: number, value: number): void {
  const v = value | 0;
  buf[off] = (v >>> 24) & 0xff;
  buf[off + 1] = (v >>> 16) & 0xff;
  buf[off + 2] = (v >>> 8) & 0xff;
  buf[off + 3] = v & 0xff;
}

function writeUint64BE(buf: Uint8Array, off: number, value: number): void {
  const hi = Math.floor(value / 4294967296);
  const lo = value - hi * 4294967296;
  writeUint32BE(buf, off, hi);
  writeUint32BE(buf, off + 4, lo);
}

function readBoxType(buf: Uint8Array, off: number): string {
  if (BOX_TEXT_DECODER) {
    return BOX_TEXT_DECODER.decode(buf.subarray(off, off + 4));
  }
  return String.fromCharCode(buf[off], buf[off + 1], buf[off + 2], buf[off + 3]);
}

function writeFourCC(buf: Uint8Array, off: number, fourcc: string): void {
  buf[off] = fourcc.charCodeAt(0) & 0xff;
  buf[off + 1] = fourcc.charCodeAt(1) & 0xff;
  buf[off + 2] = fourcc.charCodeAt(2) & 0xff;
  buf[off + 3] = fourcc.charCodeAt(3) & 0xff;
}

function makeBox(type: string, ...parts: Uint8Array[]): Uint8Array {
  let payloadLen = 0;
  for (const p of parts) payloadLen += p.byteLength;
  const out = new Uint8Array(8 + payloadLen);
  writeUint32BE(out, 0, out.byteLength);
  writeFourCC(out, 4, type);
  let cursor = 8;
  for (const p of parts) {
    out.set(p, cursor);
    cursor += p.byteLength;
  }
  return out;
}

function makeFullBox(
  type: string,
  version: number,
  flags: number,
  ...parts: Uint8Array[]
): Uint8Array {
  const hdr = new Uint8Array(4);
  hdr[0] = version & 0xff;
  hdr[1] = (flags >>> 16) & 0xff;
  hdr[2] = (flags >>> 8) & 0xff;
  hdr[3] = flags & 0xff;
  return makeBox(type, hdr, ...parts);
}

function iterateBoxes(
  buf: Uint8Array,
  start: number,
  end: number,
  cb: (type: string, boxStart: number, headerSize: number, boxEnd: number) => void,
): void {
  let off = start;
  while (off + 8 <= end) {
    const size32 = readUint32BE(buf, off);
    const type = readBoxType(buf, off + 4);
    let headerSize = 8;
    let boxSize = size32;
    if (size32 === 1) {
      if (off + 16 > end) break;
      boxSize = readUint64BE(buf, off + 8);
      headerSize = 16;
    } else if (size32 === 0) {
      boxSize = end - off;
    }
    if (!Number.isFinite(boxSize) || boxSize < headerSize || off + boxSize > end) {
      break;
    }
    const boxEnd = off + boxSize;
    cb(type, off, headerSize, boxEnd);
    off = boxEnd;
  }
}

function cloneSubarray(buf: Uint8Array, start: number, end: number): Uint8Array {
  const out = new Uint8Array(end - start);
  out.set(buf.subarray(start, end));
  return out;
}

/**
 * Patch mvhd / tkhd / mdhd durations inside an fMP4 init segment.
 */
export function patchInitSegmentDurationBytes(
  initRaw: Uint8Array,
  totalDurationSec: number,
): Uint8Array {
  const copy = new Uint8Array(initRaw);
  if (!Number.isFinite(totalDurationSec) || totalDurationSec <= 0) {
    return copy;
  }

  let movieTimescale = 90000;

  const patchContainer = (start: number, end: number) => {
    iterateBoxes(copy, start, end, (type, boxStart, headerSize, boxEnd) => {
      const contentStart = boxStart + headerSize;
      const size = boxEnd - boxStart;
      if (type === 'moov' || type === 'trak' || type === 'mdia' || type === 'mvex') {
        patchContainer(contentStart, boxEnd);
      } else if (type === 'mvhd' && size >= headerSize + 20) {
        if (copy[contentStart] === 0) {
          movieTimescale = readUint32BE(copy, contentStart + 12) || 90000;
          const dur = Math.min(0xfffffffe, Math.round(totalDurationSec * movieTimescale));
          writeUint32BE(copy, contentStart + 16, dur);
        }
      } else if (type === 'tkhd' && size >= headerSize + 24) {
        if (copy[contentStart] === 0) {
          const dur = Math.min(0xfffffffe, Math.round(totalDurationSec * movieTimescale));
          writeUint32BE(copy, contentStart + 20, dur);
        }
      } else if (type === 'mdhd' && size >= headerSize + 20) {
        if (copy[contentStart] === 0) {
          const mediaTimescale = readUint32BE(copy, contentStart + 12) || 90000;
          const dur = Math.min(0xfffffffe, Math.round(totalDurationSec * mediaTimescale));
          writeUint32BE(copy, contentStart + 16, dur);
        }
      }
    });
  };

  patchContainer(0, copy.length);
  return copy;
}

interface InternalH264PesPacket {
  type?: string;
  trackId?: number;
  pts?: number;
  dts?: number;
  data?: Uint8Array;
  [key: string]: unknown;
}

interface InternalMuxPipeline {
  h264Stream?: {
    push?: (packet: InternalH264PesPacket) => void;
    flush?: () => void;
    reset?: () => void;
    __streamlensAudGuarded?: boolean;
  };
}

interface InternalTransmuxer extends Transmuxer {
  setupTsPipeline?: () => void;
  transmuxPipeline_?: InternalMuxPipeline;
}

const ANNEXB_AUD_NALU = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x09, 0xf0]);

function inspectFirstAnnexBNals(data: Uint8Array): {
  startsWithAnnexB: boolean;
  firstNalType: number;
  firstSliceRbspByte: number;
  hasAudBeforeVcl: boolean;
} {
  let scLen = 0;
  if (data.byteLength >= 4 && data[0] === 0 && data[1] === 0 && data[2] === 1) {
    scLen = 3;
  } else if (
    data.byteLength >= 5 &&
    data[0] === 0 &&
    data[1] === 0 &&
    data[2] === 0 &&
    data[3] === 1
  ) {
    scLen = 4;
  }
  if (scLen === 0) {
    return {
      startsWithAnnexB: false,
      firstNalType: -1,
      firstSliceRbspByte: -1,
      hasAudBeforeVcl: false,
    };
  }

  const firstNalType = data[scLen] & 0x1f;
  const firstSliceRbspByte = scLen + 1 < data.byteLength ? data[scLen + 1] : -1;
  if (firstNalType === 0x09) {
    return {
      startsWithAnnexB: true,
      firstNalType,
      firstSliceRbspByte,
      hasAudBeforeVcl: true,
    };
  }

  // Scan quickly through leading non-VCL NALUs (SPS/PPS/SEI) up to the first VCL slice
  let hasAudBeforeVcl = false;
  let pos = scLen + 1;
  const limit = Math.min(data.byteLength - 4, 2048);
  while (pos < limit) {
    if (data[pos] === 0 && data[pos + 1] === 0) {
      let nextSc = 0;
      if (data[pos + 2] === 1) nextSc = 3;
      else if (pos + 4 < data.byteLength && data[pos + 2] === 0 && data[pos + 3] === 1) nextSc = 4;
      if (nextSc > 0) {
        const nalType = data[pos + nextSc] & 0x1f;
        if (nalType === 0x09) {
          hasAudBeforeVcl = true;
          break;
        }
        if (nalType >= 1 && nalType <= 5) {
          break;
        }
        pos += nextSc + 1;
        continue;
      }
    }
    pos++;
  }

  return {
    startsWithAnnexB: true,
    firstNalType,
    firstSliceRbspByte,
    hasAudBeforeVcl,
  };
}

/**
 * Create a mux.js Transmuxer guarded against H.264 streams that omit AUD (0x09) NALUs.
 * mux.js VideoSegmentStream drops all video frames until an AUD is observed and splits
 * frames solely on AUDs. Injecting an Annex-B AUD at the start of each Access Unit PES
 * payload before NalByteStream runs guarantees exact frame/PTS/DTS boundaries without
 * splitting SPS/PPS from their IDR slice.
 */
export function createAudSafeTsTransmuxer(
  options: TransmuxerOptions = { keepOriginalTimestamps: false },
): Transmuxer {
  const transmuxer = new muxjs.mp4.Transmuxer(options) as InternalTransmuxer;
  const origSetupTs = transmuxer.setupTsPipeline;

  if (typeof origSetupTs === 'function') {
    transmuxer.setupTsPipeline = function patchedSetupTsPipeline(this: InternalTransmuxer) {
      origSetupTs.call(this);
      const h264Stream = this.transmuxPipeline_?.h264Stream;
      if (
        !h264Stream ||
        typeof h264Stream.push !== 'function' ||
        h264Stream.__streamlensAudGuarded
      ) {
        return;
      }
      h264Stream.__streamlensAudGuarded = true;
      const origPush = h264Stream.push;
      const origFlush = h264Stream.flush;
      const origReset = h264Stream.reset;

      let hasSeenVideoPes = false;
      let lastPts: number | undefined;
      let lastDts: number | undefined;

      h264Stream.push = function guardedH264Push(packet: InternalH264PesPacket) {
        if (
          packet &&
          packet.type === 'video' &&
          packet.data &&
          packet.data.byteLength > 0
        ) {
          const info = inspectFirstAnnexBNals(packet.data);
          if (info.startsWithAnnexB && !info.hasAudBeforeVcl) {
            const hasTimestampChange =
              (typeof packet.pts === 'number' && packet.pts !== lastPts) ||
              (typeof packet.dts === 'number' && packet.dts !== lastDts);
            const isHeaderNal =
              info.firstNalType === 6 ||
              info.firstNalType === 7 ||
              info.firstNalType === 8;
            const isFirstMbZeroSlice =
              info.firstNalType >= 1 &&
              info.firstNalType <= 5 &&
              info.firstSliceRbspByte >= 0 &&
              (info.firstSliceRbspByte & 0x80) !== 0;

            if (!hasSeenVideoPes || hasTimestampChange || isHeaderNal || isFirstMbZeroSlice) {
              const patchedData = new Uint8Array(
                ANNEXB_AUD_NALU.byteLength + packet.data.byteLength,
              );
              patchedData.set(ANNEXB_AUD_NALU, 0);
              patchedData.set(packet.data, ANNEXB_AUD_NALU.byteLength);
              packet = { ...packet, data: patchedData };
            }
          }

          hasSeenVideoPes = true;
          if (typeof packet.pts === 'number') lastPts = packet.pts;
          if (typeof packet.dts === 'number') lastDts = packet.dts;
        }

        return origPush.call(this, packet);
      };

      if (typeof origFlush === 'function') {
        h264Stream.flush = function guardedH264Flush() {
          hasSeenVideoPes = false;
          return origFlush.call(this);
        };
      }

      if (typeof origReset === 'function') {
        h264Stream.reset = function guardedH264Reset() {
          hasSeenVideoPes = false;
          lastPts = undefined;
          lastDts = undefined;
          return origReset.call(this);
        };
      }
    };
  }

  return transmuxer;
}

/**
 * Check whether a mux.js initSegment has complete video track metadata (non-zero dimensions)
 * when video is present, so callers never lock an invalid 0x0 or audio-only moov prematurely.
 */
export function hasValidVideoInitSegment(initBytes: Uint8Array): {
  hasVideo: boolean;
  videoReady: boolean;
  hasAudio: boolean;
} {
  let hasVideo = false;
  let videoReady = false;
  let hasAudio = false;

  const inspectTrak = (start: number, end: number) => {
    let handler = '';
    let tkhdWidth = 0;
    let tkhdHeight = 0;
    let stsdHasVideoConfig = false;
    let stsdWidth = 0;
    let stsdHeight = 0;

    const scanMdia = (mStart: number, mEnd: number) => {
      iterateBoxes(initBytes, mStart, mEnd, (type, bStart, hSize, bEnd) => {
        const cStart = bStart + hSize;
        if (type === 'hdlr' && bEnd - cStart >= 12) {
          handler = readBoxType(initBytes, cStart + 8);
        } else if (type === 'minf') {
          scanMdia(cStart, bEnd);
        } else if (type === 'stbl') {
          scanMdia(cStart, bEnd);
        } else if (type === 'stsd' && bEnd - cStart >= 16) {
          iterateBoxes(initBytes, cStart + 8, bEnd, (eType, eStart, eHdr, eEnd) => {
            if (
              eType === 'avc1' ||
              eType === 'avc3' ||
              eType === 'hev1' ||
              eType === 'hvc1'
            ) {
              const sampleStart = eStart + eHdr;
              if (sampleStart + 36 <= eEnd) {
                stsdWidth = (initBytes[sampleStart + 24] << 8) | initBytes[sampleStart + 25];
                stsdHeight = (initBytes[sampleStart + 26] << 8) | initBytes[sampleStart + 27];
              }
              if (sampleStart + 78 <= eEnd) {
                iterateBoxes(initBytes, sampleStart + 78, eEnd, (cfgType) => {
                  if (cfgType === 'avcC' || cfgType === 'hvcC') {
                    stsdHasVideoConfig = true;
                  }
                });
              }
            }
          });
        }
      });
    };

    iterateBoxes(initBytes, start, end, (type, bStart, hSize, bEnd) => {
      const cStart = bStart + hSize;
      if (type === 'tkhd' && bEnd - cStart >= 80) {
        const ver = initBytes[cStart];
        const wOff = ver === 1 ? cStart + 84 : cStart + 72;
        if (wOff + 8 <= bEnd) {
          tkhdWidth = (initBytes[wOff] << 8) | initBytes[wOff + 1];
          tkhdHeight = (initBytes[wOff + 4] << 8) | initBytes[wOff + 5];
        }
      } else if (type === 'mdia') {
        scanMdia(cStart, bEnd);
      }
    });

    if (handler === 'vide') {
      hasVideo = true;
      if ((stsdWidth > 0 && stsdHeight > 0) || (tkhdWidth > 0 && tkhdHeight > 0) || stsdHasVideoConfig) {
        videoReady = true;
      }
    } else if (handler === 'soun') {
      hasAudio = true;
    }
  };

  iterateBoxes(initBytes, 0, initBytes.length, (type, bStart, hSize, bEnd) => {
    if (type === 'moov') {
      iterateBoxes(initBytes, bStart + hSize, bEnd, (cType, cStart, cHdr, cEnd) => {
        if (cType === 'trak') {
          inspectTrak(cStart + cHdr, cEnd);
        }
      });
    }
  });

  return { hasVideo, videoReady, hasAudio };
}

/**
 * Rewrite mfhd sequence_number values monotonically inside an fMP4 fragment stream.
 */
export function rewriteFragmentSequenceNumbers(
  fragmentBytes: Uint8Array,
  nextSeq: { value: number },
): Uint8Array {
  const copy = new Uint8Array(fragmentBytes);
  iterateBoxes(copy, 0, copy.length, (type, bStart, hSize, bEnd) => {
    if (type === 'moof') {
      iterateBoxes(copy, bStart + hSize, bEnd, (mType, mStart, mHdr, mEnd) => {
        if (mType === 'mfhd' && mEnd - (mStart + mHdr) >= 8) {
          writeUint32BE(copy, mStart + mHdr + 4, nextSeq.value++);
        }
      });
    }
  });
  return copy;
}

interface ParsedInitTrack {
  trackId: number;
  handlerType: string;
  tkhdBytes: Uint8Array;
  mdhdTimescale: number;
  mdhdTemplate: Uint8Array;
  hdlrBytes: Uint8Array;
  mediaHeaderBytes: Uint8Array; // vmhd / smhd / etc.
  dinfBytes: Uint8Array;
  stsdBytes: Uint8Array;
  isValidVideo: boolean;
}

interface TrexDefaults {
  defaultSampleDuration: number;
  defaultSampleSize: number;
  defaultSampleFlags: number;
}

interface TrackSampleAccumulator {
  trackId: number;
  chunks: Array<{ offsetFromMdatPayload: number; sampleCount: number }>;
  sttsRuns: Array<{ count: number; delta: number }>;
  cttsRuns: Array<{ count: number; offset: number }>;
  hasNonZeroCts: boolean;
  hasNegativeCts: boolean;
  sampleSizes: number[];
  syncSampleNumbers: number[]; // 1-based sample indices
  totalSampleCount: number;
  totalMediaDuration: number;
}

function createEmptyAccumulator(trackId: number): TrackSampleAccumulator {
  return {
    trackId,
    chunks: [],
    sttsRuns: [],
    cttsRuns: [],
    hasNonZeroCts: false,
    hasNegativeCts: false,
    sampleSizes: [],
    syncSampleNumbers: [],
    totalSampleCount: 0,
    totalMediaDuration: 0,
  };
}

/**
 * Progressive ISO BMFF (moov + single mdat) assembler.
 * Converts fragmented MP4 (mux.js output or #EXT-X-MAP + .m4s) into a standard
 * non-fragmented progressive MP4 universally compatible with iOS Safari/Photos,
 * QuickTime, Windows, Android, Chrome, and ffmpeg.
 */
export class ProgressiveMp4Assembler {
  private readonly onMdatChunk: (chunk: Uint8Array) => void;
  private movieTimescale = 90000;
  private tracks = new Map<number, ParsedInitTrack>();
  private trackOrder: number[] = [];
  private trexDefaults = new Map<number, TrexDefaults>();
  private accumulators = new Map<number, TrackSampleAccumulator>();
  private mdatPayloadBytes = 0;

  constructor(onMdatChunk: (chunk: Uint8Array) => void) {
    this.onMdatChunk = onMdatChunk;
  }

  get totalMdatPayloadBytes(): number {
    return this.mdatPayloadBytes;
  }

  feedInitSegment(initBytes: Uint8Array): void {
    iterateBoxes(initBytes, 0, initBytes.length, (type, bStart, hSize, bEnd) => {
      if (type !== 'moov') return;

      iterateBoxes(initBytes, bStart + hSize, bEnd, (cType, cStart, cHdr, cEnd) => {
        if (cType === 'mvhd') {
          const contentStart = cStart + cHdr;
          if (cEnd - contentStart >= 16) {
            const ver = initBytes[contentStart];
            const tsOff = ver === 1 ? contentStart + 20 : contentStart + 12;
            if (tsOff + 4 <= cEnd) {
              this.movieTimescale = readUint32BE(initBytes, tsOff) || 90000;
            }
          }
        } else if (cType === 'mvex') {
          iterateBoxes(initBytes, cStart + cHdr, cEnd, (xType, xStart, xHdr, xEnd) => {
            if (xType !== 'trex') return;
            const cs = xStart + xHdr;
            if (xEnd - cs >= 24) {
              const trackId = readUint32BE(initBytes, cs + 4);
              this.trexDefaults.set(trackId, {
                defaultSampleDuration: readUint32BE(initBytes, cs + 12),
                defaultSampleSize: readUint32BE(initBytes, cs + 16),
                defaultSampleFlags: readUint32BE(initBytes, cs + 20),
              });
            }
          });
        } else if (cType === 'trak') {
          this.parseTrakFromInit(initBytes, cStart + cHdr, cEnd);
        }
      });
    });
  }

  private parseTrakFromInit(buf: Uint8Array, start: number, end: number): void {
    let trackId = 0;
    let tkhdBytes: Uint8Array | null = null;
    let mdhdTimescale = 90000;
    let mdhdTemplate: Uint8Array | null = null;
    let hdlrBytes: Uint8Array | null = null;
    let handlerType = '';
    let mediaHeaderBytes: Uint8Array | null = null;
    let dinfBytes: Uint8Array | null = null;
    let stsdBytes: Uint8Array | null = null;
    let isValidVideo = false;

    const parseMinf = (mStart: number, mEnd: number) => {
      iterateBoxes(buf, mStart, mEnd, (type, bStart, hSize, bEnd) => {
        if (type === 'vmhd' || type === 'smhd' || type === 'hmhd' || type === 'nmhd') {
          mediaHeaderBytes = cloneSubarray(buf, bStart, bEnd);
        } else if (type === 'dinf') {
          dinfBytes = cloneSubarray(buf, bStart, bEnd);
        } else if (type === 'stbl') {
          iterateBoxes(buf, bStart + hSize, bEnd, (sType, sStart, sHdr, sEnd) => {
            if (sType === 'stsd') {
              stsdBytes = cloneSubarray(buf, sStart, sEnd);
              if (sEnd - (sStart + sHdr) >= 16) {
                iterateBoxes(buf, sStart + sHdr + 8, sEnd, (eType, eStart, eHdr, eEnd) => {
                  if (
                    eType === 'avc1' ||
                    eType === 'avc3' ||
                    eType === 'hev1' ||
                    eType === 'hvc1'
                  ) {
                    const ss = eStart + eHdr;
                    if (ss + 36 <= eEnd) {
                      const w = (buf[ss + 24] << 8) | buf[ss + 25];
                      const h = (buf[ss + 26] << 8) | buf[ss + 27];
                      if (w > 0 && h > 0) isValidVideo = true;
                    }
                    if (ss + 78 <= eEnd) {
                      iterateBoxes(buf, ss + 78, eEnd, (cfgType) => {
                        if (cfgType === 'avcC' || cfgType === 'hvcC') {
                          isValidVideo = true;
                        }
                      });
                    }
                  }
                });
              }
            }
          });
        }
      });
    };

    const parseMdia = (mStart: number, mEnd: number) => {
      iterateBoxes(buf, mStart, mEnd, (type, bStart, hSize, bEnd) => {
        const cs = bStart + hSize;
        if (type === 'mdhd' && bEnd - cs >= 20) {
          mdhdTemplate = cloneSubarray(buf, bStart, bEnd);
          const ver = buf[cs];
          const tsOff = ver === 1 ? cs + 20 : cs + 12;
          if (tsOff + 4 <= bEnd) {
            mdhdTimescale = readUint32BE(buf, tsOff) || 90000;
          }
        } else if (type === 'hdlr' && bEnd - cs >= 12) {
          hdlrBytes = cloneSubarray(buf, bStart, bEnd);
          handlerType = readBoxType(buf, cs + 8);
        } else if (type === 'minf') {
          parseMinf(cs, bEnd);
        }
      });
    };

    iterateBoxes(buf, start, end, (type, bStart, hSize, bEnd) => {
      const cs = bStart + hSize;
      if (type === 'tkhd' && bEnd - cs >= 24) {
        tkhdBytes = cloneSubarray(buf, bStart, bEnd);
        const ver = buf[cs];
        trackId = readUint32BE(buf, ver === 1 ? cs + 20 : cs + 12);
      } else if (type === 'mdia') {
        parseMdia(cs, bEnd);
      }
    });

    if (!trackId || !tkhdBytes || !mdhdTemplate || !hdlrBytes || !stsdBytes) {
      return;
    }

    const existing = this.tracks.get(trackId);
    if (existing) {
      if (handlerType === 'vide' && !isValidVideo && existing.isValidVideo) {
        return;
      }
    } else {
      this.trackOrder.push(trackId);
    }

    const fallbackDinf =
      dinfBytes ??
      makeBox(
        'dinf',
        makeFullBox(
          'dref',
          0,
          0,
          new Uint8Array([0, 0, 0, 1]),
          makeFullBox('url ', 0, 1),
        ),
      );
    const fallbackMediaHdr =
      mediaHeaderBytes ??
      (handlerType === 'vide'
        ? makeFullBox('vmhd', 0, 1, new Uint8Array(8))
        : makeFullBox('smhd', 0, 0, new Uint8Array(4)));

    this.tracks.set(trackId, {
      trackId,
      handlerType,
      tkhdBytes,
      mdhdTimescale,
      mdhdTemplate,
      hdlrBytes,
      mediaHeaderBytes: fallbackMediaHdr,
      dinfBytes: fallbackDinf,
      stsdBytes,
      isValidVideo,
    });
  }

  feedFragment(fragmentBytes: Uint8Array): void {
    let pendingMoofStart = -1;
    let pendingMoofEnd = -1;

    iterateBoxes(fragmentBytes, 0, fragmentBytes.length, (type, bStart, hSize, bEnd) => {
      if (type === 'moov') {
        this.feedInitSegment(fragmentBytes.subarray(bStart, bEnd));
        return;
      }
      if (type === 'moof') {
        pendingMoofStart = bStart;
        pendingMoofEnd = bEnd;
        return;
      }
      if (type === 'mdat' && pendingMoofStart !== -1) {
        this.consumeMoofMdat(
          fragmentBytes,
          pendingMoofStart,
          pendingMoofEnd,
          bStart + hSize,
          bEnd,
        );
        pendingMoofStart = -1;
        pendingMoofEnd = -1;
      }
    });
  }

  private consumeMoofMdat(
    buf: Uint8Array,
    moofStart: number,
    moofEnd: number,
    mdatPayloadStart: number,
    mdatEnd: number,
  ): void {
    interface ParsedTrun {
      dataOffset?: number;
      samples: Array<{ duration: number; size: number; cts: number; isSync: boolean }>;
      totalBytes: number;
    }

    const parsedTrafs: Array<{ trackId: number; truns: ParsedTrun[] }> = [];

    // moof header size (always 8 for standard moof)
    const moofHeaderSize = readUint32BE(buf, moofStart) === 1 ? 16 : 8;

    iterateBoxes(buf, moofStart + moofHeaderSize, moofEnd, (type, tStart, tHdr, tEnd) => {
      if (type !== 'traf') return;

      let trackId = 0;
      let defaultDuration: number | undefined;
      let defaultSize: number | undefined;
      let defaultFlags: number | undefined;
      const sdtpRef: { slice: Uint8Array | null } = { slice: null };
      const rawTruns: Array<{ start: number; hdr: number; end: number }> = [];

      iterateBoxes(buf, tStart + tHdr, tEnd, (cType, cStart, cHdr, cEnd) => {
        const cs = cStart + cHdr;
        if (cType === 'tfhd' && cEnd - cs >= 8) {
          const flags = ((buf[cs + 1] << 16) | (buf[cs + 2] << 8) | buf[cs + 3]) >>> 0;
          trackId = readUint32BE(buf, cs + 4);
          let cur = cs + 8;
          if (flags & 0x01) cur += 8; // base_data_offset
          if (flags & 0x02) cur += 4; // sample_description_index
          if (flags & 0x08) {
            if (cur + 4 <= cEnd) defaultDuration = readUint32BE(buf, cur);
            cur += 4;
          }
          if (flags & 0x10) {
            if (cur + 4 <= cEnd) defaultSize = readUint32BE(buf, cur);
            cur += 4;
          }
          if (flags & 0x20) {
            if (cur + 4 <= cEnd) defaultFlags = readUint32BE(buf, cur);
            cur += 4;
          }
        } else if (cType === 'sdtp' && cEnd - cs > 4) {
          sdtpRef.slice = buf.subarray(cs + 4, cEnd);
        } else if (cType === 'trun') {
          rawTruns.push({ start: cStart, hdr: cHdr, end: cEnd });
        }
      });

      if (!trackId || rawTruns.length === 0) return;

      const trex = this.trexDefaults.get(trackId);
      const trackInfo = this.tracks.get(trackId);
      const isAudio = trackInfo?.handlerType === 'soun';
      const sdtpSlice = sdtpRef.slice;
      const parsedTruns: ParsedTrun[] = [];

      for (const tr of rawTruns) {
        const cs = tr.start + tr.hdr;
        if (tr.end - cs < 8) continue;
        const version = buf[cs];
        const flags = ((buf[cs + 1] << 16) | (buf[cs + 2] << 8) | buf[cs + 3]) >>> 0;
        const sampleCount = readUint32BE(buf, cs + 4);
        let cur = cs + 8;

        let dataOffset: number | undefined;
        let firstSampleFlags: number | undefined;
        if (flags & 0x01) {
          if (cur + 4 <= tr.end) dataOffset = readInt32BE(buf, cur);
          cur += 4;
        }
        if (flags & 0x04) {
          if (cur + 4 <= tr.end) firstSampleFlags = readUint32BE(buf, cur);
          cur += 4;
        }

        const samples: ParsedTrun['samples'] = [];
        let totalBytes = 0;

        for (let s = 0; s < sampleCount; s++) {
          let duration = defaultDuration ?? trex?.defaultSampleDuration ?? 0;
          if (flags & 0x100) {
            if (cur + 4 > tr.end) break;
            duration = readUint32BE(buf, cur);
            cur += 4;
          }

          let size = defaultSize ?? trex?.defaultSampleSize ?? 0;
          if (flags & 0x200) {
            if (cur + 4 > tr.end) break;
            size = readUint32BE(buf, cur);
            cur += 4;
          }

          let sFlags = defaultFlags ?? trex?.defaultSampleFlags;
          if (s === 0 && firstSampleFlags !== undefined) {
            sFlags = firstSampleFlags;
          }
          if (flags & 0x400) {
            if (cur + 4 > tr.end) break;
            sFlags = readUint32BE(buf, cur);
            cur += 4;
          }

          let cts = 0;
          if (flags & 0x800) {
            if (cur + 4 > tr.end) break;
            cts = version === 0 ? readUint32BE(buf, cur) : readInt32BE(buf, cur);
            cur += 4;
          }

          let isSync = isAudio;
          if (!isAudio) {
            if (sFlags !== undefined) {
              isSync = ((sFlags >>> 16) & 1) === 0;
            } else if (sdtpSlice && s < sdtpSlice.length) {
              isSync = ((sdtpSlice[s] >> 4) & 3) === 2;
            } else {
              isSync = s === 0;
            }
          }

          samples.push({ duration, size, cts, isSync });
          totalBytes += size;
        }

        if (samples.length > 0) {
          parsedTruns.push({ dataOffset, samples, totalBytes });
        }
      }

      if (parsedTruns.length > 0) {
        parsedTrafs.push({ trackId, truns: parsedTruns });
      }
    });

    const mdatPayloadLen = mdatEnd - mdatPayloadStart;
    if (parsedTrafs.length === 0 || mdatPayloadLen <= 0) return;

    const singleTrun = parsedTrafs.length === 1 && parsedTrafs[0].truns.length === 1;

    for (const traf of parsedTrafs) {
      let acc = this.accumulators.get(traf.trackId);
      if (!acc) {
        acc = createEmptyAccumulator(traf.trackId);
        this.accumulators.set(traf.trackId, acc);
      }

      for (const trun of traf.truns) {
        if (trun.totalBytes <= 0 || trun.samples.length === 0) continue;

        let sliceStart = mdatPayloadStart;
        if (trun.dataOffset !== undefined) {
          const absCandidate = moofStart + trun.dataOffset;
          if (absCandidate >= mdatPayloadStart && absCandidate + trun.totalBytes <= mdatEnd) {
            sliceStart = absCandidate;
          }
        }
        const sliceEnd = Math.min(mdatEnd, sliceStart + trun.totalBytes);
        const actualBytes = sliceEnd - sliceStart;
        if (actualBytes <= 0 || (!singleTrun && actualBytes < trun.totalBytes)) {
          continue;
        }

        const chunkOffsetFromMdatPayload = this.mdatPayloadBytes;
        const payloadSlice = buf.subarray(sliceStart, sliceEnd);
        this.onMdatChunk(payloadSlice);
        this.mdatPayloadBytes += payloadSlice.byteLength;

        acc.chunks.push({
          offsetFromMdatPayload: chunkOffsetFromMdatPayload,
          sampleCount: trun.samples.length,
        });

        for (const smp of trun.samples) {
          acc.totalSampleCount++;
          acc.sampleSizes.push(smp.size);
          acc.totalMediaDuration += smp.duration;

          const lastStts = acc.sttsRuns[acc.sttsRuns.length - 1];
          if (lastStts && lastStts.delta === smp.duration) {
            lastStts.count++;
          } else {
            acc.sttsRuns.push({ count: 1, delta: smp.duration });
          }

          if (smp.cts !== 0) {
            acc.hasNonZeroCts = true;
            if (smp.cts < 0) acc.hasNegativeCts = true;
          }
          const lastCts = acc.cttsRuns[acc.cttsRuns.length - 1];
          if (lastCts && lastCts.offset === smp.cts) {
            lastCts.count++;
          } else {
            acc.cttsRuns.push({ count: 1, offset: smp.cts });
          }

          if (smp.isSync) {
            acc.syncSampleNumbers.push(acc.totalSampleCount);
          }
        }
      }
    }
  }

  finalize(): {
    ftyp: Uint8Array;
    moov: Uint8Array;
    mdatHeader: Uint8Array;
    totalSize: number;
  } {
    const ftypBody = new Uint8Array(24);
    writeFourCC(ftypBody, 0, 'isom');
    writeUint32BE(ftypBody, 4, 0x00000200);
    writeFourCC(ftypBody, 8, 'isom');
    writeFourCC(ftypBody, 12, 'iso2');
    writeFourCC(ftypBody, 16, 'avc1');
    writeFourCC(ftypBody, 20, 'mp41');
    const ftyp = makeBox('ftyp', ftypBody);

    const activeTrackIds = this.trackOrder.filter((id) => {
      const tr = this.tracks.get(id);
      const acc = this.accumulators.get(id);
      if (!tr || !acc || acc.totalSampleCount === 0) return false;
      if (tr.handlerType === 'vide' && !tr.isValidVideo) return false;
      return true;
    });

    // If video track lacked dimensions in stsd/tkhd flags, still include any track with samples
    const finalTrackIds =
      activeTrackIds.length > 0
        ? activeTrackIds
        : this.trackOrder.filter((id) => {
            const acc = this.accumulators.get(id);
            return Boolean(this.tracks.get(id) && acc && acc.totalSampleCount > 0);
          });

    const use64BitOffsets = this.mdatPayloadBytes + 16 * 1024 * 1024 > 0xffffffff;
    const mdatTotalSize = this.mdatPayloadBytes + (use64BitOffsets ? 16 : 8);
    let mdatHeader: Uint8Array;
    if (use64BitOffsets || mdatTotalSize > 0xffffffff) {
      mdatHeader = new Uint8Array(16);
      writeUint32BE(mdatHeader, 0, 1);
      writeFourCC(mdatHeader, 4, 'mdat');
      writeUint64BE(mdatHeader, 8, this.mdatPayloadBytes + 16);
    } else {
      mdatHeader = new Uint8Array(8);
      writeUint32BE(mdatHeader, 0, mdatTotalSize);
      writeFourCC(mdatHeader, 4, 'mdat');
    }

    let maxMovieDuration = 0;
    let maxTrackId = 0;
    const trackBuilders: Array<{
      trakBytes: Uint8Array;
      stcoPatchList: { offsetInTrak: number; chunkOffsets: number[] };
    }> = [];

    for (const trackId of finalTrackIds) {
      const tr = this.tracks.get(trackId)!;
      const acc = this.accumulators.get(trackId)!;
      if (trackId > maxTrackId) maxTrackId = trackId;

      const mediaDur = acc.totalMediaDuration;
      const trackDurInMovie = Math.round(
        (mediaDur / (tr.mdhdTimescale || 90000)) * this.movieTimescale,
      );
      if (trackDurInMovie > maxMovieDuration) {
        maxMovieDuration = trackDurInMovie;
      }

      // Clone and update tkhd duration + enable flags (0x07)
      const tkhd = new Uint8Array(tr.tkhdBytes);
      const tkhdHdr = readUint32BE(tkhd, 0) === 1 ? 16 : 8;
      if (tkhd[tkhdHdr] === 0 && tkhd.byteLength >= tkhdHdr + 24) {
        tkhd[tkhdHdr + 3] = 0x07;
        writeUint32BE(tkhd, tkhdHdr + 20, Math.min(0xfffffffe, trackDurInMovie));
      } else if (tkhd[tkhdHdr] === 1 && tkhd.byteLength >= tkhdHdr + 36) {
        tkhd[tkhdHdr + 3] = 0x07;
        writeUint64BE(tkhd, tkhdHdr + 28, trackDurInMovie);
      }

      // Clone and update mdhd duration
      const mdhd = new Uint8Array(tr.mdhdTemplate);
      const mdhdHdr = readUint32BE(mdhd, 0) === 1 ? 16 : 8;
      if (mdhd[mdhdHdr] === 0 && mdhd.byteLength >= mdhdHdr + 20) {
        writeUint32BE(mdhd, mdhdHdr + 16, Math.min(0xfffffffe, mediaDur));
      } else if (mdhd[mdhdHdr] === 1 && mdhd.byteLength >= mdhdHdr + 32) {
        writeUint64BE(mdhd, mdhdHdr + 24, mediaDur);
      }

      // Build stts
      const sttsPayload = new Uint8Array(4 + acc.sttsRuns.length * 8);
      writeUint32BE(sttsPayload, 0, acc.sttsRuns.length);
      for (let i = 0; i < acc.sttsRuns.length; i++) {
        writeUint32BE(sttsPayload, 4 + i * 8, acc.sttsRuns[i].count);
        writeUint32BE(sttsPayload, 8 + i * 8, acc.sttsRuns[i].delta);
      }
      const stts = makeFullBox('stts', 0, 0, sttsPayload);

      // Build optional ctts
      const stblChildren: Uint8Array[] = [tr.stsdBytes, stts];
      if (acc.hasNonZeroCts && acc.cttsRuns.length > 0) {
        const cttsVer = acc.hasNegativeCts ? 1 : 0;
        const cttsPayload = new Uint8Array(4 + acc.cttsRuns.length * 8);
        writeUint32BE(cttsPayload, 0, acc.cttsRuns.length);
        for (let i = 0; i < acc.cttsRuns.length; i++) {
          writeUint32BE(cttsPayload, 4 + i * 8, acc.cttsRuns[i].count);
          if (cttsVer === 1) {
            writeInt32BE(cttsPayload, 8 + i * 8, acc.cttsRuns[i].offset);
          } else {
            writeUint32BE(cttsPayload, 8 + i * 8, acc.cttsRuns[i].offset);
          }
        }
        stblChildren.push(makeFullBox('ctts', cttsVer, 0, cttsPayload));
      }

      // Build optional stss for video
      if (
        tr.handlerType === 'vide' &&
        acc.syncSampleNumbers.length > 0 &&
        acc.syncSampleNumbers.length < acc.totalSampleCount
      ) {
        const stssPayload = new Uint8Array(4 + acc.syncSampleNumbers.length * 4);
        writeUint32BE(stssPayload, 0, acc.syncSampleNumbers.length);
        for (let i = 0; i < acc.syncSampleNumbers.length; i++) {
          writeUint32BE(stssPayload, 4 + i * 4, acc.syncSampleNumbers[i]);
        }
        stblChildren.push(makeFullBox('stss', 0, 0, stssPayload));
      }

      // Build stsc (run-length compressed)
      const stscEntries: Array<{ firstChunk: number; samplesPerChunk: number }> = [];
      for (let i = 0; i < acc.chunks.length; i++) {
        const spc = acc.chunks[i].sampleCount;
        const prev = stscEntries[stscEntries.length - 1];
        if (!prev || prev.samplesPerChunk !== spc) {
          stscEntries.push({ firstChunk: i + 1, samplesPerChunk: spc });
        }
      }
      const stscPayload = new Uint8Array(4 + stscEntries.length * 12);
      writeUint32BE(stscPayload, 0, stscEntries.length);
      for (let i = 0; i < stscEntries.length; i++) {
        writeUint32BE(stscPayload, 4 + i * 12, stscEntries[i].firstChunk);
        writeUint32BE(stscPayload, 8 + i * 12, stscEntries[i].samplesPerChunk);
        writeUint32BE(stscPayload, 12 + i * 12, 1);
      }
      stblChildren.push(makeFullBox('stsc', 0, 0, stscPayload));

      // Build stsz
      const stszPayload = new Uint8Array(8 + acc.sampleSizes.length * 4);
      writeUint32BE(stszPayload, 0, 0); // variable sample size
      writeUint32BE(stszPayload, 4, acc.sampleSizes.length);
      for (let i = 0; i < acc.sampleSizes.length; i++) {
        writeUint32BE(stszPayload, 8 + i * 4, acc.sampleSizes[i]);
      }
      stblChildren.push(makeFullBox('stsz', 0, 0, stszPayload));

      // Build stco or co64 (placeholders to be patched once moov size is known)
      const entrySize = use64BitOffsets ? 8 : 4;
      const chunkBoxType = use64BitOffsets ? 'co64' : 'stco';
      const stcoPayload = new Uint8Array(4 + acc.chunks.length * entrySize);
      writeUint32BE(stcoPayload, 0, acc.chunks.length);
      const stcoBox = makeFullBox(chunkBoxType, 0, 0, stcoPayload);

      let stcoOffsetInStbl = 8;
      for (const child of stblChildren) stcoOffsetInStbl += child.byteLength;
      stblChildren.push(stcoBox);

      const stbl = makeBox('stbl', ...stblChildren);
      const minf = makeBox('minf', tr.mediaHeaderBytes, tr.dinfBytes, stbl);
      const mdia = makeBox('mdia', mdhd, tr.hdlrBytes, minf);
      const trak = makeBox('trak', tkhd, mdia);

      // Compute stco entry array start offset inside `trak`
      // trak(8) + tkhd + mdia(8) + mdhd + hdlr + minf(8) + mediaHdr + dinf + stcoOffsetInStbl + 16 (stco hdr + entry_count)
      const offsetInTrak =
        8 +
        tkhd.byteLength +
        8 +
        mdhd.byteLength +
        tr.hdlrBytes.byteLength +
        8 +
        tr.mediaHeaderBytes.byteLength +
        tr.dinfBytes.byteLength +
        stcoOffsetInStbl +
        16;

      trackBuilders.push({
        trakBytes: trak,
        stcoPatchList: {
          offsetInTrak,
          chunkOffsets: acc.chunks.map((c) => c.offsetFromMdatPayload),
        },
      });
    }

    // Build clean version-0 mvhd
    const mvhdBody = new Uint8Array(96);
    writeUint32BE(mvhdBody, 8, this.movieTimescale); // timescale
    writeUint32BE(mvhdBody, 12, Math.min(0xfffffffe, maxMovieDuration)); // duration
    writeUint32BE(mvhdBody, 16, 0x00010000); // rate = 1.0
    mvhdBody[20] = 0x01; // volume = 1.0
    // unity matrix at offset 32..67
    writeUint32BE(mvhdBody, 32, 0x00010000);
    writeUint32BE(mvhdBody, 48, 0x00010000);
    writeUint32BE(mvhdBody, 64, 0x40000000);
    writeUint32BE(mvhdBody, 92, maxTrackId + 1); // next_track_ID
    const mvhd = makeFullBox('mvhd', 0, 0, mvhdBody);

    const moov = makeBox(
      'moov',
      mvhd,
      ...trackBuilders.map((b) => b.trakBytes),
    );

    const baseMdatPayloadOffset =
      ftyp.byteLength + moov.byteLength + mdatHeader.byteLength;

    // Patch final absolute file offsets into stco/co64 inside moov
    let trakOffsetInMoov = 8 + mvhd.byteLength;
    for (const builder of trackBuilders) {
      const entriesStart = trakOffsetInMoov + builder.stcoPatchList.offsetInTrak;
      const chunkOffsets = builder.stcoPatchList.chunkOffsets;
      if (use64BitOffsets) {
        for (let i = 0; i < chunkOffsets.length; i++) {
          writeUint64BE(moov, entriesStart + i * 8, baseMdatPayloadOffset + chunkOffsets[i]);
        }
      } else {
        for (let i = 0; i < chunkOffsets.length; i++) {
          writeUint32BE(moov, entriesStart + i * 4, baseMdatPayloadOffset + chunkOffsets[i]);
        }
      }
      trakOffsetInMoov += builder.trakBytes.byteLength;
    }

    return {
      ftyp,
      moov,
      mdatHeader,
      totalSize: baseMdatPayloadOffset + this.mdatPayloadBytes,
    };
  }
}
