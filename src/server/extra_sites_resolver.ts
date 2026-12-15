import * as cheerio from 'cheerio';
import type {
  AsmrTrackNode,
  AsmrWorkItem,
  BooruPostItem,
  ExtractedStream,
  ExtractedVideoDetail,
  LongNovelChapter,
  LongNovelDetail,
  LongNovelItem,
  MangaCardItem,
  MangaDetail,
  PaginationInfo,
  PixivIllustDetail,
  PixivIllustItem,
  PixivIllustPage,
  RedgifItem,
  VideoCardItem,
} from '../types.ts';
import { isSafeHttpUrl } from './security.ts';

function extractBalancedJson(source: string, startBraceIdx: number): string | null {
  if (startBraceIdx < 0 || startBraceIdx >= source.length) return null;
  const openChar = source[startBraceIdx];
  const closeChar = openChar === '[' ? ']' : '}';
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = startBraceIdx; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        return source.slice(startBraceIdx, i + 1);
      }
    }
  }
  return null;
}

function formatDurationSec(secRaw: unknown): string {
  const sec = Number(secRaw);
  if (!Number.isFinite(sec) || sec <= 0) return '';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

function safeAbsoluteUrl(raw: unknown, base: string): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('data:')) return '';
  try {
    const abs = new URL(trimmed, base).toString();
    return isSafeHttpUrl(abs) ? abs : '';
  } catch {
    return '';
  }
}

// =========================================================================
// 1. ASMR.one
// =========================================================================

export function parseAsmrWorksJson(
  rawJson: unknown,
  currentPage = 1,
): { works: AsmrWorkItem[]; pagination: PaginationInfo } {
  const obj = rawJson as {
    works?: Array<Record<string, unknown>>;
    pagination?: { currentPage?: number; pageSize?: number; totalCount?: number };
  };
  const list = Array.isArray(obj?.works) ? obj.works : [];
  const works: AsmrWorkItem[] = [];

  for (const w of list) {
    const id = Number(w.id);
    if (!Number.isFinite(id) || id <= 0) continue;
    const sourceId = typeof w.source_id === 'string' && w.source_id ? w.source_id : `RJ${id}`;
    const title = typeof w.title === 'string' ? w.title.trim() : sourceId;
    const circle = w.circle as { name?: string } | undefined;
    const circleName =
      (typeof w.name === 'string' && w.name.trim()) ||
      (typeof circle?.name === 'string' && circle.name.trim()) ||
      '';
    const vasRaw = Array.isArray(w.vas) ? (w.vas as Array<{ name?: string }>) : [];
    const vas = vasRaw.map((v) => String(v?.name || '').trim()).filter(Boolean);
    const tagsRaw = Array.isArray(w.tags) ? (w.tags as Array<{ name?: string; i18n?: { 'ja-jp'?: { name?: string } } }>) : [];
    const tags = tagsRaw
      .map((t) => String(t?.i18n?.['ja-jp']?.name || t?.name || '').trim())
      .filter(Boolean);
    const thumbRaw =
      (typeof w.mainCoverUrl === 'string' && w.mainCoverUrl) ||
      (typeof w.samCoverUrl === 'string' && w.samCoverUrl) ||
      (typeof w.thumbnailCoverUrl === 'string' && w.thumbnailCoverUrl) ||
      `https://api.asmr-200.com/api/cover/${id}.jpg?type=main`;
    const thumbnail = safeAbsoluteUrl(thumbRaw, 'https://api.asmr-200.com');

    works.push({
      id,
      sourceId,
      title,
      circleName,
      vas,
      tags: tags.slice(0, 12),
      thumbnail,
      releaseDate: typeof w.release === 'string' ? w.release : undefined,
      dlCount: typeof w.dl_count === 'number' ? w.dl_count : undefined,
      durationSec: typeof w.duration === 'number' ? w.duration : undefined,
      rateAvg: typeof w.rate_average_2dp === 'number' ? w.rate_average_2dp : undefined,
      hasSubtitle: Boolean(w.has_subtitle),
    });
  }

  const pageSize = Number(obj?.pagination?.pageSize) || 20;
  const totalCount = Number(obj?.pagination?.totalCount) || 0;
  const totalPages = totalCount > 0 ? Math.ceil(totalCount / pageSize) : undefined;
  const hasNext = totalPages ? currentPage < totalPages : works.length >= pageSize;

  return {
    works,
    pagination: {
      currentPage,
      hasPrev: currentPage > 1,
      hasNext,
      totalPages,
    },
  };
}

export function parseAsmrTracksJson(rawJson: unknown): AsmrTrackNode[] {
  if (!Array.isArray(rawJson)) return [];

  const mapNode = (raw: unknown): AsmrTrackNode | null => {
    if (!raw || typeof raw !== 'object') return null;
    const item = raw as Record<string, unknown>;
    const rawType = typeof item.type === 'string' ? item.type : 'other';
    const type: AsmrTrackNode['type'] =
      rawType === 'folder' ||
      rawType === 'audio' ||
      rawType === 'text' ||
      rawType === 'image'
        ? rawType
        : 'other';
    const title = typeof item.title === 'string' ? item.title : 'Track';
    const node: AsmrTrackNode = {
      type,
      title,
      hash: typeof item.hash === 'string' ? item.hash : undefined,
      durationSec: typeof item.duration === 'number' ? item.duration : undefined,
      sizeBytes: typeof item.size === 'number' ? item.size : undefined,
      mediaStreamUrl:
        typeof item.mediaStreamUrl === 'string' && isSafeHttpUrl(item.mediaStreamUrl)
          ? item.mediaStreamUrl
          : undefined,
      mediaDownloadUrl:
        typeof item.mediaDownloadUrl === 'string' && isSafeHttpUrl(item.mediaDownloadUrl)
          ? item.mediaDownloadUrl
          : undefined,
    };
    if (Array.isArray(item.children)) {
      node.children = item.children
        .map(mapNode)
        .filter((c): c is AsmrTrackNode => c !== null);
    }
    return node;
  };

  return rawJson.map(mapNode).filter((n): n is AsmrTrackNode => n !== null);
}

// =========================================================================
// 2. Eporner
// =========================================================================

export function parseEpornerListJson(
  rawJson: unknown,
  currentPage = 1,
): { videos: VideoCardItem[]; pagination: PaginationInfo } {
  const obj = rawJson as {
    videos?: Array<Record<string, unknown>>;
    total_pages?: number;
  };
  const list = Array.isArray(obj?.videos) ? obj.videos : [];
  const videos: VideoCardItem[] = [];

  for (const v of list) {
    const id = typeof v.id === 'string' ? v.id.trim() : '';
    const title = typeof v.title === 'string' ? v.title.trim() : '';
    const pageUrl = safeAbsoluteUrl(v.url, 'https://www.eporner.com');
    if (!id || !title || !pageUrl) continue;
    const thumbObj = v.default_thumb as { src?: string } | undefined;
    const thumbnail = safeAbsoluteUrl(thumbObj?.src || '', 'https://www.eporner.com');
    const duration =
      typeof v.length_min === 'string' && v.length_min
        ? v.length_min
        : formatDurationSec(v.length_sec);

    videos.push({
      slug: id,
      code: id.slice(0, 12).toUpperCase(),
      title,
      thumbnail,
      duration,
      url: pageUrl,
    });
  }

  const totalPages = Number(obj?.total_pages) || undefined;
  return {
    videos,
    pagination: {
      currentPage,
      hasPrev: currentPage > 1,
      hasNext: totalPages ? currentPage < totalPages : videos.length >= 20,
      totalPages,
    },
  };
}

export function extractEpornerVidHashFromHtml(html: string): {
  vid: string;
  hashParam: string;
  title: string;
  poster: string;
  fallbackMp4s: ExtractedStream[];
} {
  const $ = cheerio.load(html);
  const title =
    $('meta[property="og:title"]').attr('content')?.trim() ||
    $('h1').first().text().trim() ||
    'Eporner';
  const poster = safeAbsoluteUrl(
    $('meta[property="og:image"]').attr('content') || '',
    'https://www.eporner.com',
  );

  const vidMatch =
    html.match(/EP\.video\.player\.vid\s*=\s*['"]([a-zA-Z0-9_-]+)['"]/) ||
    html.match(/\bvid\s*=\s*['"]([a-zA-Z0-9_-]{6,24})['"]/);
  const hashMatch =
    html.match(/EP\.video\.player\.hash\s*=\s*['"]([0-9a-fA-F]{32})['"]/) ||
    html.match(/\bhash\s*=\s*['"]([0-9a-fA-F]{32})['"]/);

  let hashParam = '';
  if (hashMatch?.[1]) {
    const chunks = hashMatch[1].match(/.{1,8}/g) || [];
    hashParam = chunks.map((hex) => Number.parseInt(hex, 16).toString(36)).join('');
  }

  const fallbackMp4s: ExtractedStream[] = [];
  const seen = new Set<string>();
  const matches = html.match(/https?:\/\/[^"'\s<>\\]+\.(?:mp4|m3u8)[^"'\s<>\\]*/gi) || [];
  for (const rawUrl of matches) {
    const clean = safeAbsoluteUrl(rawUrl, 'https://www.eporner.com');
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    const isHls = clean.toLowerCase().includes('.m3u8');
    fallbackMp4s.push({
      label: isHls ? 'HLS' : 'MP4',
      quality: isHls ? 'auto' : '720p',
      url: clean,
      type: isHls ? 'hls' : 'mp4',
      sourceType: isHls ? 'master' : 'direct',
      referer: 'https://www.eporner.com/',
    });
  }

  return {
    vid: vidMatch?.[1] || '',
    hashParam,
    title,
    poster,
    fallbackMp4s,
  };
}

export function parseEpornerXhrJson(rawJson: unknown): {
  streams: ExtractedStream[];
  duration: string;
} {
  const obj = rawJson as {
    duration?: number;
    sources?: {
      hls?: Record<string, { src?: string; labelShort?: string }>;
      mp4?: Record<string, { src?: string; labelShort?: string }>;
    };
  };
  const streams: ExtractedStream[] = [];
  const seen = new Set<string>();

  const hlsMap = obj?.sources?.hls || {};
  for (const [label, entry] of Object.entries(hlsMap)) {
    const u = safeAbsoluteUrl(entry?.src, 'https://www.eporner.com');
    if (!u || seen.has(u)) continue;
    seen.add(u);
    streams.push({
      label: `${entry?.labelShort || label} (HLS)`,
      quality: entry?.labelShort || label,
      url: u,
      type: 'hls',
      sourceType: 'master',
      referer: 'https://www.eporner.com/',
    });
  }

  const mp4Map = obj?.sources?.mp4 || {};
  const mp4Entries: Array<{ qNum: number; stream: ExtractedStream }> = [];
  for (const [label, entry] of Object.entries(mp4Map)) {
    const u = safeAbsoluteUrl(entry?.src, 'https://www.eporner.com');
    if (!u || seen.has(u)) continue;
    seen.add(u);
    const short = entry?.labelShort || label;
    const qNum = Number.parseInt(short.replace(/\D/g, ''), 10) || 0;
    mp4Entries.push({
      qNum,
      stream: {
        label: `${short} (MP4)`,
        quality: short,
        url: u,
        type: 'mp4',
        sourceType: 'direct',
        referer: 'https://www.eporner.com/',
      },
    });
  }
  mp4Entries.sort((a, b) => b.qNum - a.qNum);
  for (const item of mp4Entries) {
    streams.push(item.stream);
  }

  return {
    streams,
    duration: formatDurationSec(obj?.duration),
  };
}

// =========================================================================
// 3. xHamster
// =========================================================================

export function parseXhamsterListFromHtml(
  html: string,
  currentPage = 1,
): { videos: VideoCardItem[]; pagination: PaginationInfo } {
  const videos: VideoCardItem[] = [];
  const seen = new Set<string>();

  const marker = 'window.initials=';
  const idx = html.indexOf(marker);
  if (idx >= 0) {
    const braceStart = html.indexOf('{', idx);
    const jsonStr = extractBalancedJson(html, braceStart);
    if (jsonStr) {
      try {
        const initials = JSON.parse(jsonStr) as Record<string, unknown>;
        const thumbLists: unknown[] = [];
        const walk = (node: unknown, depth = 0) => {
          if (!node || typeof node !== 'object' || depth > 5) return;
          if (Array.isArray(node)) {
            if (
              node.length > 0 &&
              typeof node[0] === 'object' &&
              node[0] !== null &&
              'pageURL' in node[0] &&
              'title' in node[0]
            ) {
              thumbLists.push(...node);
              return;
            }
            for (const el of node) walk(el, depth + 1);
            return;
          }
          for (const val of Object.values(node as Record<string, unknown>)) {
            walk(val, depth + 1);
          }
        };
        walk(initials);

        for (const raw of thumbLists) {
          const item = raw as Record<string, unknown>;
          const pageUrl = safeAbsoluteUrl(item.pageURL, 'https://jp.xhamster.com');
          const title = typeof item.title === 'string' ? item.title.trim() : '';
          if (!pageUrl || !title || seen.has(pageUrl)) continue;
          seen.add(pageUrl);
          const thumb = safeAbsoluteUrl(
            (typeof item.thumbURL === 'string' && item.thumbURL) ||
              (typeof item.imageURL === 'string' && item.imageURL) ||
              '',
            'https://jp.xhamster.com',
          );
          const id = String(item.id ?? pageUrl.split('/').pop() ?? '').slice(0, 14);
          videos.push({
            slug: pageUrl,
            code: id.toUpperCase() || 'XHAM',
            title,
            thumbnail: thumb,
            duration: formatDurationSec(item.duration),
            url: pageUrl,
          });
        }
      } catch {
        // fallback to cheerio below
      }
    }
  }

  if (videos.length === 0) {
    const $ = cheerio.load(html);
    $('a.video-thumb__image-container, a[href*="/videos/"]').each((_i, el) => {
      const a = $(el);
      const href = safeAbsoluteUrl(a.attr('href'), 'https://jp.xhamster.com');
      if (!href || !href.includes('/videos/') || seen.has(href)) return;
      const img = a.find('img').first();
      const title =
        a.attr('title')?.trim() ||
        img.attr('alt')?.trim() ||
        a.closest('[class*="video-thumb"]').find('[class*="title"]').first().text().trim();
      if (!title) return;
      seen.add(href);
      const thumb = safeAbsoluteUrl(
        img.attr('data-src') || img.attr('src') || '',
        'https://jp.xhamster.com',
      );
      videos.push({
        slug: href,
        code: (href.split('-').pop() || 'XH').slice(0, 12).toUpperCase(),
        title,
        thumbnail: thumb,
        duration: '',
        url: href,
      });
    });
  }

  return {
    videos,
    pagination: {
      currentPage,
      hasPrev: currentPage > 1,
      hasNext: videos.length >= 16,
    },
  };
}

export function parseXhamsterDetailFromHtml(
  html: string,
  pageUrl: string,
): ExtractedVideoDetail {
  const $ = cheerio.load(html);
  const title =
    $('meta[property="og:title"]').attr('content')?.trim() ||
    $('h1').first().text().trim() ||
    'xHamster';
  const poster = safeAbsoluteUrl(
    $('meta[property="og:image"]').attr('content') || '',
    'https://jp.xhamster.com',
  );
  const streams: ExtractedStream[] = [];
  const seen = new Set<string>();
  let duration = '';
  const tags: string[] = [];

  const marker = 'window.initials=';
  const idx = html.indexOf(marker);
  if (idx >= 0) {
    const braceStart = html.indexOf('{', idx);
    const jsonStr = extractBalancedJson(html, braceStart);
    if (jsonStr) {
      try {
        const initials = JSON.parse(jsonStr) as {
          videoModel?: {
            title?: string;
            duration?: number;
            thumbURL?: string;
            tags?: Array<{ name?: string }>;
          };
          xplayerSettings?: {
            sources?: {
              hls?: Record<string, { url?: string }>;
              standard?: {
                mp4?: Array<{ url?: string; quality?: string; label?: string }>;
              };
            };
          };
        };
        if (initials.videoModel?.duration) {
          duration = formatDurationSec(initials.videoModel.duration);
        }
        if (Array.isArray(initials.videoModel?.tags)) {
          for (const t of initials.videoModel.tags) {
            if (t?.name) tags.push(t.name);
          }
        }
        const hlsObj = initials.xplayerSettings?.sources?.hls || {};
        for (const [k, v] of Object.entries(hlsObj)) {
          const u = safeAbsoluteUrl(v?.url, 'https://jp.xhamster.com');
          if (u && !seen.has(u)) {
            seen.add(u);
            streams.push({
              label: `HLS (${k})`,
              quality: 'auto',
              url: u,
              type: 'hls',
              sourceType: 'master',
              referer: 'https://jp.xhamster.com/',
            });
          }
        }
        const mp4Arr = initials.xplayerSettings?.sources?.standard?.mp4 || [];
        for (const m of mp4Arr) {
          const u = safeAbsoluteUrl(m?.url, 'https://jp.xhamster.com');
          if (u && !seen.has(u)) {
            seen.add(u);
            const q = m.quality || m.label || 'MP4';
            streams.push({
              label: `${q} (MP4)`,
              quality: q,
              url: u,
              type: 'mp4',
              sourceType: 'direct',
              referer: 'https://jp.xhamster.com/',
            });
          }
        }
      } catch {
        // fallback regex below
      }
    }
  }

  if (streams.length === 0) {
    const rawMatches =
      html.match(/https?:\/\/[^"'\s<>\\]+\.(?:m3u8|mp4)(?:\?[^"'\s<>\\]*)?/gi) || [];
    for (const raw of rawMatches) {
      const u = safeAbsoluteUrl(raw.replace(/\\\//g, '/'), 'https://jp.xhamster.com');
      if (!u || seen.has(u) || u.includes('thumb-')) continue;
      seen.add(u);
      const isHls = u.toLowerCase().includes('.m3u8');
      streams.push({
        label: isHls ? 'HLS' : 'MP4',
        quality: isHls ? 'auto' : '480p',
        url: u,
        type: isHls ? 'hls' : 'mp4',
        sourceType: isHls ? 'master' : 'direct',
        referer: 'https://jp.xhamster.com/',
      });
    }
  }

  return {
    slug: pageUrl,
    code: 'XHAMSTER',
    title,
    poster,
    duration,
    releaseDate: '',
    actresses: [],
    genres: tags.slice(0, 12).map((t) => ({ slug: t, name: t, url: '' })),
    maker: 'xHamster',
    description: '',
    sourceUrl: pageUrl,
    streams,
  };
}

// =========================================================================
// 4. Rule34Video (2D / 3D Hentai Animation)
// =========================================================================

export function parseRule34VideoListFromHtml(
  html: string,
  currentPage = 1,
): { videos: VideoCardItem[]; pagination: PaginationInfo } {
  const $ = cheerio.load(html);
  const videos: VideoCardItem[] = [];
  const seen = new Set<string>();

  $('.item.thumb, .list-videos .item').each((_i, el) => {
    const card = $(el);
    const link = card.find('a[href*="/video/"]').first();
    const href = safeAbsoluteUrl(link.attr('href'), 'https://rule34video.com');
    if (!href || seen.has(href)) return;
    seen.add(href);

    const img = card.find('img').first();
    const title =
      link.attr('title')?.trim() ||
      card.find('.title').first().text().trim() ||
      img.attr('alt')?.trim() ||
      'Rule34Video';
    const thumb = safeAbsoluteUrl(
      img.attr('data-original') || img.attr('data-src') || img.attr('src') || '',
      'https://rule34video.com',
    );
    const duration = card.find('.time, .duration').first().text().trim();
    const idMatch = href.match(/\/video\/(\d+)\//);
    const id = idMatch?.[1] || String(videos.length + 1);

    videos.push({
      slug: href,
      code: `R34-${id}`,
      title,
      thumbnail: thumb,
      duration,
      url: href,
      badge: '2D/3D',
    });
  });

  const hasNext =
    $('.pagination a.next, .next a, a[data-action="ajax"]').length > 0 ||
    videos.length >= 20;

  return {
    videos,
    pagination: {
      currentPage,
      hasPrev: currentPage > 1,
      hasNext,
    },
  };
}

export function parseRule34VideoDetailFromHtml(
  html: string,
  pageUrl: string,
): ExtractedVideoDetail {
  const $ = cheerio.load(html);
  const title =
    $('h1').first().text().trim() ||
    $('meta[property="og:title"]').attr('content')?.trim() ||
    'Rule34Video';
  const poster = safeAbsoluteUrl(
    $('meta[property="og:image"]').attr('content') || '',
    'https://rule34video.com',
  );
  const streams: ExtractedStream[] = [];
  const seen = new Set<string>();

  const mp4Candidates =
    html.match(/https?:\/\/rule34video\.com\/get_file\/[^"'\s<>\\]+/gi) ||
    html.match(/https?:\/\/[^"'\s<>\\]+\.mp4[^"'\s<>\\]*/gi) ||
    [];

  const scored: Array<{ qNum: number; stream: ExtractedStream }> = [];
  for (const raw of mp4Candidates) {
    const clean = safeAbsoluteUrl(raw, 'https://rule34video.com');
    if (!clean || clean.includes('_preview.mp4') || seen.has(clean)) continue;
    seen.add(clean);
    const qMatch = clean.match(/_(\d{3,4})p?\.mp4/i);
    const qNum = qMatch ? Number.parseInt(qMatch[1], 10) : 480;
    const qLabel = `${qNum}p`;
    scored.push({
      qNum,
      stream: {
        label: `${qLabel} (MP4)`,
        quality: qLabel,
        url: clean,
        type: 'mp4',
        sourceType: 'direct',
        referer: 'https://rule34video.com/',
      },
    });
  }
  scored.sort((a, b) => b.qNum - a.qNum);
  for (const s of scored) streams.push(s.stream);

  const tags: string[] = [];
  $('.tag_item a, a[href*="/tags/"]').each((_i, el) => {
    const t = $(el).text().trim();
    if (t && !tags.includes(t)) tags.push(t);
  });

  return {
    slug: pageUrl,
    code: 'R34VIDEO',
    title,
    poster,
    duration: '',
    releaseDate: '',
    actresses: [],
    genres: tags.slice(0, 12).map((t) => ({ slug: t, name: t, url: '' })),
    maker: 'Rule34Video',
    description: '',
    sourceUrl: pageUrl,
    streams,
  };
}

// =========================================================================
// 5. Twidouga
// =========================================================================

export function parseTwidougaListFromHtml(
  html: string,
  currentPage = 1,
): { videos: VideoCardItem[]; pagination: PaginationInfo } {
  const $ = cheerio.load(html);
  const videos: VideoCardItem[] = [];
  const seen = new Set<string>();

  $('.rank-item[data-video]').each((idx, el) => {
    const item = $(el);
    const videoUrl = safeAbsoluteUrl(item.attr('data-video'), 'https://www.twidouga.net');
    if (!videoUrl || seen.has(videoUrl)) return;
    seen.add(videoUrl);
    const thumb = safeAbsoluteUrl(
      item.attr('data-image') || item.find('img').first().attr('src') || '',
      'https://www.twidouga.net',
    );
    const rankNo = item.attr('data-id') || String(idx + 1);
    const tweetUrl = item.attr('data-url') || '';
    const slugPayload = encodeURIComponent(
      JSON.stringify({ videoUrl, thumb, title: `Twidouga #${rankNo}`, tweetUrl }),
    );
    videos.push({
      slug: slugPayload,
      code: `#${rankNo}`,
      title: `Twitter保存ランキング #${rankNo}`,
      thumbnail: thumb,
      duration: '',
      url: videoUrl,
      badge: 'MP4',
    });
  });

  if (videos.length === 0) {
    $('a[href*="video.twimg.com"]').each((idx, el) => {
      const a = $(el);
      const videoUrl = safeAbsoluteUrl(a.attr('href'), 'https://www.twidouga.net');
      if (!videoUrl || seen.has(videoUrl)) return;
      seen.add(videoUrl);
      const img = a.find('img').first();
      const thumb = safeAbsoluteUrl(img.attr('src') || '', 'https://www.twidouga.net');
      const slugPayload = encodeURIComponent(
        JSON.stringify({ videoUrl, thumb, title: `Twidouga #${idx + 1}`, tweetUrl: '' }),
      );
      videos.push({
        slug: slugPayload,
        code: `#${idx + 1}`,
        title: `Twitter保存ランキング #${idx + 1}`,
        thumbnail: thumb,
        duration: '',
        url: videoUrl,
        badge: 'MP4',
      });
    });
  }

  return {
    videos,
    pagination: {
      currentPage,
      hasPrev: false,
      hasNext: false,
    },
  };
}

// =========================================================================
// 6. RedGIFs
// =========================================================================

export function parseRedgifsListJson(
  rawJson: unknown,
  currentPage = 1,
): { items: RedgifItem[]; pagination: PaginationInfo } {
  const obj = rawJson as {
    gifs?: Array<Record<string, unknown>>;
    pages?: number;
  };
  const list = Array.isArray(obj?.gifs) ? obj.gifs : [];
  const items: RedgifItem[] = [];

  for (const g of list) {
    const id = typeof g.id === 'string' ? g.id : '';
    const urls = g.urls as Record<string, unknown> | undefined;
    const hdUrl = safeAbsoluteUrl(urls?.hd, 'https://media.redgifs.com');
    const sdUrl = safeAbsoluteUrl(urls?.sd, 'https://media.redgifs.com');
    const playable = hdUrl || sdUrl;
    if (!id || !playable) continue;

    const thumbnail = safeAbsoluteUrl(
      urls?.poster || urls?.thumbnail || '',
      'https://media.redgifs.com',
    );
    const tags = Array.isArray(g.tags)
      ? g.tags.map((t) => String(t).trim()).filter(Boolean)
      : [];
    const desc = typeof g.description === 'string' ? g.description.trim() : '';
    const title = desc || (tags.length > 0 ? tags.slice(0, 4).join(' / ') : id);

    items.push({
      id,
      title,
      thumbnail,
      hdUrl: hdUrl || sdUrl,
      sdUrl: sdUrl || hdUrl,
      durationSec: Number(g.duration) || 0,
      hasAudio: Boolean(g.hasAudio),
      tags: tags.slice(0, 12),
      userName: typeof g.userName === 'string' ? g.userName : '',
      likes: typeof g.likes === 'number' ? g.likes : undefined,
    });
  }

  const totalPages = Number(obj?.pages) || undefined;
  return {
    items,
    pagination: {
      currentPage,
      hasPrev: currentPage > 1,
      hasNext: totalPages ? currentPage < totalPages : items.length >= 12,
      totalPages,
    },
  };
}

// =========================================================================
// 7. Booru (Xbooru & Yande.re)
// =========================================================================

export function parseXbooruListJson(
  rawJson: unknown,
  currentPage = 1,
): { posts: BooruPostItem[]; pagination: PaginationInfo } {
  const arr = Array.isArray(rawJson) ? rawJson : [];
  const posts: BooruPostItem[] = [];

  for (const raw of arr) {
    if (!raw || typeof raw !== 'object') continue;
    const p = raw as Record<string, unknown>;
    const id = String(p.id ?? '');
    const fileUrl = safeAbsoluteUrl(p.file_url, 'https://img.xbooru.com');
    const sampleUrl = safeAbsoluteUrl(p.sample_url, 'https://img.xbooru.com');
    const previewUrl = safeAbsoluteUrl(p.preview_url, 'https://xbooru.com');
    const targetImg = fileUrl || sampleUrl;
    if (!id || !targetImg) continue;
    const isVideo = /\.(mp4|webm)$/i.test(targetImg);
    if (isVideo) continue; // Keep image/GIF compatible with Base64 image pipeline

    const rawTags = typeof p.tags === 'string' ? p.tags.split(/\s+/).filter(Boolean) : [];
    const ratingRaw = String(p.rating || 'explicit').toLowerCase();
    const rating: BooruPostItem['rating'] =
      ratingRaw === 'safe' || ratingRaw === 'general'
        ? 'safe'
        : ratingRaw === 'questionable'
          ? 'questionable'
          : 'explicit';

    posts.push({
      id,
      source: 'xbooru',
      title: rawTags.slice(0, 5).join(' ') || `Xbooru #${id}`,
      thumbnail: previewUrl || sampleUrl || targetImg,
      imageUrl: /\.(gif)$/i.test(fileUrl) ? fileUrl : sampleUrl || fileUrl,
      rating,
      width: Number(p.width) || 0,
      height: Number(p.height) || 0,
      score: Number(p.score) || 0,
      tags: rawTags.slice(0, 20),
      isAnimated: /\.gif$/i.test(targetImg),
    });
  }

  return {
    posts,
    pagination: {
      currentPage,
      hasPrev: currentPage > 1,
      hasNext: arr.length >= 24,
    },
  };
}

export function parseYandereListJson(
  rawJson: unknown,
  currentPage = 1,
): { posts: BooruPostItem[]; pagination: PaginationInfo } {
  const arr = Array.isArray(rawJson) ? rawJson : [];
  const posts: BooruPostItem[] = [];

  for (const raw of arr) {
    if (!raw || typeof raw !== 'object') continue;
    const p = raw as Record<string, unknown>;
    const id = String(p.id ?? '');
    const sampleUrl = safeAbsoluteUrl(p.sample_url, 'https://files.yande.re');
    const fileUrl = safeAbsoluteUrl(p.file_url, 'https://files.yande.re');
    const previewUrl = safeAbsoluteUrl(p.preview_url, 'https://assets.yande.re');
    const targetImg = sampleUrl || fileUrl;
    if (!id || !targetImg) continue;

    const rawTags = typeof p.tags === 'string' ? p.tags.split(/\s+/).filter(Boolean) : [];
    const ratingChar = String(p.rating || 'e').toLowerCase();
    const rating: BooruPostItem['rating'] =
      ratingChar === 's' ? 'safe' : ratingChar === 'q' ? 'questionable' : 'explicit';

    posts.push({
      id,
      source: 'yandere',
      title: rawTags.slice(0, 5).join(' ') || `Yande.re #${id}`,
      thumbnail: previewUrl || targetImg,
      imageUrl: targetImg,
      rating,
      width: Number(p.width) || 0,
      height: Number(p.height) || 0,
      score: Number(p.score) || 0,
      tags: rawTags.slice(0, 20),
      isAnimated: /\.gif$/i.test(targetImg),
    });
  }

  return {
    posts,
    pagination: {
      currentPage,
      hasPrev: currentPage > 1,
      hasNext: arr.length >= 24,
    },
  };
}

// =========================================================================
// 8. nhentai (API v2)
// =========================================================================

export function parseNhentaiListJson(
  rawJson: unknown,
  currentPage = 1,
): { items: MangaCardItem[]; pagination: PaginationInfo } {
  const obj = rawJson as {
    result?: Array<Record<string, unknown>>;
    num_pages?: number;
  };
  const list = Array.isArray(obj?.result) ? obj.result : [];
  const items: MangaCardItem[] = [];

  for (const g of list) {
    const id = String(g.id ?? '');
    if (!id) continue;
    const title =
      (typeof g.japanese_title === 'string' && g.japanese_title.trim()) ||
      (typeof g.english_title === 'string' && g.english_title.trim()) ||
      `Gallery #${id}`;
    const thumbPath = typeof g.thumbnail === 'string' ? g.thumbnail.replace(/^\/+/, '') : '';
    const thumbnail = thumbPath ? `https://t.nhentai.net/${thumbPath}` : '';
    const numPages = Number(g.num_pages) || 0;

    items.push({
      id,
      title,
      thumbnail,
      url: `https://nhentai.net/g/${id}/`,
      countText: numPages > 0 ? `${numPages}P` : undefined,
      likes: typeof g.num_favorites === 'number' ? String(g.num_favorites) : undefined,
    });
  }

  const totalPages = Number(obj?.num_pages) || undefined;
  return {
    items,
    pagination: {
      currentPage,
      hasPrev: currentPage > 1,
      hasNext: totalPages ? currentPage < totalPages : items.length >= 20,
      totalPages,
    },
  };
}

export function parseNhentaiDetailJson(rawJson: unknown): MangaDetail {
  const g = rawJson as {
    id?: number | string;
    title?: { japanese?: string; english?: string; pretty?: string };
    tags?: Array<{ name?: string; type?: string }>;
    pages?: Array<{ path?: string }>;
  };
  const id = String(g?.id ?? '');
  const title =
    g?.title?.japanese?.trim() ||
    g?.title?.english?.trim() ||
    g?.title?.pretty?.trim() ||
    `nhentai #${id}`;
  const tags = Array.isArray(g?.tags)
    ? g.tags.map((t) => String(t?.name || '').trim()).filter(Boolean)
    : [];
  const artistTag = Array.isArray(g?.tags)
    ? g.tags.find((t) => t?.type === 'artist')?.name
    : undefined;
  const pageUrls = Array.isArray(g?.pages)
    ? g.pages
        .map((p) => {
          const cleanPath = typeof p?.path === 'string' ? p.path.replace(/^\/+/, '') : '';
          return cleanPath ? `https://i.nhentai.net/${cleanPath}` : '';
        })
        .filter((u) => Boolean(u) && isSafeHttpUrl(u))
    : [];

  return {
    title,
    url: `https://nhentai.net/g/${id}/`,
    artist: artistTag,
    tags,
    pageUrls,
    initialImages: [],
    referer: 'https://nhentai.net/',
  };
}

// =========================================================================
// 9. E-Hentai
// =========================================================================

export function parseEhentaiListFromHtml(
  html: string,
  currentPage = 1,
): { items: MangaCardItem[]; pagination: PaginationInfo } {
  const $ = cheerio.load(html);
  const items: MangaCardItem[] = [];
  const seen = new Set<string>();

  $('table.itg tr, .gl1t').each((_i, el) => {
    const row = $(el);
    const link = row.find('a[href*="/g/"]').first();
    const href = safeAbsoluteUrl(link.attr('href'), 'https://e-hentai.org');
    if (!href || seen.has(href)) return;
    seen.add(href);

    const title =
      row.find('.glink').first().text().trim() ||
      link.text().trim() ||
      'E-Hentai Gallery';
    const img = row.find('.glthumb img, img').first();
    const thumb = safeAbsoluteUrl(
      img.attr('data-src') || img.attr('src') || '',
      'https://e-hentai.org',
    );
    const cat = row.find('.cn, .cs').first().text().trim();
    const m = href.match(/\/g\/(\d+)\//);
    const id = m?.[1] || String(items.length + 1);

    items.push({
      id,
      title,
      thumbnail: thumb,
      url: href,
      label: cat || undefined,
    });
  });

  const hasNext =
    $('#unext[href], .ptt td:last-child a[href]').length > 0 || items.length >= 20;

  return {
    items,
    pagination: {
      currentPage,
      hasPrev: currentPage > 1,
      hasNext,
    },
  };
}

export function parseEhentaiGalleryFromHtml(
  html: string,
  galleryUrl: string,
): {
  title: string;
  artist?: string;
  tags: string[];
  readerPageUrls: string[];
  extraGalleryPageUrls: string[];
} {
  const $ = cheerio.load(html);
  const title =
    $('#gj').text().trim() ||
    $('#gn').text().trim() ||
    $('title').text().trim() ||
    'E-Hentai';
  const tags: string[] = [];
  let artist: string | undefined;

  $('#taglist tr').each((_i, tr) => {
    const label = $(tr).find('td.tc').text().trim().toLowerCase();
    $(tr)
      .find('a')
      .each((_j, a) => {
        const val = $(a).text().trim();
        if (!val) return;
        if (label.startsWith('artist') && !artist) artist = val;
        if (!tags.includes(val)) tags.push(val);
      });
  });

  const readerPageUrls: string[] = [];
  const seen = new Set<string>();
  $('#gdt a[href*="/s/"]').each((_i, a) => {
    const href = safeAbsoluteUrl($(a).attr('href'), galleryUrl);
    if (href && !seen.has(href)) {
      seen.add(href);
      readerPageUrls.push(href);
    }
  });

  const extraGalleryPageUrls: string[] = [];
  const seenPages = new Set<string>();
  let maxPageIndex = 0;
  $('.ptt a[href*="?p="]').each((_i, a) => {
    const href = safeAbsoluteUrl($(a).attr('href'), galleryUrl);
    if (!href) return;
    const m = href.match(/[?&]p=(\d+)/);
    if (m) {
      const pIdx = Number.parseInt(m[1], 10);
      if (pIdx > maxPageIndex) maxPageIndex = pIdx;
    }
  });
  const baseGallery = galleryUrl.split('?')[0];
  for (let p = 1; p <= Math.min(maxPageIndex, 8); p++) {
    const pageHref = `${baseGallery}?p=${p}`;
    if (!seenPages.has(pageHref)) {
      seenPages.add(pageHref);
      extraGalleryPageUrls.push(pageHref);
    }
  }

  return { title, artist, tags, readerPageUrls, extraGalleryPageUrls };
}

export function parseEhentaiPageImageFromHtml(html: string, pageUrl: string): string {
  const $ = cheerio.load(html);
  return safeAbsoluteUrl($('#img').attr('src') || '', pageUrl);
}

// =========================================================================
// 10. 長編R18小説 (Pixiv小説 & カクヨム)
// =========================================================================

export function parsePixivNovelSearchJson(
  rawJson: unknown,
  currentPage = 1,
): { items: LongNovelItem[]; pagination: PaginationInfo } {
  const obj = rawJson as {
    body?: { novel?: { data?: Array<Record<string, unknown>>; total?: number } };
  };
  const list = Array.isArray(obj?.body?.novel?.data) ? obj.body!.novel!.data! : [];
  const items: LongNovelItem[] = [];

  for (const n of list) {
    const id = String(n.id ?? '');
    const title = typeof n.title === 'string' ? n.title.trim() : '';
    if (!id || !title) continue;
    const tags = Array.isArray(n.tags)
      ? n.tags.map((t) => String(t).trim()).filter(Boolean)
      : [];
    const seriesId = n.seriesId ? String(n.seriesId) : undefined;
    const seriesTitle = typeof n.seriesTitle === 'string' ? n.seriesTitle : undefined;
    const desc =
      typeof n.description === 'string'
        ? n.description.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
        : '';

    items.push({
      id,
      source: 'pixiv',
      title,
      author: typeof n.userName === 'string' ? n.userName : '匿名作者',
      synopsis: desc.slice(0, 180),
      tags: tags.slice(0, 10),
      seriesId,
      seriesTitle,
      episodeCount: seriesId ? 2 : 1,
      charCount: typeof n.textCount === 'number' ? n.textCount : undefined,
      url: `https://www.pixiv.net/novel/show.php?id=${id}`,
      thumbnail: safeAbsoluteUrl(n.url, 'https://www.pixiv.net'),
      updatedAt: typeof n.updateDate === 'string' ? n.updateDate.slice(0, 10) : undefined,
    });
  }

  const total = Number(obj?.body?.novel?.total) || 0;
  return {
    items,
    pagination: {
      currentPage,
      hasPrev: currentPage > 1,
      hasNext: total > 0 ? currentPage * 30 < total : items.length >= 20,
    },
  };
}

export function parsePixivNovelDetailJson(
  rawNovelJson: unknown,
  rawSeriesJson?: unknown,
): LongNovelDetail {
  const body = (rawNovelJson as { body?: Record<string, unknown> })?.body || {};
  const id = String(body.id ?? '');
  const title = typeof body.title === 'string' ? body.title : `Pixiv小説 #${id}`;
  const author = typeof body.userName === 'string' ? body.userName : '匿名作者';
  const rawContent = typeof body.content === 'string' ? body.content : '';
  const seriesNavData = body.seriesNavData as { seriesId?: number | string; title?: string } | undefined;
  const seriesId = seriesNavData?.seriesId ? String(seriesNavData.seriesId) : undefined;
  const seriesTitle = seriesNavData?.title || undefined;

  const tagsWrap = body.tags as { tags?: Array<{ tag?: string }> } | undefined;
  const tags = Array.isArray(tagsWrap?.tags)
    ? tagsWrap!.tags!.map((t) => String(t?.tag || '').trim()).filter(Boolean)
    : [];

  const cleanText = rawContent
    .replace(/\[newpage\]/gi, '\n\n───\n\n')
    .replace(/\[chapter:([^\]]+)\]/gi, '\n$1\n')
    .replace(/\[\[rb:([^>|]+)>([^\]]+)\]\]/gi, '$1（$2）')
    .replace(/\[jump:\d+\]/gi, '');
  const paragraphs = cleanText
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''));

  const chapters: LongNovelChapter[] = [];
  const seriesContents = (
    rawSeriesJson as { body?: { page?: { seriesContents?: Array<Record<string, unknown>> } } }
  )?.body?.page?.seriesContents;

  let currentOrder = 1;
  if (Array.isArray(seriesContents)) {
    seriesContents.forEach((ep, idx) => {
      const epId = String(ep.id ?? '');
      if (!epId) return;
      const order = idx + 1;
      if (epId === id) currentOrder = order;
      chapters.push({
        id: epId,
        title: typeof ep.title === 'string' ? ep.title : `第${order}話`,
        order,
        url: `https://www.pixiv.net/novel/show.php?id=${epId}`,
      });
    });
  }

  return {
    id,
    source: 'pixiv',
    title,
    author,
    seriesId,
    seriesTitle,
    tags,
    url: `https://www.pixiv.net/novel/show.php?id=${id}`,
    chapterTitle: title,
    chapterOrder: currentOrder,
    chapters,
    paragraphs,
  };
}

export function parseKakuyomuSearchFromHtml(
  html: string,
  currentPage = 1,
): { items: LongNovelItem[]; pagination: PaginationInfo } {
  const $ = cheerio.load(html);
  const items: LongNovelItem[] = [];
  const seen = new Set<string>();

  const nextDataText = $('#__NEXT_DATA__').html();
  if (nextDataText) {
    try {
      const nextData = JSON.parse(nextDataText) as {
        props?: { pageProps?: { __APOLLO_STATE__?: Record<string, Record<string, unknown>> } };
      };
      const apollo = nextData?.props?.pageProps?.__APOLLO_STATE__ || {};
      for (const [key, val] of Object.entries(apollo)) {
        if (!key.startsWith('Work:') || !val || typeof val !== 'object') continue;
        const id = String(val.id ?? key.slice(5));
        const title = typeof val.title === 'string' ? val.title.trim() : '';
        if (!id || !title || seen.has(id)) continue;
        seen.add(id);

        const authorRef = (val.author as { __ref?: string } | undefined)?.__ref;
        const authorObj = authorRef ? apollo[authorRef] : undefined;
        const author =
          (typeof authorObj?.activityName === 'string' && authorObj.activityName) ||
          (typeof authorObj?.name === 'string' && authorObj.name) ||
          '作者';
        const tags = Array.isArray(val.tagLabels)
          ? val.tagLabels.map((t) => String(t)).filter(Boolean)
          : [];
        const epCount = Number(val.publicEpisodeCount) || 1;
        const charCount = Number(val.totalCharacterCount) || undefined;
        const catchphrase = typeof val.catchphrase === 'string' ? val.catchphrase : '';
        const intro = typeof val.introduction === 'string' ? val.introduction : '';

        items.push({
          id,
          source: 'kakuyomu',
          title,
          author,
          synopsis: (catchphrase || intro).replace(/\s+/g, ' ').trim().slice(0, 180),
          tags: tags.slice(0, 10),
          episodeCount: epCount,
          charCount,
          url: `https://kakuyomu.jp/works/${id}`,
          updatedAt:
            typeof val.lastEpisodePublishedAt === 'string'
              ? val.lastEpisodePublishedAt.slice(0, 10)
              : undefined,
        });
      }
    } catch {
      // fallback below
    }
  }

  if (items.length === 0) {
    $('a[href^="/works/"]').each((_i, el) => {
      const a = $(el);
      const href = a.attr('href') || '';
      const m = href.match(/^\/works\/(\d+)$/);
      if (!m) return;
      const id = m[1];
      const title = a.text().trim();
      if (!title || seen.has(id)) return;
      seen.add(id);
      items.push({
        id,
        source: 'kakuyomu',
        title,
        author: 'カクヨム作者',
        synopsis: '',
        tags: [],
        episodeCount: 1,
        url: `https://kakuyomu.jp/works/${id}`,
      });
    });
  }

  return {
    items,
    pagination: {
      currentPage,
      hasPrev: currentPage > 1,
      hasNext: items.length >= 15,
    },
  };
}

export function parseKakuyomuWorkDetailFromHtml(
  html: string,
  workId: string,
): {
  title: string;
  author: string;
  tags: string[];
  chapters: LongNovelChapter[];
} {
  const $ = cheerio.load(html);
  let title = $('h1').first().text().trim() || `カクヨム作品 ${workId}`;
  let author = '作者';
  const tags: string[] = [];
  const chapters: LongNovelChapter[] = [];
  const seenEp = new Set<string>();

  const nextDataText = $('#__NEXT_DATA__').html();
  if (nextDataText) {
    try {
      const nextData = JSON.parse(nextDataText) as {
        props?: { pageProps?: { __APOLLO_STATE__?: Record<string, Record<string, unknown>> } };
      };
      const apollo = nextData?.props?.pageProps?.__APOLLO_STATE__ || {};
      const workObj = apollo[`Work:${workId}`];
      if (workObj) {
        if (typeof workObj.title === 'string') title = workObj.title;
        const aRef = (workObj.author as { __ref?: string } | undefined)?.__ref;
        const aObj = aRef ? apollo[aRef] : undefined;
        if (typeof aObj?.activityName === 'string') author = aObj.activityName;
        if (Array.isArray(workObj.tagLabels)) {
          for (const t of workObj.tagLabels) {
            if (typeof t === 'string' && !tags.includes(t)) tags.push(t);
          }
        }
      }
      for (const [key, val] of Object.entries(apollo)) {
        if (!key.startsWith('Episode:') || !val || typeof val !== 'object') continue;
        const epId = String(val.id ?? key.slice(8));
        if (!epId || seenEp.has(epId)) continue;
        seenEp.add(epId);
        const order = chapters.length + 1;
        chapters.push({
          id: epId,
          title: typeof val.title === 'string' ? val.title : `第${order}話`,
          order,
          url: `https://kakuyomu.jp/works/${workId}/episodes/${epId}`,
        });
      }
    } catch {
      // fallback below
    }
  }

  if (chapters.length === 0) {
    $(`a[href*="/works/${workId}/episodes/"]`).each((_i, el) => {
      const a = $(el);
      const href = a.attr('href') || '';
      const m = href.match(/\/episodes\/(\d+)/);
      if (!m) return;
      const epId = m[1];
      if (seenEp.has(epId)) return;
      seenEp.add(epId);
      const order = chapters.length + 1;
      chapters.push({
        id: epId,
        title: a.text().trim() || `第${order}話`,
        order,
        url: `https://kakuyomu.jp/works/${workId}/episodes/${epId}`,
      });
    });
  }

  return { title, author, tags, chapters };
}

export function parseKakuyomuEpisodeFromHtml(html: string): {
  chapterTitle: string;
  paragraphs: string[];
} {
  const $ = cheerio.load(html);
  const chapterTitle =
    $('.widget-episodeTitle').first().text().trim() ||
    $('p.widget-episodeTitle').first().text().trim() ||
    '本文';
  const paragraphs: string[] = [];
  $('.widget-episodeBody p').each((_i, el) => {
    const $p = $(el);
    if ($p.hasClass('blank')) {
      paragraphs.push('');
      return;
    }
    const text = $p.text().trim();
    if (text) paragraphs.push(text);
  });
  return { chapterTitle, paragraphs };
}

// =========================================================================
// 11. Pixiv R-18 イラスト・漫画
// =========================================================================

export function parsePixivArtworksSearchJson(
  rawJson: unknown,
  currentPage = 1,
): { items: PixivIllustItem[]; pagination: PaginationInfo } {
  const obj = rawJson as {
    body?: {
      illustManga?: { data?: Array<Record<string, unknown>>; total?: number };
      illust?: { data?: Array<Record<string, unknown>>; total?: number };
      manga?: { data?: Array<Record<string, unknown>>; total?: number };
    };
  };
  const bucket = obj?.body?.illustManga || obj?.body?.illust || obj?.body?.manga;
  const list = Array.isArray(bucket?.data) ? bucket!.data! : [];
  const total = Number(bucket?.total) || 0;
  const items: PixivIllustItem[] = [];

  for (const row of list) {
    if (!row || typeof row !== 'object' || row.isAdContainer) continue;
    const id = String(row.id ?? '').trim();
    const title = typeof row.title === 'string' ? row.title.trim() : '';
    const thumb = safeAbsoluteUrl(row.url, 'https://i.pximg.net');
    if (!id || !/^\d+$/.test(id) || !title) continue;
    const tags = Array.isArray(row.tags)
      ? row.tags.map((t) => String(t).trim()).filter(Boolean)
      : [];

    items.push({
      id,
      title,
      userId: String(row.userId ?? ''),
      userName: typeof row.userName === 'string' ? row.userName : 'Pixiv作者',
      thumbnail: thumb,
      tags: tags.slice(0, 12),
      xRestrict: Number(row.xRestrict) || 0,
      pageCount: Math.max(1, Number(row.pageCount) || 1),
      width: Number(row.width) || 0,
      height: Number(row.height) || 0,
      illustType: Number(row.illustType) || 0,
      bookmarkCount: Number(row.bookmarkCount) || undefined,
      aiType: Number(row.aiType) || 0,
      url: `https://www.pixiv.net/artworks/${id}`,
    });
  }

  return {
    items,
    pagination: {
      currentPage,
      hasPrev: currentPage > 1,
      hasNext: total > currentPage * 60 || items.length >= 40,
      totalPages: total > 0 ? Math.min(1000, Math.ceil(total / 60)) : undefined,
    },
  };
}

export function parsePixivRankingJson(
  rawJson: unknown,
  currentPage = 1,
  mode = 'daily_r18',
): { items: PixivIllustItem[]; pagination: PaginationInfo } {
  const obj = rawJson as {
    contents?: Array<Record<string, unknown>>;
    next?: number | boolean;
    prev?: number | boolean;
  };
  const contents = Array.isArray(obj?.contents) ? obj.contents : [];
  const items: PixivIllustItem[] = [];
  const isR18Mode = mode.includes('r18');

  for (const row of contents) {
    if (!row || typeof row !== 'object') continue;
    const id = String(row.illust_id ?? '').trim();
    const title = typeof row.title === 'string' ? row.title.trim() : '';
    const thumb = safeAbsoluteUrl(row.url, 'https://i.pximg.net');
    if (!id || !/^\d+$/.test(id) || !title) continue;
    const tags = Array.isArray(row.tags)
      ? row.tags.map((t) => String(t).trim()).filter(Boolean)
      : [];

    items.push({
      id,
      title,
      userId: String(row.user_id ?? ''),
      userName: typeof row.user_name === 'string' ? row.user_name : 'Pixiv作者',
      thumbnail: thumb,
      tags: tags.slice(0, 12),
      xRestrict: isR18Mode ? 1 : 0,
      pageCount: Math.max(1, Number(row.illust_page_count) || 1),
      width: Number(row.width) || 0,
      height: Number(row.height) || 0,
      illustType: Number(row.illust_type) || 0,
      bookmarkCount: Number(row.rating_count) || undefined,
      url: `https://www.pixiv.net/artworks/${id}`,
    });
  }

  return {
    items,
    pagination: {
      currentPage,
      hasPrev: currentPage > 1,
      hasNext: Boolean(obj?.next) || items.length >= 40,
    },
  };
}

export function parsePixivUserIllustsJson(
  rawJson: unknown,
  currentPage = 1,
): { items: PixivIllustItem[]; pagination: PaginationInfo } {
  const obj = rawJson as {
    body?: {
      illusts?: Array<Record<string, unknown>> | Record<string, Record<string, unknown>>;
    };
  };
  const rawIllusts = obj?.body?.illusts;
  const list = Array.isArray(rawIllusts)
    ? rawIllusts
    : rawIllusts && typeof rawIllusts === 'object'
      ? Object.values(rawIllusts)
      : [];
  const items: PixivIllustItem[] = [];

  for (const row of list) {
    if (!row || typeof row !== 'object') continue;
    const id = String(row.id ?? '').trim();
    const title = typeof row.title === 'string' ? row.title.trim() : '';
    const thumb = safeAbsoluteUrl(row.url || row.url_s || row.url_ss, 'https://i.pximg.net');
    if (!id || !/^\d+$/.test(id) || !title) continue;
    const tags = Array.isArray(row.tags)
      ? row.tags.map((t) => String(t).trim()).filter(Boolean)
      : [];
    items.push({
      id,
      title,
      userId: String(row.user_id ?? row.userId ?? ''),
      userName: String(row.user_name ?? row.userName ?? 'Pixiv作者'),
      thumbnail: thumb,
      tags: tags.slice(0, 12),
      xRestrict: Number(row.x_restrict ?? row.xRestrict) || 0,
      pageCount: Math.max(1, Number(row.page_count ?? row.pageCount) || 1),
      width: Number(row.width) || 0,
      height: Number(row.height) || 0,
      illustType: Number(row.type ?? row.illustType) || 0,
      aiType: Number(row.ai_type ?? row.aiType) || 0,
      url: `https://www.pixiv.net/artworks/${id}`,
    });
  }

  return {
    items,
    pagination: {
      currentPage,
      hasPrev: currentPage > 1,
      hasNext: items.length >= 20,
    },
  };
}

export function extractPixivIdsFromYandereJson(rawJson: unknown): string[] {
  const arr = Array.isArray(rawJson) ? rawJson : [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const raw of arr) {
    if (!raw || typeof raw !== 'object') continue;
    const p = raw as Record<string, unknown>;
    const src = typeof p.source === 'string' ? p.source : '';
    if (!/pximg\.net|pixiv\.net/i.test(src)) continue;
    const m = src.match(/\/(\d{6,10})(?:_p\d+|[/?#]|$)/) || src.match(/illust_id=(\d{6,10})/);
    if (m && !seen.has(m[1])) {
      seen.add(m[1]);
      ids.push(m[1]);
    }
  }
  return ids;
}

export function parsePixivTouchIllustDetailsJson(
  rawJson: unknown,
  fallbackId = '',
): { item: PixivIllustItem; detail: PixivIllustDetail } | null {
  const obj = rawJson as {
    error?: boolean;
    body?: {
      illust_details?: Record<string, unknown>;
      author_details?: Record<string, unknown>;
    };
  };
  if (obj?.error) return null;
  const d = obj?.body?.illust_details;
  if (!d || typeof d !== 'object') return null;

  const id = String(d.id ?? fallbackId).trim();
  if (!id || !/^\d+$/.test(id)) return null;

  const author = (d.author_details as Record<string, unknown> | undefined) || obj?.body?.author_details;
  const userId = String(d.user_id ?? author?.user_id ?? '');
  const userName = String(author?.user_name ?? d.user_name ?? 'Pixiv作者');
  const title = typeof d.title === 'string' && d.title.trim() ? d.title.trim() : `Pixiv #${id}`;
  const xRestrict = Number(d.x_restrict) || 0;
  const pageCount = Math.max(1, Number(d.page_count) || 1);
  const width = Number(d.width) || 0;
  const height = Number(d.height) || 0;
  const tags = Array.isArray(d.tags)
    ? d.tags.map((t) => String(t).trim()).filter(Boolean)
    : [];
  const rawComment = typeof d.comment === 'string' ? d.comment : '';
  const caption = rawComment
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .trim();

  const thumbS = safeAbsoluteUrl(d.url_s || d.url_ss || d.url, 'https://i.pximg.net');
  const mainRegular = safeAbsoluteUrl(d.url || d.url_big || d.url_s, 'https://i.pximg.net');
  const mainOrig = safeAbsoluteUrl(d.url_big || d.url || d.url_s, 'https://i.pximg.net');

  const pages: PixivIllustPage[] = [];
  if (Array.isArray(d.manga_a) && d.manga_a.length > 0) {
    d.manga_a.forEach((rawPage, idx) => {
      if (!rawPage || typeof rawPage !== 'object') return;
      const pObj = rawPage as Record<string, unknown>;
      const reg = safeAbsoluteUrl(pObj.url || pObj.url_big, 'https://i.pximg.net');
      const orig = safeAbsoluteUrl(pObj.url_big || pObj.url, 'https://i.pximg.net');
      const sm = safeAbsoluteUrl(pObj.url_small || pObj.url, 'https://i.pximg.net');
      if (reg || orig) {
        pages.push({
          page: Number.isFinite(Number(pObj.page)) ? Number(pObj.page) : idx,
          regularUrl: reg || orig,
          originalUrl: orig || reg,
          thumbUrl: sm || reg || orig,
        });
      }
    });
  }

  if (pages.length === 0 && (mainRegular || mainOrig)) {
    for (let p = 0; p < Math.min(pageCount, 100); p++) {
      const reg =
        p === 0
          ? mainRegular || mainOrig
          : (mainRegular || mainOrig).replace(/_p0([_.])/, `_p${p}$1`);
      const orig =
        p === 0
          ? mainOrig || mainRegular
          : (mainOrig || mainRegular).replace(/_p0([_.])/, `_p${p}$1`);
      const sm =
        p === 0
          ? thumbS || reg
          : (thumbS || reg).replace(/_p0([_.])/, `_p${p}$1`);
      pages.push({
        page: p,
        regularUrl: reg,
        originalUrl: orig,
        thumbUrl: sm,
      });
    }
  }

  const item: PixivIllustItem = {
    id,
    title,
    userId,
    userName,
    thumbnail: thumbS || mainRegular,
    tags: tags.slice(0, 12),
    xRestrict,
    pageCount,
    width,
    height,
    illustType: Number(d.type) || 0,
    bookmarkCount: Number(d.bookmark_user_total) || undefined,
    aiType: Number(d.ai_type) || 0,
    url: `https://www.pixiv.net/artworks/${id}`,
  };

  const detail: PixivIllustDetail = {
    id,
    title,
    caption,
    userId,
    userName,
    xRestrict,
    pageCount,
    width,
    height,
    tags: tags.slice(0, 20),
    bookmarkCount: Number(d.bookmark_user_total) || 0,
    likeCount: Number(d.rating_count) || 0,
    url: `https://www.pixiv.net/artworks/${id}`,
    pages,
  };

  return { item, detail };
}

export function parsePixivAjaxPagesJson(rawJson: unknown): PixivIllustPage[] {
  const obj = rawJson as {
    error?: boolean;
    body?: Array<{ urls?: Record<string, unknown> }>;
  };
  if (obj?.error || !Array.isArray(obj?.body)) return [];
  const pages: PixivIllustPage[] = [];
  obj.body.forEach((entry, idx) => {
    const urls = entry?.urls;
    if (!urls) return;
    const regularUrl = safeAbsoluteUrl(urls.regular || urls.small || urls.original, 'https://i.pximg.net');
    const originalUrl = safeAbsoluteUrl(urls.original || urls.regular, 'https://i.pximg.net');
    const thumbUrl = safeAbsoluteUrl(urls.small || urls.thumb_mini || urls.regular, 'https://i.pximg.net');
    if (regularUrl || originalUrl) {
      pages.push({
        page: idx,
        regularUrl: regularUrl || originalUrl,
        originalUrl: originalUrl || regularUrl,
        thumbUrl: thumbUrl || regularUrl || originalUrl,
      });
    }
  });
  return pages;
}

