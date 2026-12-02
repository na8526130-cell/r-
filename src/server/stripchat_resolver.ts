import crypto from 'node:crypto';
import type { Response } from 'express';
import type {
  ExtractedStream,
  ExtractedVideoDetail,
  PaginationInfo,
  VideoCardItem,
} from '../types.ts';
import { bridgeFetchBinary, DEFAULT_USER_AGENT } from './fetcher.ts';
import { validateExternalUrl } from './security.ts';

export const STRIPCHAT_REFERER = 'https://stripchat.com/';
export const STRIPCHAT_APP_URL = 'https://stripchat.app/';

const STRIPCHAT_MIRROR_HOSTS = [
  'https://stripchat.com',
  'https://stripchat.nl',
  'https://stripchatgirls.com',
];

/**
 * Stripchat DoppioCDN Mouflon PSCH v2 public key -> decryption key mapping.
 */
const MOUFLON_PDKEYS: Record<string, string> = {
  Zokee2OhPh9kugh4: 'Quean4cai9boJa5a',
  Zeechoej4aleeshi: 'ubahjae7goPoodi6',
  Ook7quaiNgiyuhai: 'EQueeGh2kaewa3ch',
  Fq6m2TO2ZeBkRPm9: 'xb6di1NF9EFXHUwb',
  GrRncsoByZmsiT6L: 'NigHYyOD9l4rvAEb',
  '1Dzcc6OjP73LKbtI': 'Y64UVwX5RrIWnOLp',
  N2oLovTIXb0o28Uj: 'ABE7Sj8jh3oPM2ae',
};

const STREAM_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export interface StripchatCategorySpec {
  primaryTag: 'girls' | 'couples' | 'trans' | 'men';
  filterGroupTags?: string[][];
}

const STRIPCHAT_CATEGORY_MAP: Record<string, StripchatCategorySpec> = {
  girls: { primaryTag: 'girls' },
  japanese: { primaryTag: 'girls', filterGroupTags: [['tagLanguageJapanese']] },
  asian: { primaryTag: 'girls', filterGroupTags: [['ethnicityAsian']] },
  couples: { primaryTag: 'couples' },
  trans: { primaryTag: 'trans' },
  men: { primaryTag: 'men' },
  teen: { primaryTag: 'girls', filterGroupTags: [['ageTeen']] },
  milf: { primaryTag: 'girls', filterGroupTags: [['ageMilf']] },
  vr: { primaryTag: 'girls', filterGroupTags: [['autoTagVr']] },
  new: { primaryTag: 'girls', filterGroupTags: [['autoTagNew']] },
};

interface StripchatApiModel {
  id?: number;
  username?: string;
  streamName?: string;
  status?: string;
  isLive?: boolean;
  isHd?: boolean;
  isVr?: boolean;
  country?: string;
  gender?: string;
  broadcastGender?: string;
  groupShowTopic?: string;
  snapshotTimestamp?: string | number;
  popularSnapshotTimestamp?: string | number;
  previewUrl?: string;
  previewUrlThumbBig?: string;
  previewUrlThumbSmall?: string;
  avatarUrl?: string;
  hlsPlaylist?: string;
  presets?: string[];
  viewersCount?: number;
}

export function isStripchatOrDoppioUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return (
      host.includes('doppiocdn.') ||
      host.includes('stripchat.') ||
      host.includes('strpst.com')
    );
  } catch {
    return false;
  }
}

export function extractStripchatStreamNameFromUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const m = u.pathname.match(/\/hls\/([a-zA-Z0-9_-]{1,64})\/(?:master\/)?/i);
    if (m && STREAM_NAME_RE.test(m[1])) {
      return m[1];
    }
  } catch {
    // ignore
  }
  return '';
}

function pickAllSupportedMouflonPkeys(manifestText: string, playlistUrl?: string): string[] {
  const result: string[] = [];
  if (playlistUrl) {
    try {
      const fromUrl = new URL(playlistUrl).searchParams.get('pkey')?.trim() ?? '';
      if (fromUrl && MOUFLON_PDKEYS[fromUrl]) {
        result.push(fromUrl);
      }
    } catch {
      // ignore
    }
  }
  const matches = manifestText.matchAll(/#EXT-X-MOUFLON:PSCH:v2:([^\r\n]+)/g);
  for (const m of matches) {
    const key = m[1].trim();
    if (MOUFLON_PDKEYS[key] && !result.includes(key)) {
      result.push(key);
    }
  }
  return result;
}

function pickSupportedMouflonPkey(manifestText: string, playlistUrl?: string): string {
  return pickAllSupportedMouflonPkeys(manifestText, playlistUrl)[0] ?? '';
}

function decodeMouflonUri(encodedUri: string, pdkey: string): string {
  const m = encodedUri.match(/^(.*\/[^/]+?_\d+_)([A-Za-z0-9+/=]+)(_\d+\.[a-z0-9]+(?:\?.*)?)$/i);
  if (!m) {
    return encodedUri;
  }
  try {
    const hash = crypto.createHash('sha256').update(pdkey).digest();
    const reversed = m[2].split('').reverse().join('');
    const padded = reversed + '='.repeat((4 - (reversed.length % 4)) % 4);
    const raw = Buffer.from(padded, 'base64');
    const dec = Buffer.alloc(raw.length);
    for (let i = 0; i < raw.length; i++) {
      dec[i] = raw[i] ^ hash[i % 32];
    }
    const decodedPart = dec.toString('utf8');
    if (!decodedPart || /[\x00-\x1f\s]/.test(decodedPart)) {
      return encodedUri;
    }
    return `${m[1]}${decodedPart}${m[3]}`;
  } catch {
    return encodedUri;
  }
}

/**
 * Prepares Stripchat master and variant HLS playlists so DoppioCDN's
 * #EXT-X-MOUFLON PSCH v2 keys and obfuscated segment URIs resolve cleanly
 * to standard fMP4 HLS playlists.
 */
export function preprocessStripchatM3u8(
  manifestText: string,
  playlistUrl: string,
): string {
  if (!manifestText.includes('#EXT-X-MOUFLON')) {
    return manifestText;
  }

  const chosenPkey = pickSupportedMouflonPkey(manifestText, playlistUrl);
  if (!chosenPkey) {
    return manifestText;
  }

  const isMaster = manifestText.includes('#EXT-X-STREAM-INF');
  if (isMaster) {
    const lines = manifestText.split(/\r?\n/);
    const out: string[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('#EXT-X-MOUFLON:')) {
        continue;
      }
      if (!trimmed || trimmed.startsWith('#')) {
        out.push(line);
        continue;
      }
      try {
        const abs = new URL(trimmed, playlistUrl);
        abs.searchParams.set('psch', 'v2');
        abs.searchParams.set('pkey', chosenPkey);
        out.push(abs.toString());
      } catch {
        out.push(line);
      }
    }
    return out.join('\n');
  }

  const pdkey = MOUFLON_PDKEYS[chosenPkey];
  if (!pdkey) {
    return manifestText;
  }

  const lines = manifestText.split(/\r?\n/);
  const out: string[] = [];
  let pendingDecodedUri: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#EXT-X-MOUFLON:URI:')) {
      const rawUri = trimmed.slice('#EXT-X-MOUFLON:URI:'.length).trim();
      pendingDecodedUri = decodeMouflonUri(rawUri, pdkey);
      continue;
    }
    if (trimmed.startsWith('#EXT-X-MOUFLON:')) {
      continue;
    }
    if (!trimmed || trimmed.startsWith('#')) {
      out.push(line);
      continue;
    }

    if (pendingDecodedUri) {
      out.push(pendingDecodedUri);
      pendingDecodedUri = null;
    } else {
      out.push(line);
    }
  }

  return out.join('\n');
}

function mapStripchatModelToCard(model: StripchatApiModel): VideoCardItem | null {
  const username = String(model.username ?? '').trim();
  if (!username) return null;

  const idStr = model.id ? String(model.id) : '';
  const snapTs = model.snapshotTimestamp ? String(model.snapshotTimestamp) : '';
  const thumbnail =
    (snapTs && idStr ? `https://img.doppiocdn.org/thumbs/${snapTs}/${idStr}` : '') ||
    model.previewUrlThumbBig ||
    model.previewUrlThumbSmall ||
    model.previewUrl ||
    model.avatarUrl ||
    '';

  const topic = String(model.groupShowTopic ?? '').trim();
  const title = topic ? `${username} — ${topic}` : username;
  const country = String(model.country ?? '').trim().toUpperCase();
  const viewers =
    typeof model.viewersCount === 'number' && model.viewersCount > 0
      ? `${model.viewersCount}視聴`
      : '';
  const statusBadge =
    model.status && model.status !== 'public'
      ? model.status === 'groupShow'
        ? '有料グループ'
        : model.status === 'private'
          ? 'プライベート'
          : model.status
      : '';

  return {
    slug: username,
    code: country || 'LIVE',
    title,
    thumbnail,
    duration: model.isHd ? 'HD LIVE' : 'LIVE',
    badge: statusBadge || viewers || (model.isVr ? 'VR' : undefined),
    url: `https://stripchat.com/${encodeURIComponent(username)}`,
  };
}

async function fetchStripchatJson<T>(
  pathAndQuery: string,
  ua: string,
): Promise<T> {
  let lastError = 'stripchat.app / stripchat.com への接続に失敗しました';
  for (const host of STRIPCHAT_MIRROR_HOSTS) {
    const targetUrl = `${host}${pathAndQuery}`;
    const res = await bridgeFetchBinary(
      targetUrl,
      {
        'User-Agent': ua || DEFAULT_USER_AGENT,
        Accept: 'application/json, text/plain, */*',
        'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
        Referer: `${host}/`,
      },
      { timeoutSec: 12, maxBytes: 4 * 1024 * 1024 },
    );

    if (res.ok && res.buffer.length > 0) {
      return JSON.parse(res.buffer.toString('utf8')) as T;
    }
    lastError = res.error || `HTTP ${res.status}`;
  }
  throw new Error(lastError);
}

export async function browseStripchat(options: {
  category?: string;
  q?: string;
  page?: number;
  ua?: string;
}): Promise<{ videos: VideoCardItem[]; pagination: PaginationInfo }> {
  const category = (options.category ?? 'girls').trim().toLowerCase() || 'girls';
  const q = (options.q ?? '').trim();
  const page = Math.max(1, options.page ?? 1);
  const ua = options.ua?.trim() || DEFAULT_USER_AGENT;
  const limit = 24;
  const offset = (page - 1) * limit;

  if (q) {
    if (q.length >= 3) {
      const qs = new URLSearchParams({
        query: q,
        limit: String(limit),
        primaryTag: 'girls',
      });
      const data = await fetchStripchatJson<Record<string, { models?: StripchatApiModel[] }>>(
        `/api/front/v4/models/search/group/all?${qs.toString()}`,
        ua,
      );

      const seen = new Set<string>();
      const videos: VideoCardItem[] = [];
      const groupOrder = ['username', 'topic', 'tipMenu', 'interest', 'activity'];
      for (const grp of groupOrder) {
        const list = data?.[grp]?.models ?? [];
        for (const m of list) {
          const card = mapStripchatModelToCard(m);
          if (!card || seen.has(card.slug.toLowerCase())) continue;
          seen.add(card.slug.toLowerCase());
          videos.push(card);
        }
      }
      return {
        videos,
        pagination: {
          currentPage: 1,
          hasNext: false,
          hasPrev: false,
          totalPages: 1,
        },
      };
    }

    const qs = new URLSearchParams({
      limit: '100',
      offset: '0',
      primaryTag: 'girls',
    });
    const data = await fetchStripchatJson<{ models?: StripchatApiModel[] }>(
      `/api/front/models?${qs.toString()}`,
      ua,
    );
    const needle = q.toLowerCase();
    const videos = (data.models ?? [])
      .map(mapStripchatModelToCard)
      .filter((v): v is VideoCardItem => Boolean(v))
      .filter(
        (v) =>
          v.title.toLowerCase().includes(needle) ||
          v.slug.toLowerCase().includes(needle) ||
          v.code.toLowerCase().includes(needle),
      );
    return {
      videos,
      pagination: {
        currentPage: 1,
        hasNext: false,
        hasPrev: false,
        totalPages: 1,
      },
    };
  }

  const spec = STRIPCHAT_CATEGORY_MAP[category] ?? STRIPCHAT_CATEGORY_MAP.girls;
  const qs = new URLSearchParams({
    limit: String(limit),
    offset: String(offset),
    primaryTag: spec.primaryTag,
  });
  if (spec.filterGroupTags) {
    qs.set('filterGroupTags', JSON.stringify(spec.filterGroupTags));
  }

  const data = await fetchStripchatJson<{
    models?: StripchatApiModel[];
    totalCount?: number;
    filteredCount?: number;
  }>(`/api/front/models?${qs.toString()}`, ua);

  const videos = (data.models ?? [])
    .filter((m) => m.isLive !== false && (!m.status || m.status === 'public'))
    .map(mapStripchatModelToCard)
    .filter((v): v is VideoCardItem => Boolean(v));

  const total =
    typeof data.filteredCount === 'number' && data.filteredCount > 0
      ? data.filteredCount
      : (data.totalCount ?? videos.length);
  const totalPages = Math.max(1, Math.ceil(total / limit));

  return {
    videos,
    pagination: {
      currentPage: page,
      hasNext: offset + limit < total && videos.length > 0,
      hasPrev: page > 1,
      totalPages,
    },
  };
}

function parsePreloadedViewCam(html: string): {
  streamName?: string;
  id?: number;
  username?: string;
  status?: string;
  topic?: string;
  previewUrl?: string;
  tags?: string[];
  presets?: string[];
  country?: string;
  isHd?: boolean;
  flashWidth?: number;
  flashHeight?: number;
} | null {
  const match = html.match(/window\.__PRELOADED_STATE__\s*=\s*(\{[\s\S]*?\});?\s*<\/script>/);
  if (!match) return null;
  try {
    const state = JSON.parse(match[1]) as {
      viewCam?: {
        streamName?: string;
        topic?: string;
        tags?: string[];
        broadcastConfig?: { flashWidth?: number; flashHeight?: number };
        model?: {
          id?: number;
          username?: string;
          status?: string;
          previewUrl?: string;
          presets?: string[];
          country?: string;
          isHd?: boolean;
        };
      };
    };
    const vc = state.viewCam;
    if (!vc) return null;
    return {
      streamName: vc.streamName || (vc.model?.id ? String(vc.model.id) : undefined),
      id: vc.model?.id,
      username: vc.model?.username,
      status: vc.model?.status,
      topic: vc.topic,
      previewUrl: vc.model?.previewUrl,
      tags: Array.isArray(vc.tags) ? vc.tags : [],
      presets: Array.isArray(vc.model?.presets) ? vc.model.presets : [],
      country: vc.model?.country,
      isHd: vc.model?.isHd,
      flashWidth: vc.broadcastConfig?.flashWidth,
      flashHeight: vc.broadcastConfig?.flashHeight,
    };
  } catch {
    return null;
  }
}

export async function fetchStripchatDetail(options: {
  slug?: string;
  url?: string;
  ua?: string;
}): Promise<ExtractedVideoDetail> {
  let username = (options.slug ?? '').trim();
  if (!username && options.url) {
    try {
      const u = new URL(options.url);
      const parts = u.pathname.split('/').filter(Boolean);
      username = decodeURIComponent(parts[parts.length - 1] ?? '');
    } catch {
      // ignore
    }
  }

  if (!username || !/^[a-zA-Z0-9_.-]{1,80}$/.test(username)) {
    throw new Error('有効な Stripchat モデル名を指定してください');
  }

  const ua = options.ua?.trim() || DEFAULT_USER_AGENT;
  const sourceUrl = `https://stripchat.com/${encodeURIComponent(username)}`;

  let camInfo: ReturnType<typeof parsePreloadedViewCam> = null;
  for (const host of STRIPCHAT_MIRROR_HOSTS) {
    const pageRes = await bridgeFetchBinary(
      `${host}/${encodeURIComponent(username)}`,
      {
        'User-Agent': ua,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
      },
      { timeoutSec: 12, maxBytes: 4 * 1024 * 1024 },
    );
    if (pageRes.ok && pageRes.buffer.length > 0) {
      camInfo = parsePreloadedViewCam(pageRes.buffer.toString('utf8'));
      if (camInfo?.streamName) break;
    }
  }

  let fallbackHlsPlaylist = '';
  let fallbackThumb = '';
  if (!camInfo?.streamName && username.length >= 3) {
    try {
      const searchRes = await fetchStripchatJson<{ models?: StripchatApiModel[] }>(
        `/api/front/v4/models/search/group/username?query=${encodeURIComponent(username)}&limit=10&primaryTag=girls`,
        ua,
      );
      const exact = (searchRes.models ?? []).find(
        (m) => m.username?.toLowerCase() === username.toLowerCase(),
      );
      if (exact) {
        const sName = exact.streamName || (exact.id ? String(exact.id) : '');
        fallbackHlsPlaylist = exact.hlsPlaylist || '';
        fallbackThumb =
          (exact.snapshotTimestamp && exact.id
            ? `https://img.doppiocdn.org/thumbs/${exact.snapshotTimestamp}/${exact.id}`
            : '') ||
          exact.previewUrlThumbBig ||
          exact.previewUrl ||
          '';
        camInfo = {
          streamName: sName || undefined,
          id: exact.id,
          username: exact.username,
          status: exact.status,
          topic: exact.groupShowTopic,
          previewUrl: fallbackThumb,
          presets: exact.presets,
          country: exact.country,
          isHd: exact.isHd,
        };
      }
    } catch {
      // ignore fallback search error
    }
  }

  const displayName = camInfo?.username || username;
  if (camInfo?.status && camInfo.status !== 'public') {
    const statusLabel =
      camInfo.status === 'groupShow'
        ? '有料グループ/チケットショー中'
        : camInfo.status === 'private'
          ? 'プライベート配信中'
          : camInfo.status === 'p2p'
            ? 'P2P配信中'
            : camInfo.status;
    throw new Error(
      `${displayName} は現在無料公開配信中ではありません（${statusLabel}）。他の公開配信をお選びください。`,
    );
  }

  const streamName = (camInfo?.streamName || '').trim();
  if (!streamName || !STREAM_NAME_RE.test(streamName)) {
    throw new Error(`${username} のライブストリーム情報を取得できませんでした（オフラインの可能性があります）`);
  }

  const probeHeaders = {
    'User-Agent': ua,
    Referer: STRIPCHAT_REFERER,
    Origin: 'https://stripchat.com',
    Accept: '*/*',
  };

  const cdnMasters = [
    {
      label: 'Stripchat Live HLS (Auto / ABR)',
      quality: 'auto',
      baseMasterUrl: `https://edge-hls.doppiocdn.media/hls/${streamName}/master/${streamName}_auto.m3u8`,
    },
    {
      label: 'Stripchat Live HLS (Mirror CDN)',
      quality: 'mirror',
      baseMasterUrl: `https://edge-hls.doppiocdn.org/hls/${streamName}/master/${streamName}_auto.m3u8`,
    },
  ];

  const verifiedHlsStreams: ExtractedStream[] = [];
  for (const cdn of cdnMasters) {
    try {
      const mRes = await bridgeFetchBinary(cdn.baseMasterUrl, probeHeaders, {
        timeoutSec: 8,
        maxBytes: 512 * 1024,
      });
      if (!mRes.ok || mRes.buffer.length === 0) continue;
      const mText = mRes.buffer.toString('utf8');
      const keys = pickAllSupportedMouflonPkeys(mText, mRes.finalUrl || cdn.baseMasterUrl);
      const firstVariant = mText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith('#'));

      if (!firstVariant || keys.length === 0) {
        verifiedHlsStreams.push({
          label: cdn.label,
          quality: cdn.quality,
          url: cdn.baseMasterUrl,
          type: 'hls',
          sourceType: 'master',
          referer: STRIPCHAT_REFERER,
        });
        continue;
      }

      for (const candidateKey of keys.slice(0, 4)) {
        try {
          const probeVar = new URL(firstVariant, mRes.finalUrl || cdn.baseMasterUrl);
          probeVar.searchParams.set('psch', 'v2');
          probeVar.searchParams.set('pkey', candidateKey);
          const vRes = await bridgeFetchBinary(probeVar.toString(), probeHeaders, {
            timeoutSec: 6,
            maxBytes: 256 * 1024,
          });
          if (vRes.ok && vRes.buffer.length > 0) {
            const vText = vRes.buffer.toString('utf8');
            if (vText.includes('#EXTM3U') && !vText.includes('#EXT-X-MOUFLON-ADVERT')) {
              verifiedHlsStreams.push({
                label: cdn.label,
                quality: cdn.quality,
                url: `${cdn.baseMasterUrl}?pkey=${encodeURIComponent(candidateKey)}`,
                type: 'hls',
                sourceType: 'master',
                referer: STRIPCHAT_REFERER,
              });
              break;
            }
          }
        } catch {
          // try next key
        }
      }
    } catch {
      // try next CDN
    }
  }

  let fallbackWorking = false;
  if (fallbackHlsPlaylist) {
    try {
      const fbRes = await bridgeFetchBinary(fallbackHlsPlaylist, probeHeaders, {
        timeoutSec: 6,
        maxBytes: 256 * 1024,
      });
      if (fbRes.ok && fbRes.buffer.toString('utf8').includes('#EXTM3U')) {
        fallbackWorking = true;
      }
    } catch {
      // ignore
    }
  }

  if (verifiedHlsStreams.length === 0 && !fallbackWorking) {
    throw new Error(
      `${displayName} の配信ストリームを取得できませんでした（有料ショー・非公開またはオフラインの可能性があります）。`,
    );
  }

  const streams: ExtractedStream[] = [
    ...verifiedHlsStreams,
    {
      label: 'HTML5 ライブストリーム (fMP4)',
      quality: 'html5',
      url: `/api/cdn/stripchat-live/${encodeURIComponent(streamName)}.mp4`,
      type: 'mp4',
      sourceType: 'direct',
      referer: STRIPCHAT_REFERER,
    },
  ];

  if (
    fallbackHlsPlaylist &&
    !streams.some((s) => s.url === fallbackHlsPlaylist)
  ) {
    streams.push({
      label: 'Stripchat Fallback HLS',
      quality: '240p',
      url: fallbackHlsPlaylist,
      type: 'hls',
      sourceType: 'variant',
      referer: STRIPCHAT_REFERER,
    });
  }

  const topic = (camInfo?.topic ?? '').trim();
  const resolutionText =
    camInfo?.flashWidth && camInfo?.flashHeight
      ? `${camInfo.flashWidth}x${camInfo.flashHeight}`
      : '';

  return {
    slug: displayName,
    code: camInfo?.country ? camInfo.country.toUpperCase() : 'LIVE',
    title: topic ? `${displayName} — ${topic}` : `${displayName} (Stripchat Live)`,
    poster: camInfo?.previewUrl || fallbackThumb || '',
    duration: camInfo?.status === 'public' ? 'LIVE (公開配信)' : `LIVE (${camInfo?.status || 'online'})`,
    releaseDate: resolutionText,
    actresses: [displayName],
    genres: (camInfo?.tags ?? []).slice(0, 10).map((t) => ({
      slug: t,
      name: t.replace(/^(tagLanguage|ethnicity|age|bodyType|autoTag|subculture)/, ''),
      url: sourceUrl,
    })),
    maker: 'stripchat.app',
    description: topic || 'stripchat.app / Stripchat ライブ配信ストリーム',
    sourceUrl,
    streams,
  };
}

/**
 * Strips leading `sidx` boxes and rebases `tfdt` timestamps per track_ID
 * relative to the first seen segment so native HTML5 <video> starts at t=0.
 */
function rebaseFmp4SegmentForLiveStream(
  rawBuf: Buffer,
  trackBaseTfdt: Map<number, bigint>,
): Buffer {
  const outChunks: Buffer[] = [];
  let off = 0;

  while (off + 8 <= rawBuf.length) {
    let size = rawBuf.readUInt32BE(off);
    const type = rawBuf.toString('ascii', off + 4, off + 8);
    if (size === 0) {
      size = rawBuf.length - off;
    }
    if (size < 8 || off + size > rawBuf.length) {
      return rawBuf;
    }

    if (type === 'sidx') {
      off += size;
      continue;
    }

    if (type === 'moof') {
      const moofCopy = Buffer.from(rawBuf.subarray(off, off + size));
      let mOff = 8;
      while (mOff + 8 <= moofCopy.length) {
        const childSize = moofCopy.readUInt32BE(mOff);
        const childType = moofCopy.toString('ascii', mOff + 4, mOff + 8);
        if (childSize < 8 || mOff + childSize > moofCopy.length) break;

        if (childType === 'traf') {
          let tOff = mOff + 8;
          let trackId = 0;
          let tfdtOffset = -1;
          while (tOff + 8 <= mOff + childSize) {
            const leafSize = moofCopy.readUInt32BE(tOff);
            const leafType = moofCopy.toString('ascii', tOff + 4, tOff + 8);
            if (leafSize < 8 || tOff + leafSize > mOff + childSize) break;
            if (leafType === 'tfhd' && leafSize >= 16) {
              trackId = moofCopy.readUInt32BE(tOff + 12);
            } else if (leafType === 'tfdt' && leafSize >= 16) {
              tfdtOffset = tOff;
            }
            tOff += leafSize;
          }

          if (tfdtOffset !== -1) {
            const ver = moofCopy[tfdtOffset + 8];
            if (ver === 1 && tfdtOffset + 20 <= mOff + childSize) {
              const val = moofCopy.readBigUInt64BE(tfdtOffset + 12);
              let base = trackBaseTfdt.get(trackId);
              if (base === undefined) {
                base = val;
                trackBaseTfdt.set(trackId, base);
              }
              const rebased = val >= base ? val - base : 0n;
              moofCopy.writeBigUInt64BE(rebased, tfdtOffset + 12);
            } else if (ver === 0 && tfdtOffset + 16 <= mOff + childSize) {
              const val = BigInt(moofCopy.readUInt32BE(tfdtOffset + 12));
              let base = trackBaseTfdt.get(trackId);
              if (base === undefined) {
                base = val;
                trackBaseTfdt.set(trackId, base);
              }
              const rebased = val >= base ? val - base : 0n;
              moofCopy.writeUInt32BE(Number(rebased & 0xffffffffn), tfdtOffset + 12);
            }
          }
        }
        mOff += childSize;
      }
      outChunks.push(moofCopy);
    } else {
      outChunks.push(rawBuf.subarray(off, off + size));
    }

    off += size;
  }

  return outChunks.length > 0 ? Buffer.concat(outChunks) : rawBuf;
}

function extractVariantSegmentsFromDecodedPlaylist(
  playlistText: string,
  baseUrl: string,
): { initMapUrl: string; segments: string[] } {
  const lines = playlistText.split(/\r?\n/);
  let initMapUrl = '';
  const segments: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MAP:')) {
      const m = line.match(/URI="([^"]+)"/i);
      if (m) {
        try {
          initMapUrl = new URL(m[1], baseUrl).toString();
        } catch {
          // ignore
        }
      }
      continue;
    }
    if (line.startsWith('#')) continue;
    try {
      segments.push(new URL(line, baseUrl).toString());
    } catch {
      // ignore
    }
  }

  return { initMapUrl, segments };
}

/**
 * Streams a Stripchat live broadcast as a progressive fragmented MP4 (video/mp4)
 * so native HTML5 <video> elements work directly across Chrome, Firefox, and Safari.
 */
export async function streamStripchatLiveMp4(options: {
  streamName: string;
  ua?: string;
  res: Response;
  isAborted: () => boolean;
}): Promise<void> {
  const streamName = options.streamName.trim();
  if (!STREAM_NAME_RE.test(streamName)) {
    throw new Error('Invalid streamName');
  }

  const ua = options.ua?.trim() || DEFAULT_USER_AGENT;
  const reqHeaders = {
    'User-Agent': ua,
    Referer: STRIPCHAT_REFERER,
    Origin: 'https://stripchat.com',
    Accept: '*/*',
  };

  const masterCandidates = [
    `https://edge-hls.doppiocdn.media/hls/${streamName}/master/${streamName}_auto.m3u8`,
    `https://edge-hls.doppiocdn.org/hls/${streamName}/master/${streamName}_auto.m3u8`,
  ];

  let variantUrl = '';
  for (const masterUrl of masterCandidates) {
    if (options.isAborted() || options.res.writableEnded) return;
    await validateExternalUrl(masterUrl, { requireHttps: true });
    const masterRes = await bridgeFetchBinary(masterUrl, reqHeaders, {
      timeoutSec: 10,
      maxBytes: 1024 * 1024,
    });
    if (!masterRes.ok || masterRes.buffer.length === 0) continue;

    const rawMasterText = masterRes.buffer.toString('utf8');
    const resolvedMasterUrl = masterRes.finalUrl || masterUrl;
    const keys = pickAllSupportedMouflonPkeys(rawMasterText, resolvedMasterUrl);
    const processedMaster = preprocessStripchatM3u8(rawMasterText, resolvedMasterUrl);
    const lines = processedMaster.split(/\r?\n/);
    const variants: Array<{ bw: number; url: string }> = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i].trim();
      if (!l.startsWith('#EXT-X-STREAM-INF:')) continue;
      const bwMatch = l.match(/BANDWIDTH=(\d+)/i);
      const bw = bwMatch ? Number.parseInt(bwMatch[1], 10) : 0;
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j].trim();
        if (!next || next.startsWith('#')) continue;
        variants.push({ bw, url: next });
        break;
      }
    }
    variants.sort((a, b) => b.bw - a.bw);
    if (variants.length === 0) continue;

    const preferredVariant = variants[0].url;
    const candidateKeys = keys.length > 0 ? keys.slice(0, 4) : [''];
    for (const candidateKey of candidateKeys) {
      if (options.isAborted() || options.res.writableEnded) return;
      try {
        const probeUrl = new URL(preferredVariant);
        if (candidateKey) {
          probeUrl.searchParams.set('psch', 'v2');
          probeUrl.searchParams.set('pkey', candidateKey);
        }
        await validateExternalUrl(probeUrl.toString(), { requireHttps: true });
        const probeRes = await bridgeFetchBinary(probeUrl.toString(), reqHeaders, {
          timeoutSec: 6,
          maxBytes: 256 * 1024,
        });
        if (!probeRes.ok || probeRes.buffer.length === 0) continue;
        const probeText = probeRes.buffer.toString('utf8');
        if (!probeText.includes('#EXTM3U') || probeText.includes('#EXT-X-MOUFLON-ADVERT')) {
          continue;
        }
        variantUrl = probeUrl.toString();
        break;
      } catch {
        // try next key
      }
    }

    if (variantUrl) break;
  }

  if (!variantUrl) {
    if (!options.res.headersSent) {
      options.res.status(404).send('Stripchat live stream unavailable');
    }
    return;
  }

  await validateExternalUrl(variantUrl, { requireHttps: true });

  const writeBuffer = (buf: Buffer): Promise<void> =>
    new Promise((resolve, reject) => {
      if (options.isAborted() || options.res.writableEnded) {
        resolve();
        return;
      }
      const ok = options.res.write(buf);
      if (ok) {
        resolve();
      } else {
        const onDrain = () => {
          options.res.off('close', onClose);
          resolve();
        };
        const onClose = () => {
          options.res.off('drain', onDrain);
          reject(new Error('Client disconnected'));
        };
        options.res.once('drain', onDrain);
        options.res.once('close', onClose);
      }
    });

  let headersSent = false;
  let initSent = false;
  const seenSegments = new Set<string>();
  const trackBaseTfdt = new Map<number, bigint>();
  let consecutiveFailures = 0;

  while (!options.isAborted() && !options.res.writableEnded) {
    const varRes = await bridgeFetchBinary(variantUrl, reqHeaders, {
      timeoutSec: 10,
      maxBytes: 2 * 1024 * 1024,
    });

    if (!varRes.ok || varRes.buffer.length === 0) {
      consecutiveFailures++;
      if (!headersSent || consecutiveFailures >= 5) {
        if (!headersSent && !options.res.headersSent) {
          options.res.status(varRes.status || 502).send('Live variant fetch failed');
        }
        break;
      }
      await new Promise((r) => setTimeout(r, 1200));
      continue;
    }

    consecutiveFailures = 0;
    const rawVarText = varRes.buffer.toString('utf8');
    const decodedVarText = preprocessStripchatM3u8(
      rawVarText,
      varRes.finalUrl || variantUrl,
    );
    const { initMapUrl, segments } = extractVariantSegmentsFromDecodedPlaylist(
      decodedVarText,
      varRes.finalUrl || variantUrl,
    );

    if (!initSent && initMapUrl) {
      await validateExternalUrl(initMapUrl, { requireHttps: true });
      const initRes = await bridgeFetchBinary(initMapUrl, reqHeaders, {
        timeoutSec: 10,
        maxBytes: 2 * 1024 * 1024,
      });
      if (!initRes.ok || initRes.buffer.length === 0) {
        if (!headersSent && !options.res.headersSent) {
          options.res.status(502).send('Live init segment failed');
        }
        break;
      }

      if (!headersSent) {
        options.res.setHeader('Content-Type', 'video/mp4');
        options.res.setHeader('Cache-Control', 'no-store, no-cache');
        options.res.setHeader('Accept-Ranges', 'none');
        options.res.setHeader('Access-Control-Allow-Origin', '*');
        options.res.status(200);
        headersSent = true;
      }
      await writeBuffer(initRes.buffer);
      initSent = true;
    }

    if (!initSent) {
      consecutiveFailures++;
      if (consecutiveFailures >= 5) break;
      await new Promise((r) => setTimeout(r, 1200));
      continue;
    }

    // On first batch, start near the live edge (last 2 segments) for quick startup
    const candidates = seenSegments.size === 0 ? segments.slice(-2) : segments;
    for (const segUrl of candidates) {
      if (options.isAborted() || options.res.writableEnded) break;
      if (seenSegments.has(segUrl)) continue;
      seenSegments.add(segUrl);
      if (seenSegments.size > 120) {
        const oldest = seenSegments.values().next().value;
        if (oldest !== undefined) seenSegments.delete(oldest);
      }

      try {
        await validateExternalUrl(segUrl, { requireHttps: true });
        const segRes = await bridgeFetchBinary(segUrl, reqHeaders, {
          timeoutSec: 12,
          maxBytes: 12 * 1024 * 1024,
        });
        if (segRes.ok && segRes.buffer.length > 0) {
          const rebased = rebaseFmp4SegmentForLiveStream(segRes.buffer, trackBaseTfdt);
          await writeBuffer(rebased);
        }
      } catch {
        // Ignore single segment drop on live stream
      }
    }

    if (decodedVarText.includes('#EXT-X-ENDLIST')) {
      break;
    }
    await new Promise((r) => setTimeout(r, 1400));
  }

  if (!options.res.writableEnded) {
    options.res.end();
  }
}
