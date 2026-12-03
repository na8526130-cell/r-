import crypto from 'node:crypto';
import type {
  OkazuCategory,
  OkazuComment,
  OkazuFileRef,
  OkazuPost,
} from '../types.ts';
import {
  isOkazuPostAttested,
  normalizeOkazuAuthor,
  normalizeOkazuCommentBody,
  normalizeOkazuPostBody,
  normalizeOkazuTitle,
  OKAZU_ATTESTATION_REQUIRED_MESSAGE,
  OKAZU_CHUNK_BYTES,
  OKAZU_MAX_FILE_BYTES,
  OKAZU_MAX_FILES_PER_POST,
  OKAZU_RETENTION_MS,
  pruneExpiredOkazuPosts,
  queryOkazuPosts,
  resolveSafeMediaMime,
  sanitizeUploadFileName,
  validateOkazuCategory,
} from '../server/okazu_shared.ts';

interface GasStoredFileRecord extends OkazuFileRef {
  storage: 'drive' | 'props';
  driveFileId?: string;
  propsChunkCount?: number;
}

interface GasOkazuDb {
  version: 1;
  posts: OkazuPost[];
  files: Record<string, GasStoredFileRecord>;
}

interface GasUploadSession {
  uploadId: string;
  fileName: string;
  mimeType: string;
  expectedSize: number;
  chunkCount: number;
  chunkSubCounts: Record<string, number>;
  createdAt: number;
}

interface GasScriptPropertiesLike {
  getProperty(key: string): string | null;
  setProperty(key: string, value: string): void;
  deleteProperty?(key: string): void;
}

interface GasCacheLike {
  get(key: string): string | null;
  put(key: string, value: string, expirationInSeconds?: number): void;
  getAll(keys: string[]): Record<string, string>;
  putAll(values: Record<string, string>, expirationInSeconds?: number): void;
  remove(key: string): void;
  removeAll(keys: string[]): void;
}

interface GasDriveBlobLike {
  getBytes(): number[];
  getContentType?(): string;
}

interface GasDriveFileLike {
  getId(): string;
  getBlob(): GasDriveBlobLike;
  setTrashed?(trashed: boolean): void;
}

interface GasDriveFolderLike {
  getId(): string;
  createFile(blob: unknown): GasDriveFileLike;
}

interface GasDriveAppLike {
  getFolderById(id: string): GasDriveFolderLike;
  getFoldersByName(name: string): { hasNext(): boolean; next(): GasDriveFolderLike };
  createFolder(name: string): GasDriveFolderLike;
  getFileById(id: string): GasDriveFileLike;
}

const ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
const DB_META_KEY = 'okazu_db_meta';
const DB_CHUNK_PREFIX = 'okazu_db_c_';
const PROPS_CHUNK_CHARS = 7800; // safely below GAS 9KB per-property limit
const CACHE_SUBCHUNK_CHARS = 80000; // safely below GAS 100KB CacheService limit
const PROPS_FILE_FALLBACK_MAX_BYTES = 280 * 1024;
const DRIVE_FOLDER_NAME = 'MIST_Okazu_Share';
const DRIVE_FOLDER_PROP_KEY = 'OKAZU_DRIVE_FOLDER_ID';

function getProps(): GasScriptPropertiesLike | null {
  try {
    const g = globalThis as unknown as {
      PropertiesService?: { getScriptProperties?: () => GasScriptPropertiesLike };
    };
    return g.PropertiesService?.getScriptProperties?.() ?? null;
  } catch {
    return null;
  }
}

function getCache(): GasCacheLike | null {
  try {
    const g = globalThis as unknown as {
      CacheService?: { getScriptCache?: () => GasCacheLike };
    };
    return g.CacheService?.getScriptCache?.() ?? null;
  } catch {
    return null;
  }
}

function getDriveApp(): GasDriveAppLike | null {
  try {
    const g = globalThis as unknown as { DriveApp?: GasDriveAppLike };
    return g.DriveApp ?? null;
  } catch {
    return null;
  }
}

function withGasLock<T>(fn: () => T): T {
  let lock: { waitLock?: (ms: number) => void; releaseLock?: () => void } | null = null;
  try {
    const g = globalThis as unknown as {
      LockService?: { getScriptLock?: () => { waitLock?: (ms: number) => void; releaseLock?: () => void } };
    };
    lock = g.LockService?.getScriptLock?.() ?? null;
    lock?.waitLock?.(8000);
  } catch {
    lock = null;
  }
  try {
    return fn();
  } finally {
    try {
      lock?.releaseLock?.();
    } catch {
      // ignore unlock error
    }
  }
}

function toSignedGasBytes(buf: Buffer): number[] {
  const out = new Array<number>(buf.length);
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i] & 0xff;
    out[i] = b > 127 ? b - 256 : b;
  }
  return out;
}

function fromSignedGasBytes(bytes: number[]): Buffer {
  const out = Buffer.allocUnsafe(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    out[i] = bytes[i] & 0xff;
  }
  return out;
}

function deletePropsChunked(props: GasScriptPropertiesLike, prefix: string, count: number): void {
  if (!props.deleteProperty) return;
  for (let i = 0; i < count; i++) {
    try {
      props.deleteProperty(`${prefix}${i}`);
    } catch {
      // ignore
    }
  }
}

function readDbRaw(): GasOkazuDb {
  const props = getProps();
  if (!props) return { version: 1, posts: [], files: {} };

  const metaRaw = props.getProperty(DB_META_KEY);
  if (!metaRaw) return { version: 1, posts: [], files: {} };

  try {
    const meta = JSON.parse(metaRaw) as { count?: number };
    const count = Number(meta?.count) || 0;
    if (count <= 0 || count > 80) return { version: 1, posts: [], files: {} };
    const parts: string[] = [];
    for (let i = 0; i < count; i++) {
      const part = props.getProperty(`${DB_CHUNK_PREFIX}${i}`);
      if (typeof part !== 'string') {
        return { version: 1, posts: [], files: {} };
      }
      parts.push(part);
    }
    const parsed = JSON.parse(parts.join('')) as Partial<GasOkazuDb>;
    return {
      version: 1,
      posts: Array.isArray(parsed.posts) ? parsed.posts : [],
      files:
        parsed.files && typeof parsed.files === 'object' && !Array.isArray(parsed.files)
          ? (parsed.files as Record<string, GasStoredFileRecord>)
          : {},
    };
  } catch {
    return { version: 1, posts: [], files: {} };
  }
}

function writeDbRaw(db: GasOkazuDb): void {
  const props = getProps();
  if (!props) return;

  const prevMetaRaw = props.getProperty(DB_META_KEY);
  let prevCount = 0;
  if (prevMetaRaw) {
    try {
      prevCount = Number((JSON.parse(prevMetaRaw) as { count?: number })?.count) || 0;
    } catch {
      prevCount = 0;
    }
  }

  const json = JSON.stringify(db);
  const nextCount = Math.max(1, Math.ceil(json.length / PROPS_CHUNK_CHARS));
  for (let i = 0; i < nextCount; i++) {
    props.setProperty(
      `${DB_CHUNK_PREFIX}${i}`,
      json.slice(i * PROPS_CHUNK_CHARS, (i + 1) * PROPS_CHUNK_CHARS),
    );
  }
  props.setProperty(DB_META_KEY, JSON.stringify({ count: nextCount }));
  if (prevCount > nextCount && props.deleteProperty) {
    for (let i = nextCount; i < prevCount; i++) {
      props.deleteProperty(`${DB_CHUNK_PREFIX}${i}`);
    }
  }
}

function cleanupExpiredStoredFile(rec: GasStoredFileRecord): void {
  const props = getProps();
  if (rec.storage === 'drive' && rec.driveFileId) {
    const drive = getDriveApp();
    if (drive) {
      try {
        drive.getFileById(rec.driveFileId).setTrashed?.(true);
      } catch {
        // ignore missing or unauthorized Drive file
      }
    }
  } else if (rec.storage === 'props' && props && rec.propsChunkCount) {
    deletePropsChunked(props, `okazu_f_${rec.id}_`, rec.propsChunkCount);
  }
}

function loadAndPruneDb(): GasOkazuDb {
  const now = Date.now();
  const db = readDbRaw();
  const pruned = pruneExpiredOkazuPosts(db.posts, now);
  let changed = pruned.changed;

  const referencedIds = new Set<string>();
  for (const post of pruned.posts) {
    for (const f of post.files) {
      referencedIds.add(f.id);
    }
  }

  for (const id of pruned.removedFileIds) {
    const rec = db.files[id];
    if (rec) {
      cleanupExpiredStoredFile(rec);
      delete db.files[id];
      changed = true;
    }
  }

  for (const [id, rec] of Object.entries(db.files)) {
    const expiredByRetention = !rec || typeof rec.expiresAt !== 'number' || rec.expiresAt <= now;
    const orphanAged = !referencedIds.has(id) && now - (rec?.createdAt ?? 0) > 6 * 60 * 60 * 1000;
    if (expiredByRetention || orphanAged) {
      if (rec) cleanupExpiredStoredFile(rec);
      delete db.files[id];
      changed = true;
    }
  }

  const nextDb: GasOkazuDb = {
    version: 1,
    posts: pruned.posts,
    files: db.files,
  };
  if (changed) {
    writeDbRaw(nextDb);
  }
  return nextDb;
}

function getOrCreateDriveFolder(drive: GasDriveAppLike): GasDriveFolderLike {
  const props = getProps();
  const savedId = props?.getProperty(DRIVE_FOLDER_PROP_KEY)?.trim() || '';
  if (savedId) {
    try {
      return drive.getFolderById(savedId);
    } catch {
      // recreate if folder was removed
    }
  }
  const iter = drive.getFoldersByName(DRIVE_FOLDER_NAME);
  const folder = iter.hasNext() ? iter.next() : drive.createFolder(DRIVE_FOLDER_NAME);
  try {
    props?.setProperty(DRIVE_FOLDER_PROP_KEY, folder.getId());
  } catch {
    // ignore
  }
  return folder;
}

const memUploadFallback = new Map<string, string>();

function cachePut(key: string, value: string): void {
  const cache = getCache();
  if (cache) {
    cache.put(key, value, 1800);
  } else {
    memUploadFallback.set(key, value);
  }
}

function cacheGet(key: string): string | null {
  const cache = getCache();
  if (cache) {
    return cache.get(key);
  }
  return memUploadFallback.get(key) ?? null;
}

function cachePutAll(entries: Record<string, string>): void {
  const cache = getCache();
  if (cache) {
    cache.putAll(entries, 1800);
  } else {
    for (const [k, v] of Object.entries(entries)) {
      memUploadFallback.set(k, v);
    }
  }
}

function cacheGetAll(keys: string[]): Record<string, string> {
  const cache = getCache();
  if (cache) {
    return cache.getAll(keys);
  }
  const out: Record<string, string> = {};
  for (const k of keys) {
    const v = memUploadFallback.get(k);
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function cacheRemoveAll(keys: string[]): void {
  if (keys.length === 0) return;
  const cache = getCache();
  if (cache) {
    cache.removeAll(keys);
  } else {
    for (const k of keys) {
      memUploadFallback.delete(k);
    }
  }
}

export function gasBeginOkazuUpload(input: {
  fileName: unknown;
  mimeType: unknown;
  fileSize: unknown;
}): { uploadId: string; chunkSize: number; chunkCount: number } {
  const fileName = sanitizeUploadFileName(input.fileName);
  const resolved = resolveSafeMediaMime(input.mimeType, fileName);
  if (!resolved.ok) {
    throw new Error(resolved.error);
  }
  const fileSize = Number(input.fileSize);
  if (!Number.isFinite(fileSize) || fileSize <= 0) {
    throw new Error('有効なファイルを選択してください');
  }
  if (fileSize > OKAZU_MAX_FILE_BYTES) {
    throw new Error('ファイルサイズは50 MiB以下にしてください');
  }

  const chunkCount = Math.max(1, Math.ceil(fileSize / OKAZU_CHUNK_BYTES));
  const uploadId = `up_${crypto.randomBytes(10).toString('hex')}`;
  const session: GasUploadSession = {
    uploadId,
    fileName,
    mimeType: resolved.mimeType,
    expectedSize: fileSize,
    chunkCount,
    chunkSubCounts: {},
    createdAt: Date.now(),
  };
  cachePut(`okazu_up_${uploadId}`, JSON.stringify(session));
  return { uploadId, chunkSize: OKAZU_CHUNK_BYTES, chunkCount };
}

export function gasAppendOkazuUploadChunk(input: {
  uploadId: unknown;
  index: unknown;
  dataBase64: unknown;
}): { received: number; chunkCount: number } {
  const uploadId = typeof input.uploadId === 'string' ? input.uploadId.trim() : '';
  if (!ID_RE.test(uploadId)) {
    throw new Error('無効なアップロードIDです');
  }
  const sessRaw = cacheGet(`okazu_up_${uploadId}`);
  if (!sessRaw) {
    throw new Error('アップロードセッションが見つからないか期限切れです');
  }
  const session = JSON.parse(sessRaw) as GasUploadSession;
  const index = Number(input.index);
  if (!Number.isInteger(index) || index < 0 || index >= session.chunkCount) {
    throw new Error('不正なチャンク番号です');
  }
  const dataBase64 = typeof input.dataBase64 === 'string' ? input.dataBase64.trim() : '';
  if (!dataBase64) {
    throw new Error('チャンクデータが空です');
  }

  const subCount = Math.max(1, Math.ceil(dataBase64.length / CACHE_SUBCHUNK_CHARS));
  const batch: Record<string, string> = {};
  for (let s = 0; s < subCount; s++) {
    batch[`okazu_uc_${uploadId}_${index}_${s}`] = dataBase64.slice(
      s * CACHE_SUBCHUNK_CHARS,
      (s + 1) * CACHE_SUBCHUNK_CHARS,
    );
  }
  cachePutAll(batch);

  withGasLock(() => {
    const latestRaw = cacheGet(`okazu_up_${uploadId}`);
    const latest = latestRaw ? (JSON.parse(latestRaw) as GasUploadSession) : session;
    latest.chunkSubCounts[String(index)] = subCount;
    cachePut(`okazu_up_${uploadId}`, JSON.stringify(latest));
  });

  const updatedRaw = cacheGet(`okazu_up_${uploadId}`);
  const updated = updatedRaw ? (JSON.parse(updatedRaw) as GasUploadSession) : session;
  return {
    received: Object.keys(updated.chunkSubCounts).length,
    chunkCount: updated.chunkCount,
  };
}

function cleanupUploadSessionCache(uploadId: string, session: GasUploadSession): void {
  const keys = [`okazu_up_${uploadId}`];
  for (let i = 0; i < session.chunkCount; i++) {
    const subCount = session.chunkSubCounts[String(i)] || 0;
    for (let s = 0; s < subCount; s++) {
      keys.push(`okazu_uc_${uploadId}_${i}_${s}`);
    }
  }
  cacheRemoveAll(keys);
}

export function gasCompleteOkazuUpload(input: { uploadId: unknown }): OkazuFileRef {
  const uploadId = typeof input.uploadId === 'string' ? input.uploadId.trim() : '';
  if (!ID_RE.test(uploadId)) {
    throw new Error('無効なアップロードIDです');
  }
  const sessRaw = cacheGet(`okazu_up_${uploadId}`);
  if (!sessRaw) {
    throw new Error('アップロードセッションが見つからないか期限切れです');
  }
  const session = JSON.parse(sessRaw) as GasUploadSession;

  try {
    const chunkBuffers: Buffer[] = [];
    let totalBytes = 0;

    for (let i = 0; i < session.chunkCount; i++) {
      const subCount = session.chunkSubCounts[String(i)] || 0;
      if (subCount <= 0) {
        throw new Error(`アップロードチャンク ${i + 1}/${session.chunkCount} が不足しています`);
      }
      const subKeys: string[] = [];
      for (let s = 0; s < subCount; s++) {
        subKeys.push(`okazu_uc_${uploadId}_${i}_${s}`);
      }
      const fetched = cacheGetAll(subKeys);
      const b64Parts: string[] = [];
      for (const sk of subKeys) {
        if (typeof fetched[sk] !== 'string') {
          throw new Error(`アップロードチャンク ${i + 1}/${session.chunkCount} が期限切れです`);
        }
        b64Parts.push(fetched[sk]);
      }
      const buf = Buffer.from(b64Parts.join(''), 'base64');
      totalBytes += buf.length;
      if (totalBytes > OKAZU_MAX_FILE_BYTES) {
        throw new Error('ファイルサイズが上限 (50 MiB) を超えています');
      }
      chunkBuffers.push(buf);
    }

    const fullBuf = Buffer.concat(chunkBuffers);
    const fileId = `f_${crypto.randomBytes(10).toString('hex')}`;
    const now = Date.now();
    const expiresAt = now + OKAZU_RETENTION_MS;

    let fileRecord: GasStoredFileRecord | null = null;
    const drive = getDriveApp();
    if (drive) {
      try {
        const g = globalThis as unknown as {
          Utilities?: { newBlob(bytes: number[], contentType?: string, name?: string): unknown };
        };
        if (g.Utilities?.newBlob) {
          const folder = getOrCreateDriveFolder(drive);
          const blob = g.Utilities.newBlob(
            toSignedGasBytes(fullBuf),
            session.mimeType,
            `${fileId}_${session.fileName}`,
          );
          const driveFile = folder.createFile(blob);
          fileRecord = {
            id: fileId,
            fileName: session.fileName,
            mimeType: session.mimeType,
            sizeBytes: fullBuf.length,
            createdAt: now,
            expiresAt,
            storage: 'drive',
            driveFileId: driveFile.getId(),
          };
        }
      } catch {
        fileRecord = null;
      }
    }

    if (!fileRecord) {
      const props = getProps();
      if (!props) {
        throw new Error('GASストレージが利用できません');
      }
      if (fullBuf.length > PROPS_FILE_FALLBACK_MAX_BYTES) {
        throw new Error(
          'Google Drive 権限がない環境では 280KB 以下のファイルのみ保存できます（DriveApp 権限付きデプロイで最大 50 MiB 対応）',
        );
      }
      const b64 = fullBuf.toString('base64');
      const propsChunkCount = Math.max(1, Math.ceil(b64.length / PROPS_CHUNK_CHARS));
      for (let i = 0; i < propsChunkCount; i++) {
        props.setProperty(
          `okazu_f_${fileId}_${i}`,
          b64.slice(i * PROPS_CHUNK_CHARS, (i + 1) * PROPS_CHUNK_CHARS),
        );
      }
      fileRecord = {
        id: fileId,
        fileName: session.fileName,
        mimeType: session.mimeType,
        sizeBytes: fullBuf.length,
        createdAt: now,
        expiresAt,
        storage: 'props',
        propsChunkCount,
      };
    }

    withGasLock(() => {
      const db = loadAndPruneDb();
      db.files[fileId] = fileRecord!;
      writeDbRaw(db);
    });

    return {
      id: fileRecord.id,
      fileName: fileRecord.fileName,
      mimeType: fileRecord.mimeType,
      sizeBytes: fileRecord.sizeBytes,
      createdAt: fileRecord.createdAt,
      expiresAt: fileRecord.expiresAt,
    };
  } finally {
    cleanupUploadSessionCache(uploadId, session);
  }
}

export function gasAbortOkazuUpload(input: { uploadId: unknown }): void {
  const uploadId = typeof input.uploadId === 'string' ? input.uploadId.trim() : '';
  if (!ID_RE.test(uploadId)) return;
  const sessRaw = cacheGet(`okazu_up_${uploadId}`);
  if (!sessRaw) return;
  try {
    const session = JSON.parse(sessRaw) as GasUploadSession;
    cleanupUploadSessionCache(uploadId, session);
  } catch {
    cacheRemoveAll([`okazu_up_${uploadId}`]);
  }
}

export function gasListOkazuPosts(opts: {
  q?: string;
  category?: string;
  sort?: string;
  page?: number;
  limit?: number;
}) {
  return withGasLock(() => {
    const db = loadAndPruneDb();
    return queryOkazuPosts(db.posts, opts);
  });
}

export function gasGetOkazuPost(postId: string): OkazuPost | null {
  if (!ID_RE.test(postId)) return null;
  return withGasLock(() => {
    const db = loadAndPruneDb();
    return db.posts.find((p) => p.id === postId) ?? null;
  });
}

export function gasCreateOkazuPost(input: {
  category: unknown;
  title: unknown;
  body: unknown;
  fileIds: unknown;
  attested?: unknown;
}): OkazuPost {
  if (!isOkazuPostAttested(input.attested)) {
    throw new Error(OKAZU_ATTESTATION_REQUIRED_MESSAGE);
  }
  const category: OkazuCategory | null = validateOkazuCategory(input.category);
  if (!category) {
    throw new Error('投稿カテゴリを選択してください');
  }
  const titleRes = normalizeOkazuTitle(input.title);
  if (!titleRes.ok) {
    throw new Error(titleRes.error);
  }
  const body = normalizeOkazuPostBody(input.body);
  const rawFileIds = Array.isArray(input.fileIds)
    ? input.fileIds.filter((x): x is string => typeof x === 'string' && ID_RE.test(x.trim()))
    : [];
  const uniqueFileIds = Array.from(new Set(rawFileIds.map((x) => x.trim()))).slice(
    0,
    OKAZU_MAX_FILES_PER_POST,
  );

  return withGasLock(() => {
    const db = loadAndPruneDb();
    const attachedFiles: OkazuFileRef[] = [];
    for (const fid of uniqueFileIds) {
      const rec = db.files[fid];
      if (!rec) {
        throw new Error('アップロード済みのファイルが見つかりません。再アップロードしてください。');
      }
      if (category === 'video' && !rec.mimeType.startsWith('video/')) {
        throw new Error('動画カテゴリには動画ファイルを添付してください');
      }
      if ((category === 'image' || category === 'manga') && !rec.mimeType.startsWith('image/')) {
        throw new Error('画像・漫画カテゴリには画像ファイルを添付してください');
      }
      attachedFiles.push({
        id: rec.id,
        fileName: rec.fileName,
        mimeType: rec.mimeType,
        sizeBytes: rec.sizeBytes,
        createdAt: rec.createdAt,
        expiresAt: rec.expiresAt,
      });
    }

    if (category === 'text' && !body) {
      throw new Error('文章カテゴリでは本文を入力してください');
    }
    if ((category === 'image' || category === 'manga' || category === 'video') && attachedFiles.length === 0) {
      throw new Error('ファイルを1つ以上アップロードしてください');
    }

    const now = Date.now();
    const post: OkazuPost = {
      id: `okz_${crypto.randomBytes(10).toString('hex')}`,
      category,
      title: titleRes.value,
      body,
      files: attachedFiles,
      comments: [],
      createdAt: now,
      expiresAt: now + OKAZU_RETENTION_MS,
    };

    db.posts.unshift(post);
    writeDbRaw(db);
    return post;
  });
}

export function gasAddOkazuComment(input: {
  postId: string;
  author: unknown;
  body: unknown;
}): { comment: OkazuComment; post: OkazuPost } {
  const postId = typeof input.postId === 'string' ? input.postId.trim() : '';
  if (!ID_RE.test(postId)) {
    throw new Error('投稿IDが不正です');
  }
  const bodyRes = normalizeOkazuCommentBody(input.body);
  if (!bodyRes.ok) {
    throw new Error(bodyRes.error);
  }
  const author = normalizeOkazuAuthor(input.author);

  return withGasLock(() => {
    const db = loadAndPruneDb();
    const idx = db.posts.findIndex((p) => p.id === postId);
    if (idx < 0) {
      throw new Error('対象の投稿が見つからないか保存期限を過ぎています');
    }

    const now = Date.now();
    const comment: OkazuComment = {
      id: `cmt_${crypto.randomBytes(8).toString('hex')}`,
      postId,
      author,
      body: bodyRes.value,
      createdAt: now,
      expiresAt: now + OKAZU_RETENTION_MS,
    };

    db.posts[idx] = {
      ...db.posts[idx],
      comments: [...db.posts[idx].comments, comment],
    };
    writeDbRaw(db);
    return { comment, post: db.posts[idx] };
  });
}

export function gasGetOkazuFileDataUrl(fileId: string): {
  ok: boolean;
  mimeType?: string;
  fileName?: string;
  dataUrl?: string;
  error?: string;
} {
  if (!ID_RE.test(fileId)) {
    return { ok: false, error: '無効なファイルIDです' };
  }
  const db = withGasLock(() => loadAndPruneDb());
  const rec = db.files[fileId];
  if (!rec) {
    return { ok: false, error: 'ファイルが見つからないか保存期限を過ぎています' };
  }

  if (rec.storage === 'drive' && rec.driveFileId) {
    const drive = getDriveApp();
    if (!drive) {
      return { ok: false, error: 'DriveApp が利用できません' };
    }
    try {
      const signedBytes = drive.getFileById(rec.driveFileId).getBlob().getBytes();
      const b64 = fromSignedGasBytes(signedBytes).toString('base64');
      return {
        ok: true,
        mimeType: rec.mimeType,
        fileName: rec.fileName,
        dataUrl: `data:${rec.mimeType};base64,${b64}`,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Drive ファイルの読込に失敗しました',
      };
    }
  }

  const props = getProps();
  const count = rec.propsChunkCount || 0;
  if (!props || count <= 0) {
    return { ok: false, error: '保存ファイルデータが見つかりません' };
  }
  const parts: string[] = [];
  for (let i = 0; i < count; i++) {
    const part = props.getProperty(`okazu_f_${fileId}_${i}`);
    if (typeof part !== 'string') {
      return { ok: false, error: '保存ファイルの一部が欠損しています' };
    }
    parts.push(part);
  }
  return {
    ok: true,
    mimeType: rec.mimeType,
    fileName: rec.fileName,
    dataUrl: `data:${rec.mimeType};base64,${parts.join('')}`,
  };
}
