import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
} from './okazu_shared.ts';

interface StoredFileRecord extends OkazuFileRef {
  diskFileName: string;
}

interface OkazuDbSchema {
  version: 1;
  posts: OkazuPost[];
  files: Record<string, StoredFileRecord>;
}

interface UploadSessionMeta {
  uploadId: string;
  fileName: string;
  mimeType: string;
  expectedSize: number;
  chunkCount: number;
  receivedChunks: number[];
  createdAt: number;
}

const ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
const UPLOAD_SESSION_TTL_MS = 2 * 60 * 60 * 1000;

let cachedDefaultDataDir = '';

function getDataDir(): string {
  const configured = (process.env.OKAZU_DATA_DIR || '').trim();
  if (configured) return configured;

  if (cachedDefaultDataDir) return cachedDefaultDataDir;
  const projectLocal = path.join(process.cwd(), '.data', 'okazu');
  try {
    fs.mkdirSync(projectLocal, { recursive: true });
    cachedDefaultDataDir = projectLocal;
    return projectLocal;
  } catch {
    cachedDefaultDataDir = path.join(os.tmpdir(), 'streamlens_okazu');
    return cachedDefaultDataDir;
  }
}

function getDbFilePath(): string {
  return path.join(getDataDir(), 'db.json');
}

function getFilesDir(): string {
  return path.join(getDataDir(), 'files');
}

function getTmpDir(): string {
  return path.join(getDataDir(), 'tmp');
}

const activeUploadSessions = new Map<string, UploadSessionMeta>();
let writeChain: Promise<unknown> = Promise.resolve();

function withStoreLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeChain.then(fn, fn);
  writeChain = next.catch(() => {});
  return next;
}

async function ensureDirs(): Promise<void> {
  await fsp.mkdir(getDataDir(), { recursive: true });
  await fsp.mkdir(getFilesDir(), { recursive: true });
  await fsp.mkdir(getTmpDir(), { recursive: true });
}

async function readDbRaw(): Promise<OkazuDbSchema> {
  await ensureDirs();
  try {
    const raw = await fsp.readFile(getDbFilePath(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<OkazuDbSchema>;
    return {
      version: 1,
      posts: Array.isArray(parsed.posts) ? parsed.posts : [],
      files:
        parsed.files && typeof parsed.files === 'object' && !Array.isArray(parsed.files)
          ? (parsed.files as Record<string, StoredFileRecord>)
          : {},
    };
  } catch {
    return { version: 1, posts: [], files: {} };
  }
}

async function writeDbAtomic(db: OkazuDbSchema): Promise<void> {
  await ensureDirs();
  const tmpPath = path.join(getDataDir(), `db.${crypto.randomBytes(6).toString('hex')}.tmp`);
  await fsp.writeFile(tmpPath, JSON.stringify(db), 'utf8');
  await fsp.rename(tmpPath, getDbFilePath());
}

async function deleteFileSafe(filePath: string): Promise<void> {
  await fsp.unlink(filePath).catch(() => {});
}

async function loadAndPruneDb(): Promise<OkazuDbSchema> {
  const now = Date.now();
  const db = await readDbRaw();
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
    if (rec?.diskFileName) {
      await deleteFileSafe(path.join(getFilesDir(), rec.diskFileName));
    }
    if (db.files[id]) {
      delete db.files[id];
      changed = true;
    }
  }

  // Prune unreferenced expired file uploads (e.g. uploaded > 1h ago without posting, or > 1 year)
  for (const [id, rec] of Object.entries(db.files)) {
    const expiredByRetention = !rec || typeof rec.expiresAt !== 'number' || rec.expiresAt <= now;
    const orphanAged = !referencedIds.has(id) && now - (rec?.createdAt ?? 0) > 6 * 60 * 60 * 1000;
    if (expiredByRetention || orphanAged) {
      if (rec?.diskFileName) {
        await deleteFileSafe(path.join(getFilesDir(), rec.diskFileName));
      }
      delete db.files[id];
      changed = true;
    }
  }

  const nextDb: OkazuDbSchema = {
    version: 1,
    posts: pruned.posts,
    files: db.files,
  };

  if (changed) {
    await writeDbAtomic(nextDb);
  }
  return nextDb;
}

function pruneStaleUploadSessions(): void {
  const now = Date.now();
  for (const [id, sess] of activeUploadSessions.entries()) {
    if (now - sess.createdAt > UPLOAD_SESSION_TTL_MS) {
      activeUploadSessions.delete(id);
      void fsp.rm(path.join(getTmpDir(), id), { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function beginOkazuUpload(input: {
  fileName: unknown;
  mimeType: unknown;
  fileSize: unknown;
}): Promise<{ uploadId: string; chunkSize: number; chunkCount: number }> {
  await ensureDirs();
  pruneStaleUploadSessions();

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
  const uploadId = `up_${crypto.randomBytes(12).toString('hex')}`;
  await fsp.mkdir(path.join(getTmpDir(), uploadId), { recursive: true });

  activeUploadSessions.set(uploadId, {
    uploadId,
    fileName,
    mimeType: resolved.mimeType,
    expectedSize: fileSize,
    chunkCount,
    receivedChunks: [],
    createdAt: Date.now(),
  });

  return { uploadId, chunkSize: OKAZU_CHUNK_BYTES, chunkCount };
}

export async function appendOkazuUploadChunk(input: {
  uploadId: unknown;
  index: unknown;
  dataBase64: unknown;
}): Promise<{ received: number; chunkCount: number }> {
  const uploadId = typeof input.uploadId === 'string' ? input.uploadId.trim() : '';
  if (!ID_RE.test(uploadId)) {
    throw new Error('無効なアップロードIDです');
  }
  const session = activeUploadSessions.get(uploadId);
  if (!session) {
    throw new Error('アップロードセッションが見つからないか期限切れです');
  }

  const index = Number(input.index);
  if (!Number.isInteger(index) || index < 0 || index >= session.chunkCount) {
    throw new Error('不正なチャンク番号です');
  }

  const rawB64 = typeof input.dataBase64 === 'string' ? input.dataBase64.trim() : '';
  if (!rawB64) {
    throw new Error('チャンクデータが空です');
  }
  const buf = Buffer.from(rawB64, 'base64');
  if (buf.length === 0 || buf.length > OKAZU_CHUNK_BYTES + 1024) {
    throw new Error('チャンクサイズが不正です');
  }

  const partPath = path.join(getTmpDir(), uploadId, `${index}.part`);
  await fsp.writeFile(partPath, buf);
  if (!session.receivedChunks.includes(index)) {
    session.receivedChunks.push(index);
  }
  return { received: session.receivedChunks.length, chunkCount: session.chunkCount };
}

export async function completeOkazuUpload(input: {
  uploadId: unknown;
}): Promise<OkazuFileRef> {
  const uploadId = typeof input.uploadId === 'string' ? input.uploadId.trim() : '';
  if (!ID_RE.test(uploadId)) {
    throw new Error('無効なアップロードIDです');
  }
  const session = activeUploadSessions.get(uploadId);
  if (!session) {
    throw new Error('アップロードセッションが見つからないか期限切れです');
  }

  const sessionDir = path.join(getTmpDir(), uploadId);
  const fileId = `f_${crypto.randomBytes(12).toString('hex')}`;
  const diskFileName = `${fileId}.bin`;
  const finalPath = path.join(getFilesDir(), diskFileName);

  try {
    const outStream = fs.createWriteStream(finalPath);
    let totalBytes = 0;

    try {
      for (let i = 0; i < session.chunkCount; i++) {
        const partPath = path.join(sessionDir, `${i}.part`);
        let chunkBuf: Buffer;
        try {
          chunkBuf = await fsp.readFile(partPath);
        } catch {
          throw new Error(`アップロードチャンク ${i + 1}/${session.chunkCount} が不足しています`);
        }
        totalBytes += chunkBuf.length;
        if (totalBytes > OKAZU_MAX_FILE_BYTES) {
          throw new Error('ファイルサイズが上限 (50 MiB) を超えています');
        }
        await new Promise<void>((resolve, reject) => {
          outStream.write(chunkBuf, (err) => (err ? reject(err) : resolve()));
        });
      }
      await new Promise<void>((resolve, reject) => {
        outStream.end(() => resolve());
        outStream.on('error', reject);
      });
    } catch (err) {
      outStream.destroy();
      await deleteFileSafe(finalPath);
      throw err;
    }

    const now = Date.now();
    const fileRecord: StoredFileRecord = {
      id: fileId,
      fileName: session.fileName,
      mimeType: session.mimeType,
      sizeBytes: totalBytes,
      createdAt: now,
      expiresAt: now + OKAZU_RETENTION_MS,
      diskFileName,
    };

    await withStoreLock(async () => {
      const db = await loadAndPruneDb();
      db.files[fileId] = fileRecord;
      await writeDbAtomic(db);
    });

    const { diskFileName: _omit, ...publicRef } = fileRecord;
    return publicRef;
  } finally {
    activeUploadSessions.delete(uploadId);
    await fsp.rm(sessionDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function abortOkazuUpload(input: { uploadId: unknown }): Promise<void> {
  const uploadId = typeof input.uploadId === 'string' ? input.uploadId.trim() : '';
  if (!ID_RE.test(uploadId)) return;
  activeUploadSessions.delete(uploadId);
  await fsp.rm(path.join(getTmpDir(), uploadId), { recursive: true, force: true }).catch(() => {});
}

export async function listOkazuPostsFromStore(opts: {
  q?: string;
  category?: string;
  sort?: string;
  page?: number;
  limit?: number;
}) {
  return withStoreLock(async () => {
    const db = await loadAndPruneDb();
    return queryOkazuPosts(db.posts, opts);
  });
}

export async function getOkazuPostFromStore(postId: string): Promise<OkazuPost | null> {
  if (!ID_RE.test(postId)) return null;
  return withStoreLock(async () => {
    const db = await loadAndPruneDb();
    return db.posts.find((p) => p.id === postId) ?? null;
  });
}

export async function createOkazuPostInStore(input: {
  category: unknown;
  title: unknown;
  body: unknown;
  fileIds: unknown;
  attested?: unknown;
}): Promise<OkazuPost> {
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

  return withStoreLock(async () => {
    const db = await loadAndPruneDb();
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
      const { diskFileName: _omit, ...pub } = rec;
      attachedFiles.push(pub);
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
    await writeDbAtomic(db);
    return post;
  });
}

export async function addOkazuCommentInStore(input: {
  postId: string;
  author: unknown;
  body: unknown;
}): Promise<{ comment: OkazuComment; post: OkazuPost }> {
  const postId = typeof input.postId === 'string' ? input.postId.trim() : '';
  if (!ID_RE.test(postId)) {
    throw new Error('投稿IDが不正です');
  }

  const bodyRes = normalizeOkazuCommentBody(input.body);
  if (!bodyRes.ok) {
    throw new Error(bodyRes.error);
  }
  const author = normalizeOkazuAuthor(input.author);

  return withStoreLock(async () => {
    const db = await loadAndPruneDb();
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
    await writeDbAtomic(db);
    return { comment, post: db.posts[idx] };
  });
}

export async function getOkazuFileForServing(fileId: string): Promise<{
  filePath: string;
  mimeType: string;
  fileName: string;
  sizeBytes: number;
} | null> {
  if (!ID_RE.test(fileId)) return null;
  const db = await withStoreLock(() => loadAndPruneDb());
  const rec = db.files[fileId];
  if (!rec) return null;
  const filePath = path.join(getFilesDir(), rec.diskFileName);
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) return null;
    return {
      filePath,
      mimeType: rec.mimeType,
      fileName: rec.fileName,
      sizeBytes: stat.size,
    };
  } catch {
    return null;
  }
}
