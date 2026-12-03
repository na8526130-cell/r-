import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import type { Response } from 'express';
import {
  createAudSafeTsTransmuxer,
  hasValidVideoInitSegment,
  patchInitSegmentDurationBytes,
  rewriteFragmentSequenceNumbers,
  stripDisguisedTsHeader,
} from '../utils/tsMp4Transmuxer.ts';
import { bridgeFetchBinary, DEFAULT_USER_AGENT } from './fetcher.ts';
import { parsePokakitoMoviePhpStreams } from './pokakito_resolver.ts';
import { isSafeHttpUrl, validateExternalUrl } from './security.ts';
import { preprocessStripchatM3u8 } from './stripchat_resolver.ts';

export interface ParsedHlsVariant {
  label: string;
  resolution: string;
  bandwidth: number;
  url: string;
}

interface SegmentKeyInfo {
  uri: string;
  iv?: Buffer;
}

export interface ParsedSegment {
  url: string;
  duration: number;
  sequence: number;
  byteRange?: { start: number; end: number };
  key?: SegmentKeyInfo;
}

export interface ParsedMediaPlaylist {
  totalDuration: number;
  initMapUrl?: string;
  segments: ParsedSegment[];
}

export function parseHlsMasterVariants(
  manifestText: string,
  baseUrl: string,
): ParsedHlsVariant[] {
  const preparedText = preprocessStripchatM3u8(manifestText, baseUrl);
  const lines = preparedText.split(/\r?\n/);
  const variants: ParsedHlsVariant[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;

    const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
    const resMatch = line.match(/RESOLUTION=(\d+x\d+)/i);
    const bandwidth = bwMatch ? Number.parseInt(bwMatch[1], 10) : 0;
    const resolution = resMatch ? resMatch[1] : '';

    let nextUri = '';
    for (let j = i + 1; j < lines.length; j++) {
      const candidate = lines[j].trim();
      if (!candidate || candidate.startsWith('#')) continue;
      nextUri = candidate;
      break;
    }

    if (!nextUri) continue;
    try {
      const absUrl = new URL(nextUri, baseUrl).toString();
      const height = resolution.includes('x') ? `${resolution.split('x')[1]}p` : '';
      const label = height
        ? `${height} (${resolution})`
        : bandwidth > 0
          ? `${Math.round(bandwidth / 1000)} kbps`
          : 'Stream';
      variants.push({ label, resolution, bandwidth, url: absUrl });
    } catch {
      // Ignore malformed URI
    }
  }

  return variants.sort((a, b) => b.bandwidth - a.bandwidth);
}

export function parseMediaPlaylist(
  manifestText: string,
  baseUrl: string,
): ParsedMediaPlaylist {
  const preparedText = preprocessStripchatM3u8(manifestText, baseUrl);
  const lines = preparedText.split(/\r?\n/);
  const segments: ParsedSegment[] = [];
  let mediaSequence = 0;
  let totalDuration = 0;
  let currentDuration = 0;
  let initMapUrl: string | undefined;
  let currentKey: SegmentKeyInfo | undefined;
  let nextByteRangeOffset = 0;
  let pendingByteRange: { start: number; end: number } | undefined;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const seq = Number.parseInt(line.split(':')[1] ?? '0', 10);
      if (Number.isFinite(seq)) mediaSequence = seq;
      continue;
    }

    if (line.startsWith('#EXT-X-MAP:')) {
      const uriMatch = line.match(/URI="([^"]+)"/i);
      if (uriMatch) {
        initMapUrl = new URL(uriMatch[1], baseUrl).toString();
      }
      continue;
    }

    if (line.startsWith('#EXT-X-KEY:')) {
      const methodMatch = line.match(/METHOD=([^,]+)/i);
      const method = (methodMatch?.[1] ?? 'NONE').trim().toUpperCase();
      if (method === 'NONE') {
        currentKey = undefined;
      } else if (method === 'AES-128') {
        const uriMatch = line.match(/URI="([^"]+)"/i);
        const ivMatch = line.match(/IV=0x([0-9a-fA-F]+)/i);
        if (uriMatch) {
          let iv: Buffer | undefined;
          if (ivMatch) {
            const hex = ivMatch[1].padStart(32, '0').slice(-32);
            iv = Buffer.from(hex, 'hex');
          }
          currentKey = {
            uri: new URL(uriMatch[1], baseUrl).toString(),
            iv,
          };
        }
      }
      continue;
    }

    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      const spec = line.slice('#EXT-X-BYTERANGE:'.length).trim();
      const [lenStr, offStr] = spec.split('@');
      const len = Number.parseInt(lenStr ?? '0', 10);
      if (Number.isFinite(len) && len > 0) {
        const start =
          offStr !== undefined && offStr !== ''
            ? Number.parseInt(offStr, 10)
            : nextByteRangeOffset;
        if (Number.isFinite(start) && start >= 0) {
          pendingByteRange = { start, end: start + len - 1 };
          nextByteRangeOffset = start + len;
        }
      }
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      const dur = Number.parseFloat(line.slice(8).split(',')[0] ?? '0');
      currentDuration = Number.isFinite(dur) ? dur : 0;
      continue;
    }

    if (line.startsWith('#')) {
      continue;
    }

    try {
      const segUrl = new URL(line, baseUrl).toString();
      segments.push({
        url: segUrl,
        duration: currentDuration,
        sequence: mediaSequence + segments.length,
        byteRange: pendingByteRange,
        key: currentKey,
      });
      totalDuration += currentDuration;
      currentDuration = 0;
      pendingByteRange = undefined;
    } catch {
      // Ignore invalid segment line
    }
  }

  return { totalDuration, initMapUrl, segments };
}

/**
 * Patch mvhd / tkhd / mdhd 32-bit durations inside mux.js initSegment
 * so players display exact VOD duration instead of 0xFFFFFFFF (~24h).
 */
export function patchInitSegmentDuration(
  initRaw: Uint8Array,
  totalDurationSec: number,
): Buffer {
  return Buffer.from(patchInitSegmentDurationBytes(initRaw, totalDurationSec));
}

function stripTsBuffer(buf: Buffer): Buffer {
  const res = stripDisguisedTsHeader(buf);
  if (!res.stripped) return buf;
  const off = res.bytes.byteOffset - buf.byteOffset;
  return buf.subarray(off, off + res.bytes.byteLength);
}

export function sequenceToIv(sequence: number): Buffer {
  const iv = Buffer.alloc(16, 0);
  iv.writeUInt32BE(sequence >>> 0, 12);
  return iv;
}

export async function streamHlsDownload(options: {
  m3u8Url: string;
  format: 'mp4' | 'ts';
  userAgent?: string;
  explicitReferer?: string;
  res: Response;
  isAborted: () => boolean;
}): Promise<void> {
  const ua = options.userAgent?.trim() || DEFAULT_USER_AGENT;
  let validated = await validateExternalUrl(options.m3u8Url);
  let targetUrl = validated.toString();

  const reqHeaders: Record<string, string> = {
    'User-Agent': ua,
    Accept: '*/*',
  };

  let explicitRefApplied = false;
  if (options.explicitReferer && options.explicitReferer.trim() && isSafeHttpUrl(options.explicitReferer.trim())) {
    try {
      const refUrl = new URL(options.explicitReferer.trim());
      if (refUrl.protocol === 'https:' || refUrl.protocol === 'http:') {
        reqHeaders.Referer = refUrl.toString();
        reqHeaders.Origin = refUrl.origin;
        explicitRefApplied = true;
      }
    } catch {
      // ignore invalid explicitReferer
    }
  }

  if (!explicitRefApplied) {
    const targetHost = validated.hostname.toLowerCase();
    if (
      targetHost.includes('surrit.com') ||
      targetHost.includes('nineyu.com') ||
      targetHost.includes('njavtv.com')
    ) {
      reqHeaders.Referer = 'https://njavtv.com/';
      reqHeaders.Origin = 'https://njavtv.com';
    } else if (targetHost.includes('missav')) {
      reqHeaders.Referer = 'https://missav.ws/';
      reqHeaders.Origin = 'https://missav.ws';
    } else if (targetHost.includes('xvideos')) {
      reqHeaders.Referer = 'https://www.xvideos.com/';
      reqHeaders.Origin = 'https://www.xvideos.com';
    } else if (targetHost.includes('jable.tv')) {
      reqHeaders.Referer = 'https://jable.tv/';
      reqHeaders.Origin = 'https://jable.tv';
    } else if (targetHost.includes('xsz-av.com')) {
      reqHeaders.Referer = 'https://jp.xsz-av.com/';
      reqHeaders.Origin = 'https://jp.xsz-av.com';
    } else if (
      targetHost.includes('doppiocdn.') ||
      targetHost.includes('stripchat.') ||
      targetHost.includes('strpst.com')
    ) {
      reqHeaders.Referer = 'https://stripchat.com/';
      reqHeaders.Origin = 'https://stripchat.com';
    } else if (
      targetHost.includes('f4splay') ||
      targetHost.includes('f4stream') ||
      targetHost.includes('f4jav') ||
      targetHost.includes('.f4s.') ||
      targetHost.endsWith('.f4s.top') ||
      targetHost === 'f4s.top'
    ) {
      reqHeaders.Referer = 'https://f4jav.xyz/';
      reqHeaders.Origin = 'https://f4jav.xyz';
    } else if (
      targetHost.includes('earnvid') ||
      targetHost.includes('streamhg')
    ) {
      reqHeaders.Referer = `https://${targetHost}/`;
      reqHeaders.Origin = `https://${targetHost}`;
    } else if (
      targetHost.includes('sadie-shop') ||
      targetHost.includes('skylar-shop') ||
      targetHost.includes('wildfreespirit') ||
      targetHost.includes('deepfreespace') ||
      targetHost.includes('parker-shop') ||
      targetHost.includes('hannah-store') ||
      targetHost.includes('strongtrueheart') ||
      /\/oo\d+\//i.test(targetUrl)
    ) {
      reqHeaders.Referer = 'https://sadie-shop.site/';
      reqHeaders.Origin = 'https://sadie-shop.site';
    } else if (targetHost.includes('po-kaki-to.com')) {
      reqHeaders.Referer = 'https://www.po-kaki-to.com/';
      reqHeaders.Origin = 'https://www.po-kaki-to.com';
    }
  }

  // Resolve po-kaki-to movie.php wrapper pages if passed directly
  if (validated.hostname.toLowerCase().includes('po-kaki-to.com') && /\/movie\.php$/i.test(validated.pathname)) {
    const pageRes = await bridgeFetchBinary(targetUrl, reqHeaders, {
      timeoutSec: 15,
      maxBytes: 2 * 1024 * 1024,
    });
    if (pageRes.ok) {
      const resolved = parsePokakitoMoviePhpStreams(pageRes.buffer.toString('utf8'), pageRes.finalUrl);
      if (resolved[0]?.url) {
        targetUrl = resolved[0].url;
        validated = await validateExternalUrl(targetUrl);
      }
    }
  }

  // Direct MP4 streaming passthrough
  if (/\.mp4(\?|$)/i.test(validated.pathname)) {
    const controller = new AbortController();
    const checkAbort = setInterval(() => {
      if (options.isAborted()) controller.abort();
    }, 500);
    try {
      const upstream = await fetch(targetUrl, {
        headers: reqHeaders,
        redirect: 'follow',
        signal: controller.signal,
      });
      if (!upstream.ok || !upstream.body) {
        throw new Error(`MP4取得失敗: HTTP ${upstream.status}`);
      }
      const len = upstream.headers.get('content-length');
      if (len) options.res.setHeader('Content-Length', len);
      const nodeStream = Readable.fromWeb(
        upstream.body as Parameters<typeof Readable.fromWeb>[0],
      );
      await new Promise<void>((resolve, reject) => {
        nodeStream.on('error', reject);
        options.res.on('error', reject);
        options.res.on('close', resolve);
        nodeStream.on('end', resolve);
        nodeStream.pipe(options.res);
      });
      return;
    } finally {
      clearInterval(checkAbort);
    }
  }

  // 1. Fetch playlist (resolve master -> highest quality variant if needed)
  let playlistRes = await bridgeFetchBinary(targetUrl, reqHeaders, {
    timeoutSec: 15,
    maxBytes: 4 * 1024 * 1024,
  });

  if (!playlistRes.ok) {
    throw new Error(`プレイリスト取得失敗: HTTP ${playlistRes.status}`);
  }

  let playlistText = playlistRes.buffer.toString('utf8');
  if (playlistText.includes('#EXT-X-STREAM-INF')) {
    const variants = parseHlsMasterVariants(playlistText, playlistRes.finalUrl);
    if (variants.length === 0) {
      throw new Error('有効なストリームバリアントが見つかりません');
    }
    targetUrl = variants[0].url;
    playlistRes = await bridgeFetchBinary(targetUrl, reqHeaders, {
      timeoutSec: 15,
      maxBytes: 4 * 1024 * 1024,
    });
    if (!playlistRes.ok) {
      throw new Error(`バリアント取得失敗: HTTP ${playlistRes.status}`);
    }
    playlistText = playlistRes.buffer.toString('utf8');
  }

  const parsed = parseMediaPlaylist(playlistText, playlistRes.finalUrl);
  if (parsed.segments.length === 0) {
    throw new Error('プレイリストにセグメントが含まれていません');
  }

  const keyCache = new Map<string, Buffer>();
  const fetchSegmentBytes = async (seg: ParsedSegment): Promise<Buffer> => {
    const segHeaders = seg.byteRange
      ? { ...reqHeaders, Range: `bytes=${seg.byteRange.start}-${seg.byteRange.end}` }
      : reqHeaders;
    const segRes = await bridgeFetchBinary(seg.url, segHeaders, {
      timeoutSec: 20,
      maxBytes: 20 * 1024 * 1024,
    });
    if (!segRes.ok || segRes.buffer.length === 0) {
      throw new Error(`セグメント取得失敗 (${seg.sequence}): HTTP ${segRes.status}`);
    }

    let data = seg.key ? segRes.buffer : stripTsBuffer(segRes.buffer);
    if (seg.key) {
      let keyBuf = keyCache.get(seg.key.uri);
      if (!keyBuf) {
        const keyRes = await bridgeFetchBinary(seg.key.uri, reqHeaders, {
          timeoutSec: 10,
          maxBytes: 1024,
        });
        if (!keyRes.ok || keyRes.buffer.length !== 16) {
          throw new Error('AES-128 復号鍵の取得に失敗しました');
        }
        keyBuf = keyRes.buffer;
        keyCache.set(seg.key.uri, keyBuf);
      }
      const iv = seg.key.iv ?? sequenceToIv(seg.sequence);
      const decipher = crypto.createDecipheriv('aes-128-cbc', keyBuf, iv);
      data = Buffer.concat([decipher.update(data), decipher.final()]);
      data = stripTsBuffer(data);
    }
    return data;
  };

  // If playlist already uses fMP4 init segment (#EXT-X-MAP), stream init + .m4s directly
  if (parsed.initMapUrl) {
    const mapRes = await bridgeFetchBinary(parsed.initMapUrl, reqHeaders, {
      timeoutSec: 15,
      maxBytes: 4 * 1024 * 1024,
    });
    if (!mapRes.ok) {
      throw new Error('fMP4 初期化セグメントの取得に失敗しました');
    }
    options.res.write(patchInitSegmentDuration(mapRes.buffer, parsed.totalDuration));

    const BATCH_SIZE = 3;
    for (let i = 0; i < parsed.segments.length; i += BATCH_SIZE) {
      if (options.isAborted()) break;
      const batch = parsed.segments.slice(i, i + BATCH_SIZE);
      const buffers = await Promise.all(batch.map((s) => fetchSegmentBytes(s)));
      for (const buf of buffers) {
        if (options.isAborted()) break;
        options.res.write(buf);
      }
    }
    options.res.end();
    return;
  }

  // Pure JS MPEG-TS -> MP4 transmuxer (AUD-safe, monotonic mfhd, valid video init guard) or raw TS stream
  const transmuxer =
    options.format === 'mp4'
      ? createAudSafeTsTransmuxer({ keepOriginalTimestamps: false })
      : null;

  let wroteInit = false;
  let latestInit: Uint8Array | null = null;
  const pendingFragmentData: Uint8Array[] = [];
  const mfhdSeq = { value: 1 };

  const flushBufferedHeaderAndFragments = () => {
    if (wroteInit || !latestInit || options.isAborted()) return;
    options.res.write(patchInitSegmentDuration(latestInit, parsed.totalDuration));
    wroteInit = true;
    while (pendingFragmentData.length > 0) {
      const frag = pendingFragmentData.shift()!;
      if (options.isAborted()) break;
      options.res.write(Buffer.from(rewriteFragmentSequenceNumbers(frag, mfhdSeq)));
    }
  };

  if (transmuxer) {
    transmuxer.on('data', (segment) => {
      if (options.isAborted()) return;
      if (segment.initSegment) {
        latestInit = segment.initSegment;
      }

      if (!wroteInit) {
        if (segment.data.length > 0) {
          pendingFragmentData.push(new Uint8Array(segment.data));
        }
        const status = latestInit
          ? hasValidVideoInitSegment(latestInit)
          : { hasVideo: false, videoReady: false, hasAudio: false };
        if (
          latestInit &&
          ((status.hasVideo && status.videoReady) ||
            (!status.hasVideo && status.hasAudio && pendingFragmentData.length >= 3))
        ) {
          flushBufferedHeaderAndFragments();
        }
        return;
      }

      if (segment.data.length > 0) {
        const fixedFrag = rewriteFragmentSequenceNumbers(segment.data, mfhdSeq);
        options.res.write(Buffer.from(fixedFrag));
      }
    });
  }

  // Fetch segments in small ordered batches of 3 for fast throughput & low RAM
  const BATCH_SIZE = 3;
  try {
    for (let i = 0; i < parsed.segments.length; i += BATCH_SIZE) {
      if (options.isAborted()) break;
      const batch = parsed.segments.slice(i, i + BATCH_SIZE);
      const buffers = await Promise.all(batch.map((s) => fetchSegmentBytes(s)));

      for (const buf of buffers) {
        if (options.isAborted()) break;
        if (transmuxer) {
          transmuxer.push(new Uint8Array(buf));
          transmuxer.flush();
        } else {
          options.res.write(buf);
        }
      }
    }
    if (transmuxer && !wroteInit && latestInit && !options.isAborted()) {
      flushBufferedHeaderAndFragments();
    }
  } finally {
    transmuxer?.dispose?.();
  }

  if (!options.isAborted()) {
    options.res.end();
  }
}
