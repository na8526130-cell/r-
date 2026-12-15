import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SourceSite } from '../types.ts';
import { MemoryLruCache } from './cache.ts';
import { validateExternalUrl } from './security.ts';

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const imageBase64Cache = new MemoryLruCache<string>({
  maxEntries: 600,
  maxTotalBytes: 85 * 1024 * 1024,
  maxSingleEntryBytes: 12 * 1024 * 1024,
});

const cfSessionCache = new Map<
  string,
  { cookie: string; userAgent: string; expiresAt: number }
>();

function sanitizeHeaderValue(raw?: string, maxLen = 4096): string {
  if (!raw) return '';
  return raw.replace(/[\r\n]+/g, ' ').trim().slice(0, maxLen);
}

export function getCfSessionForHost(hostname: string): { cookie: string; userAgent: string } | null {
  const key = hostname.toLowerCase();
  const hit = cfSessionCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    cfSessionCache.delete(key);
    return null;
  }
  return { cookie: hit.cookie, userAgent: hit.userAgent };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_SCRIPT = path.resolve(__dirname, 'http_bridge.py');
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
  error?: string;
}

interface BridgeDaemonState {
  child: ChildProcess;
  port: number;
  token: string;
}

let activeDaemon: BridgeDaemonState | null = null;
let startingDaemonPromise: Promise<BridgeDaemonState> | null = null;
let pythonBridgeUnavailable = Boolean(
  process.env.VERCEL || process.env.DISABLE_PYTHON_BRIDGE === '1',
);

const STRIPPED_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
]);

interface BridgeRequestPayload {
  url: string;
  headers: Record<string, string>;
  timeout?: number;
  maxBytes?: number;
  method?: 'GET' | 'POST';
  body?: string;
  maxRedirects?: number;
}

async function callNodeFetchBridge(payload: BridgeRequestPayload): Promise<BridgeBinaryResult> {
  let currentUrl = payload.url;
  let reqMethod: 'GET' | 'POST' = payload.method === 'POST' ? 'POST' : 'GET';
  let reqBody: string | undefined =
    payload.body && reqMethod === 'POST' ? payload.body : undefined;
  const maxRedirects = Math.max(0, Math.min(payload.maxRedirects ?? 4, 8));
  const maxBytes = Math.min(payload.maxBytes ?? 20 * 1024 * 1024, 128 * 1024 * 1024);
  const timeoutMs = Math.min(payload.timeout ?? 15, 60) * 1000;

  const safeHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(payload.headers || {})) {
    if (typeof k === 'string' && typeof v === 'string') {
      if (!STRIPPED_REQUEST_HEADERS.has(k.toLowerCase())) {
        safeHeaders[k] = v;
      }
    }
  }

  const collectedCookies: string[] = [];

  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      await validateExternalUrl(currentUrl);

      const res = await fetch(currentUrl, {
        method: reqMethod,
        headers: safeHeaders,
        body: reqBody,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });

      const hdrWithSetCookie = res.headers as Headers & { getSetCookie?: () => string[] };
      const setCookies =
        typeof hdrWithSetCookie.getSetCookie === 'function'
          ? hdrWithSetCookie.getSetCookie()
          : res.headers.get('set-cookie')
            ? [res.headers.get('set-cookie') as string]
            : [];
      for (const sc of setCookies) {
        const pair = sc.split(';')[0].trim();
        if (pair && !collectedCookies.includes(pair)) {
          collectedCookies.push(pair);
        }
      }

      const cookieStr = collectedCookies.join('; ').slice(0, 1024);
      const contentType = res.headers.get('content-type') || '';
      const contentRange = res.headers.get('content-range') || '';
      const acceptRanges = res.headers.get('accept-ranges') || '';
      const cfMitigated = res.headers.get('cf-mitigated') || '';

      if (maxRedirects > 0 && [301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get('location') || '';
        await res.body?.cancel().catch(() => {});
        if (loc) {
          currentUrl = new URL(loc, currentUrl).toString();
          if ([301, 302, 303].includes(res.status)) {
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

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      if (res.body) {
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            totalBytes += value.byteLength;
            if (totalBytes > maxBytes) {
              await reader.cancel().catch(() => {});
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
            chunks.push(Buffer.from(value));
          }
        }
      }

      const buf = chunks.length > 0 ? Buffer.concat(chunks, totalBytes) : Buffer.alloc(0);
      const ok = res.status >= 200 && res.status < 300;
      return {
        ok,
        status: res.status,
        finalUrl: currentUrl,
        contentType,
        contentRange,
        acceptRanges,
        cfMitigated,
        setCookie: cookieStr,
        buffer: buf,
        error: ok ? undefined : `HTTP ${res.status}`,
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
    return {
      ok: false,
      status: 502,
      finalUrl: currentUrl,
      contentType: '',
      cfMitigated: '',
      setCookie: collectedCookies.join('; ').slice(0, 1024),
      buffer: Buffer.alloc(0),
      error: err instanceof Error ? err.message : 'Fetch failed',
    };
  }
}

function ensureBridgeDaemon(): Promise<BridgeDaemonState> {
  if (activeDaemon && activeDaemon.child.exitCode === null && !activeDaemon.child.killed) {
    return Promise.resolve(activeDaemon);
  }

  if (startingDaemonPromise) {
    return startingDaemonPromise;
  }

  startingDaemonPromise = new Promise<BridgeDaemonState>((resolve, reject) => {
    const token = crypto.randomBytes(32).toString('hex');
    const child = spawn('python3', [BRIDGE_SCRIPT, '--daemon'], {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let resolved = false;
    let stdoutBuf = '';
    let stderrBuf = '';

    const cleanup = () => {
      if (activeDaemon?.child === child) {
        activeDaemon = null;
      }
      startingDaemonPromise = null;
    };

    child.stdout.on('data', (chunk: Buffer) => {
      if (resolved) return;
      stdoutBuf += chunk.toString('utf8');
      const nlIdx = stdoutBuf.indexOf('\n');
      if (nlIdx !== -1) {
        try {
          const line = stdoutBuf.slice(0, nlIdx).trim();
          const info = JSON.parse(line) as { port?: number };
          if (!info.port) {
            throw new Error('Bridge port missing');
          }
          resolved = true;
          activeDaemon = { child, port: info.port, token };
          startingDaemonPromise = null;
          resolve(activeDaemon);
        } catch (err) {
          resolved = true;
          cleanup();
          child.kill('SIGTERM');
          reject(err);
        }
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBuf.length < 2048) {
        stderrBuf += chunk.toString('utf8');
      }
    });

    child.on('error', (err) => {
      cleanup();
      if (!resolved) {
        resolved = true;
        reject(err);
      }
    });

    child.on('exit', () => {
      cleanup();
      if (!resolved) {
        resolved = true;
        reject(new Error(stderrBuf || 'Python bridge exited unexpectedly'));
      }
    });

    child.stdin.write(JSON.stringify({ token }) + '\n');
  });

  return startingDaemonPromise;
}

async function callPythonBridge(payload: BridgeRequestPayload): Promise<BridgeBinaryResult> {
  if (
    pythonBridgeUnavailable ||
    process.env.VERCEL ||
    process.env.DISABLE_PYTHON_BRIDGE === '1'
  ) {
    return callNodeFetchBridge(payload);
  }

  try {
    const daemon = await ensureBridgeDaemon();
    const res = await fetch(`http://127.0.0.1:${daemon.port}/fetch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Bridge-Token': daemon.token,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(((payload.timeout ?? 15) + 5) * 1000),
    });

    const buf = Buffer.from(await res.arrayBuffer());
    return {
      ok: res.headers.get('x-bridge-ok') === '1',
      status: Number.parseInt(res.headers.get('x-upstream-status') ?? String(res.status), 10) || 502,
      finalUrl: res.headers.get('x-upstream-final-url') || payload.url,
      contentType: res.headers.get('x-upstream-content-type') || '',
      contentRange: res.headers.get('x-upstream-content-range') || '',
      acceptRanges: res.headers.get('x-upstream-accept-ranges') || '',
      cfMitigated: res.headers.get('x-upstream-cf-mitigated') || '',
      setCookie: res.headers.get('x-upstream-set-cookie') || '',
      buffer: buf,
      error: res.headers.get('x-bridge-error') || undefined,
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    const msg = err instanceof Error ? err.message : '';
    if (
      code === 'ENOENT' ||
      msg.includes('ENOENT') ||
      msg.includes('Python bridge exited unexpectedly')
    ) {
      pythonBridgeUnavailable = true;
      return callNodeFetchBridge(payload);
    }
    return {
      ok: false,
      status: 502,
      finalUrl: payload.url,
      contentType: '',
      cfMitigated: '',
      setCookie: '',
      buffer: Buffer.alloc(0),
      error: err instanceof Error ? err.message : 'Bridge communication failed',
    };
  }
}

export async function bridgeFetchBinary(
  targetUrl: string,
  headers: Record<string, string>,
  options: { timeoutSec?: number; maxBytes?: number } = {},
): Promise<BridgeBinaryResult> {
  const validated = await validateExternalUrl(targetUrl);
  return callPythonBridge({
    url: validated.toString(),
    headers,
    timeout: options.timeoutSec ?? 15,
    maxBytes: options.maxBytes ?? 20 * 1024 * 1024,
  });
}

export async function fetchDecompressedBinary(
  targetUrl: string,
  headers: Record<string, string>,
  options: { timeoutSec?: number; maxBytes?: number } = {},
): Promise<BridgeBinaryResult> {
  const validated = await validateExternalUrl(targetUrl);
  const res = await callNodeFetchBridge({
    url: validated.toString(),
    headers: {
      'Accept-Encoding': 'gzip, deflate, br',
      ...headers,
    },
    timeout: options.timeoutSec ?? 25,
    maxBytes: options.maxBytes ?? 96 * 1024 * 1024,
  });
  if (res.status >= 500 || res.status === 0) {
    return callPythonBridge({
      url: validated.toString(),
      headers,
      timeout: options.timeoutSec ?? 20,
      maxBytes: Math.min(options.maxBytes ?? 20 * 1024 * 1024, 24 * 1024 * 1024),
    });
  }
  return res;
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

  return imageBase64Cache.coalesce(cacheKey, async () => {
    const recheck = imageBase64Cache.get(cacheKey);
    if (recheck?.fresh) {
      return recheck.value;
    }

    try {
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
        // ignore URL parse error; bridgeFetchBinary validates below
      }

      const buildHdrs = (ck: string) => {
        const h: Record<string, string> = {
          'User-Agent': hostUa,
          Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
        };
        if (referer) h.Referer = referer;
        if (ck) h.Cookie = ck;
        return h;
      };

      let res = await bridgeFetchBinary(imageUrl, buildHdrs(hostCookie), {
        timeoutSec: 10,
        maxBytes,
      });

      if (res.status >= 500) {
        const validatedImg = await validateExternalUrl(imageUrl);
        res = await callNodeFetchBridge({
          url: validatedImg.toString(),
          headers: buildHdrs(hostCookie),
          timeout: 10,
          maxBytes,
        });
      }

      if (!res.ok || res.buffer.length === 0) {
        return cached?.value ?? '';
      }

      const rawMime = res.contentType.split(';')[0].trim().toLowerCase() || 'image/jpeg';
      if (!SAFE_IMAGE_MIME.test(rawMime)) {
        return cached?.value ?? '';
      }

      const dataUri = `data:${rawMime};base64,${res.buffer.toString('base64')}`;
      imageBase64Cache.set(cacheKey, dataUri, 30 * 60 * 1000, 2 * 60 * 60 * 1000);
      return dataUri;
    } catch {
      return cached?.value ?? '';
    }
  });
}

export async function attachBase64Thumbnails<T extends { thumbnail?: string }>(
  items: T[],
  concurrency = 8,
  referer = 'https://njavtv.com/',
): Promise<T[]> {
  const results = items.map((item) => ({ ...item }));
  let cursor = 0;

  const workers = Array.from({ length: Math.min(concurrency, results.length) }, async () => {
    while (cursor < results.length) {
      const idx = cursor++;
      const current = results[idx];
      if (current.thumbnail) {
        const b64 = await fetchImageAsBase64(current.thumbnail, referer);
        if (b64) {
          current.thumbnail = b64;
        }
      }
    }
  });

  await Promise.all(workers);
  return results;
}

export async function fetchImagesAsBase64Batch(
  urls: string[],
  referer = 'https://momon-ga.la/',
  concurrency = 8,
): Promise<Array<{ url: string; base64: string }>> {
  const out: Array<{ url: string; base64: string }> = urls.map((url) => ({
    url,
    base64: '',
  }));
  let cursor = 0;

  const workers = Array.from({ length: Math.min(concurrency, out.length) }, async () => {
    while (cursor < out.length) {
      const idx = cursor++;
      const target = out[idx];
      if (target.url) {
        target.base64 = await fetchImageAsBase64(target.url, referer, 8 * 1024 * 1024);
      }
    }
  });

  await Promise.all(workers);
  return out;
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

  const res = await callNodeFetchBridge({
    url: validated.toString(),
    headers,
    timeout: 25,
    maxBytes: 16 * 1024 * 1024,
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

  let totalBytes = res.buffer.length;
  let actualStart = start;
  let actualEnd = start + res.buffer.length - 1;
  let outBuf = res.buffer;

  if (res.status === 206 && res.contentRange) {
    const m = res.contentRange.match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)/i);
    if (m) {
      actualStart = Number.parseInt(m[1], 10);
      actualEnd = Number.parseInt(m[2], 10);
      totalBytes = m[3] === '*' ? actualEnd + 1 : Number.parseInt(m[3], 10);
    }
  } else {
    // Upstream ignored Range and returned 200 full body
    actualStart = start;
    if (start > 0 && start < res.buffer.length) {
      outBuf = res.buffer.subarray(start, Math.min(res.buffer.length, start + chunkSize));
      actualEnd = start + outBuf.length - 1;
    } else if (res.buffer.length > chunkSize) {
      outBuf = res.buffer.subarray(0, chunkSize);
      actualEnd = outBuf.length - 1;
    } else {
      actualStart = 0;
      actualEnd = Math.max(0, res.buffer.length - 1);
    }
    totalBytes = res.buffer.length;
  }

  const hasMore = outBuf.length > 0 && actualEnd + 1 < totalBytes;
  return {
    ok: true,
    status: 200,
    base64: outBuf.toString('base64'),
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
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'none',
      'Sec-Fetch-User': '?1',
      'Upgrade-Insecure-Requests': '1',
    };
    if (cookieVal) {
      hdrs.Cookie = cookieVal;
    }
    return hdrs;
  };

  let solverEndpoint = '';
  if (options.flareSolverrUrl && options.flareSolverrUrl.trim()) {
    const validatedSolver = await validateExternalUrl(options.flareSolverrUrl.trim());
    solverEndpoint = validatedSolver.toString();
  } else if (process.env.FLARESOLVERR_URL && process.env.FLARESOLVERR_URL.trim()) {
    solverEndpoint = process.env.FLARESOLVERR_URL.trim();
  }

  // If we already hold a cached FlareSolverr cf_clearance session for this host, try fast direct fetch first
  if (cachedCf && solverEndpoint) {
    const fastRes = await callPythonBridge({
      url: validatedTarget.toString(),
      headers: buildBrowserHeaders(userAgent, cachedCf.cookie),
      timeout: 15,
      maxBytes: 8 * 1024 * 1024,
    });
    const fastHtml = fastRes.buffer.toString('utf8');
    if (fastRes.ok && !isCloudflareChallenge(fastRes.status, fastRes.cfMitigated, fastHtml)) {
      return {
        ok: true,
        status: fastRes.status,
        html: fastHtml,
        finalUrl: fastRes.finalUrl || validatedTarget.toString(),
        cloudflareBlocked: false,
        viaFlareSolverr: true,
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
        signal: AbortSignal.timeout(40000),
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
              cfSessionCache.set(targetHost, {
                cookie: cookiePairs,
                userAgent: data.solution.userAgent?.trim() || userAgent,
                expiresAt: Date.now() + 20 * 60 * 1000,
              });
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

  let res = await callPythonBridge({
    url: validatedTarget.toString(),
    headers,
    timeout: 15,
    maxBytes: 8 * 1024 * 1024,
  });

  let html = res.buffer.toString('utf8');
  let cfBlocked = isCloudflareChallenge(res.status, res.cfMitigated, html);

  if (!cfBlocked && res.status === 503) {
    await new Promise((r) => setTimeout(r, 650));
    res = await callPythonBridge({
      url: validatedTarget.toString(),
      headers,
      timeout: 15,
      maxBytes: 8 * 1024 * 1024,
    });
    html = res.buffer.toString('utf8');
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

let hkenCookieCache: { cookie: string; fetchedAt: number } | null = null;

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

  if (options.flareSolverrUrl && options.flareSolverrUrl.trim() && (!options.method || options.method === 'GET')) {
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
    return callPythonBridge({
      url: validated.toString(),
      headers: hdrs,
      method: options.method ?? 'GET',
      body: options.body,
      timeout: 15,
      maxBytes: 8 * 1024 * 1024,
    });
  };

  if (hkenCookieCache && Date.now() - hkenCookieCache.fetchedAt < 45 * 60 * 1000) {
    const cachedRes = await doRequest(hkenCookieCache.cookie);
    const cachedHtml = cachedRes.buffer.toString('utf8');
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
  const seedRes = await callPythonBridge({
    url: seedUrl,
    headers: {
      'User-Agent': ua,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
    },
    timeout: 15,
    maxBytes: 4 * 1024 * 1024,
  });
  const seedHtml = seedRes.buffer.toString('utf8');

  if (!seedHtml.includes('wsidchk')) {
    if (isCloudflareChallenge(seedRes.status, seedRes.cfMitigated, seedHtml)) {
      if (options.flareSolverrUrl && options.flareSolverrUrl.trim()) {
        const solvedCf = await fetchTargetPage(seedUrl, options);
        if (solvedCf.ok && options.method === 'POST') {
          const cfSess = getCfSessionForHost('www.h-ken.net');
          const finalRes = await doRequest(cfSess?.cookie || '');
          const finalHtml = finalRes.buffer.toString('utf8');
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
        hkenCookieCache = { cookie: seedRes.setCookie, fetchedAt: Date.now() };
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
      const postHtml = postRes.buffer.toString('utf8');
      if (postRes.ok && !postHtml.includes('wsidchk')) {
        if (postRes.setCookie) {
          hkenCookieCache = { cookie: postRes.setCookie, fetchedAt: Date.now() };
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
  const submitRes = await callPythonBridge({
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

  hkenCookieCache = { cookie, fetchedAt: Date.now() };
  const finalRes = await doRequest(cookie);
  const finalHtml = finalRes.buffer.toString('utf8');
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
