import Hls, {
  type Loader,
  type LoaderCallbacks,
  type LoaderConfiguration,
  type LoaderContext,
  type LoaderStats,
} from 'hls.js';
import { buildApiUrl, normalizeApiBase } from './apiBase';
import { stripDisguisedTsHeader } from './tsSync';

type GasRpcMethodName =
  | 'gasApiDispatch'
  | 'gasProxyImageBase64'
  | 'gasProxyImagesBatch'
  | 'gasHlsProxy'
  | 'gasFetchBinaryBase64';

interface GasScriptRunner {
  withSuccessHandler: (cb: (result: unknown) => void) => GasScriptRunner;
  withFailureHandler: (cb: (err: unknown) => void) => GasScriptRunner;
  gasApiDispatch: (req: unknown) => void;
  gasProxyImageBase64: (imageUrl: string) => void;
  gasProxyImagesBatch: (imageUrls: string[]) => void;
  gasHlsProxy: (req: unknown) => void;
  gasFetchBinaryBase64: (req: unknown) => void;
}

interface GasWindow extends Window {
  google?: {
    script?: {
      run?: GasScriptRunner;
    };
  };
}

interface GasApiResponseDto {
  ok: boolean;
  status: number;
  headers?: Record<string, string>;
  bodyText: string;
}

interface GasImageProxyDto {
  ok: boolean;
  dataUrl: string;
  error?: string;
}

interface GasHlsProxyDto {
  ok: boolean;
  status: number;
  contentType: string;
  contentRange?: string;
  acceptRanges?: string;
  isM3u8: boolean;
  bodyText?: string;
  bodyBase64?: string;
  error?: string;
}

export function isGasRuntime(apiBaseUrl?: string): boolean {
  if (typeof window === 'undefined') return false;
  // If an explicit external worker URL is configured, respect HTTP worker routing.
  if (apiBaseUrl && normalizeApiBase(apiBaseUrl)) {
    return false;
  }
  return Boolean((window as GasWindow).google?.script?.run);
}

function getGasRunner(): GasScriptRunner {
  const runner = (window as GasWindow).google?.script?.run;
  if (!runner) {
    throw new Error('GAS runtime is not available');
  }
  return runner;
}

function callGasFunction<T>(fnName: GasRpcMethodName, ...args: unknown[]): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    try {
      const runner = getGasRunner();
      const configured = runner
        .withSuccessHandler((res) => resolve(res as T))
        .withFailureHandler((err) => {
          if (err instanceof Error) reject(err);
          else reject(new Error(typeof err === 'string' ? err : String(err ?? 'GAS RPC error')));
        });
      switch (fnName) {
        case 'gasApiDispatch':
          configured.gasApiDispatch(args[0]);
          break;
        case 'gasProxyImageBase64':
          configured.gasProxyImageBase64(String(args[0] ?? ''));
          break;
        case 'gasProxyImagesBatch':
          configured.gasProxyImagesBatch(Array.isArray(args[0]) ? (args[0] as string[]) : []);
          break;
        case 'gasHlsProxy':
          configured.gasHlsProxy(args[0]);
          break;
        case 'gasFetchBinaryBase64':
          configured.gasFetchBinaryBase64(args[0]);
          break;
      }
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function normalizeHeadersRecord(headersInit?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headersInit) return out;
  if (headersInit instanceof Headers) {
    headersInit.forEach((v, k) => {
      out[k] = v;
    });
    return out;
  }
  if (Array.isArray(headersInit)) {
    for (const [k, v] of headersInit) {
      out[k] = v;
    }
    return out;
  }
  for (const [k, v] of Object.entries(headersInit)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

export async function apiFetch(
  path: string,
  init?: RequestInit,
  apiBaseUrl?: string,
): Promise<Response> {
  if (!isGasRuntime(apiBaseUrl)) {
    return fetch(buildApiUrl(path, apiBaseUrl), init);
  }

  if (init?.signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  const method = String(init?.method ?? 'GET').toUpperCase();
  const headers = normalizeHeadersRecord(init?.headers);
  let body: string | undefined;
  if (typeof init?.body === 'string') {
    body = init.body;
  } else if (init?.body != null) {
    body = String(init.body);
  }

  const dto = await callGasFunction<GasApiResponseDto>('gasApiDispatch', {
    method,
    path: cleanPath,
    headers,
    body,
  });

  if (init?.signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  if (dto?.bodyText && isGasQuotaMessage(dto.bodyText)) {
    tripClientQuotaPause();
  }

  const respHeaders = new Headers(dto?.headers ?? { 'Content-Type': 'application/json; charset=utf-8' });
  const status = typeof dto?.status === 'number' && dto.status >= 200 ? dto.status : 500;
  return new Response(dto?.bodyText ?? '', {
    status,
    headers: respHeaders,
  });
}

interface GasImagesBatchDto {
  ok: boolean;
  results?: Record<string, string>;
}

const IMAGE_CACHE_MAX = 1500;
const FAILED_IMAGE_CACHE_MAX = 600;
const FAILED_IMAGE_TTL_MS = 10 * 60 * 1000;
const IMAGE_BATCH_MAX = 12;
const IMAGE_BATCH_DEBOUNCE_MS = 40;
const QUOTA_PAUSE_MS = 60 * 1000;

const imageDataUrlCache = new Map<string, string>();
const failedImageExpiryMap = new Map<string, number>();
const inFlightImages = new Map<string, Promise<string>>();
let clientQuotaPauseUntil = 0;

function isGasQuotaMessage(text: string): boolean {
  if (!text) return false;
  return /too many times.*urlfetch|urlfetch.*too many times|1\s*日にサービス\s*urlfetch|urlfetch.*回数が多すぎ/i.test(
    text,
  );
}

function tripClientQuotaPause(): void {
  clientQuotaPauseUntil = Math.max(clientQuotaPauseUntil, Date.now() + QUOTA_PAUSE_MS);
}

function isClientQuotaPaused(): boolean {
  return Date.now() < clientQuotaPauseUntil;
}

let pendingBatchUrls: Array<{
  url: string;
  resolve: (dataUrl: string) => void;
}> = [];
let pendingBatchTimer: ReturnType<typeof setTimeout> | null = null;

function cacheImageDataUrl(key: string, dataUrl: string): void {
  if (!dataUrl || !dataUrl.startsWith('data:image/')) return;
  failedImageExpiryMap.delete(key);
  if (imageDataUrlCache.size >= IMAGE_CACHE_MAX) {
    const oldest = imageDataUrlCache.keys().next().value;
    if (oldest !== undefined) imageDataUrlCache.delete(oldest);
  }
  imageDataUrlCache.set(key, dataUrl);
}

function markImageFailed(key: string): void {
  if (failedImageExpiryMap.size >= FAILED_IMAGE_CACHE_MAX) {
    const oldest = failedImageExpiryMap.keys().next().value;
    if (oldest !== undefined) failedImageExpiryMap.delete(oldest);
  }
  failedImageExpiryMap.set(key, Date.now() + FAILED_IMAGE_TTL_MS);
}

function isImageNegativelyCached(key: string): boolean {
  const exp = failedImageExpiryMap.get(key);
  if (exp === undefined) return false;
  if (Date.now() > exp) {
    failedImageExpiryMap.delete(key);
    return false;
  }
  return true;
}

function flushImageProxyBatch(): void {
  if (pendingBatchTimer !== null) {
    clearTimeout(pendingBatchTimer);
    pendingBatchTimer = null;
  }
  if (pendingBatchUrls.length === 0) return;

  const batch = pendingBatchUrls.splice(0, IMAGE_BATCH_MAX);
  if (pendingBatchUrls.length > 0) {
    pendingBatchTimer = setTimeout(flushImageProxyBatch, 0);
  }

  if (isClientQuotaPaused()) {
    for (const item of batch) item.resolve('');
    return;
  }

  if (batch.length === 1) {
    const item = batch[0];
    callGasFunction<GasImageProxyDto>('gasProxyImageBase64', item.url)
      .then((dto) => {
        if (dto?.error && isGasQuotaMessage(dto.error)) {
          tripClientQuotaPause();
        }
        const val = dto?.ok && dto.dataUrl && dto.dataUrl.startsWith('data:image/') ? dto.dataUrl : '';
        if (val) cacheImageDataUrl(item.url, val);
        else markImageFailed(item.url);
        item.resolve(val);
      })
      .catch((err) => {
        if (err instanceof Error && isGasQuotaMessage(err.message)) {
          tripClientQuotaPause();
        } else {
          markImageFailed(item.url);
        }
        item.resolve('');
      });
    return;
  }

  const urls = batch.map((b) => b.url);
  callGasFunction<GasImagesBatchDto>('gasProxyImagesBatch', urls)
    .then((dto) => {
      const map = dto?.results ?? {};
      for (const item of batch) {
        const raw = map[item.url] ?? '';
        const val = raw && raw.startsWith('data:image/') ? raw : '';
        if (val) cacheImageDataUrl(item.url, val);
        else markImageFailed(item.url);
        item.resolve(val);
      }
    })
    .catch((err) => {
      if (err instanceof Error && isGasQuotaMessage(err.message)) {
        tripClientQuotaPause();
      }
      for (const item of batch) {
        item.resolve('');
      }
    });
}

export async function gasProxyImageDataUrl(imageUrl: string): Promise<string> {
  const trimmed = String(imageUrl ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('data:image/')) return trimmed;

  const cached = imageDataUrlCache.get(trimmed);
  if (cached) {
    imageDataUrlCache.delete(trimmed);
    imageDataUrlCache.set(trimmed, cached);
    return cached;
  }

  if (isImageNegativelyCached(trimmed) || isClientQuotaPaused()) {
    return '';
  }

  const pending = inFlightImages.get(trimmed);
  if (pending) return pending;

  const task = new Promise<string>((resolve) => {
    pendingBatchUrls.push({ url: trimmed, resolve });
    if (pendingBatchUrls.length >= IMAGE_BATCH_MAX) {
      flushImageProxyBatch();
    } else if (pendingBatchTimer === null) {
      pendingBatchTimer = setTimeout(flushImageProxyBatch, IMAGE_BATCH_DEBOUNCE_MS);
    }
  }).finally(() => {
    inFlightImages.delete(trimmed);
  });

  inFlightImages.set(trimmed, task);
  return task;
}

// Keep in sync with src/server/stripchat_resolver.ts (MOUFLON_PDKEYS)
const CLIENT_MOUFLON_PDKEYS: Record<string, string> = {
  Zokee2OhPh9kugh4: 'Quean4cai9boJa5a',
  Zeechoej4aleeshi: 'ubahjae7goPoodi6',
  Ook7quaiNgiyuhai: 'EQueeGh2kaewa3ch',
  Fq6m2TO2ZeBkRPm9: 'xb6di1NF9EFXHUwb',
  GrRncsoByZmsiT6L: 'NigHYyOD9l4rvAEb',
  '1Dzcc6OjP73LKbtI': 'Y64UVwX5RrIWnOLp',
  N2oLovTIXb0o28Uj: 'ABE7Sj8jh3oPM2ae',
};

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Bytes(input: string): Uint8Array {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(off + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) {
    outView.setUint32(i * 4, h[i], false);
  }
  return out;
}

function decodeBase64ToUint8Array(b64: string): Uint8Array<ArrayBuffer> {
  const clean = b64.replace(/\s+/g, '');
  const binary = atob(clean);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function pickSupportedMouflonPkeyClient(manifestText: string, playlistUrl?: string): string {
  if (playlistUrl) {
    try {
      const fromUrl = new URL(playlistUrl).searchParams.get('pkey')?.trim() ?? '';
      if (fromUrl && CLIENT_MOUFLON_PDKEYS[fromUrl]) {
        return fromUrl;
      }
    } catch {
      // ignore
    }
  }
  const matches = manifestText.matchAll(/#EXT-X-MOUFLON:PSCH:v2:([^\r\n]+)/g);
  for (const m of matches) {
    const key = m[1].trim();
    if (CLIENT_MOUFLON_PDKEYS[key]) {
      return key;
    }
  }
  return '';
}

function decodeMouflonUriClient(encodedUri: string, pdkey: string): string {
  const m = encodedUri.match(/^(.*\/[^/]+?_\d+_)([A-Za-z0-9+/=]+)(_\d+\.[a-z0-9]+(?:\?.*)?)$/i);
  if (!m) {
    return encodedUri;
  }
  try {
    const hash = sha256Bytes(pdkey);
    const reversed = m[2].split('').reverse().join('');
    const padded = reversed + '='.repeat((4 - (reversed.length % 4)) % 4);
    const raw = decodeBase64ToUint8Array(padded);
    const dec = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
      dec[i] = raw[i] ^ hash[i % 32];
    }
    const decodedPart = new TextDecoder('utf-8').decode(dec);
    if (!decodedPart || /[\x00-\x1f\s]/.test(decodedPart)) {
      return encodedUri;
    }
    return `${m[1]}${decodedPart}${m[3]}`;
  } catch {
    return encodedUri;
  }
}

export function preprocessStripchatM3u8Client(manifestText: string, playlistUrl: string): string {
  if (!manifestText.includes('#EXT-X-MOUFLON')) {
    return manifestText;
  }

  const chosenPkey = pickSupportedMouflonPkeyClient(manifestText, playlistUrl);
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

  const pdkey = CLIENT_MOUFLON_PDKEYS[chosenPkey];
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
      pendingDecodedUri = decodeMouflonUriClient(rawUri, pdkey);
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

export function rewriteM3u8ManifestClient(
  manifestText: string,
  baseUrl: string,
  explicitReferer?: string,
): string {
  const refSuffix = explicitReferer ? `&ref=${encodeURIComponent(explicitReferer)}` : '';
  const toProxyUrl = (rawRef: string, isAttributeUri = false): string => {
    try {
      const abs = new URL(rawRef.trim(), baseUrl).toString();
      const lower = abs.toLowerCase();
      const extHint = isAttributeUri
        ? ''
        : lower.includes('.m3u8')
          ? '&ext=.m3u8'
          : '&ext=.ts';
      return `/api/hls-proxy?url=${encodeURIComponent(abs)}${extHint}${refSuffix}`;
    } catch {
      return rawRef;
    }
  };

  const normalizedManifest = preprocessStripchatM3u8Client(manifestText, baseUrl);

  return normalizedManifest
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/gi, (_m, uriValue: string) => {
          return `URI="${toProxyUrl(uriValue, true)}"`;
        });
      }
      return toProxyUrl(trimmed, false);
    })
    .join('\n');
}

export function stripDisguisedPngHeaderClient(data: Uint8Array): {
  bytes: Uint8Array<ArrayBuffer>;
  stripped: boolean;
} {
  const res = stripDisguisedTsHeader(data);
  if (!res.stripped) {
    if (res.bytes.byteOffset === 0 && res.bytes.byteLength === res.bytes.buffer.byteLength) {
      return { bytes: res.bytes as Uint8Array<ArrayBuffer>, stripped: false };
    }
    return { bytes: new Uint8Array(res.bytes), stripped: false };
  }
  return {
    bytes: new Uint8Array(res.bytes),
    stripped: true,
  };
}

const HLS_CORS_BLOCKED_MAX = 120;
const hlsCorsBlockedHosts = new Set<string>();

function rememberCorsBlockedHost(host: string): void {
  if (!host) return;
  if (hlsCorsBlockedHosts.has(host)) {
    hlsCorsBlockedHosts.delete(host);
  } else if (hlsCorsBlockedHosts.size >= HLS_CORS_BLOCKED_MAX) {
    const oldest = hlsCorsBlockedHosts.values().next().value;
    if (oldest !== undefined) hlsCorsBlockedHosts.delete(oldest);
  }
  hlsCorsBlockedHosts.add(host);
}

const HLS_STATIC_CACHE_MAX = 40;
const HLS_STATIC_CACHE_ITEM_MAX_BYTES = 2 * 1024 * 1024;
const hlsStaticAssetCache = new Map<
  string,
  { contentType: string; bytes: Uint8Array<ArrayBuffer> }
>();

function isStaticHlsAssetUrl(targetUrl: string): boolean {
  try {
    const pathname = new URL(targetUrl).pathname.toLowerCase();
    return (
      /(?:^|\/|_)init(?:_|\.|\/|$)/i.test(pathname) ||
      pathname.endsWith('.key') ||
      pathname.includes('/enc.key')
    );
  } catch {
    return false;
  }
}

function getCachedStaticHlsAsset(
  cacheKey: string,
): { contentType: string; bytes: Uint8Array<ArrayBuffer> } | undefined {
  const hit = hlsStaticAssetCache.get(cacheKey);
  if (!hit) return undefined;
  hlsStaticAssetCache.delete(cacheKey);
  hlsStaticAssetCache.set(cacheKey, hit);
  return hit;
}

function setCachedStaticHlsAsset(
  cacheKey: string,
  contentType: string,
  bytes: Uint8Array<ArrayBuffer>,
): void {
  if (bytes.byteLength === 0 || bytes.byteLength > HLS_STATIC_CACHE_ITEM_MAX_BYTES) return;
  if (hlsStaticAssetCache.has(cacheKey)) {
    hlsStaticAssetCache.delete(cacheKey);
  } else if (hlsStaticAssetCache.size >= HLS_STATIC_CACHE_MAX) {
    const oldest = hlsStaticAssetCache.keys().next().value;
    if (oldest !== undefined) hlsStaticAssetCache.delete(oldest);
  }
  hlsStaticAssetCache.set(cacheKey, {
    contentType,
    bytes: new Uint8Array(bytes),
  });
}

function getDirectCorsHostname(targetUrl: string, customCookie?: string): string | null {
  if (customCookie && customCookie.trim()) return null;
  try {
    const parsed = new URL(targetUrl);
    if (parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    if (!host || hlsCorsBlockedHosts.has(host)) return null;
    return host;
  } catch {
    return null;
  }
}

function startsWithExtM3u(bytes: Uint8Array): boolean {
  if (bytes.length < 7) return false;
  return (
    bytes[0] === 0x23 && // '#'
    bytes[1] === 0x45 && // 'E'
    bytes[2] === 0x58 && // 'X'
    bytes[3] === 0x54 && // 'T'
    bytes[4] === 0x4d && // 'M'
    bytes[5] === 0x33 && // '3'
    bytes[6] === 0x55 // 'U'
  );
}

function parseHlsProxyRequestTarget(rawUrl: string): { url: string; ref?: string } {
  const origin =
    typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
      ? window.location.origin
      : 'https://localhost';
  try {
    const parsed = new URL(rawUrl, origin);
    if (parsed.pathname.endsWith('/api/hls-proxy')) {
      const targetUrl = parsed.searchParams.get('url') ?? '';
      const ref = parsed.searchParams.get('ref') ?? undefined;
      if (targetUrl) {
        return { url: targetUrl, ref };
      }
    }
  } catch {
    // Fall back to treating input directly as target URL
  }
  return { url: rawUrl };
}

export async function gasFetchHlsProxy(
  input: RequestInfo | URL,
  init?: RequestInit,
  customUa?: string,
  customReferer?: string,
): Promise<Response> {
  if (init?.signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const { url, ref } = parseHlsProxyRequestTarget(rawUrl);
  const reqHeaders = normalizeHeadersRecord(init?.headers);
  const range = reqHeaders.Range || reqHeaders.range || undefined;
  const ua = reqHeaders['x-custom-ua'] || customUa || undefined;
  const cookie = reqHeaders['x-custom-cookie'] || undefined;
  const effectiveRef = ref || customReferer || undefined;

  if (!range && isStaticHlsAssetUrl(url)) {
    const cached = getCachedStaticHlsAsset(url);
    if (cached) {
      return new Response(new Uint8Array(cached.bytes), {
        status: 200,
        headers: { 'Content-Type': cached.contentType },
      });
    }
  }

  const corsHost = getDirectCorsHostname(url, cookie);
  if (corsHost && typeof fetch === 'function') {
    try {
      const res = await fetch(url, {
        method: 'GET',
        mode: 'cors',
        credentials: 'omit',
        headers: range ? { Range: range } : undefined,
        signal: init?.signal,
      });
      if (res.ok || res.status === 206) {
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        const finalUrl = res.url || url;
        const ab = await res.arrayBuffer();
        const rawBytes = new Uint8Array(ab);
        const isManifest =
          ct.includes('mpegurl') ||
          ct.includes('m3u') ||
          finalUrl.toLowerCase().includes('.m3u8') ||
          startsWithExtM3u(rawBytes);

        const outHeaders = new Headers();
        const cr = res.headers.get('content-range');
        const ar = res.headers.get('accept-ranges');
        if (cr) outHeaders.set('Content-Range', cr);
        if (ar) outHeaders.set('Accept-Ranges', ar);

        if (isManifest) {
          const text = new TextDecoder('utf-8').decode(rawBytes);
          const rewritten = rewriteM3u8ManifestClient(text, finalUrl, effectiveRef);
          outHeaders.set('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
          return new Response(rewritten, { status: 200, headers: outHeaders });
        }

        const cleaned = stripDisguisedPngHeaderClient(rawBytes);
        let outType = ct || 'application/octet-stream';
        if (cleaned.stripped || ((ct.startsWith('image/') || /\.(?:jpe?g|png)(\?|$)/i.test(finalUrl)) && cleaned.bytes[0] === 0x47)) {
          outType = 'video/mp2t';
        }
        outHeaders.set('Content-Type', outType);
        if (!range && isStaticHlsAssetUrl(url)) {
          setCachedStaticHlsAsset(url, outType, cleaned.bytes);
        }
        return new Response(cleaned.bytes, {
          status: res.status === 206 ? 206 : 200,
          headers: outHeaders,
        });
      }
      rememberCorsBlockedHost(corsHost);
    } catch (err) {
      if (init?.signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        throw err;
      }
      rememberCorsBlockedHost(corsHost);
    }
  }

  const dto = await callGasFunction<GasHlsProxyDto>('gasHlsProxy', {
    url,
    ref: effectiveRef,
    ua,
    range,
  });

  if (init?.signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const status = typeof dto?.status === 'number' && dto.status >= 200 ? dto.status : 502;
  const respHeaders = new Headers();
  respHeaders.set('Content-Type', dto?.contentType || 'application/octet-stream');
  if (dto?.contentRange) respHeaders.set('Content-Range', dto.contentRange);
  if (dto?.acceptRanges) respHeaders.set('Accept-Ranges', dto.acceptRanges);

  if (!dto?.ok) {
    return new Response(dto?.error || 'HLS proxy error', {
      status,
      headers: respHeaders,
    });
  }

  if (dto.isM3u8 || typeof dto.bodyText === 'string') {
    return new Response(dto.bodyText ?? '', {
      status,
      headers: respHeaders,
    });
  }

  const bytes = decodeBase64ToUint8Array(dto.bodyBase64 ?? '');
  if (!range && isStaticHlsAssetUrl(url)) {
    setCachedStaticHlsAsset(url, dto.contentType || 'application/octet-stream', bytes);
  }
  return new Response(bytes, {
    status,
    headers: respHeaders,
  });
}

function createInitialStats(): LoaderStats {
  return {
    aborted: false,
    loaded: 0,
    retry: 0,
    total: 0,
    chunkCount: 0,
    bwEstimate: 0,
    loading: { start: 0, first: 0, end: 0 },
    parsing: { start: 0, end: 0 },
    buffering: { start: 0, first: 0, end: 0 },
  };
}

export function createGasHlsLoaderClass(
  buildHeaders?: () => Record<string, string>,
): typeof Hls.DefaultConfig.loader {
  class GasHlsLoader implements Loader<LoaderContext> {
    context: LoaderContext | null = null;
    stats: LoaderStats = createInitialStats();
    private aborted = false;
    private abortController: AbortController | null = null;
    private lastHeaders: Record<string, string> = {};

    destroy(): void {
      this.aborted = true;
      this.abortController?.abort();
      this.abortController = null;
      this.context = null;
    }

    abort(): void {
      this.aborted = true;
      this.stats.aborted = true;
      this.abortController?.abort();
    }

    getCacheAge(): number | null {
      return null;
    }

    getResponseHeader(name: string): string | null {
      return this.lastHeaders[name.toLowerCase()] ?? null;
    }

    load(
      context: LoaderContext,
      _config: LoaderConfiguration,
      callbacks: LoaderCallbacks<LoaderContext>,
    ): void {
      this.context = context;
      this.aborted = false;
      this.abortController?.abort();
      const controller = new AbortController();
      this.abortController = controller;
      this.stats = createInitialStats();
      const startTime = performance.now();
      this.stats.loading.start = startTime;

      const { url, ref } = parseHlsProxyRequestTarget(context.url);
      const customHeaders = buildHeaders?.() ?? {};
      const ua = customHeaders['x-custom-ua'] || undefined;
      const customCookie = customHeaders['x-custom-cookie'] || undefined;

      let range: string | undefined;
      if (
        typeof context.rangeStart === 'number' &&
        typeof context.rangeEnd === 'number' &&
        context.rangeEnd > context.rangeStart
      ) {
        range = `bytes=${context.rangeStart}-${context.rangeEnd - 1}`;
      } else if (context.headers?.Range || context.headers?.range) {
        range = context.headers.Range || context.headers.range;
      }

      const deliverBytes = (
        bytes: Uint8Array<ArrayBuffer>,
        contentType: string,
        extraHeaders?: Record<string, string>,
      ): void => {
        const endTime = performance.now();
        if (!this.stats.loading.first) {
          this.stats.loading.first = endTime;
        }
        this.stats.loading.end = endTime;
        this.lastHeaders = {
          'content-type': contentType,
          ...(extraHeaders ?? {}),
        };

        let data: string | ArrayBuffer;
        let byteLength = 0;
        if (context.responseType === 'arraybuffer') {
          const sliceBuf =
            bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
              ? bytes.buffer
              : new Uint8Array(bytes).buffer;
          byteLength = sliceBuf.byteLength;
          data = sliceBuf;
        } else {
          data = new TextDecoder('utf-8').decode(bytes);
          byteLength = bytes.byteLength;
        }
        this.stats.loaded = byteLength;
        this.stats.total = byteLength;
        this.stats.chunkCount = 1;
        callbacks.onSuccess({ url: context.url, data }, this.stats, context, null);
      };

      const deliverText = (
        text: string,
        contentType: string,
        extraHeaders?: Record<string, string>,
      ): void => {
        const endTime = performance.now();
        if (!this.stats.loading.first) {
          this.stats.loading.first = endTime;
        }
        this.stats.loading.end = endTime;
        this.lastHeaders = {
          'content-type': contentType,
          ...(extraHeaders ?? {}),
        };

        let data: string | ArrayBuffer;
        let byteLength = 0;
        if (context.responseType === 'arraybuffer') {
          const encoded = new TextEncoder().encode(text);
          byteLength = encoded.byteLength;
          data = encoded.buffer;
        } else {
          data = text;
          byteLength = text.length;
        }
        this.stats.loaded = byteLength;
        this.stats.total = byteLength;
        this.stats.chunkCount = 1;
        callbacks.onSuccess({ url: context.url, data }, this.stats, context, null);
      };

      if (!range && isStaticHlsAssetUrl(url)) {
        const cached = getCachedStaticHlsAsset(url);
        if (cached) {
          this.stats.loading.first = performance.now();
          deliverBytes(new Uint8Array(cached.bytes), cached.contentType);
          return;
        }
      }

      const loadViaGasProxy = (): void => {
        if (this.aborted || controller.signal.aborted) {
          callbacks.onAbort?.(this.stats, context, null);
          return;
        }

        callGasFunction<GasHlsProxyDto>('gasHlsProxy', {
          url,
          ref,
          ua,
          range,
        })
          .then((dto) => {
            if (this.aborted || controller.signal.aborted) {
              callbacks.onAbort?.(this.stats, context, null);
              return;
            }

            if (!dto?.ok) {
              callbacks.onError(
                { code: dto?.status || 502, text: dto?.error || 'HLS proxy error' },
                context,
                null,
                this.stats,
              );
              return;
            }

            const extraHeaders: Record<string, string> = {
              ...(dto.contentRange ? { 'content-range': dto.contentRange } : {}),
              ...(dto.acceptRanges ? { 'accept-ranges': dto.acceptRanges } : {}),
            };

            if (dto.isM3u8 || typeof dto.bodyText === 'string') {
              this.stats.loading.first = performance.now();
              deliverText(
                dto.bodyText ?? '',
                dto.contentType || 'application/vnd.apple.mpegurl; charset=utf-8',
                extraHeaders,
              );
              return;
            }

            this.stats.loading.first = performance.now();
            const bytes = decodeBase64ToUint8Array(dto.bodyBase64 ?? '');
            const outType = dto.contentType || 'application/octet-stream';
            if (!range && isStaticHlsAssetUrl(url)) {
              setCachedStaticHlsAsset(url, outType, bytes);
            }
            deliverBytes(bytes, outType, extraHeaders);
          })
          .catch((err) => {
            if (this.aborted || controller.signal.aborted) {
              callbacks.onAbort?.(this.stats, context, null);
              return;
            }
            callbacks.onError(
              {
                code: 0,
                text: err instanceof Error ? err.message : 'GAS HLS load failed',
              },
              context,
              null,
              this.stats,
            );
          });
      };

      const corsHost = getDirectCorsHostname(url, customCookie);
      if (corsHost && typeof fetch === 'function') {
        fetch(url, {
          method: 'GET',
          mode: 'cors',
          credentials: 'omit',
          headers: range ? { Range: range } : undefined,
          signal: controller.signal,
        })
          .then(async (res) => {
            if (this.aborted || controller.signal.aborted) {
              callbacks.onAbort?.(this.stats, context, null);
              return;
            }

            if (!res.ok && res.status !== 206) {
              rememberCorsBlockedHost(corsHost);
              loadViaGasProxy();
              return;
            }

            this.stats.loading.first = performance.now();
            const ct = (res.headers.get('content-type') || '').toLowerCase();
            const finalUrl = res.url || url;
            const cr = res.headers.get('content-range');
            const ar = res.headers.get('accept-ranges');
            const extraHeaders: Record<string, string> = {
              ...(cr ? { 'content-range': cr } : {}),
              ...(ar ? { 'accept-ranges': ar } : {}),
            };

            const ab = await res.arrayBuffer();
            if (this.aborted || controller.signal.aborted) {
              callbacks.onAbort?.(this.stats, context, null);
              return;
            }

            const rawBytes = new Uint8Array(ab);
            const isManifest =
              ct.includes('mpegurl') ||
              ct.includes('m3u') ||
              finalUrl.toLowerCase().includes('.m3u8') ||
              startsWithExtM3u(rawBytes);

            if (isManifest) {
              const text = new TextDecoder('utf-8').decode(rawBytes);
              const rewritten = rewriteM3u8ManifestClient(text, finalUrl, ref);
              deliverText(
                rewritten,
                'application/vnd.apple.mpegurl; charset=utf-8',
                extraHeaders,
              );
              return;
            }

            const cleaned = stripDisguisedPngHeaderClient(rawBytes);
            let outType = ct || 'application/octet-stream';
            if (
              cleaned.stripped ||
              ((ct.startsWith('image/') || /\.(?:jpe?g|png)(\?|$)/i.test(finalUrl)) &&
                cleaned.bytes[0] === 0x47)
            ) {
              outType = 'video/mp2t';
            }

            if (!range && isStaticHlsAssetUrl(url)) {
              setCachedStaticHlsAsset(url, outType, cleaned.bytes);
            }
            deliverBytes(cleaned.bytes, outType, extraHeaders);
          })
          .catch((err) => {
            if (
              this.aborted ||
              controller.signal.aborted ||
              (err instanceof DOMException && err.name === 'AbortError')
            ) {
              callbacks.onAbort?.(this.stats, context, null);
              return;
            }
            rememberCorsBlockedHost(corsHost);
            loadViaGasProxy();
          });
        return;
      }

      loadViaGasProxy();
    }
  }

  return GasHlsLoader as unknown as typeof Hls.DefaultConfig.loader;
}

