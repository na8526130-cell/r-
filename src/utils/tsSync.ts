const KNOWN_ISOBMFF_BOXES = new Set([
  'ftyp',
  'styp',
  'moov',
  'moof',
  'mdat',
  'sidx',
  'free',
  'skip',
]);

/**
 * Strip fake headers prepended to MPEG-TS segments (PNG, JPEG, GIF, WebP, BMP, junk)
 * by locating the 188-byte MPEG-TS 0x47 sync byte cadence.
 */
export function stripDisguisedTsHeader(data: Uint8Array): {
  bytes: Uint8Array;
  stripped: boolean;
} {
  if (data.length < 189) {
    return { bytes: data, stripped: false };
  }

  // Fast path: already starts with aligned MPEG-TS sync packets
  if (
    data[0] === 0x47 &&
    data[188] === 0x47 &&
    (data.length < 377 || data[376] === 0x47)
  ) {
    return { bytes: data, stripped: false };
  }

  // Do not touch valid ISO BMFF (.m4s/.mp4) boxes or M3U8 playlists
  if (data.length >= 8) {
    const topType = String.fromCharCode(data[4], data[5], data[6], data[7]);
    if (KNOWN_ISOBMFF_BOXES.has(topType)) {
      return { bytes: data, stripped: false };
    }
    if (
      data[0] === 0x23 && // '#'
      data[1] === 0x45 && // 'E'
      data[2] === 0x58 && // 'X'
      data[3] === 0x54 // 'T'
    ) {
      return { bytes: data, stripped: false };
    }
  }

  const scanLimit = Math.min(data.length - 189, 8192);
  for (let i = 0; i <= scanLimit; i++) {
    if (data[i] !== 0x47 || data[i + 188] !== 0x47) continue;
    if (i + 376 < data.length && data[i + 376] !== 0x47) continue;
    if (i + 564 < data.length && data[i + 564] !== 0x47) continue;
    return {
      bytes: i === 0 ? data : data.subarray(i),
      stripped: i > 0,
    };
  }

  return { bytes: data, stripped: false };
}
