import type { SourceSite } from '../types.ts';
import { GasScriptCache } from './gas_cache.ts';
import { validateExternalUrl } from './gas_security.ts';

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const imageBase64Cache = new GasScriptCache<string>('img_v1');
const failedImageCache = new GasScriptCache<number>('img_fail_v1');
const quotaCooldownCache = new GasScriptCache<number>('urlfetch_quota_v1');
const cfSessionCache = new GasScriptCache<{
  cookie: string;
  userAgent: string;
  expiresAt: number;
}>('cf_v1');
const hkenCookieCache = new GasScriptCache<{
  cookie: string;
  fetchedAt: number;
}>('hken_cookie_v1');

const IMAGE_CACHE_TTL_MS = 3 * 60 * 60 * 1000;
const IMAGE_CACHE_STALE_MS = 6 * 60 * 60 * 1000;
const FAILED_IMAGE_TTL_MS = 15 * 60 * 1000;
const QUOTA_COOLDOWN_MS = 2 * 60 * 1000;
const QUOTA_EXCEEDED_MSG =
  '1 日にサービス urlfetch を実行した回数が多すぎます。しばらく時間を置いてから再試行してください。';

let localQuotaCooldownUntil = 0;

export function isUrlFetchQuotaError(message: string): boolean {
  if (!message) return false;
  return /too many times.*urlfetch|urlfetch.*too many times|1\s*日にサービス\s*urlfetch|urlfetch.*回数が多すぎ|quota/i.test(
    message,
  );
}

export function isQuotaCooldownActive(): boolean {
  const now = Date.now();
  const g = globalThis as unknown as { __gasUrlFetchQuotaUntil?: number };
  if (typeof g.__gasUrlFetchQuotaUntil === 'number' && g.__gasUrlFetchQuotaUntil > now) {
    localQuotaCooldownUntil = Math.max(localQuotaCooldownUntil, g.__gasUrlFetchQuotaUntil);
    return true;
  }
  if (localQuotaCooldownUntil > now) return true;
  const hit = quotaCooldownCache.get('cooldown');
  if (hit && hit.fresh && hit.value > now) {
    localQuotaCooldownUntil = hit.value;
    g.__gasUrlFetchQuotaUntil = hit.value;
    return true;
  }
  return false;
}

function tripQuotaCooldown(): void {
  const until = Date.now() + QUOTA_COOLDOWN_MS;
  localQuotaCooldownUntil = until;
  (globalThis as unknown as { __gasUrlFetchQuotaUntil?: number }).__gasUrlFetchQuotaUntil = until;
  quotaCooldownCache.set('cooldown', until, QUOTA_COOLDOWN_MS, QUOTA_COOLDOWN_MS);
}

let cachedFlareSolverrUrlProp: string | null = null;

export function getScriptProperty(name: string): string {
  if (name === 'FLARESOLVERR_URL' && cachedFlareSolverrUrlProp !== null) {
    return cachedFlareSolverrUrlProp;
  }
  try {
    const g = globalThis as unknown as {
      PropertiesService?: {
        getScriptProperties?: () => { getProperty?: (k: string) => string | null };
      };
    };
    const val = (g.PropertiesService?.getScriptProperties?.()?.getProperty?.(name) || '').trim();
    if (name === 'FLARESOLVERR_URL') {
      cachedFlareSolverrUrlProp = val;
    }
    return val;
  } catch {
    return '';
  }
}

function sanitizeHeaderValue(raw?: string, maxLen = 4096): string {
  if (!raw) return '';
  return raw.replace(/[\r\n]+/g, ' ').trim().slice(0, maxLen);
}

export function getCfSessionForHost(
  hostname: string,
): { cookie: string; userAgent: string } | null {
  const key = hostname.toLowerCase();
  const hit = cfSessionCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.value.expiresAt) {
    cfSessionCache.delete(key);
    return null;
  }
  return { cookie: hit.value.cookie, userAgent: hit.value.userAgent };
}

const SAFE_IMAGE_MIME = /^image\/(jpeg|jpg|png|webp|gif|avif)$/i;

export interface FetchPageOptions {
  flareSolverrUrl?: string;
  cookie?: string;
  userAgent?: string;
}

export interface FetchPageResult {
  ok: boolean;
  status: number;
  html: string;
  finalUrl: string;
  cloudflareBlocked: boolean;
  viaFlareSolverr: boolean;
  setCookie?: string;
  error?: string;
}

export interface BridgeBinaryResult {
  ok: boolean;
  status: number;
  finalUrl: string;
  contentType: string;
  contentRange?: string;
  acceptRanges?: string;
  cfMitigated: string;
  setCookie?: string;
  buffer: Buffer;
  text?: string;
  base64?: string;
  byteLength?: number;
  error?: string;
}

const STRIPPED_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'accept-encoding',
]);

interface GasHttpResponse {
  getResponseCode(): number;
  getAllHeaders?(): Record<string, string | string[]>;
  getHeaders(): Record<string, string | string[]>;
  getContent(): number[];
  getContentText?(charset?: string): string;
}

interface GasUrlFetchApp {
  fetch(url: string, params?: Record<string, unknown>): GasHttpResponse;
  fetchAll?(requests: Array<string | Record<string, unknown>>): GasHttpResponse[];
}

function getUrlFetchApp(): GasUrlFetchApp {
  const g = globalThis as unknown as { UrlFetchApp?: GasUrlFetchApp };
  if (!g.UrlFetchApp) {
    throw new Error('UrlFetchApp is unavailable in this runtime');
  }
  return g.UrlFetchApp;
}

function sanitizeOutgoingHeaders(headers: Record<string, string>): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (typeof k === 'string' && typeof v === 'string') {
      if (!STRIPPED_REQUEST_HEADERS.has(k.toLowerCase())) {
        safe[k] = v;
      }
    }
  }
  return safe;
}

function normalizeResponseHeaders(res: GasHttpResponse): {
  headerMap: Map<string, string>;
  setCookies: string[];
} {
  const raw =
    typeof res.getAllHeaders === 'function' ? res.getAllHeaders() : res.getHeaders();
  const headerMap = new Map<string, string>();
  const setCookies: string[] = [];
  for (const [k, v] of Object.entries(raw || {})) {
    const lk = k.toLowerCase();
    if (lk === 'set-cookie') {
      if (Array.isArray(v)) {
        for (const item of v) {
          const pair = String(item).split(';')[0].trim();
          if (pair) setCookies.push(pair);
        }
      } else {
        const pair = String(v).split(';')[0].trim();
        if (pair) setCookies.push(pair);
      }
    }
    headerMap.set(lk, Array.isArray(v) ? v.join(', ') : String(v));
  }
  return { headerMap, setCookies };
}

interface BridgeRequestPayload {
  url: string;
  headers: Record<string, string>;
  timeout?: number;
  maxBytes?: number;
  method?: 'GET' | 'POST';
  body?: string;
  maxRedirects?: number;
  asText?: boolean;
  asBase64?: boolean;
}

function encodeRawBytesToBase64(rawBytes: number[]): string {
  const g = globalThis as unknown as {
    Utilities?: { base64Encode?: (data: number[]) => string };
  };
  if (typeof g.Utilities?.base64Encode === 'function') {
    return g.Utilities.base64Encode(rawBytes);
  }
  return Buffer.from(rawBytes).toString('base64');
}

async function callGasFetchBridge(payload: BridgeRequestPayload): Promise<BridgeBinaryResult> {
  let currentUrl = payload.url;
  let reqMethod: 'GET' | 'POST' = payload.method === 'POST' ? 'POST' : 'GET';
  let reqBody: string | undefined =
    payload.body && reqMethod === 'POST' ? payload.body : undefined;
  const maxRedirects = Math.max(0, Math.min(payload.maxRedirects ?? 4, 8));
  const maxBytes = Math.min(payload.maxBytes ?? 20 * 1024 * 1024, 25 * 1024 * 1024);
  const safeHeaders = sanitizeOutgoingHeaders(payload.headers || {});
  const collectedCookies: string[] = [];

  if (isQuotaCooldownActive()) {
    return {
      ok: false,
      status: 429,
      finalUrl: currentUrl,
      contentType: '',
      cfMitigated: '',
      setCookie: '',
      buffer: Buffer.alloc(0),
      error: QUOTA_EXCEEDED_MSG,
    };
  }

  try {
    const urlFetch = getUrlFetchApp();
    for (let hop = 0; hop <= maxRedirects; hop++) {
      await validateExternalUrl(currentUrl);

      const hdrCopy: Record<string, string> = {};
      let explicitContentType: string | undefined;
      for (const [k, v] of Object.entries(safeHeaders)) {
        if (k.toLowerCase() === 'content-type') {
          explicitContentType = v;
        } else {
          hdrCopy[k] = v;
        }
      }
      const fetchOpts: Record<string, unknown> = {
        method: reqMethod.toLowerCase(),
        headers: hdrCopy,
        muteHttpExceptions: true,
        followRedirects: false,
      };
      if (explicitContentType && reqBody !== undefined) {
        fetchOpts.contentType = explicitContentType;
      }
      if (reqBody !== undefined) {
        fetchOpts.payload = reqBody;
      }

      const res = urlFetch.fetch(currentUrl, fetchOpts);
      const status = res.getResponseCode();
      const { headerMap, setCookies } = normalizeResponseHeaders(res);
      for (const pair of setCookies) {
        if (!collectedCookies.includes(pair)) {
          collectedCookies.push(pair);
        }
      }

      const cookieStr = collectedCookies.join('; ').slice(0, 1024);
      const contentType = headerMap.get('content-type') || '';
      const contentRange = headerMap.get('content-range') || '';
      const acceptRanges = headerMap.get('accept-ranges') || '';
      const cfMitigated = headerMap.get('cf-mitigated') || '';

      if (maxRedirects > 0 && [301, 302, 303, 307, 308].includes(status)) {
        const loc = headerMap.get('location') || '';
        if (loc) {
          currentUrl = new URL(loc, currentUrl).toString();
          if ([301, 302, 303].includes(status)) {
            reqMethod = 'GET';
            reqBody = undefined;
            for (const key of Object.keys(safeHeaders)) {
              if (key.toLowerCase() === 'content-type') {
                delete safeHeaders[key];
              }
            }
          }
          continue;
        }
      }

      const ok = status >= 200 && status < 300;
      if (payload.asText && typeof res.getContentText === 'function') {
        const text = String(res.getContentText('UTF-8') ?? '');
        if (text.length > maxBytes) {
          return {
            ok: false,
            status: 413,
            finalUrl: currentUrl,
            contentType,
            contentRange,
            acceptRanges,
            cfMitigated,
            setCookie: cookieStr,
            buffer: Buffer.alloc(0),
            text: '',
            error: 'Response exceeds size limit',
          };
        }
        return {
          ok,
          status,
          finalUrl: currentUrl,
          contentType,
          contentRange,
          acceptRanges,
          cfMitigated,
          setCookie: cookieStr,
          buffer: Buffer.alloc(0),
          text,
          error: ok ? undefined : `HTTP ${status}`,
        };
      }

      const rawContent = res.getContent() || [];
      if (rawContent.length > maxBytes) {
        return {
          ok: false,
          status: 413,
          finalUrl: currentUrl,
          contentType,
          contentRange,
          acceptRanges,
          cfMitigated,
          setCookie: cookieStr,
          buffer: Buffer.alloc(0),
          error: 'Response exceeds size limit',
        };
      }

      if (payload.asBase64) {
        const headerBuf = Buffer.from(rawContent.slice(0, 16));
        const b0 = rawContent.length > 0 ? rawContent[0] & 0xff : 0;
        const b1 = rawContent.length > 1 ? rawContent[1] & 0xff : 0;
        const b2 = rawContent.length > 2 ? rawContent[2] & 0xff : 0;
        const b3 = rawContent.length > 3 ? rawContent[3] & 0xff : 0;
        const isPngPrefix = b0 === 0x89 && b1 === 0x50 && b2 === 0x4e && b3 === 0x47;
        const headerPrefixStr = headerBuf.toString('utf8');
        const lcCt = contentType.toLowerCase();
        const lcUrl = currentUrl.toLowerCase();
        const needsFullBuffer =
          isPngPrefix ||
          lcCt.includes('mpegurl') ||
          lcCt.includes('m3u') ||
          lcUrl.includes('.m3u8') ||
          headerPrefixStr.startsWith('#EXTM3U');

        if (!needsFullBuffer) {
          const base64 = ok && rawContent.length > 0 ? encodeRawBytesToBase64(rawContent) : '';
          return {
            ok,
            status,
            finalUrl: currentUrl,
            contentType,
            contentRange,
            acceptRanges,
            cfMitigated,
            setCookie: cookieStr,
            buffer: headerBuf,
            base64,
            byteLength: rawContent.length,
            error: ok ? undefined : `HTTP ${status}`,
          };
        }

        const fullBuf = Buffer.from(rawContent);
        const base64 = ok && rawContent.length > 0 ? encodeRawBytesToBase64(rawContent) : '';
        return {
          ok,
          status,
          finalUrl: currentUrl,
          contentType,
          contentRange,
          acceptRanges,
          cfMitigated,
          setCookie: cookieStr,
          buffer: fullBuf,
          base64,
          byteLength: rawContent.length,
          error: ok ? undefined : `HTTP ${status}`,
        };
      }

      const buf = Buffer.from(rawContent);
      return {
        ok,
        status,
        finalUrl: currentUrl,
        contentType,
        contentRange,
        acceptRanges,
        cfMitigated,
        setCookie: cookieStr,
        buffer: buf,
        text: payload.asText ? buf.toString('utf8') : undefined,
        error: ok ? undefined : `HTTP ${status}`,
      };
    }

    return {
      ok: false,
      status: 502,
      finalUrl: currentUrl,
      contentType: '',
      cfMitigated: '',
      setCookie: collectedCookies.join('; ').slice(0, 1024),
      buffer: Buffer.alloc(0),
      error: 'Too many redirects',
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Fetch failed';
    if (isUrlFetchQuotaError(errMsg)) {
      tripQuotaCooldown();
      return {
        ok: false,
        status: 429,
        finalUrl: currentUrl,
        contentType: '',
        cfMitigated: '',
        setCookie: collectedCookies.join('; ').slice(0, 1024),
        buffer: Buffer.alloc(0),
        error: QUOTA_EXCEEDED_MSG,
      };
    }
    return {
      ok: false,
      status: 502,
      finalUrl: currentUrl,
      contentType: '',
      cfMitigated: '',
      setCookie: collectedCookies.join('; ').slice(0, 1024),
      buffer: Buffer.alloc(0),
      error: errMsg,
    };
  }
}

export async function bridgeFetchBinary(
  targetUrl: string,
  headers: Record<string, string>,
  options: { timeoutSec?: number; maxBytes?: number; asBase64?: boolean } = {},
): Promise<BridgeBinaryResult> {
  const validated = await validateExternalUrl(targetUrl);
  return callGasFetchBridge({
    url: validated.toString(),
    headers,
    timeout: options.timeoutSec ?? 15,
    maxBytes: options.maxBytes ?? 20 * 1024 * 1024,
    asBase64: options.asBase64,
  });
}

function buildImageRequestHeaders(imageUrl: string, referer: string): Record<string, string> {
  let hostCookie = '';
  let hostUa = DEFAULT_USER_AGENT;
  try {
    const imgHost = new URL(imageUrl).hostname.toLowerCase();
    const cfSess = getCfSessionForHost(imgHost);
    if (cfSess) {
      hostCookie = cfSess.cookie;
      if (cfSess.userAgent) hostUa = cfSess.userAgent;
    }
  } catch {
    // ignore URL parse error
  }
  const headers: Record<string, string> = {
    'User-Agent': hostUa,
    Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
    'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
  };
  if (referer) headers.Referer = referer;
  if (hostCookie) headers.Cookie = hostCookie;
  return headers;
}

function detectImageMime(buf: Buffer | number[], rawContentType: string): string {
  const headerMime = rawContentType.split(';')[0].trim().toLowerCase();
  if (SAFE_IMAGE_MIME.test(headerMime)) {
    return headerMime === 'image/jpg' ? 'image/jpeg' : headerMime;
  }
  const len = buf.length;
  const b = (i: number) => buf[i] & 0xff;
  if (len >= 3 && b(0) === 0xff && b(1) === 0xd8 && b(2) === 0xff) {
    return 'image/jpeg';
  }
  if (len >= 8 && b(0) === 0x89 && b(1) === 0x50 && b(2) === 0x4e && b(3) === 0x47) {
    return 'image/png';
  }
  if (len >= 6 && b(0) === 0x47 && b(1) === 0x49 && b(2) === 0x46) {
    return 'image/gif';
  }
  if (
    len >= 12 &&
    b(0) === 0x52 && b(1) === 0x49 && b(2) === 0x46 && b(3) === 0x46 &&
    b(8) === 0x57 && b(9) === 0x45 && b(10) === 0x42 && b(11) === 0x50
  ) {
    return 'image/webp';
  }
  if (
    len >= 12 &&
    b(4) === 0x66 && b(5) === 0x74 && b(6) === 0x79 && b(7) === 0x70 &&
    b(8) === 0x61 && b(9) === 0x76 && b(10) === 0x69 && b(11) === 0x66
  ) {
    return 'image/avif';
  }
  return '';
}

export async function fetchImageAsBase64(
  imageUrl: string,
  referer = 'https://njavtv.com/',
  maxBytes = 2 * 1024 * 1024,
): Promise<string> {
  if (!imageUrl || imageUrl.startsWith('data:image/')) {
    return imageUrl;
  }

  const cacheKey = `${imageUrl}|${referer}|${maxBytes}`;
  const cached = imageBase64Cache.get(cacheKey);
  if (cached?.fresh) {
    return cached.value;
  }
  const negHit = failedImageCache.get(cacheKey);
  if (negHit?.fresh) {
    return cached?.value ?? '';
  }
  if (isQuotaCooldownActive()) {
    return cached?.value ?? '';
  }

  return imageBase64Cache.coalesce(cacheKey, async () => {
    const recheck = imageBase64Cache.get(cacheKey);
    if (recheck?.fresh) {
      return recheck.value;
    }
    const recheckNeg = failedImageCache.get(cacheKey);
    if (recheckNeg?.fresh) {
      return cached?.value ?? '';
    }

    try {
      const headers = buildImageRequestHeaders(imageUrl, referer);
      let res = await callGasFetchBridge({
        url: imageUrl,
        headers,
        timeout: 10,
        maxBytes,
        asBase64: true,
      });

      if (isUrlFetchQuotaError(res.error || '')) {
        return cached?.value ?? '';
      }

      if (
        (!res.ok || !res.base64) &&
        (res.status === 502 || res.status === 503 || res.status === 504) &&
        !isQuotaCooldownActive()
      ) {
        const g = globalThis as unknown as { Utilities?: { sleep?: (ms: number) => void } };
        g.Utilities?.sleep?.(250);
        res = await callGasFetchBridge({
          url: imageUrl,
          headers,
          timeout: 10,
          maxBytes,
          asBase64: true,
        });
      }

      if (!res.ok || !res.base64) {
        if (res.status === 403 || res.status === 404 || res.status === 410 || res.status === 413) {
          failedImageCache.set(cacheKey, 1, FAILED_IMAGE_TTL_MS, FAILED_IMAGE_TTL_MS);
        }
        return cached?.value ?? '';
      }

      const detectedMime = detectImageMime(res.buffer, res.contentType);
      if (!detectedMime) {
        failedImageCache.set(cacheKey, 1, FAILED_IMAGE_TTL_MS, FAILED_IMAGE_TTL_MS);
        return cached?.value ?? '';
      }

      const dataUri = `data:${detectedMime};base64,${res.base64}`;
      imageBase64Cache.set(cacheKey, dataUri, IMAGE_CACHE_TTL_MS, IMAGE_CACHE_STALE_MS);
      return dataUri;
    } catch {
      return cached?.value ?? '';
    }
  });
}

async function fetchImagesBatchViaFetchAll(
  urls: string[],
  referer: string,
  maxBytes: number,
  concurrency: number,
  maxTotalChars = 3_500_000,
  maxUncachedFetches = 60,
): Promise<string[]> {
  const results = new Array<string>(urls.length).fill('');
  const staleFallbacks = new Array<string>(urls.length).fill('');
  const pendingGroups = new Map<string, number[]>();
  let totalEncodedChars = 0;

  for (let i = 0; i < urls.length; i++) {
    const u = urls[i];
    if (!u) continue;
    if (u.startsWith('data:image/')) {
      if (totalEncodedChars + u.length <= maxTotalChars) {
        results[i] = u;
        totalEncodedChars += u.length;
      }
      continue;
    }
    const cacheKey = `${u}|${referer}|${maxBytes}`;
    const hit = imageBase64Cache.get(cacheKey);
    if (hit?.fresh) {
      if (totalEncodedChars + hit.value.length <= maxTotalChars) {
        results[i] = hit.value;
        totalEncodedChars += hit.value.length;
      }
      continue;
    }
    if (hit?.value) {
      staleFallbacks[i] = hit.value;
    }
    const negHit = failedImageCache.get(cacheKey);
    if (negHit?.fresh) {
      results[i] = staleFallbacks[i] || '';
      continue;
    }
    const existingGroup = pendingGroups.get(u);
    if (existingGroup) {
      existingGroup.push(i);
    } else if (pendingGroups.size < maxUncachedFetches) {
      pendingGroups.set(u, [i]);
    } else {
      results[i] = staleFallbacks[i] || '';
    }
  }

  const pendingUrls = Array.from(pendingGroups.keys());
  if (pendingUrls.length === 0 || totalEncodedChars >= maxTotalChars || isQuotaCooldownActive()) {
    for (const url of pendingUrls) {
      const indices = pendingGroups.get(url) || [];
      for (const idx of indices) {
        if (!results[idx] && staleFallbacks[idx]) {
          results[idx] = staleFallbacks[idx];
        }
      }
    }
    return results;
  }

  const urlFetch = getUrlFetchApp();
  const batchSize = Math.max(1, Math.min(concurrency, 24));

  for (let start = 0; start < pendingUrls.length; start += batchSize) {
    if (totalEncodedChars >= maxTotalChars || isQuotaCooldownActive()) break;
    const chunkUrls = pendingUrls.slice(start, start + batchSize);
    const validForChunk: Array<{
      url: string;
      indices: number[];
      req: Record<string, unknown>;
    }> = [];

    for (const targetUrl of chunkUrls) {
      const indices = pendingGroups.get(targetUrl) || [];
      try {
        const validated = await validateExternalUrl(targetUrl);
        validForChunk.push({
          url: targetUrl,
          indices,
          req: {
            url: validated.toString(),
            method: 'get',
            headers: sanitizeOutgoingHeaders(buildImageRequestHeaders(targetUrl, referer)),
            muteHttpExceptions: true,
            followRedirects: true,
          },
        });
      } catch {
        for (const idx of indices) {
          results[idx] = staleFallbacks[idx] || '';
        }
      }
    }

    if (validForChunk.length === 0) continue;

    if (typeof urlFetch.fetchAll === 'function' && validForChunk.length > 1) {
      try {
        const responses = urlFetch.fetchAll(validForChunk.map((item) => item.req));
        const retryItems: Array<{ url: string; indices: number[] }> = [];
        for (let k = 0; k < validForChunk.length; k++) {
          const item = validForChunk[k];
          const res = responses[k];
          if (!res) {
            retryItems.push(item);
            continue;
          }
          const code = res.getResponseCode();
          const rawBytes = res.getContent() || [];
          const { headerMap } = normalizeResponseHeaders(res);
          const detectedMime = detectImageMime(rawBytes, headerMap.get('content-type') || '');
          const cacheKey = `${item.url}|${referer}|${maxBytes}`;

          if (
            code >= 200 &&
            code < 300 &&
            rawBytes.length > 0 &&
            rawBytes.length <= maxBytes &&
            detectedMime
          ) {
            const dataUri = `data:${detectedMime};base64,${encodeRawBytesToBase64(rawBytes)}`;
            imageBase64Cache.set(cacheKey, dataUri, IMAGE_CACHE_TTL_MS, IMAGE_CACHE_STALE_MS);
            for (const idx of item.indices) {
              if (totalEncodedChars + dataUri.length <= maxTotalChars) {
                results[idx] = dataUri;
                totalEncodedChars += dataUri.length;
              }
            }
          } else if (code === 502 || code === 503 || code === 504) {
            retryItems.push(item);
          } else {
            if (
              code === 403 ||
              code === 404 ||
              code === 410 ||
              code === 413 ||
              (code >= 200 && code < 300 && !detectedMime)
            ) {
              failedImageCache.set(cacheKey, 1, FAILED_IMAGE_TTL_MS, FAILED_IMAGE_TTL_MS);
            }
            for (const idx of item.indices) {
              results[idx] = staleFallbacks[idx] || '';
            }
          }
        }
        if (
          retryItems.length > 0 &&
          retryItems.length <= 3 &&
          totalEncodedChars < maxTotalChars &&
          !isQuotaCooldownActive()
        ) {
          const g = globalThis as unknown as { Utilities?: { sleep?: (ms: number) => void } };
          g.Utilities?.sleep?.(200);
          for (const rItem of retryItems) {
            if (totalEncodedChars >= maxTotalChars || isQuotaCooldownActive()) break;
            const b64 = await fetchImageAsBase64(rItem.url, referer, maxBytes);
            for (const idx of rItem.indices) {
              if (b64 && totalEncodedChars + b64.length <= maxTotalChars) {
                results[idx] = b64;
                totalEncodedChars += b64.length;
              } else {
                results[idx] = staleFallbacks[idx] || '';
              }
            }
          }
        } else {
          for (const rItem of retryItems) {
            for (const idx of rItem.indices) {
              results[idx] = staleFallbacks[idx] || '';
            }
          }
        }
        continue;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err ?? '');
        if (isUrlFetchQuotaError(msg)) {
          tripQuotaCooldown();
          break;
        }
        // fallback to sequential if fetchAll fails on a non-quota error
      }
    }

    for (const item of validForChunk) {
      if (totalEncodedChars >= maxTotalChars || isQuotaCooldownActive()) break;
      const b64 = await fetchImageAsBase64(item.url, referer, maxBytes);
      for (const idx of item.indices) {
        if (b64 && totalEncodedChars + b64.length <= maxTotalChars) {
          results[idx] = b64;
          totalEncodedChars += b64.length;
        }
      }
    }
  }

  return results;
}

export async function attachBase64Thumbnails<T extends { thumbnail: string }>(
  items: T[],
  concurrency = 16,
  referer = 'https://njavtv.com/',
): Promise<T[]> {
  const effectiveConcurrency = Math.max(concurrency, 16);
  const results = items.map((item) => ({ ...item }));
  const urls = results.map((item) => item.thumbnail || '');
  const encoded = await fetchImagesBatchViaFetchAll(
    urls,
    referer,
    2 * 1024 * 1024,
    effectiveConcurrency,
    4_000_000,
    24,
  );
  for (let i = 0; i < results.length; i++) {
    if (encoded[i]) {
      results[i].thumbnail = encoded[i];
    }
  }
  return results;
}

export async function fetchImagesAsBase64Batch(
  urls: string[],
  referer = 'https://momon-ga.la/',
  concurrency = 16,
  maxTotalChars = 3_200_000,
): Promise<Array<{ url: string; base64: string }>> {
  const encoded = await fetchImagesBatchViaFetchAll(
    urls,
    referer,
    8 * 1024 * 1024,
    Math.max(concurrency, 12),
    maxTotalChars,
  );
  return urls
    .map((url, idx) => ({
      url,
      base64: encoded[idx] || '',
    }))
    .filter((entry) => entry.base64.length > 0);
}

function isCloudflareChallenge(
  status: number,
  cfMitigated: string,
  html: string,
): boolean {
  if (cfMitigated === 'challenge') return true;
  if (status === 403 || status === 503) {
    if (
      html.includes('Just a moment...') ||
      html.includes('challenges.cloudflare.com') ||
      html.includes('_cf_chl_opt')
    ) {
      return true;
    }
  }
  return false;
}

export const DEFAULT_ALLOWED_SITE_HOSTS = [
  'njavtv.com',
  'www.njavtv.com',
  'missav.ws',
  'www.missav.ws',
  'missav.ai',
  'www.missav.ai',
  'missav.com',
  'www.missav.com',
  'javgg.net',
  'www.javgg.net',
  '123av.com',
  'www.123av.com',
  'xvideos.com',
  'www.xvideos.com',
  'jable.tv',
  'www.jable.tv',
  'jp.xsz-av.com',
  'xsz-av.com',
  'www.xsz-av.com',
  'h-ken.net',
  'www.h-ken.net',
  'min-h.com',
  'www.min-h.com',
  'twrank.net',
  'www.twrank.net',
  'momon-ga.la',
  'www.momon-ga.la',
  'momon-ga.com',
  'www.momon-ga.com',
  'momon-ga.me',
  'momonga-km.com',
  'www.momonga-km.com',
  'doujin-assets.dmm.co.jp',
  'pics.dmm.co.jp',
  'nukibooks.com',
  'www.nukibooks.com',
  'gazou.nukibooks.com',
  'pashalism.com',
  'www.pashalism.com',
  'eropuru.com',
  'www.eropuru.com',
  'jp.pornhub.com',
  'www.pornhub.com',
  'pornhub.com',
  'mangaraw.co.uk',
  'www.mangaraw.co.uk',
  'api.mangarw.com',
  'stripchat.com',
  'www.stripchat.com',
  'stripchat.app',
  'stripchat.nl',
  'stripchatgirls.com',
  'po-kaki-to.com',
  'www.po-kaki-to.com',
  'img.po-kaki-to.com',
  'movie.po-kaki-to.com',
  'movie2.po-kaki-to.com',
  'f2-movie.po-kaki-to.com',
  'api.asmr-200.com',
  'api.asmr.one',
  'asmr-200.com',
  'asmr.one',
  'raw.kiko-play-niptan.one',
  'kiko-play-niptan.one',
  'dlsite.jp',
  'img.dlsite.jp',
  'rule34video.com',
  'www.rule34video.com',
  'eporner.com',
  'www.eporner.com',
  'gvideo.eporner.com',
  'imggen.eporner.com',
  'jp.xhamster.com',
  'xhamster.com',
  'www.xhamster.com',
  'xhcdn.com',
  'twidouga.net',
  'www.twidouga.net',
  'video.twimg.com',
  'pbs.twimg.com',
  'api.redgifs.com',
  'redgifs.com',
  'www.redgifs.com',
  'media.redgifs.com',
  'xbooru.com',
  'img.xbooru.com',
  'yande.re',
  'files.yande.re',
  'assets.yande.re',
  'nhentai.net',
  'i.nhentai.net',
  't.nhentai.net',
  'e-hentai.org',
  'ehgt.org',
  'hath.network',
  'www.pixiv.net',
  'pixiv.net',
  'i.pximg.net',
  's.pximg.net',
  'kakuyomu.jp',
  'www.kakuyomu.jp',
  'api.syosetu.com',
];

export const ALL_ALLOWED_SITE_HOSTS = DEFAULT_ALLOWED_SITE_HOSTS;

const SAFE_AUDIO_MIME_RE = /^(audio\/(mpeg|mp3|wav|x-wav|wave|aac|mp4|x-m4a|ogg|opus|flac|webm)|video\/mp4|application\/octet-stream)/i;

function guessAudioMimeFromUrl(rawUrl: string): string {
  const clean = rawUrl.split(/[?#]/)[0].toLowerCase();
  if (clean.endsWith('.wav')) return 'audio/wav';
  if (clean.endsWith('.m4a') || clean.endsWith('.aac')) return 'audio/mp4';
  if (clean.endsWith('.ogg') || clean.endsWith('.opus')) return 'audio/ogg';
  if (clean.endsWith('.flac')) return 'audio/flac';
  if (clean.endsWith('.webm')) return 'audio/webm';
  return 'audio/mpeg';
}

export async function fetchAudioBase64Chunk(
  audioUrl: string,
  opts: { start?: number; chunkSize?: number; referer?: string; userAgent?: string } = {},
): Promise<{
  ok: boolean;
  status: number;
  base64: string;
  mimeType: string;
  start: number;
  end: number;
  totalBytes: number;
  hasMore: boolean;
  error?: string;
}> {
  const validated = await validateExternalUrl(audioUrl);
  const start = Math.max(0, Math.floor(opts.start ?? 0));
  const chunkSize = Math.max(256 * 1024, Math.min(opts.chunkSize ?? 2 * 1024 * 1024, 3 * 1024 * 1024));
  const reqEnd = start + chunkSize - 1;
  const headers: Record<string, string> = {
    'User-Agent': opts.userAgent?.trim() || DEFAULT_USER_AGENT,
    Accept: 'audio/*,*/*;q=0.8',
    Range: `bytes=${start}-${reqEnd}`,
  };
  if (opts.referer) headers.Referer = opts.referer;

  const res = await callGasFetchBridge({
    url: validated.toString(),
    headers,
    timeout: 25,
    maxBytes: 12 * 1024 * 1024,
    asBase64: true,
  });

  if (!res.ok && res.status !== 206) {
    return {
      ok: false,
      status: res.status || 502,
      base64: '',
      mimeType: '',
      start,
      end: start,
      totalBytes: 0,
      hasMore: false,
      error: res.error || `音声データの取得に失敗しました (HTTP ${res.status})`,
    };
  }

  const rawMime = (res.contentType || '').split(';')[0].trim().toLowerCase();
  const mimeType =
    rawMime && SAFE_AUDIO_MIME_RE.test(rawMime) && rawMime !== 'application/octet-stream'
      ? rawMime
      : guessAudioMimeFromUrl(validated.toString());

  const bufLen = res.byteLength ?? res.buffer.length;
  let totalBytes = bufLen;
  let actualStart = start;
  let actualEnd = start + bufLen - 1;
  let outBase64 = res.base64 || res.buffer.toString('base64');

  if (res.status === 206 && res.contentRange) {
    const m = res.contentRange.match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)/i);
    if (m) {
      actualStart = Number.parseInt(m[1], 10);
      actualEnd = Number.parseInt(m[2], 10);
      totalBytes = m[3] === '*' ? actualEnd + 1 : Number.parseInt(m[3], 10);
    }
  } else {
    const rawBuf = res.buffer.length > 0 ? res.buffer : Buffer.from(outBase64, 'base64');
    totalBytes = rawBuf.length;
    if (start > 0 && start < rawBuf.length) {
      const sliced = rawBuf.subarray(start, Math.min(rawBuf.length, start + chunkSize));
      outBase64 = sliced.toString('base64');
      actualStart = start;
      actualEnd = start + sliced.length - 1;
    } else if (rawBuf.length > chunkSize) {
      const sliced = rawBuf.subarray(0, chunkSize);
      outBase64 = sliced.toString('base64');
      actualStart = 0;
      actualEnd = sliced.length - 1;
    } else {
      actualStart = 0;
      actualEnd = Math.max(0, rawBuf.length - 1);
    }
  }

  const hasMore = outBase64.length > 0 && actualEnd + 1 < totalBytes;
  return {
    ok: true,
    status: 200,
    base64: outBase64,
    mimeType,
    start: actualStart,
    end: actualEnd,
    totalBytes,
    hasMore,
  };
}

export async function fetchTargetPage(
  targetUrl: string,
  options: FetchPageOptions & { allowedHosts?: string[] } = {},
): Promise<FetchPageResult> {
  const validatedTarget = await validateExternalUrl(targetUrl, {
    allowedHosts: options.allowedHosts ?? DEFAULT_ALLOWED_SITE_HOSTS,
    requireHttps: true,
  });

  const customUserAgent = sanitizeHeaderValue(options.userAgent, 512);
  const customCookie = sanitizeHeaderValue(options.cookie, 4096);
  const targetHost = validatedTarget.hostname.toLowerCase();
  const cachedCf = !customCookie ? getCfSessionForHost(targetHost) : null;
  const userAgent = customUserAgent || cachedCf?.userAgent || DEFAULT_USER_AGENT;
  const activeCookie = customCookie || cachedCf?.cookie || '';

  const buildBrowserHeaders = (ua: string, cookieVal: string): Record<string, string> => {
    const hdrs: Record<string, string> = {
      'User-Agent': ua,
      Accept:
        'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
      'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
      'Cache-Control': 'max-age=0',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'none',
      'Sec-Fetch-User': '?1',
      'Upgrade-Insecure-Requests': '1',
    };
    if (ua === DEFAULT_USER_AGENT) {
      hdrs['Sec-CH-UA'] = '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"';
      hdrs['Sec-CH-UA-Mobile'] = '?0';
      hdrs['Sec-CH-UA-Platform'] = '"Windows"';
    }
    if (cookieVal) {
      hdrs.Cookie = cookieVal;
    }
    return hdrs;
  };

  let solverEndpoint = '';
  const propSolver = getScriptProperty('FLARESOLVERR_URL');
  if (options.flareSolverrUrl && options.flareSolverrUrl.trim()) {
    const validatedSolver = await validateExternalUrl(options.flareSolverrUrl.trim());
    solverEndpoint = validatedSolver.toString();
  } else if (propSolver) {
    solverEndpoint = propSolver;
  }

  if (cachedCf) {
    const fastRes = await callGasFetchBridge({
      url: validatedTarget.toString(),
      headers: buildBrowserHeaders(userAgent, cachedCf.cookie),
      timeout: 15,
      maxBytes: 8 * 1024 * 1024,
      asText: true,
    });
    const fastHtml = fastRes.text ?? '';
    if (fastRes.ok && !isCloudflareChallenge(fastRes.status, fastRes.cfMitigated, fastHtml)) {
      return {
        ok: true,
        status: fastRes.status,
        html: fastHtml,
        finalUrl: fastRes.finalUrl || validatedTarget.toString(),
        cloudflareBlocked: false,
        viaFlareSolverr: Boolean(solverEndpoint),
        setCookie: fastRes.setCookie || cachedCf.cookie,
      };
    }
    cfSessionCache.delete(targetHost);
  }

  if (solverEndpoint) {
    try {
      const solverRes = await fetch(solverEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cmd: 'request.get',
          url: validatedTarget.toString(),
          maxTimeout: 35000,
        }),
      });

      if (solverRes.ok) {
        const data = (await solverRes.json()) as {
          status?: string;
          solution?: {
            url?: string;
            status?: number;
            response?: string;
            userAgent?: string;
            cookies?: Array<{ name?: string; value?: string }>;
          };
        };

        if (data.status === 'ok' && data.solution?.response) {
          if (Array.isArray(data.solution.cookies) && data.solution.cookies.length > 0) {
            const cookiePairs = data.solution.cookies
              .filter((c) => c?.name && c?.value)
              .map((c) => `${c.name}=${c.value}`)
              .join('; ')
              .slice(0, 4096);
            if (cookiePairs) {
              cfSessionCache.set(
                targetHost,
                {
                  cookie: cookiePairs,
                  userAgent: data.solution.userAgent?.trim() || userAgent,
                  expiresAt: Date.now() + 20 * 60 * 1000,
                },
                20 * 60 * 1000,
                20 * 60 * 1000,
              );
            }
          }
          return {
            ok: true,
            status: data.solution.status ?? 200,
            html: data.solution.response,
            finalUrl: data.solution.url ?? validatedTarget.toString(),
            cloudflareBlocked: false,
            viaFlareSolverr: true,
          };
        }
      }
    } catch (err) {
      return {
        ok: false,
        status: 502,
        html: '',
        finalUrl: validatedTarget.toString(),
        cloudflareBlocked: false,
        viaFlareSolverr: true,
        error: `FlareSolverr接続エラー: ${err instanceof Error ? err.message : '接続できませんでした'}`,
      };
    }
  }

  const headers = buildBrowserHeaders(userAgent, activeCookie);

  let res = await callGasFetchBridge({
    url: validatedTarget.toString(),
    headers,
    timeout: 15,
    maxBytes: 8 * 1024 * 1024,
    asText: true,
  });

  let html = res.text ?? '';
  let cfBlocked = isCloudflareChallenge(res.status, res.cfMitigated, html);

  const isTransientStatus =
    res.status === 502 ||
    res.status === 503 ||
    res.status === 504;

  if (!cfBlocked && isTransientStatus && !isQuotaCooldownActive() && !isUrlFetchQuotaError(res.error || '')) {
    const g = globalThis as unknown as { Utilities?: { sleep?: (ms: number) => void } };
    g.Utilities?.sleep?.(400);
    res = await callGasFetchBridge({
      url: validatedTarget.toString(),
      headers,
      timeout: 15,
      maxBytes: 8 * 1024 * 1024,
      asText: true,
    });
    html = res.text ?? '';
    cfBlocked = isCloudflareChallenge(res.status, res.cfMitigated, html);
  }

  if (cfBlocked) {
    return {
      ok: false,
      status: res.status,
      html: '',
      finalUrl: res.finalUrl || validatedTarget.toString(),
      cloudflareBlocked: true,
      viaFlareSolverr: false,
      error: `${validatedTarget.hostname} が Cloudflare Managed Challenge (${res.status}) を返しました。接続設定から FlareSolverr またはブラウザ取得の Cookie (cf_clearance) と User-Agent を設定してご利用ください。`,
    };
  }

  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      html: '',
      finalUrl: res.finalUrl || validatedTarget.toString(),
      cloudflareBlocked: false,
      viaFlareSolverr: false,
      error: res.error
        ? `対象サイト取得エラー: ${res.error}`
        : `対象サイトが HTTP ${res.status} を返しました`,
    };
  }

  return {
    ok: true,
    status: res.status,
    html,
    finalUrl: res.finalUrl || validatedTarget.toString(),
    cloudflareBlocked: false,
    viaFlareSolverr: false,
    setCookie: res.setCookie,
  };
}

const MISSAV_MIRROR_BASES = [
  'https://missav.ws',
  'https://missav.ai',
  'https://missav.com',
];

export function normalizeSourceSite(rawSite?: unknown): SourceSite {
  return String(rawSite ?? '').trim().toLowerCase() === 'missav' ? 'missav' : 'njavtv';
}

export async function fetchSitePath(
  site: SourceSite,
  sitePath: string,
  options: FetchPageOptions = {},
): Promise<FetchPageResult> {
  const cleanPath = sitePath.startsWith('/') ? sitePath : `/${sitePath}`;
  const bases = site === 'missav' ? MISSAV_MIRROR_BASES : ['https://njavtv.com'];
  let lastResult: FetchPageResult | null = null;
  for (const base of bases) {
    const res = await fetchTargetPage(`${base}${cleanPath}`, options);
    lastResult = res;
    if (res.ok) return res;
    if (res.status === 429 || isUrlFetchQuotaError(res.error || '') || isQuotaCooldownActive()) {
      break;
    }
  }
  return (
    lastResult ?? {
      ok: false,
      status: 502,
      html: '',
      finalUrl: `${bases[0]}${cleanPath}`,
      cloudflareBlocked: false,
      viaFlareSolverr: false,
      error: '対象サイトの取得に失敗しました',
    }
  );
}

function evalJsFuckDigits(expr: string): number {
  let s = expr.trim().replace(/^\+\(/, '').replace(/\)$/, '');
  if (s.startsWith('(') && s.endsWith(')')) s = s.slice(1, -1);
  const parts = s.split(/\)\+\(/);
  const digits = parts
    .map((p) => {
      const c = p.replace(/^\(/, '').replace(/\)$/, '');
      if (/^\+!\[\](?:\+\[\])?$/.test(c)) return '0';
      const ones = (c.match(/!\+\[\]/g) || []).length + (c.match(/!!\[\]/g) || []).length;
      return String(ones);
    })
    .join('');
  return Number.parseInt(digits, 10) || 0;
}

function solveHkenWsidchkChallenge(html: string): {
  action: string;
  id: string;
  ts: string;
  wsidchk: string;
  pdata: string;
} | null {
  if (!html.includes('wsidchk')) return null;
  const bM = html.match(/var b=\[((?:"[^"]*"|'[^']*'|,|\s)+)\]/);
  const rotM = html.match(/\}\(a0V,(0x[0-9a-f]+|\d+)\)\)/);
  const offM = html.match(/a=a-(0x[0-9a-f]+|\d+)/);
  const exprM = html.match(/var a=([^;]+);if\(a===m\)break/);
  if (!bM || !rotM || !offM || !exprM) return null;

  const rawTokens = bM[1].match(/'([^']*)'|"([^"]*)"/g);
  if (!rawTokens || rawTokens.length === 0) return null;
  const arr = rawTokens.map((x) => x.slice(1, -1));
  const offset = Number.parseInt(offM[1], 16);
  const target = Number.parseInt(rotM[1], 16);

  const hMap: Record<string, number> = {};
  const m1 = html.match(/var a0h=\{([^}]+)\}/);
  if (m1) {
    for (const pair of m1[1].split(',')) {
      const [k, v] = pair.split(':');
      if (k && v) hMap[k.trim()] = Number.parseInt(v.trim(), 16);
    }
  }
  const dMap: Record<string, number> = {};
  const m2 = html.match(/var a0d=\{([^}]+)\}/);
  if (m2) {
    for (const pair of m2[1].split(',')) {
      const [k, v] = pair.split(':');
      if (k && v) dMap[k.trim()] = Number.parseInt(v.trim(), 16);
    }
  }

  let rot = 0;
  for (let r = 0; r < arr.length; r++) {
    let ok = true;
    let s = exprM[1]
      .replace(/x\(a0h\.([a-zA-Z0-9_]+)\)/g, (_, k: string) => `P(${hMap[k] ?? 0})`)
      .replace(/x\((0x[0-9a-f]+)\)/g, (_, h: string) => `P(${Number.parseInt(h, 16)})`);
    s = s.replace(/parseInt\(P\((\d+)\)\)/g, (_, idxStr: string) => {
      const idx = (Number(idxStr) - offset + r + arr.length * 10) % arr.length;
      const val = Number.parseInt(arr[idx], 10);
      if (!Number.isFinite(val)) ok = false;
      return String(val);
    });
    if (!ok) continue;
    let sum = 0;
    const clean = s.replace(/--/g, '+').replace(/\+-/g, '-');
    for (const t of clean.match(/[+-]?(?:\([^)]+\)|[^+-])+/g) || []) {
      let prod = 1;
      for (const mp of t.split('*')) {
        const [n, d] = mp.replace(/[()]/g, '').split('/');
        prod *= d ? Number(n) / Number(d) : Number(n);
      }
      sum += prod;
    }
    if (Math.round(sum) === target) {
      rot = r;
      break;
    }
  }

  const lookup = (tok: string): string => {
    if (/^0x[0-9a-f]+$/i.test(tok)) {
      const idx = (Number.parseInt(tok, 16) - offset + rot + arr.length * 10) % arr.length;
      return arr[idx] ?? '';
    }
    const prop = tok.split('.')[1];
    if (prop && dMap[prop] !== undefined) {
      const idx = (dMap[prop] - offset + rot + arr.length * 10) % arr.length;
      return arr[idx] ?? '';
    }
    return '';
  };

  const mM = html.match(/\bm=\+(\(\([^;]+?\)\)),V=/);
  const iM = html.match(/,I=\+(\(\([^;]+?\)\)),M=/);
  if (!mM || !iM) return null;
  const wsidchk = evalJsFuckDigits(`+(${mM[1]})`) + evalJsFuckDigits(`+(${iM[1]})`);

  const elseIdx = html.indexOf("else V['id']");
  const eb = elseIdx >= 0 ? html.slice(elseIdx) : html;
  const tsM = eb.match(/G\[[^\]]+\]='(\d+)'/);
  const rM = html.match(/R=['"]([^"']+)['"]/);
  const qM = html.match(/Q=['"]([^"']+)['"]/);
  const idExprM = eb.match(/='id',Z\[[^\]]+\]=([^,]+),Z\[/);
  if (!tsM || !idExprM) return null;

  let idVal = '';
  for (const rawPart of idExprM[1].split('+')) {
    const p = rawPart.trim();
    const em = p.match(/^[a-zA-Z0-9_]+\(([^)]+)\)$/);
    if (em) idVal += lookup(em[1]);
    else if (/^['"].*['"]$/.test(p)) idVal += p.slice(1, -1);
  }
  if (!idVal) return null;

  return {
    action: rM ? rM[1] : '/z0f76a1d14fd21a8fb5fd0d03e0fdc3d3cedae52f',
    id: idVal,
    ts: tsM[1],
    wsidchk: String(wsidchk),
    pdata: qM ? qM[1] : encodeURIComponent('https://www.h-ken.net/txt/'),
  };
}

export async function fetchHkenPage(
  targetUrl: string,
  options: FetchPageOptions & { method?: 'GET' | 'POST'; body?: string } = {},
): Promise<FetchPageResult> {
  const validated = await validateExternalUrl(targetUrl, {
    allowedHosts: ['www.h-ken.net', 'h-ken.net'],
    requireHttps: true,
  });

  if (
    options.flareSolverrUrl &&
    options.flareSolverrUrl.trim() &&
    (!options.method || options.method === 'GET')
  ) {
    return fetchTargetPage(validated.toString(), options);
  }

  const ua = options.userAgent?.trim() || DEFAULT_USER_AGENT;
  const doRequest = async (cookie: string) => {
    const hdrs: Record<string, string> = {
      'User-Agent': ua,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
      Referer: 'https://www.h-ken.net/txt/',
    };
    if (cookie) hdrs.Cookie = cookie;
    if (options.method === 'POST') {
      hdrs['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    return callGasFetchBridge({
      url: validated.toString(),
      headers: hdrs,
      method: options.method ?? 'GET',
      body: options.body,
      timeout: 15,
      maxBytes: 8 * 1024 * 1024,
      asText: true,
    });
  };

  const cachedCookie = hkenCookieCache.get('cookie');
  if (cachedCookie && Date.now() - cachedCookie.value.fetchedAt < 45 * 60 * 1000) {
    const cachedRes = await doRequest(cachedCookie.value.cookie);
    const cachedHtml = cachedRes.text ?? '';
    if (cachedRes.ok && !cachedHtml.includes('wsidchk')) {
      return {
        ok: true,
        status: cachedRes.status,
        html: cachedHtml,
        finalUrl: cachedRes.finalUrl || validated.toString(),
        cloudflareBlocked: false,
        viaFlareSolverr: false,
      };
    }
  }

  const seedUrl = options.method === 'POST' ? 'https://www.h-ken.net/txt/' : validated.toString();
  const seedRes = await callGasFetchBridge({
    url: seedUrl,
    headers: {
      'User-Agent': ua,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
    },
    timeout: 15,
    maxBytes: 4 * 1024 * 1024,
    asText: true,
  });
  const seedHtml = seedRes.text ?? '';

  if (!seedHtml.includes('wsidchk')) {
    if (isCloudflareChallenge(seedRes.status, seedRes.cfMitigated, seedHtml)) {
      if (options.flareSolverrUrl && options.flareSolverrUrl.trim()) {
        const solvedCf = await fetchTargetPage(seedUrl, options);
        if (solvedCf.ok && options.method === 'POST') {
          const cfSess = getCfSessionForHost('www.h-ken.net');
          const finalRes = await doRequest(cfSess?.cookie || '');
          const finalHtml = finalRes.text ?? '';
          if (finalRes.ok && !finalHtml.includes('wsidchk')) {
            return {
              ok: true,
              status: finalRes.status,
              html: finalHtml,
              finalUrl: finalRes.finalUrl || validated.toString(),
              cloudflareBlocked: false,
              viaFlareSolverr: true,
            };
          }
        }
        return solvedCf;
      }
      return {
        ok: false,
        status: seedRes.status || 403,
        html: '',
        finalUrl: seedRes.finalUrl || validated.toString(),
        cloudflareBlocked: true,
        viaFlareSolverr: false,
        error: 'Cloudflare 保護により h-ken.net の取得がブロックされました',
      };
    }

    if (seedRes.ok) {
      if (seedRes.setCookie) {
        hkenCookieCache.set(
          'cookie',
          { cookie: seedRes.setCookie, fetchedAt: Date.now() },
          45 * 60 * 1000,
          45 * 60 * 1000,
        );
      }
      if (options.method !== 'POST') {
        return {
          ok: true,
          status: seedRes.status,
          html: seedHtml,
          finalUrl: seedRes.finalUrl || validated.toString(),
          cloudflareBlocked: false,
          viaFlareSolverr: false,
        };
      }
      const postRes = await doRequest(seedRes.setCookie || '');
      const postHtml = postRes.text ?? '';
      if (postRes.ok && !postHtml.includes('wsidchk')) {
        if (postRes.setCookie) {
          hkenCookieCache.set(
            'cookie',
            { cookie: postRes.setCookie, fetchedAt: Date.now() },
            45 * 60 * 1000,
            45 * 60 * 1000,
          );
        }
        return {
          ok: true,
          status: postRes.status,
          html: postHtml,
          finalUrl: postRes.finalUrl || validated.toString(),
          cloudflareBlocked: false,
          viaFlareSolverr: false,
        };
      }
      if (!postHtml.includes('wsidchk')) {
        const cfBlocked = isCloudflareChallenge(postRes.status, postRes.cfMitigated, postHtml);
        return {
          ok: false,
          status: postRes.status || 502,
          html: '',
          finalUrl: postRes.finalUrl || validated.toString(),
          cloudflareBlocked: cfBlocked,
          viaFlareSolverr: false,
          error: cfBlocked
            ? 'Cloudflare 保護により h-ken.net の検索がブロックされました'
            : `h-ken.net 取得エラー (HTTP ${postRes.status})`,
        };
      }
    }
  }

  const solved = solveHkenWsidchkChallenge(seedHtml);
  if (!solved) {
    return {
      ok: false,
      status: seedRes.status || 502,
      html: '',
      finalUrl: validated.toString(),
      cloudflareBlocked: isCloudflareChallenge(seedRes.status, seedRes.cfMitigated, seedHtml),
      viaFlareSolverr: false,
      error: 'h-ken.net のチャレンジ解決に失敗しました',
    };
  }

  const qs = new URLSearchParams({
    wsidchk: solved.wsidchk,
    pdata: solved.pdata,
    id: solved.id,
    ts: solved.ts,
    cttl: '0',
  });
  const submitUrl = `https://www.h-ken.net${solved.action}?${qs.toString()}`;
  const submitRes = await callGasFetchBridge({
    url: submitUrl,
    headers: {
      'User-Agent': ua,
      Referer: seedUrl,
    },
    timeout: 15,
    maxBytes: 2 * 1024 * 1024,
    maxRedirects: 0,
  });

  const cookie = submitRes.setCookie || '';
  if (!cookie) {
    return {
      ok: false,
      status: 502,
      html: '',
      finalUrl: validated.toString(),
      cloudflareBlocked: false,
      viaFlareSolverr: false,
      error: 'h-ken.net の認証 Cookie を取得できませんでした',
    };
  }

  hkenCookieCache.set(
    'cookie',
    { cookie, fetchedAt: Date.now() },
    45 * 60 * 1000,
    45 * 60 * 1000,
  );
  const finalRes = await doRequest(cookie);
  const finalHtml = finalRes.text ?? '';
  if (!finalRes.ok || finalHtml.includes('wsidchk')) {
    return {
      ok: false,
      status: finalRes.status || 502,
      html: '',
      finalUrl: finalRes.finalUrl || validated.toString(),
      cloudflareBlocked: false,
      viaFlareSolverr: false,
      error: `h-ken.net 取得エラー (HTTP ${finalRes.status})`,
    };
  }

  return {
    ok: true,
    status: finalRes.status,
    html: finalHtml,
    finalUrl: finalRes.finalUrl || validated.toString(),
    cloudflareBlocked: false,
    viaFlareSolverr: false,
  };
}
