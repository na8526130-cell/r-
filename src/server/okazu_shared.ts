import type {
  OkazuCategory,
  OkazuCategoryCounts,
  OkazuComment,
  OkazuFileRef,
  OkazuPost,
  OkazuSort,
} from '../types.ts';

export const OKAZU_TITLE_MAX_LEN = 50;
export const OKAZU_COMMENT_MAX_LEN = 100;
export const OKAZU_AUTHOR_MAX_LEN = 30;
export const OKAZU_BODY_MAX_LEN = 20000;
export const OKAZU_DEFAULT_AUTHOR = 'MIST愛用者';
export const OKAZU_RETENTION_DAYS = 365;
export const OKAZU_RETENTION_MS = OKAZU_RETENTION_DAYS * 24 * 60 * 60 * 1000;
export const OKAZU_MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MiB
export const OKAZU_CHUNK_BYTES = 512 * 1024; // 512 KiB per RPC/HTTP chunk
export const OKAZU_MAX_FILES_PER_POST = 40;

const IMAGE_EXT_MIME_MAP: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
};

const VIDEO_EXT_MIME_MAP: Record<string, string> = {
  mp4: 'video/mp4',
  m4v: 'video/x-m4v',
  webm: 'video/webm',
  mov: 'video/quicktime',
  ogv: 'video/ogg',
};

const ALLOWED_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
]);

const ALLOWED_VIDEO_MIMES = new Set([
  'video/mp4',
  'video/x-m4v',
  'video/webm',
  'video/quicktime',
  'video/ogg',
]);

export function countChars(text: string): number {
  return Array.from(text).length;
}

export function normalizeOkazuTitle(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  const title = typeof raw === 'string' ? raw.replace(/\r?\n/g, ' ').trim() : '';
  if (!title) {
    return { ok: false, error: 'タイトルを入力してください' };
  }
  if (countChars(title) > OKAZU_TITLE_MAX_LEN) {
    return {
      ok: false,
      error: `タイトルは${OKAZU_TITLE_MAX_LEN}文字以内にしてください`,
    };
  }
  return { ok: true, value: title };
}

export function normalizeOkazuCommentBody(
  raw: unknown,
): { ok: true; value: string } | { ok: false; error: string } {
  const body = typeof raw === 'string' ? raw.trim() : '';
  if (!body) {
    return { ok: false, error: 'コメントを入力してください' };
  }
  if (countChars(body) > OKAZU_COMMENT_MAX_LEN) {
    return {
      ok: false,
      error: `コメントは${OKAZU_COMMENT_MAX_LEN}文字以内にしてください`,
    };
  }
  return { ok: true, value: body };
}

export function normalizeOkazuAuthor(raw: unknown): string {
  const cleaned = typeof raw === 'string' ? raw.replace(/\r?\n/g, ' ').trim() : '';
  if (!cleaned) return OKAZU_DEFAULT_AUTHOR;
  return Array.from(cleaned).slice(0, OKAZU_AUTHOR_MAX_LEN).join('');
}

export function normalizeOkazuPostBody(raw: unknown): string {
  const body = typeof raw === 'string' ? raw.replace(/\r\n/g, '\n').trim() : '';
  if (!body) return '';
  return Array.from(body).slice(0, OKAZU_BODY_MAX_LEN).join('');
}

export function validateOkazuCategory(raw: unknown): OkazuCategory | null {
  if (raw === 'image' || raw === 'manga' || raw === 'text' || raw === 'video') {
    return raw;
  }
  return null;
}

export function normalizeOkazuSort(raw: unknown): OkazuSort {
  if (raw === 'oldest' || raw === 'most_commented') return raw;
  return 'newest';
}

export function sanitizeUploadFileName(rawName: unknown): string {
  const raw = typeof rawName === 'string' ? rawName : 'file';
  const cleaned = raw
    .replace(/[\r\n\0/\\<>:"|?*]+/g, '_')
    .trim()
    .slice(0, 120);
  return cleaned || 'upload.bin';
}

export function resolveSafeMediaMime(
  rawMime: unknown,
  fileName: string,
): { ok: true; mimeType: string; kind: 'image' | 'video' } | { ok: false; error: string } {
  const mime = typeof rawMime === 'string' ? rawMime.split(';')[0].trim().toLowerCase() : '';
  if (ALLOWED_IMAGE_MIMES.has(mime)) {
    return {
      ok: true,
      mimeType: mime === 'image/jpg' ? 'image/jpeg' : mime,
      kind: 'image',
    };
  }
  if (ALLOWED_VIDEO_MIMES.has(mime)) {
    return { ok: true, mimeType: mime, kind: 'video' };
  }

  const extMatch = fileName.toLowerCase().match(/\.([a-z0-9]+)$/);
  const ext = extMatch ? extMatch[1] : '';
  if (ext && IMAGE_EXT_MIME_MAP[ext]) {
    return { ok: true, mimeType: IMAGE_EXT_MIME_MAP[ext], kind: 'image' };
  }
  if (ext && VIDEO_EXT_MIME_MAP[ext]) {
    return { ok: true, mimeType: VIDEO_EXT_MIME_MAP[ext], kind: 'video' };
  }

  return {
    ok: false,
    error: '対応しているファイル形式は画像 (JPG/PNG/WebP/GIF/AVIF) または動画 (MP4/WebM/MOV) です',
  };
}

export function pruneExpiredOkazuPosts(posts: OkazuPost[], now = Date.now()): {
  posts: OkazuPost[];
  removedFileIds: string[];
  changed: boolean;
} {
  const kept: OkazuPost[] = [];
  const removedFileIds: string[] = [];
  let changed = false;

  for (const post of posts) {
    if (!post || typeof post.expiresAt !== 'number' || post.expiresAt <= now) {
      changed = true;
      if (Array.isArray(post?.files)) {
        for (const f of post.files) {
          if (f?.id) removedFileIds.push(f.id);
        }
      }
      continue;
    }

    const origFiles = Array.isArray(post.files) ? post.files : [];
    const liveFiles: OkazuFileRef[] = [];
    for (const f of origFiles) {
      if (f && typeof f.expiresAt === 'number' && f.expiresAt > now) {
        liveFiles.push(f);
      } else {
        changed = true;
        if (f?.id) removedFileIds.push(f.id);
      }
    }

    const origComments = Array.isArray(post.comments) ? post.comments : [];
    const liveComments: OkazuComment[] = [];
    for (const c of origComments) {
      if (c && typeof c.expiresAt === 'number' && c.expiresAt > now) {
        liveComments.push(c);
      } else {
        changed = true;
      }
    }

    kept.push({
      ...post,
      files: liveFiles,
      comments: liveComments,
    });
  }

  return { posts: kept, removedFileIds, changed };
}

export function matchesOkazuSearch(post: OkazuPost, query: string): boolean {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return true;

  const terms = trimmed.split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;

  const parts: string[] = [post.title, post.body];
  for (const f of post.files) {
    parts.push(f.fileName);
  }
  for (const c of post.comments) {
    parts.push(c.author, c.body);
  }
  const haystack = parts.join('\n').toLowerCase();

  return terms.every((term) => haystack.includes(term));
}

export function queryOkazuPosts(
  allPosts: OkazuPost[],
  opts: {
    q?: string;
    category?: string;
    sort?: string;
    page?: number;
    limit?: number;
  },
): {
  posts: OkazuPost[];
  total: number;
  page: number;
  hasNext: boolean;
  counts: OkazuCategoryCounts;
} {
  const q = String(opts.q ?? '').trim();
  const categoryFilter = validateOkazuCategory(opts.category);
  const sort = normalizeOkazuSort(opts.sort);
  const limit = Math.max(1, Math.min(48, Number(opts.limit) || 18));
  const page = Math.max(1, Number(opts.page) || 1);

  const searched = q ? allPosts.filter((p) => matchesOkazuSearch(p, q)) : allPosts;

  const counts: OkazuCategoryCounts = {
    all: searched.length,
    image: 0,
    manga: 0,
    text: 0,
    video: 0,
  };
  for (const p of searched) {
    if (p.category === 'image') counts.image++;
    else if (p.category === 'manga') counts.manga++;
    else if (p.category === 'text') counts.text++;
    else if (p.category === 'video') counts.video++;
  }

  const filtered = categoryFilter
    ? searched.filter((p) => p.category === categoryFilter)
    : [...searched];

  filtered.sort((a, b) => {
    if (sort === 'oldest') return a.createdAt - b.createdAt;
    if (sort === 'most_commented') {
      const diff = b.comments.length - a.comments.length;
      return diff !== 0 ? diff : b.createdAt - a.createdAt;
    }
    return b.createdAt - a.createdAt;
  });

  const total = filtered.length;
  const start = (page - 1) * limit;
  const slice = filtered.slice(start, start + limit);

  return {
    posts: slice,
    total,
    page,
    hasNext: start + slice.length < total,
    counts,
  };
}
export const OKAZU_ATTESTATION_REQUIRED_MESSAGE =
  '投稿前の確認チェックボックスにチェックを入れてください';

export function isOkazuPostAttested(raw: unknown): boolean {
  return raw === true;
}
