import * as cheerio from 'cheerio';
import type {
  ExtractedStream,
  PaginationInfo,
  PokakitoArticleDetail,
  PokakitoArticleItem,
  PokakitoTagItem,
} from '../types.ts';
import { isSafeHttpUrl } from './security.ts';

export const POKAKITO_ORIGIN = 'https://www.po-kaki-to.com';

const ICON_OR_AD_URL_RE =
  /(?:comment_icon|icon_comment|pkads|ad-nex|smac-ad|bance\.jp|glssp\.net|assistads|counter\.js|wp-content\/uploads\/imgs\/|1795755727\.jpg)/i;

const VIDEO_HINT_RE = /(?:動画|ハメ撮り|流出|movie|mp4|撮影|生配信)/i;

export function normalizePokakitoUrl(raw: string, base = POKAKITO_ORIGIN): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('data:')) return '';
  try {
    const abs = new URL(trimmed, base);
    if (abs.hostname.toLowerCase().endsWith('po-kaki-to.com') && abs.protocol === 'http:') {
      abs.protocol = 'https:';
    }
    const str = abs.toString();
    return isSafeHttpUrl(str) ? str : '';
  } catch {
    return '';
  }
}

function extractArticleId(url: string, fallbackIdx: number): string {
  const m = url.match(/\/([^/?#]+?)\.html(?:$|[?#])/i);
  if (m?.[1]) return m[1];
  const tail = url.split('/').filter(Boolean).pop();
  return tail || `pk-${fallbackIdx + 1}`;
}

function normalizeThumbnailUrl(raw: string): string {
  const abs = normalizePokakitoUrl(raw);
  if (!abs || ICON_OR_AD_URL_RE.test(abs)) return '';
  return abs;
}

function normalizeVideoDedupeKey(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return rawUrl.split('?')[0];
  }
}

function detectMediaTypeByPathname(rawUrl: string): 'mp4' | 'hls' | null {
  try {
    const u = new URL(rawUrl, POKAKITO_ORIGIN);
    const p = u.pathname.toLowerCase();
    if (/\.mp4$/i.test(p)) return 'mp4';
    if (/\.m3u8$/i.test(p)) return 'hls';
    return null;
  } catch {
    const pathOnly = rawUrl.split(/[?#]/)[0] ?? '';
    if (/\.mp4$/i.test(pathOnly)) return 'mp4';
    if (/\.m3u8$/i.test(pathOnly)) return 'hls';
    return null;
  }
}

export function parsePokakitoListFromHtml(
  html: string,
  _currentUrl: string,
  currentPage = 1,
): { items: PokakitoArticleItem[]; pagination: PaginationInfo } {
  const $ = cheerio.load(html);
  const items: PokakitoArticleItem[] = [];
  const seen = new Set<string>();

  // 1. Standard WP TwentyTen loop (#content .post) — homepage, category, tag
  $('#content .post, #main .post').each((_idx, el) => {
    const $post = $(el);
    const $titleLink = $post.find('h2.entry-title a, h1.entry-title a, .entry-title a').first();
    const href = $titleLink.attr('href') ?? '';
    const absUrl = normalizePokakitoUrl(href);
    if (!absUrl || !/\.html(?:$|[?#])/i.test(absUrl) || seen.has(absUrl)) return;

    const title = ($titleLink.text() || $titleLink.attr('title') || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!title) return;

    const categories: string[] = [];
    $post.find('.post-categories a, .cat-links a, a[rel="category tag"]').each((_i, catEl) => {
      const cat = $(catEl).text().trim();
      if (cat && !categories.includes(cat)) categories.push(cat);
    });

    const date = $post.find('.entry-date').first().text().replace(/\s+/g, ' ').trim() || undefined;
    const commentText = $post.find('.entry-comment-count a, a[href*="#comments"]').first().text().trim();
    const commentMatch = commentText.match(/(\d+)/);
    const commentCount = commentMatch?.[1];

    // Pick first content image that is not a small reaction/icon gif
    const $contentClone = $post.find('.entry-content').first().clone();
    $contentClone
      .find('ul.sp-post-shita, .pc-contents-bottom, .nnnnn, .entry-footer, .pkad, .pkt-adw, script, style')
      .remove();

    let thumbnail = '';
    $contentClone.find('img').each((_i, imgEl) => {
      if (thumbnail) return;
      const $img = $(imgEl);
      if ($img.hasClass('pict')) return;
      const rawSrc =
        $img.attr('data-src') ||
        $img.attr('data-lazy-src') ||
        $img.attr('data-original') ||
        $img.attr('src') ||
        '';
      const candidate = normalizeThumbnailUrl(rawSrc);
      if (candidate) thumbnail = candidate;
    });

    const hasVideo =
      $contentClone.find('video, source[src*=".mp4"], a[href*="movie.php"], a[href*=".mp4"]').length > 0 ||
      VIDEO_HINT_RE.test(title);

    const excerpt = $contentClone
      .text()
      .replace(/動画が見れない方はこちら/g, '')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 140);

    seen.add(absUrl);
    items.push({
      id: extractArticleId(absUrl, items.length),
      title,
      url: absUrl,
      thumbnail,
      date,
      categories,
      commentCount,
      hasVideo,
      excerpt: excerpt || undefined,
    });
  });

  // 2. Search results & grid template (section.tp-grid > .tp-card)
  if (items.length === 0) {
    $('section.tp-grid > .tp-card, .tp-grid .tp-card').each((_idx, el) => {
      const $card = $(el);
      const $link = $card.find('a.tp-card-link, a[href*=".html"]').first();
      const absUrl = normalizePokakitoUrl($link.attr('href') ?? '');
      if (!absUrl || !/\.html(?:$|[?#])/i.test(absUrl) || seen.has(absUrl)) return;

      const title = ($card.find('.tp-card-title, h2, h3').first().text() || $link.attr('title') || '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!title) return;

      const $img = $card.find('img').first();
      const rawSrc = $img.attr('data-src') || $img.attr('src') || '';
      const thumbnail = normalizeThumbnailUrl(rawSrc);

      const pvText = $card.find('.tp-card-pv').first().text().replace(/\s+/g, ' ').trim();
      const ccText = $card.find('.tp-card-cc').first().text().replace(/\s+/g, ' ').trim();
      const pvCount = pvText ? pvText.replace(/^PV\s*/i, '').trim() : undefined;
      const ccMatch = ccText.match(/(\d+)/);
      const commentCount = ccMatch?.[1];

      const categories: string[] = [];
      if (absUrl.includes('/guro/')) categories.push('グロ');
      else if (absUrl.includes('/archives/')) categories.push('エロ');

      seen.add(absUrl);
      items.push({
        id: extractArticleId(absUrl, items.length),
        title,
        url: absUrl,
        thumbnail,
        categories,
        commentCount,
        pvCount,
        hasVideo: VIDEO_HINT_RE.test(title),
      });
    });
  }

  // 3. Ranking page fallback (a[href*=".html"] containing img)
  if (items.length === 0) {
    $('a[href*=".html"]').each((_idx, el) => {
      if (items.length >= 40) return;
      const $a = $(el);
      const absUrl = normalizePokakitoUrl($a.attr('href') ?? '');
      if (!absUrl || !/\/(?:archives|guro)\/[^/?#]+\.html/i.test(absUrl) || seen.has(absUrl)) return;
      const $img = $a.find('img').first();
      if ($img.length === 0) return;
      const title = ($a.text() || $img.attr('alt') || '').replace(/\s+/g, ' ').trim();
      if (!title) return;
      const thumbnail = normalizeThumbnailUrl($img.attr('data-src') || $img.attr('src') || '');
      const categories: string[] = [];
      if (absUrl.includes('/guro/')) categories.push('グロ');
      else if (absUrl.includes('/archives/')) categories.push('エロ');

      seen.add(absUrl);
      items.push({
        id: extractArticleId(absUrl, items.length),
        title,
        url: absUrl,
        thumbnail,
        categories,
        hasVideo: VIDEO_HINT_RE.test(title),
      });
    });
  }

  let hasNext =
    $('.wp-pagenavi a.nextpostslink, a.next, link[rel="next"], a:contains("次のページ"), a:contains("次 »")')
      .length > 0;
  let maxPage = currentPage;
  $('a[href*="/page/"]').each((_i, el) => {
    const href = $(el).attr('href') ?? '';
    if (href.includes('ranking-page')) return;
    const pm = href.match(/\/page\/(\d+)/);
    if (pm) {
      const p = Number.parseInt(pm[1], 10);
      if (Number.isFinite(p) && p > maxPage) maxPage = p;
      if (Number.isFinite(p) && p > currentPage) hasNext = true;
    }
  });

  return {
    items,
    pagination: {
      currentPage,
      hasNext,
      hasPrev: currentPage > 1,
      totalPages: maxPage > currentPage ? maxPage : undefined,
    },
  };
}

export function parsePokakitoDetailFromHtml(
  html: string,
  sourceUrl: string,
): { detail: PokakitoArticleDetail; moviePhpUrls: string[] } {
  const $ = cheerio.load(html);

  const rawTitle = (
    $('h1.entry-title, h2.entry-title').first().text() ||
    $('meta[property="og:title"]').attr('content') ||
    $('title').text() ||
    '記事'
  )
    .replace(/\s*[-|]\s*ポッカキット.*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  const date = $('.entry-date').first().text().replace(/\s+/g, ' ').trim() || undefined;

  const categories: string[] = [];
  $('.post-categories a, .cat-links a, a[rel="category tag"]').each((_i, el) => {
    const t = $(el).text().trim();
    if (t && !categories.includes(t)) categories.push(t);
  });
  if (categories.length === 0) {
    if (sourceUrl.includes('/guro/')) categories.push('グロ');
    else if (sourceUrl.includes('/archives/')) categories.push('エロ');
  }

  const tags: string[] = [];
  $('.tag-links a, .post-tags a, a[rel="tag"], a[href*="/archives/tag/"]').each((_i, el) => {
    if ($(el).closest('#secondary, #primary, aside, .widget-area').length > 0) return;
    const t = $(el).text().trim();
    if (t && !tags.includes(t) && tags.length < 24) tags.push(t);
  });

  // Extract related articles BEFORE removing .sp-post-shita from cloned content
  const related: PokakitoArticleItem[] = [];
  const seenRelated = new Set<string>();
  $('ul.sp-post-shita a[href*=".html"], .related-posts a[href*=".html"]').each((_i, el) => {
    if (related.length >= 6) return;
    const $a = $(el);
    const absUrl = normalizePokakitoUrl($a.attr('href') ?? '');
    if (!absUrl || absUrl === sourceUrl || seenRelated.has(absUrl) || absUrl.includes('41149-2.html')) {
      return;
    }
    const $img = $a.find('img').first();
    const rawThumb = $img.attr('data-src') || $img.attr('src') || '';
    const thumb = normalizeThumbnailUrl(rawThumb);
    const relTitle = ($a.text() || $img.attr('alt') || '').replace(/\s+/g, ' ').trim();
    if (!relTitle || !thumb) return;
    seenRelated.add(absUrl);
    related.push({
      id: extractArticleId(absUrl, related.length),
      title: relTitle,
      url: absUrl,
      thumbnail: thumb,
      categories: absUrl.includes('/guro/') ? ['グロ'] : ['エロ'],
      hasVideo: VIDEO_HINT_RE.test(relTitle),
    });
  });

  const $rawContent = $('.entry-content').first();
  const $content = ($rawContent.length > 0 ? $rawContent : $('article, .post').first()).clone();
  $content
    .find(
      'ul.sp-post-shita, .pc-contents-bottom, .nnnnn, .entry-footer, .pkad, .pkt-adw, script, style, noscript, .r88t2',
    )
    .remove();

  // Extract videos (<video>, <source>, direct .mp4/.m3u8 links, movie.php links, iframes)
  const streams: ExtractedStream[] = [];
  const seenStreamKeys = new Set<string>();
  const moviePhpUrls: string[] = [];

  const addStream = (
    rawUrl: string,
    type: 'mp4' | 'hls',
    label?: string,
  ) => {
    const abs = normalizePokakitoUrl(rawUrl, sourceUrl);
    if (!abs) return;
    if (/\/movie\.php(?:$|\?)/i.test(abs)) return;
    const key = normalizeVideoDedupeKey(abs);
    if (seenStreamKeys.has(key)) return;
    seenStreamKeys.add(key);
    const indexNum = streams.length + 1;
    streams.push({
      label: label || `動画 ${indexNum} (${type.toUpperCase()})`,
      quality: type === 'hls' ? 'HLS' : 'MP4',
      url: abs,
      type,
      sourceType: type === 'hls' ? 'master' : 'direct',
      referer: `${POKAKITO_ORIGIN}/`,
    });
  };

  $content.find('video, video source').each((_i, el) => {
    const src = $(el).attr('src') ?? '';
    if (!src) return;
    const detected = detectMediaTypeByPathname(src);
    addStream(src, detected === 'hls' ? 'hls' : 'mp4');
  });

  $content.find('a[href], iframe[src]').each((_i, el) => {
    const href = ($(el).attr('href') || $(el).attr('src') || '').trim();
    if (!href) return;
    const detected = detectMediaTypeByPathname(href);
    if (detected === 'mp4') {
      addStream(href, 'mp4');
    } else if (detected === 'hls') {
      addStream(href, 'hls');
    } else if (/movie\.php\?name=/i.test(href)) {
      const absPhp = normalizePokakitoUrl(href, sourceUrl);
      if (absPhp && !moviePhpUrls.includes(absPhp)) {
        moviePhpUrls.push(absPhp);
      }
    }
  });

  // Scan raw cleaned content HTML for embedded .mp4 / .m3u8 URLs (strictly matching pathname before ?)
  const cleanedHtml = $content.html() || '';
  const streamScanRe = /(https?:\/\/[^\s"'<>\\?]+\.(?:mp4|m3u8)(?:\?[^\s"'<>\\]*)?)/gi;
  let sm: RegExpExecArray | null;
  while ((sm = streamScanRe.exec(cleanedHtml)) !== null) {
    const candidate = sm[1].replace(/&amp;/g, '&');
    const detected = detectMediaTypeByPathname(candidate);
    if (detected) {
      addStream(candidate, detected);
    }
  }

  // Extract genuine article images
  const imageUrls: string[] = [];
  const seenImgs = new Set<string>();
  $content.find('img').each((_i, el) => {
    const $img = $(el);
    if ($img.hasClass('pict')) return;
    const rawSrc =
      $img.attr('data-src') ||
      $img.attr('data-lazy-src') ||
      $img.attr('data-original') ||
      $img.attr('src') ||
      '';
    const abs = normalizeThumbnailUrl(rawSrc);
    if (!abs || seenImgs.has(abs)) return;
    // Also check linked parent href for full-res wp-content/uploads image
    const parentHref = normalizeThumbnailUrl($img.parent('a').attr('href') ?? '');
    const bestUrl =
      parentHref && /\.(?:jpg|jpeg|png|webp|gif|avif)(?:\?|$)/i.test(parentHref)
        ? parentHref
        : abs;
    if (!seenImgs.has(bestUrl)) {
      seenImgs.add(bestUrl);
      imageUrls.push(bestUrl);
    }
  });

  // Clean body paragraphs (remove video links & fallback links)
  const $textClone = $content.clone();
  $textClone.find('video, iframe, a[href*="movie.php"], a[href*=".mp4"]').remove();
  const rawText = $textClone.html() || '';
  const withBreaks = rawText
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h\d)>/gi, '\n');
  const plainText = cheerio.load(`<div>${withBreaks}</div>`)('div').text();
  const bodyParagraphs = plainText
    .split(/\n+/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(
      (line) =>
        line.length > 0 &&
        line !== '動画が見れない方はこちら' &&
        !/^https?:\/\/movie/i.test(line),
    )
    .slice(0, 60);

  return {
    detail: {
      id: extractArticleId(sourceUrl, 0),
      title: rawTitle,
      url: sourceUrl,
      date,
      categories,
      tags,
      bodyParagraphs,
      imageUrls,
      images: [],
      streams,
      related,
      referer: `${POKAKITO_ORIGIN}/`,
    },
    moviePhpUrls,
  };
}

export function parsePokakitoMoviePhpStreams(html: string, sourceUrl: string): ExtractedStream[] {
  const $ = cheerio.load(html);
  const streams: ExtractedStream[] = [];
  const seen = new Set<string>();

  const pushUrl = (raw: string) => {
    const abs = normalizePokakitoUrl(raw, sourceUrl);
    if (!abs || /\/movie\.php(?:$|\?)/i.test(abs)) return;
    const detected = detectMediaTypeByPathname(abs);
    if (!detected) return;
    const key = normalizeVideoDedupeKey(abs);
    if (seen.has(key)) return;
    seen.add(key);
    streams.push({
      label: `動画 (${detected === 'hls' ? 'HLS' : 'MP4'})`,
      quality: detected === 'hls' ? 'HLS' : 'MP4',
      url: abs,
      type: detected,
      sourceType: detected === 'hls' ? 'master' : 'direct',
      referer: `${POKAKITO_ORIGIN}/`,
    });
  };

  $('video, video source').each((_i, el) => {
    const src = $(el).attr('src') ?? '';
    if (src) pushUrl(src);
  });

  const scanRe = /(https?:\/\/[^\s"'<>?]+\.(?:mp4|m3u8)(?:\?[^\s"'<>]*)?)/gi;
  let m: RegExpExecArray | null;
  while ((m = scanRe.exec(html)) !== null) {
    pushUrl(m[1]);
  }

  return streams;
}

export function parsePokakitoTagsFromHtml(html: string): PokakitoTagItem[] {
  const $ = cheerio.load(html);
  const tags: PokakitoTagItem[] = [];
  const seen = new Set<string>();

  $('a[href*="/archives/tag/"]').each((_i, el) => {
    const $a = $(el);
    const name = $a.text().replace(/\s+/g, ' ').trim();
    const absUrl = normalizePokakitoUrl($a.attr('href') ?? '');
    if (!name || !absUrl || seen.has(name)) return;
    const m = absUrl.match(/\/archives\/tag\/([^/?#]+)/i);
    const slug = m?.[1] ? decodeURIComponent(m[1]) : name;
    seen.add(name);
    tags.push({ name, slug, url: absUrl });
  });

  return tags;
}
