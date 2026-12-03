import {
  ArrowDown,
  ArrowUp,
  BookOpen,
  Check,
  CheckSquare,
  Download,
  FileText,
  Film,
  Image as ImageIcon,
  Loader2,
  MessageSquare,
  Plus,
  Search,
  Square,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import JSZip from 'jszip';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DragEvent, FormEvent } from 'react';
import type {
  OkazuCategory,
  OkazuCategoryCounts,
  OkazuFileRef,
  OkazuListResponse,
  OkazuPost,
  OkazuSort,
} from '../types';
import { buildApiUrl } from '../utils/apiBase';
import { apiFetch, isGasRuntime } from '../utils/gasTransport';
import { dataUrlToBytes, sanitizeMangaFilename } from '../utils/mangaExporter';
import { triggerBlobDownload } from '../utils/mp4Downloader';

const MAX_TITLE_LEN = 50;
const MAX_COMMENT_LEN = 100;
const MAX_AUTHOR_LEN = 30;
const DEFAULT_COMMENT_AUTHOR = 'MIST愛用者';
const MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MiB
const CHUNK_BYTES = 512 * 1024; // 512 KiB
const MAX_FILES_PER_POST = 40;

const CATEGORY_LABELS: Record<OkazuCategory, string> = {
  image: '画像',
  manga: '漫画',
  text: '文章',
  video: '動画',
};

const EMPTY_COUNTS: OkazuCategoryCounts = {
  all: 0,
  image: 0,
  manga: 0,
  text: 0,
  video: 0,
};

const gasFileDataUrlCache = new Map<string, string>();

function countChars(value: string): number {
  return Array.from(value).length;
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDateYmd(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}/${m}/${day}`;
}

function formatDateTime(ts: number): string {
  return new Date(ts).toLocaleString('ja-JP', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let start = 0; start < bytes.length; start += 0x8000) {
    const end = Math.min(start + 0x8000, bytes.length);
    let chunk = '';
    for (let i = start; i < end; i++) {
      chunk += String.fromCharCode(bytes[i]);
    }
    parts.push(chunk);
  }
  return btoa(parts.join(''));
}

function dataUrlToBlobUrl(dataUrl: string, fallbackMime: string): string {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx < 0) return dataUrl;
  const header = dataUrl.slice(0, commaIdx);
  const b64 = dataUrl.slice(commaIdx + 1);
  const mimeMatch = /^data:([^;]+);base64/i.exec(header);
  const mimeType = mimeMatch ? mimeMatch[1] : fallbackMime || 'application/octet-stream';
  const binary = atob(b64);
  const len = binary.length;
  const arr = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    arr[i] = binary.charCodeAt(i);
  }
  return URL.createObjectURL(new Blob([arr], { type: mimeType }));
}

function CategoryIcon({ category, className }: { category: OkazuCategory; className?: string }) {
  switch (category) {
    case 'image':
      return <ImageIcon className={className ?? 'w-4 h-4'} />;
    case 'manga':
      return <BookOpen className={className ?? 'w-4 h-4'} />;
    case 'text':
      return <FileText className={className ?? 'w-4 h-4'} />;
    case 'video':
      return <Film className={className ?? 'w-4 h-4'} />;
  }
}

interface OkazuMediaLoaderProps {
  file: OkazuFileRef;
  apiBaseUrl: string;
  authToken: string;
  mode: 'image' | 'video';
  className?: string;
  alt?: string;
  onImageClick?: (resolvedSrc: string) => void;
}

function OkazuMediaAsset({
  file,
  apiBaseUrl,
  authToken,
  mode,
  className,
  alt,
  onImageClick,
}: OkazuMediaLoaderProps) {
  const isGas = isGasRuntime(apiBaseUrl);
  const directUrl = buildApiUrl(
    `/api/okazu/files/${encodeURIComponent(file.id)}?token=${encodeURIComponent(authToken)}`,
    apiBaseUrl,
  );

  const [resolvedSrc, setResolvedSrc] = useState<string>(() => {
    if (!isGas) return directUrl;
    if (mode === 'image') return gasFileDataUrlCache.get(file.id) ?? '';
    return '';
  });
  const [loading, setLoading] = useState<boolean>(isGas && !resolvedSrc);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!isGas) {
      setResolvedSrc(directUrl);
      setLoading(false);
      setFailed(false);
      return;
    }

    if (mode === 'image') {
      const cached = gasFileDataUrlCache.get(file.id);
      if (cached) {
        setResolvedSrc(cached);
        setLoading(false);
        return;
      }
    }

    let cancelled = false;
    let createdObjectUrl = '';
    setLoading(true);
    setFailed(false);

    (async () => {
      try {
        const res = await apiFetch(
          `/api/okazu/files/${encodeURIComponent(file.id)}?format=base64`,
          {
            headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
          },
          apiBaseUrl,
        );
        const data = (await res.json()) as {
          ok?: boolean;
          dataUrl?: string;
          mimeType?: string;
        };
        if (!res.ok || !data?.ok || !data.dataUrl) {
          throw new Error('media load failed');
        }
        if (cancelled) return;
        if (mode === 'image') {
          if (gasFileDataUrlCache.size > 150) {
            const oldest = gasFileDataUrlCache.keys().next().value;
            if (oldest) gasFileDataUrlCache.delete(oldest);
          }
          gasFileDataUrlCache.set(file.id, data.dataUrl);
          setResolvedSrc(data.dataUrl);
        } else {
          createdObjectUrl = dataUrlToBlobUrl(data.dataUrl, file.mimeType);
          setResolvedSrc(createdObjectUrl);
        }
      } catch {
        if (!cancelled) setFailed(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      if (createdObjectUrl) {
        URL.revokeObjectURL(createdObjectUrl);
      }
    };
  }, [apiBaseUrl, authToken, directUrl, file.id, file.mimeType, isGas, mode]);

  if (loading) {
    return (
      <div className="w-full h-full min-h-[160px] flex items-center justify-center bg-[#0A0D14] text-zinc-500">
        <Loader2 className="w-5 h-5 animate-spin text-rose-500" />
      </div>
    );
  }

  if (failed || !resolvedSrc) {
    return (
      <div className="w-full h-full min-h-[160px] flex flex-col items-center justify-center gap-1.5 bg-[#0A0D14] text-zinc-500 text-xs">
        <CategoryIcon category={mode === 'video' ? 'video' : 'image'} className="w-5 h-5" />
        <span>メディアを読み込めませんでした</span>
      </div>
    );
  }

  if (mode === 'video') {
    return (
      <video
        src={resolvedSrc}
        controls
        playsInline
        preload="metadata"
        className={className ?? 'w-full max-h-[70vh] rounded-lg bg-black'}
      />
    );
  }

  return (
    <img
      src={resolvedSrc}
      alt={alt ?? file.fileName}
      loading="lazy"
      onClick={() => onImageClick?.(resolvedSrc)}
      className={className ?? 'w-full h-auto rounded-lg object-contain'}
    />
  );
}

interface OkazuShareViewProps {
  apiBaseUrl: string;
  authToken: string;
}

export function OkazuShareView({ apiBaseUrl, authToken }: OkazuShareViewProps) {
  // Dedicated search & list state
  const [searchDraft, setSearchDraft] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [filterCategory, setFilterCategory] = useState<'all' | OkazuCategory>('all');
  const [sortOrder, setSortOrder] = useState<OkazuSort>('newest');
  const [page, setPage] = useState(1);

  const [posts, setPosts] = useState<OkazuPost[]>([]);
  const [counts, setCounts] = useState<OkazuCategoryCounts>(EMPTY_COUNTS);
  const [total, setTotal] = useState(0);
  const [hasNext, setHasNext] = useState(false);
  const [loadingList, setLoadingList] = useState(true);
  const [listError, setListError] = useState('');

  // Composer state
  const [composerOpen, setComposerOpen] = useState(false);
  const [postCategory, setPostCategory] = useState<OkazuCategory>('image');
  const [postTitle, setPostTitle] = useState('');
  const [postBody, setPostBody] = useState('');
  const [uploadedFiles, setUploadedFiles] = useState<OkazuFileRef[]>([]);
  const [isDragOver, setIsDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadPercent, setUploadPercent] = useState(0);
  const [uploadLabel, setUploadLabel] = useState('');
  const [uploadStatusMsg, setUploadStatusMsg] = useState('');
  const [uploadStatusKind, setUploadStatusKind] = useState<'error' | 'success' | ''>('');
  const [submittingPost, setSubmittingPost] = useState(false);
  const [composerError, setComposerError] = useState('');
  const [postConfirmed, setPostConfirmed] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Detail modal + comment + download state
  const [selectedPost, setSelectedPost] = useState<OkazuPost | null>(null);
  const [mangaFitWidth, setMangaFitWidth] = useState(true);
  const [zoomSrc, setZoomSrc] = useState<string | null>(null);
  const [commentAuthor, setCommentAuthor] = useState(DEFAULT_COMMENT_AUTHOR);
  const [commentBody, setCommentBody] = useState('');
  const [submittingComment, setSubmittingComment] = useState(false);
  const [commentError, setCommentError] = useState('');
  const [downloadingFileId, setDownloadingFileId] = useState<string | null>(null);
  const [downloadingZip, setDownloadingZip] = useState(false);
  const [downloadProgressText, setDownloadProgressText] = useState('');
  const [downloadError, setDownloadError] = useState('');
  const [readyBlobUrls, setReadyBlobUrls] = useState<Record<string, string>>({});
  const readyBlobUrlsRef = useRef<Record<string, string>>({});

  useEffect(() => {
    const urls = readyBlobUrlsRef.current;
    return () => {
      for (const u of Object.values(urls)) {
        URL.revokeObjectURL(u);
      }
    };
  }, []);

  const buildAuthHeaders = useCallback(
    (includeJson = false): Record<string, string> => {
      const hdrs: Record<string, string> = {};
      if (authToken) {
        hdrs.Authorization = `Bearer ${authToken}`;
      }
      if (includeJson) {
        hdrs['Content-Type'] = 'application/json';
      }
      return hdrs;
    },
    [authToken],
  );

  const fetchPosts = useCallback(
    async (opts?: {
      q?: string;
      category?: 'all' | OkazuCategory;
      sort?: OkazuSort;
      targetPage?: number;
    }) => {
      const q = opts?.q ?? appliedQuery;
      const category = opts?.category ?? filterCategory;
      const sort = opts?.sort ?? sortOrder;
      const targetPage = opts?.targetPage ?? page;

      setLoadingList(true);
      setListError('');
      try {
        const params = new URLSearchParams();
        if (q.trim()) params.set('q', q.trim());
        if (category !== 'all') params.set('category', category);
        params.set('sort', sort);
        params.set('page', String(targetPage));
        params.set('limit', '18');

        const res = await apiFetch(
          `/api/okazu/posts?${params.toString()}`,
          { headers: buildAuthHeaders() },
          apiBaseUrl,
        );
        const data = (await res.json()) as OkazuListResponse;
        if (!res.ok || !data?.ok) {
          throw new Error(data?.error || '投稿一覧の取得に失敗しました');
        }
        setPosts(Array.isArray(data.posts) ? data.posts : []);
        setCounts(data.counts ?? EMPTY_COUNTS);
        setTotal(Number(data.total) || 0);
        setHasNext(Boolean(data.hasNext));
        setPage(Number(data.page) || targetPage);
      } catch (err) {
        setListError(err instanceof Error ? err.message : '投稿一覧の取得に失敗しました');
      } finally {
        setLoadingList(false);
      }
    },
    [apiBaseUrl, appliedQuery, buildAuthHeaders, filterCategory, page, sortOrder],
  );

  useEffect(() => {
    void fetchPosts();
  }, [fetchPosts]);

  // Keyboard Escape handler for modal & lightbox
  useEffect(() => {
    if (!selectedPost && !zoomSrc) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (zoomSrc) setZoomSrc(null);
        else setSelectedPost(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedPost, zoomSrc]);

  const handleSearchSubmit = (e: FormEvent) => {
    e.preventDefault();
    const nextQ = searchDraft.trim();
    setAppliedQuery(nextQ);
    setPage(1);
    void fetchPosts({ q: nextQ, targetPage: 1 });
  };

  const handleClearSearch = () => {
    setSearchDraft('');
    setAppliedQuery('');
    setPage(1);
    void fetchPosts({ q: '', targetPage: 1 });
  };

  const handleSelectFilterCategory = (cat: 'all' | OkazuCategory) => {
    setFilterCategory(cat);
    setPage(1);
    void fetchPosts({ category: cat, targetPage: 1 });
  };

  const handleChangeSort = (nextSort: OkazuSort) => {
    setSortOrder(nextSort);
    setPage(1);
    void fetchPosts({ sort: nextSort, targetPage: 1 });
  };

  const handleSelectComposerCategory = (cat: OkazuCategory) => {
    setPostCategory(cat);
    setComposerError('');
    setUploadStatusMsg('');
    setUploadStatusKind('');
    setUploadedFiles((prev) =>
      prev.filter((f) =>
        cat === 'video' ? f.mimeType.startsWith('video/') : f.mimeType.startsWith('image/'),
      ),
    );
  };

  // FileUp! lite-style chunked upload loop
  const uploadSelectedFiles = async (fileList: FileList | File[]) => {
    const candidates = Array.from(fileList);
    if (candidates.length === 0 || uploading) return;

    const isVideoMode = postCategory === 'video';
    const queue = isVideoMode ? [candidates[0]] : candidates;

    if (!isVideoMode && uploadedFiles.length + queue.length > MAX_FILES_PER_POST) {
      setUploadStatusMsg(`1つの投稿に添付できるファイルは最大${MAX_FILES_PER_POST}件までです。`);
      setUploadStatusKind('error');
      return;
    }

    for (const file of queue) {
      if (file.size <= 0) {
        setUploadStatusMsg('空のファイルはアップロードできません。');
        setUploadStatusKind('error');
        return;
      }
      if (file.size > MAX_FILE_BYTES) {
        setUploadStatusMsg('ファイルサイズは50 MiB以下にしてください。');
        setUploadStatusKind('error');
        return;
      }
    }

    setUploading(true);
    setComposerError('');
    setUploadStatusMsg('');
    setUploadStatusKind('');
    setUploadPercent(0);
    setUploadLabel('準備中…');

    const completedRefs: OkazuFileRef[] = [];

    try {
      for (let fIdx = 0; fIdx < queue.length; fIdx++) {
        const file = queue[fIdx];
        let activeUploadId: string | null = null;
        try {
          setUploadLabel(
            queue.length > 1
              ? `(${fIdx + 1}/${queue.length}) ${file.name} を準備中…`
              : '準備中…',
          );

          const beginRes = await apiFetch(
            '/api/okazu/upload/begin',
            {
              method: 'POST',
              headers: buildAuthHeaders(true),
              body: JSON.stringify({
                fileName: file.name,
                mimeType: file.type || 'application/octet-stream',
                fileSize: file.size,
              }),
            },
            apiBaseUrl,
          );
          const beginJson = (await beginRes.json()) as {
            ok?: boolean;
            uploadId?: string;
            chunkSize?: number;
            chunkCount?: number;
            error?: string;
          };
          if (!beginRes.ok || !beginJson.ok || !beginJson.uploadId) {
            throw new Error(beginJson.error || 'アップロード開始に失敗しました。');
          }

          activeUploadId = beginJson.uploadId;
          const chunkSize = Number(beginJson.chunkSize) || CHUNK_BYTES;
          const chunkCount = Math.max(1, Number(beginJson.chunkCount) || 1);

          for (let index = 0; index < chunkCount; index++) {
            const start = index * chunkSize;
            const end = Math.min(start + chunkSize, file.size);
            const sliceBuf = await file.slice(start, end).arrayBuffer();
            const b64 = bytesToBase64(new Uint8Array(sliceBuf));

            const chunkRes = await apiFetch(
              '/api/okazu/upload/chunk',
              {
                method: 'POST',
                headers: buildAuthHeaders(true),
                body: JSON.stringify({
                  uploadId: activeUploadId,
                  index,
                  dataBase64: b64,
                }),
              },
              apiBaseUrl,
            );
            const chunkJson = (await chunkRes.json()) as { ok?: boolean; error?: string };
            if (!chunkRes.ok || !chunkJson.ok) {
              throw new Error(chunkJson.error || 'チャンク送信に失敗しました。');
            }

            const overallProgress =
              ((fIdx + (index + 1) / chunkCount) / queue.length) * 95;
            const rounded = Math.max(1, Math.min(95, Math.round(overallProgress)));
            setUploadPercent(rounded);
            setUploadLabel(
              queue.length > 1
                ? `${fIdx + 1}/${queue.length} 件目 · ${rounded}%`
                : `${rounded}%`,
            );
          }

          const completeRes = await apiFetch(
            '/api/okazu/upload/complete',
            {
              method: 'POST',
              headers: buildAuthHeaders(true),
              body: JSON.stringify({ uploadId: activeUploadId }),
            },
            apiBaseUrl,
          );
          const completeJson = (await completeRes.json()) as {
            ok?: boolean;
            file?: OkazuFileRef;
            error?: string;
          };
          if (!completeRes.ok || !completeJson.ok || !completeJson.file) {
            throw new Error(completeJson.error || 'アップロード完了処理に失敗しました。');
          }

          activeUploadId = null;
          completedRefs.push(completeJson.file);
        } catch (err) {
          if (activeUploadId) {
            try {
              await apiFetch(
                '/api/okazu/upload/abort',
                {
                  method: 'POST',
                  headers: buildAuthHeaders(true),
                  body: JSON.stringify({ uploadId: activeUploadId }),
                },
                apiBaseUrl,
              );
            } catch {
              // ignore cleanup error
            }
          }
          throw err;
        }
      }

      setUploadPercent(100);
      setUploadLabel('完了');
      setUploadedFiles((prev) =>
        isVideoMode ? completedRefs.slice(0, 1) : [...prev, ...completedRefs],
      );
      setUploadStatusMsg(`${completedRefs.length}件のファイルをアップロードしました。`);
      setUploadStatusKind('success');
    } catch (err) {
      if (completedRefs.length > 0) {
        setUploadedFiles((prev) =>
          isVideoMode ? completedRefs.slice(0, 1) : [...prev, ...completedRefs],
        );
      }
      setUploadStatusMsg(
        err instanceof Error ? err.message : 'アップロードに失敗しました。',
      );
      setUploadStatusKind('error');
    } finally {
      setUploading(false);
    }
  };

  const handleOpenPicker = () => {
    if (uploading || !fileInputRef.current) return;
    fileInputRef.current.value = '';
    fileInputRef.current.click();
  };

  const handleDropZoneDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragOver(false);
    if (uploading) return;
    const files = e.dataTransfer?.files;
    if (!files || files.length === 0) return;
    if (postCategory === 'video' && files.length > 1) {
      setUploadStatusMsg('動画カテゴリでは1度に1つのファイルを選択してください。');
      setUploadStatusKind('error');
      return;
    }
    void uploadSelectedFiles(files);
  };

  const moveUploadedFile = (idx: number, delta: -1 | 1) => {
    setUploadedFiles((prev) => {
      const target = idx + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(idx, 1);
      next.splice(target, 0, moved);
      return next;
    });
  };

  const removeUploadedFile = (fileId: string) => {
    setUploadedFiles((prev) => prev.filter((f) => f.id !== fileId));
  };

  const handleCreatePost = async (e: FormEvent) => {
    e.preventDefault();
    setComposerError('');

    const titleTrimmed = postTitle.trim();
    if (!titleTrimmed) {
      setComposerError('タイトルを入力してください');
      return;
    }
    if (countChars(titleTrimmed) > MAX_TITLE_LEN) {
      setComposerError(`タイトルは${MAX_TITLE_LEN}文字以内にしてください`);
      return;
    }
    if (postCategory === 'text' && !postBody.trim()) {
      setComposerError('文章カテゴリでは本文を入力してください');
      return;
    }
    if (
      (postCategory === 'image' || postCategory === 'manga' || postCategory === 'video') &&
      uploadedFiles.length === 0
    ) {
      setComposerError('ファイルを1つ以上アップロードしてください');
      return;
    }
    if (!postConfirmed) {
      setComposerError('投稿前の確認チェックボックスにチェックを入れてください');
      return;
    }

    setSubmittingPost(true);
    try {
      const res = await apiFetch(
        '/api/okazu/posts',
        {
          method: 'POST',
          headers: buildAuthHeaders(true),
          body: JSON.stringify({
            category: postCategory,
            title: titleTrimmed,
            body: postBody,
            fileIds: uploadedFiles.map((f) => f.id),
            attested: postConfirmed,
          }),
        },
        apiBaseUrl,
      );
      const data = (await res.json()) as {
        ok?: boolean;
        post?: OkazuPost;
        error?: string;
      };
      if (!res.ok || !data?.ok || !data.post) {
        throw new Error(data?.error || '投稿の作成に失敗しました');
      }

      setPostTitle('');
      setPostBody('');
      setUploadedFiles([]);
      setUploadStatusMsg('');
      setUploadStatusKind('');
      setPostConfirmed(false);
      setComposerOpen(false);
      setFilterCategory('all');
      setAppliedQuery('');
      setSearchDraft('');
      setPage(1);
      setSelectedPost(data.post);
      void fetchPosts({ q: '', category: 'all', targetPage: 1 });
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : '投稿の作成に失敗しました');
    } finally {
      setSubmittingPost(false);
    }
  };

  const handleSubmitComment = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedPost) return;
    setCommentError('');

    const bodyTrimmed = commentBody.trim();
    if (!bodyTrimmed) {
      setCommentError('コメントを入力してください');
      return;
    }
    if (countChars(bodyTrimmed) > MAX_COMMENT_LEN) {
      setCommentError(`コメントは${MAX_COMMENT_LEN}文字以内にしてください`);
      return;
    }

    const authorToSend = commentAuthor.trim() || DEFAULT_COMMENT_AUTHOR;

    setSubmittingComment(true);
    try {
      const res = await apiFetch(
        `/api/okazu/posts/${encodeURIComponent(selectedPost.id)}/comments`,
        {
          method: 'POST',
          headers: buildAuthHeaders(true),
          body: JSON.stringify({
            author: authorToSend,
            body: bodyTrimmed,
          }),
        },
        apiBaseUrl,
      );
      const data = (await res.json()) as {
        ok?: boolean;
        post?: OkazuPost;
        error?: string;
      };
      if (!res.ok || !data?.ok || !data.post) {
        throw new Error(data?.error || 'コメントの投稿に失敗しました');
      }

      setSelectedPost(data.post);
      setPosts((prev) => prev.map((p) => (p.id === data.post!.id ? data.post! : p)));
      setCommentBody('');
    } catch (err) {
      setCommentError(err instanceof Error ? err.message : 'コメントの投稿に失敗しました');
    } finally {
      setSubmittingComment(false);
    }
  };

  const titleLen = countChars(postTitle.trim());
  const commentLen = countChars(commentBody.trim());
  const isGasMode = isGasRuntime(apiBaseUrl);

  const openPostModal = (post: OkazuPost) => {
    setSelectedPost(post);
    setCommentError('');
    setDownloadError('');
    setDownloadProgressText('');
  };

  const fetchOkazuFileBytes = async (file: OkazuFileRef): Promise<Uint8Array> => {
    if (isGasMode) {
      const cached = gasFileDataUrlCache.get(file.id);
      if (cached) {
        return dataUrlToBytes(cached).bytes;
      }
      const res = await apiFetch(
        `/api/okazu/files/${encodeURIComponent(file.id)}?format=base64`,
        { headers: buildAuthHeaders() },
        apiBaseUrl,
      );
      const data = (await res.json()) as {
        ok?: boolean;
        dataUrl?: string;
        error?: string;
      };
      if (!res.ok || !data?.ok || !data.dataUrl) {
        throw new Error(data?.error || 'ファイルの取得に失敗しました');
      }
      if (file.mimeType.startsWith('image/')) {
        if (gasFileDataUrlCache.size > 150) {
          const oldest = gasFileDataUrlCache.keys().next().value;
          if (oldest) gasFileDataUrlCache.delete(oldest);
        }
        gasFileDataUrlCache.set(file.id, data.dataUrl);
      }
      return dataUrlToBytes(data.dataUrl).bytes;
    }

    const res = await apiFetch(
      `/api/okazu/files/${encodeURIComponent(file.id)}`,
      { headers: buildAuthHeaders() },
      apiBaseUrl,
    );
    if (!res.ok) {
      throw new Error(`ファイルの取得に失敗しました (HTTP ${res.status})`);
    }
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!file.mimeType.startsWith('text/') && ct.includes('text/html')) {
      throw new Error('メディアではなくHTMLページが返されたため保存を中止しました');
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (!file.mimeType.startsWith('text/') && bytes.length > 0) {
      const headText = String.fromCharCode(...bytes.subarray(0, 32))
        .trimStart()
        .toLowerCase();
      if (headText.startsWith('<!doc') || headText.startsWith('<html')) {
        throw new Error('メディアではなくHTMLページが返されたため保存を中止しました');
      }
    }
    return bytes;
  };

  const handleDownloadSingleFile = async (
    file: OkazuFileRef,
    customFilename?: string,
  ) => {
    const targetName = customFilename || file.fileName || 'download';
    setDownloadError('');

    const existingBlobUrl = readyBlobUrlsRef.current[file.id];
    if (existingBlobUrl) {
      triggerBlobDownload(existingBlobUrl, targetName);
      return;
    }

    setDownloadingFileId(file.id);
    try {
      const bytes = await fetchOkazuFileBytes(file);
      const owned = new Uint8Array(bytes);
      const blob = new Blob([owned], {
        type: file.mimeType || 'application/octet-stream',
      });
      const blobUrl = URL.createObjectURL(blob);
      readyBlobUrlsRef.current[file.id] = blobUrl;
      setReadyBlobUrls((prev) => ({ ...prev, [file.id]: blobUrl }));
      triggerBlobDownload(blobUrl, targetName);
    } catch (err) {
      setDownloadError(
        err instanceof Error ? err.message : 'ファイルのダウンロードに失敗しました',
      );
    } finally {
      setDownloadingFileId(null);
    }
  };

  const handleDownloadAllAsZip = async (post: OkazuPost) => {
    if (post.files.length === 0 || downloadingZip) return;
    setDownloadError('');
    setDownloadingZip(true);
    setDownloadProgressText(`準備中 (0/${post.files.length})...`);

    try {
      const zip = new JSZip();
      const padLen = Math.max(3, String(post.files.length).length);
      for (let i = 0; i < post.files.length; i++) {
        const f = post.files[i];
        setDownloadProgressText(`取得中 (${i + 1}/${post.files.length})...`);
        const bytes = await fetchOkazuFileBytes(f);
        const safeOriginal = (f.fileName || `file_${i + 1}`)
          .replace(/[\r\n"/\\<>:*?|]+/g, '_')
          .trim();
        const entryName =
          post.files.length > 1
            ? `${String(i + 1).padStart(padLen, '0')}_${safeOriginal}`
            : safeOriginal;
        zip.file(entryName, bytes, { compression: 'STORE' });
      }

      if (post.category === 'text' && post.body.trim()) {
        zip.file(`${sanitizeMangaFilename(post.title)}.txt`, `${post.title}\n\n${post.body}`);
      }

      setDownloadProgressText('ZIPを生成中...');
      const zipBlob = await zip.generateAsync({
        type: 'blob',
        mimeType: 'application/zip',
      });
      const blobUrl = URL.createObjectURL(zipBlob);
      triggerBlobDownload(blobUrl, `${sanitizeMangaFilename(post.title)}.zip`);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
    } catch (err) {
      setDownloadError(
        err instanceof Error ? err.message : 'ZIPダウンロードに失敗しました',
      );
    } finally {
      setDownloadingZip(false);
      setDownloadProgressText('');
    }
  };

  const handleDownloadTextPost = (post: OkazuPost) => {
    setDownloadError('');
    const content = `${post.title}\n\n${post.body}`;
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const blobUrl = URL.createObjectURL(blob);
    triggerBlobDownload(blobUrl, `${sanitizeMangaFilename(post.title)}.txt`);
    setTimeout(() => URL.revokeObjectURL(blobUrl), 30000);
  };

  return (
    <section className="space-y-8">
      {/* Header + Primary CTA */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-zinc-800/80 pb-6">
        <div className="space-y-2 max-w-2xl">
          <p className="text-xs font-mono tracking-wider text-zinc-400">
            COMMUNITY SHARE · 1 YEAR RETENTION
          </p>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-white">
            おかず共有
          </h1>
          <p className="text-sm text-zinc-400 leading-relaxed">
            画像・漫画・文章・動画を50文字以内のタイトルで共有できます。投稿・コメント（100文字以内）は1年間保存されます。
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            setComposerOpen((v) => {
              if (v) setPostConfirmed(false);
              return !v;
            });
          }}
          className="inline-flex items-center gap-2 rounded-lg bg-rose-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-rose-500 transition-colors whitespace-nowrap shrink-0"
        >
          {composerOpen ? <X className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
          {composerOpen ? '投稿フォームを閉じる' : '新規投稿する'}
        </button>
      </div>

      {/* Composer Panel */}
      {composerOpen && (
        <form
          onSubmit={handleCreatePost}
          className="rounded-xl border border-zinc-800 bg-[#111520] p-5 sm:p-6 space-y-6"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800/80 pb-4">
            <h2 className="text-base font-bold text-white">新規投稿を作成</h2>
            <span className="text-xs font-mono text-zinc-400">
              投稿データ・添付ファイルは投稿日から365日間保存されます
            </span>
          </div>

          {/* Category Selector */}
          <div className="space-y-2">
            <span className="block text-xs font-semibold text-zinc-300">投稿カテゴリ</span>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              {(['image', 'manga', 'text', 'video'] as OkazuCategory[]).map((cat) => {
                const active = postCategory === cat;
                return (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => handleSelectComposerCategory(cat)}
                    className={`flex items-center justify-center gap-2 rounded-lg border px-3 py-2.5 text-sm font-medium transition-colors whitespace-nowrap shrink-0 ${
                      active
                        ? 'border-rose-500 bg-rose-600/15 text-white'
                        : 'border-zinc-800 bg-[#0A0D14] text-zinc-400 hover:border-zinc-700 hover:text-zinc-200'
                    }`}
                  >
                    <CategoryIcon category={cat} className="w-4 h-4" />
                    <span>{CATEGORY_LABELS[cat]}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Title (<= 50 chars) */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="okazu-title" className="text-xs font-semibold text-zinc-300">
                タイトル（50文字以内・必須）
              </label>
              <span
                className={`text-xs font-mono tabular-nums ${
                  titleLen > MAX_TITLE_LEN ? 'text-rose-400' : 'text-zinc-400'
                }`}
              >
                {titleLen} / {MAX_TITLE_LEN}
              </span>
            </div>
            <input
              id="okazu-title"
              type="text"
              maxLength={MAX_TITLE_LEN}
              value={postTitle}
              onChange={(e) => setPostTitle(e.target.value)}
              placeholder="タイトルを入力（50文字以内）"
              className="w-full rounded-lg border border-zinc-800 bg-[#0A0D14] px-4 py-2.5 text-sm text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
            />
          </div>

          {/* Body / Caption */}
          <div className="space-y-2">
            <label htmlFor="okazu-body" className="block text-xs font-semibold text-zinc-300">
              {postCategory === 'text' ? '本文（必須）' : '説明・キャプション（任意）'}
            </label>
            <textarea
              id="okazu-body"
              rows={postCategory === 'text' ? 8 : 3}
              value={postBody}
              onChange={(e) => setPostBody(e.target.value)}
              placeholder={
                postCategory === 'text'
                  ? '小説・体験談・テキスト本文を入力してください...'
                  : '作品の説明や見どころを入力できます...'
              }
              className="w-full rounded-lg border border-zinc-800 bg-[#0A0D14] px-4 py-3 text-sm text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 leading-relaxed"
            />
          </div>

          {/* FileUp! lite-style Chunked Dropzone */}
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-zinc-300">
                {postCategory === 'text'
                  ? '挿絵画像（任意・複数可）'
                  : postCategory === 'video'
                    ? '動画ファイル（必須 · MP4/WebM/MOV · 最大50 MiB）'
                    : postCategory === 'manga'
                      ? '漫画ページ画像（必須 · 複数選択可 · 最大50 MiB/枚）'
                      : '画像ファイル（必須 · 複数選択可 · 最大50 MiB/枚）'}
              </span>
              <span className="text-[11px] font-mono text-zinc-500">
                チャンク分割送信対応（最大50 MiB）
              </span>
            </div>

            <div
              role="group"
              tabIndex={0}
              aria-label="ファイル選択エリア"
              onClick={(e) => {
                if ((e.target as HTMLElement).closest('button')) return;
                handleOpenPicker();
              }}
              onKeyDown={(e) => {
                if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
                  e.preventDefault();
                  handleOpenPicker();
                }
              }}
              onDragEnter={(e) => {
                e.preventDefault();
                if (!uploading) setIsDragOver(true);
              }}
              onDragOver={(e) => {
                e.preventDefault();
                if (!uploading) setIsDragOver(true);
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                setIsDragOver(false);
              }}
              onDrop={handleDropZoneDrop}
              className={`grid min-h-[160px] place-content-center gap-2 rounded-xl border-2 border-dashed p-6 text-center cursor-pointer transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 ${
                isDragOver
                  ? 'border-rose-500 bg-rose-950/20'
                  : uploadedFiles.length > 0
                    ? 'border-zinc-700 bg-[#0A0D14]/70'
                    : 'border-zinc-700/80 bg-[#0A0D14]/50 hover:border-zinc-600'
              }`}
            >
              <Upload className="w-6 h-6 text-zinc-400 mx-auto" />
              <strong className="text-sm font-semibold text-zinc-200">
                ファイルをここにドロップ
              </strong>
              <p className="text-xs text-zinc-400">
                またはクリックしてファイルを選択してください
              </p>
              <div className="pt-1">
                <button
                  type="button"
                  disabled={uploading}
                  onClick={handleOpenPicker}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3.5 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  {uploadedFiles.length > 0 ? 'ファイルを追加選択' : 'ファイルを選択'}
                </button>
              </div>
            </div>

            <input
              ref={fileInputRef}
              type="file"
              multiple={postCategory !== 'video'}
              accept={
                postCategory === 'video'
                  ? 'video/mp4,video/webm,video/quicktime,video/ogg,video/x-m4v,.mp4,.webm,.mov,.m4v,.ogv'
                  : 'image/jpeg,image/png,image/webp,image/gif,image/avif,.jpg,.jpeg,.png,.webp,.gif,.avif'
              }
              className="hidden"
              onChange={(e) => {
                if (e.target.files && e.target.files.length > 0) {
                  void uploadSelectedFiles(e.target.files);
                }
              }}
            />

            {/* Chunked Upload Progress Bar */}
            {uploading && (
              <div
                role="progressbar"
                aria-label="アップロード進捗"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={uploadPercent}
                className="relative flex items-center justify-center h-11 rounded-lg overflow-hidden bg-zinc-900 border border-zinc-800"
              >
                <div
                  className="absolute inset-y-0 left-0 bg-rose-600/80 transition-all duration-150"
                  style={{ width: `${uploadPercent}%` }}
                />
                <span className="relative z-10 text-xs font-mono font-semibold text-white">
                  {uploadLabel}
                </span>
              </div>
            )}

            {uploadStatusMsg && (
              <p
                role="status"
                aria-live="polite"
                className={`text-xs ${
                  uploadStatusKind === 'error' ? 'text-rose-400' : 'text-emerald-400'
                }`}
              >
                {uploadStatusMsg}
              </p>
            )}

            {/* Uploaded Files List */}
            {uploadedFiles.length > 0 && (
              <div className="divide-y divide-zinc-800/80 rounded-lg border border-zinc-800 bg-[#0A0D14]">
                {uploadedFiles.map((f, idx) => (
                  <div
                    key={f.id}
                    className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span className="font-mono text-zinc-500 tabular-nums shrink-0">
                        {String(idx + 1).padStart(2, '0')}
                      </span>
                      <span className="text-zinc-200 truncate">{f.fileName}</span>
                      <span className="font-mono text-zinc-500 tabular-nums shrink-0">
                        {formatFileSize(f.sizeBytes)}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {postCategory === 'manga' && uploadedFiles.length > 1 && (
                        <>
                          <button
                            type="button"
                            onClick={() => moveUploadedFile(idx, -1)}
                            disabled={idx === 0}
                            aria-label="上へ移動"
                            className="p-1 rounded text-zinc-400 hover:text-white hover:bg-zinc-800 disabled:opacity-30"
                          >
                            <ArrowUp className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => moveUploadedFile(idx, 1)}
                            disabled={idx === uploadedFiles.length - 1}
                            aria-label="下へ移動"
                            className="p-1 rounded text-zinc-400 hover:text-white hover:bg-zinc-800 disabled:opacity-30"
                          >
                            <ArrowDown className="w-3.5 h-3.5" />
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        onClick={() => removeUploadedFile(f.id)}
                        aria-label="削除"
                        className="p-1 rounded text-zinc-400 hover:text-rose-400 hover:bg-zinc-800"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <button
            type="button"
            role="checkbox"
            aria-checked={postConfirmed}
            onClick={() => {
              setPostConfirmed((prev) => !prev);
              if (composerError) setComposerError('');
            }}
            className={`w-full flex items-start gap-3 rounded-lg border px-4 py-3 text-left text-xs sm:text-sm transition-colors ${
              postConfirmed
                ? 'border-rose-500/60 bg-rose-950/20 text-zinc-100'
                : 'border-zinc-800 bg-[#0A0D14] text-zinc-300 hover:border-zinc-700'
            }`}
          >
            {postConfirmed ? (
              <CheckSquare className="w-4 h-4 text-rose-500 shrink-0 mt-0.5" />
            ) : (
              <Square className="w-4 h-4 text-zinc-500 shrink-0 mt-0.5" />
            )}
            <span className="leading-relaxed">
              投稿するコンテンツが利用規約（第5条）に違反しないこと（正当な権利を有し、違法コンテンツ・児童ポルノ・無許可の個人情報等を含まないこと）を確認しました
            </span>
          </button>

          {composerError && (
            <div className="rounded-lg border border-rose-500/30 bg-rose-950/30 px-4 py-2.5 text-xs text-rose-200">
              {composerError}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-3 pt-2 border-t border-zinc-800/80">
            <button
              type="button"
              onClick={() => {
                setPostConfirmed(false);
                setComposerOpen(false);
              }}
              className="rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 whitespace-nowrap shrink-0"
            >
              キャンセル
            </button>
            <button
              type="submit"
              disabled={submittingPost || uploading || !postConfirmed}
              className="inline-flex items-center gap-2 rounded-lg bg-rose-600 px-5 py-2 text-sm font-semibold text-white hover:bg-rose-500 transition-colors disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap shrink-0"
            >
              {submittingPost ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Check className="w-4 h-4" />
              )}
              投稿を公開する
            </button>
          </div>
        </form>
      )}

      {/* Dedicated Search & Filters Bar (おかず共有専用検索) */}
      <div className="space-y-4 rounded-xl border border-zinc-800/80 bg-[#111520] p-4 sm:p-5">
        <form onSubmit={handleSearchSubmit} className="flex flex-wrap items-center gap-3">
          <div className="relative flex-1 min-w-[220px]">
            <Search className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={searchDraft}
              onChange={(e) => setSearchDraft(e.target.value)}
              placeholder="おかず共有専用検索（タイトル・本文・ファイル名・コメント・投稿者名）"
              aria-label="おかず共有専用検索"
              className="w-full rounded-lg border border-zinc-800 bg-[#0A0D14] pl-10 pr-4 py-2.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
            />
          </div>
          <button
            type="submit"
            className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-rose-500 transition-colors whitespace-nowrap shrink-0"
          >
            <Search className="w-3.5 h-3.5" />
            検索
          </button>
          {(appliedQuery || searchDraft) && (
            <button
              type="button"
              onClick={handleClearSearch}
              className="rounded-lg border border-zinc-700 bg-zinc-900 px-3.5 py-2.5 text-xs font-medium text-zinc-300 hover:text-white hover:bg-zinc-800 whitespace-nowrap shrink-0"
            >
              条件クリア
            </button>
          )}
        </form>

        <div className="flex flex-wrap items-center justify-between gap-4 border-t border-zinc-800/70 pt-3">
          <div className="flex flex-wrap items-center gap-4">
            {(
              [
                { id: 'all', label: 'すべて', count: counts.all },
                { id: 'image', label: '画像', count: counts.image },
                { id: 'manga', label: '漫画', count: counts.manga },
                { id: 'text', label: '文章', count: counts.text },
                { id: 'video', label: '動画', count: counts.video },
              ] as const
            ).map((tab) => {
              const active = filterCategory === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => handleSelectFilterCategory(tab.id)}
                  className={`inline-flex items-center gap-1.5 py-1 text-xs font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'border-rose-500 text-white'
                      : 'border-transparent text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  <span>{tab.label}</span>
                  <span className="font-mono text-[11px] tabular-nums text-zinc-500">
                    ({tab.count})
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2">
            <label htmlFor="okazu-sort" className="text-xs text-zinc-400 whitespace-nowrap shrink-0">
              並び替え
            </label>
            <select
              id="okazu-sort"
              value={sortOrder}
              onChange={(e) => handleChangeSort(e.target.value as OkazuSort)}
              className="rounded-lg border border-zinc-800 bg-[#0A0D14] px-3 py-1.5 text-xs text-zinc-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
            >
              <option value="newest">新着順</option>
              <option value="most_commented">コメント多い順</option>
              <option value="oldest">古い順</option>
            </select>
          </div>
        </div>
      </div>

      {listError && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-950/25 px-5 py-3.5 text-sm text-rose-200 flex items-center justify-between gap-4">
          <span>{listError}</span>
          <button
            type="button"
            onClick={() => void fetchPosts()}
            className="text-xs text-rose-300 hover:text-white whitespace-nowrap shrink-0"
          >
            再読み込み
          </button>
        </div>
      )}

      {/* Results Header */}
      {!loadingList && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-400 font-mono tabular-nums">
          <span>
            {appliedQuery
              ? `検索結果「${appliedQuery}」: ${total} 件`
              : `全 ${total} 件の共有投稿`}
          </span>
          <span>1年経過した投稿・コメントは自動削除されます</span>
        </div>
      )}

      {/* Posts Grid */}
      {loadingList ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
          {Array.from({ length: 6 }).map((_, idx) => (
            <div
              key={idx}
              className="rounded-xl border border-zinc-800/80 bg-[#111520] overflow-hidden animate-pulse"
            >
              <div className="aspect-video bg-zinc-900" />
              <div className="p-4 space-y-2.5">
                <div className="h-3 w-1/3 rounded bg-zinc-800" />
                <div className="h-5 w-4/5 rounded bg-zinc-800" />
              </div>
            </div>
          ))}
        </div>
      ) : posts.length === 0 ? (
        <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-12 text-center space-y-3">
          <p className="text-sm font-medium text-zinc-200">
            {appliedQuery
              ? `「${appliedQuery}」に一致する投稿が見つかりませんでした。`
              : 'まだ共有投稿がありません。'}
          </p>
          <p className="text-xs text-zinc-400">
            {appliedQuery
              ? '検索キーワードやカテゴリを変更してお試しください。'
              : '右上の「新規投稿する」から画像・漫画・文章・動画を共有できます。'}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
          {posts.map((post) => {
            const firstFile = post.files[0];
            return (
              <button
                key={post.id}
                type="button"
                onClick={() => openPostModal(post)}
                className="group text-left rounded-xl border border-zinc-800/80 bg-[#111520] overflow-hidden flex flex-col transition-colors hover:border-zinc-600 hover:bg-[#151A28] focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
              >
                {/* Media Preview */}
                <div className="relative aspect-video w-full bg-[#0A0D14] border-b border-zinc-800/80 overflow-hidden">
                  {post.category === 'video' && firstFile ? (
                    isGasMode ? (
                      <div className="w-full h-full flex flex-col items-center justify-center gap-2 text-zinc-400">
                        <Film className="w-8 h-8 text-rose-400" />
                        <span className="text-xs font-mono text-zinc-300 truncate max-w-[85%]">
                          {firstFile.fileName}
                        </span>
                        <span className="text-[11px] font-mono text-zinc-500 tabular-nums">
                          {formatFileSize(firstFile.sizeBytes)}
                        </span>
                      </div>
                    ) : (
                      <div className="w-full h-full relative">
                        <video
                          src={`${buildApiUrl(
                            `/api/okazu/files/${encodeURIComponent(firstFile.id)}?token=${encodeURIComponent(authToken)}`,
                            apiBaseUrl,
                          )}#t=0.2`}
                          muted
                          playsInline
                          preload="metadata"
                          className="w-full h-full object-cover"
                        />
                        <span className="absolute bottom-2 right-2 bg-black/75 px-2 py-0.5 rounded text-[11px] font-mono text-zinc-200 tabular-nums">
                          {formatFileSize(firstFile.sizeBytes)}
                        </span>
                      </div>
                    )
                  ) : firstFile && firstFile.mimeType.startsWith('image/') ? (
                    <div className="w-full h-full relative">
                      <OkazuMediaAsset
                        file={firstFile}
                        apiBaseUrl={apiBaseUrl}
                        authToken={authToken}
                        mode="image"
                        alt={post.title}
                        className="w-full h-full object-cover"
                      />
                      {post.files.length > 1 && (
                        <span className="absolute bottom-2 right-2 bg-black/75 px-2 py-0.5 rounded text-[11px] font-mono text-zinc-200 tabular-nums">
                          {post.category === 'manga'
                            ? `${post.files.length}ページ`
                            : `${post.files.length}枚`}
                        </span>
                      )}
                    </div>
                  ) : (
                    <div className="w-full h-full p-4 flex flex-col justify-between bg-gradient-to-br from-[#121726] to-[#0A0D14]">
                      <p className="text-xs text-zinc-300 line-clamp-4 leading-relaxed text-left whitespace-pre-line">
                        {post.body || 'テキスト投稿'}
                      </p>
                      <span className="text-[11px] font-mono text-zinc-500 tabular-nums">
                        {countChars(post.body)}文字
                      </span>
                    </div>
                  )}
                </div>

                {/* Card Body */}
                <div className="p-4 space-y-2 flex-1 flex flex-col justify-between">
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono text-zinc-400 tabular-nums">
                      <span className="text-rose-400 font-semibold">
                        {CATEGORY_LABELS[post.category]}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{formatDateYmd(post.createdAt)}</span>
                      <span aria-hidden="true">·</span>
                      <span className="inline-flex items-center gap-1">
                        <MessageSquare className="w-3 h-3" />
                        {post.comments.length}
                      </span>
                    </div>
                    <h3 className="text-base font-bold text-white leading-snug line-clamp-2 group-hover:text-rose-400 transition-colors">
                      {post.title}
                    </h3>
                  </div>

                  {post.body && post.category !== 'text' && (
                    <p className="text-xs text-zinc-400 line-clamp-2 leading-relaxed">
                      {post.body}
                    </p>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      )}

      {/* Pagination */}
      {(page > 1 || hasNext) && (
        <div className="flex items-center justify-center gap-3 pt-2">
          <button
            type="button"
            disabled={page <= 1 || loadingList}
            onClick={() => void fetchPosts({ targetPage: Math.max(1, page - 1) })}
            className="rounded-lg border border-zinc-800 bg-[#111520] px-4 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            前へ
          </button>
          <span className="text-xs font-mono text-zinc-400 tabular-nums">
            ページ {page}
          </span>
          <button
            type="button"
            disabled={!hasNext || loadingList}
            onClick={() => void fetchPosts({ targetPage: page + 1 })}
            className="rounded-lg border border-zinc-800 bg-[#111520] px-4 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            次へ
          </button>
        </div>
      )}

      {/* Post Detail + Reader + Comments Modal */}
      {selectedPost && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={selectedPost.title}
          className="fixed inset-0 z-50 overflow-y-auto bg-black/80 backdrop-blur-sm p-3 sm:p-6 flex justify-center items-start"
          onClick={(e) => {
            if (e.target === e.currentTarget) setSelectedPost(null);
          }}
        >
          <div className="w-full max-w-4xl rounded-xl border border-zinc-800 bg-[#0E121B] shadow-2xl overflow-hidden my-4">
            {/* Modal Header */}
            <div className="flex items-start justify-between gap-4 border-b border-zinc-800/80 px-5 sm:px-6 py-4">
              <div className="space-y-1 min-w-0">
                <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-zinc-400 tabular-nums">
                  <span className="text-rose-400 font-semibold">
                    {CATEGORY_LABELS[selectedPost.category]}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>投稿日 {formatDateTime(selectedPost.createdAt)}</span>
                  <span aria-hidden="true">·</span>
                  <span>保存期限 {formatDateYmd(selectedPost.expiresAt)}</span>
                </div>
                <h2 className="text-xl font-bold text-white leading-snug break-words">
                  {selectedPost.title}
                </h2>
              </div>

              <button
                type="button"
                onClick={() => setSelectedPost(null)}
                aria-label="閉じる"
                className="rounded-lg border border-zinc-800 bg-[#111520] p-2 text-zinc-400 hover:text-white hover:border-zinc-700 shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 sm:p-6 space-y-8">
              {downloadError && (
                <div className="rounded-lg border border-rose-500/30 bg-rose-950/30 px-4 py-2.5 text-xs text-rose-200">
                  {downloadError}
                </div>
              )}

              {/* Media Display */}
              {selectedPost.category === 'video' && selectedPost.files.length > 0 && (
                <div className="space-y-3">
                  {selectedPost.files.map((f) => (
                    <div key={f.id} className="space-y-2.5">
                      <OkazuMediaAsset
                        file={f}
                        apiBaseUrl={apiBaseUrl}
                        authToken={authToken}
                        mode="video"
                        className="w-full max-h-[70vh] rounded-lg bg-black border border-zinc-800"
                      />
                      <div className="flex flex-wrap items-center justify-between gap-3 text-xs font-mono text-zinc-400">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="truncate text-zinc-300">{f.fileName}</span>
                          <span className="tabular-nums shrink-0 text-zinc-500">
                            ({formatFileSize(f.sizeBytes)})
                          </span>
                        </div>
                        {readyBlobUrls[f.id] ? (
                          <a
                            href={readyBlobUrls[f.id]}
                            download={f.fileName || 'video.mp4'}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 font-sans text-xs font-semibold text-white hover:bg-emerald-500 transition-colors whitespace-nowrap shrink-0"
                          >
                            <Download className="w-3.5 h-3.5" />
                            動画を保存
                          </a>
                        ) : (
                          <button
                            type="button"
                            disabled={downloadingFileId === f.id}
                            onClick={() => void handleDownloadSingleFile(f)}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 py-2 font-sans text-xs font-semibold text-white hover:bg-rose-500 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
                          >
                            {downloadingFileId === f.id ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Download className="w-3.5 h-3.5" />
                            )}
                            動画をダウンロード
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {selectedPost.category === 'manga' && selectedPost.files.length > 0 && (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-mono text-zinc-400 tabular-nums">
                      全 {selectedPost.files.length} ページ
                    </span>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={downloadingZip}
                        onClick={() => void handleDownloadAllAsZip(selectedPost)}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
                      >
                        {downloadingZip ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Download className="w-3.5 h-3.5" />
                        )}
                        {downloadingZip
                          ? downloadProgressText || 'ZIP作成中...'
                          : `ZIPで一括ダウンロード (${selectedPost.files.length}P)`}
                      </button>
                      <button
                        type="button"
                        onClick={() => setMangaFitWidth((v) => !v)}
                        className="rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs text-zinc-300 hover:text-white whitespace-nowrap shrink-0"
                      >
                        {mangaFitWidth ? '原寸幅表示に切替' : '画面幅に合わせる'}
                      </button>
                    </div>
                  </div>
                  <div className="space-y-3 flex flex-col items-center">
                    {selectedPost.files.map((f, idx) => {
                      const padLen = Math.max(3, String(selectedPost.files.length).length);
                      const numberedName = `${String(idx + 1).padStart(padLen, '0')}_${f.fileName}`;
                      return (
                        <div
                          key={f.id}
                          className={`space-y-1.5 ${mangaFitWidth ? 'w-full max-w-2xl' : 'w-auto max-w-full'}`}
                        >
                          <OkazuMediaAsset
                            file={f}
                            apiBaseUrl={apiBaseUrl}
                            authToken={authToken}
                            mode="image"
                            alt={`${selectedPost.title} - ${idx + 1}ページ`}
                            onImageClick={(src) => setZoomSrc(src)}
                            className="w-full h-auto rounded-lg border border-zinc-800/80 cursor-zoom-in"
                          />
                          <div className="flex items-center justify-between gap-2 text-[11px] font-mono text-zinc-500 tabular-nums">
                            <span>
                              {idx + 1} / {selectedPost.files.length}
                            </span>
                            {readyBlobUrls[f.id] ? (
                              <a
                                href={readyBlobUrls[f.id]}
                                download={numberedName}
                                className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-950/30 px-2.5 py-1 font-sans text-[11px] text-emerald-200 hover:bg-emerald-900/40 whitespace-nowrap shrink-0"
                              >
                                <Download className="w-3 h-3" />
                                保存準備完了
                              </a>
                            ) : (
                              <button
                                type="button"
                                disabled={downloadingFileId === f.id}
                                onClick={() => void handleDownloadSingleFile(f, numberedName)}
                                className="inline-flex items-center gap-1 rounded border border-zinc-800 bg-[#111520] px-2.5 py-1 font-sans text-[11px] text-zinc-300 hover:text-white hover:border-zinc-700 disabled:opacity-50 whitespace-nowrap shrink-0"
                              >
                                {downloadingFileId === f.id ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <Download className="w-3 h-3" />
                                )}
                                保存
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {(selectedPost.category === 'image' || selectedPost.category === 'text') &&
                (selectedPost.files.length > 0 || (selectedPost.category === 'text' && selectedPost.body)) && (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-mono text-zinc-400 tabular-nums">
                      {selectedPost.files.length > 0
                        ? `添付画像 ${selectedPost.files.length} 枚`
                        : `${countChars(selectedPost.body)} 文字`}
                    </span>
                    <div className="flex flex-wrap items-center gap-2">
                      {selectedPost.category === 'text' && selectedPost.body && (
                        <button
                          type="button"
                          onClick={() => handleDownloadTextPost(selectedPost)}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-[#111520] px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 hover:text-white whitespace-nowrap shrink-0"
                        >
                          <Download className="w-3.5 h-3.5" />
                          テキスト (.txt) を保存
                        </button>
                      )}
                      {selectedPost.files.length > 1 && (
                        <button
                          type="button"
                          disabled={downloadingZip}
                          onClick={() => void handleDownloadAllAsZip(selectedPost)}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
                        >
                          {downloadingZip ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Download className="w-3.5 h-3.5" />
                          )}
                          {downloadingZip
                            ? downloadProgressText || 'ZIP作成中...'
                            : `すべてZIPでダウンロード (${selectedPost.files.length}枚)`}
                        </button>
                      )}
                    </div>
                  </div>
                )}

              {(selectedPost.category === 'image' || selectedPost.category === 'text') &&
                selectedPost.files.length > 0 && (
                  <div
                    className={`grid gap-4 ${
                      selectedPost.files.length === 1
                        ? 'grid-cols-1'
                        : 'grid-cols-1 sm:grid-cols-2'
                    }`}
                  >
                    {selectedPost.files.map((f) => (
                      <div key={f.id} className="space-y-2">
                        <OkazuMediaAsset
                          file={f}
                          apiBaseUrl={apiBaseUrl}
                          authToken={authToken}
                          mode="image"
                          alt={f.fileName}
                          onImageClick={(src) => setZoomSrc(src)}
                          className="w-full max-h-[70vh] object-contain rounded-lg border border-zinc-800/80 bg-[#0A0D14] cursor-zoom-in"
                        />
                        <div className="flex items-center justify-between gap-2 text-xs font-mono text-zinc-400">
                          <span className="truncate">
                            {f.fileName} ({formatFileSize(f.sizeBytes)})
                          </span>
                          {readyBlobUrls[f.id] ? (
                            <a
                              href={readyBlobUrls[f.id]}
                              download={f.fileName || 'download'}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-950/30 px-3 py-1.5 font-sans text-xs font-medium text-emerald-200 hover:bg-emerald-900/40 whitespace-nowrap shrink-0"
                            >
                              <Download className="w-3.5 h-3.5" />
                              保存準備完了
                            </a>
                          ) : (
                            <button
                              type="button"
                              disabled={downloadingFileId === f.id}
                              onClick={() => void handleDownloadSingleFile(f)}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-[#111520] px-3 py-1.5 font-sans text-xs font-medium text-zinc-200 hover:bg-zinc-800 hover:text-white disabled:opacity-50 whitespace-nowrap shrink-0"
                            >
                              {downloadingFileId === f.id ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <Download className="w-3.5 h-3.5" />
                              )}
                              ダウンロード
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

              {/* Body Text */}
              {selectedPost.body && (
                <div
                  className={
                    selectedPost.category === 'text'
                      ? 'rounded-xl border border-zinc-800/80 bg-[#111520] p-5 sm:p-7 text-sm sm:text-base text-zinc-100 leading-8 whitespace-pre-wrap break-words'
                      : 'text-sm text-zinc-300 leading-relaxed whitespace-pre-wrap break-words'
                  }
                >
                  {selectedPost.body}
                </div>
              )}

              {/* Comments Section (100文字以内 / デフォルト: MIST愛用者 / 1年保存) */}
              <div className="border-t border-zinc-800/80 pt-6 space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-bold text-white flex items-center gap-2">
                    <MessageSquare className="w-4 h-4 text-rose-400" />
                    コメント ({selectedPost.comments.length})
                  </h3>
                  <span className="text-[11px] font-mono text-zinc-500">
                    コメントも1年間保存されます（100文字以内）
                  </span>
                </div>

                {/* Comment Form */}
                <form
                  onSubmit={handleSubmitComment}
                  className="rounded-xl border border-zinc-800/80 bg-[#111520] p-4 space-y-3"
                >
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-center">
                    <div className="space-y-1">
                      <label htmlFor="comment-author" className="block text-xs text-zinc-400">
                        名前（デフォルト: {DEFAULT_COMMENT_AUTHOR}）
                      </label>
                      <input
                        id="comment-author"
                        type="text"
                        maxLength={MAX_AUTHOR_LEN}
                        value={commentAuthor}
                        onChange={(e) => setCommentAuthor(e.target.value)}
                        placeholder={DEFAULT_COMMENT_AUTHOR}
                        className="w-full rounded-lg border border-zinc-800 bg-[#0A0D14] px-3 py-2 text-xs text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
                      />
                    </div>
                    <div className="text-right sm:self-end text-xs font-mono tabular-nums text-zinc-400">
                      <span className={commentLen > MAX_COMMENT_LEN ? 'text-rose-400' : ''}>
                        {commentLen} / {MAX_COMMENT_LEN} 文字
                      </span>
                    </div>
                  </div>

                  <textarea
                    rows={2}
                    maxLength={MAX_COMMENT_LEN}
                    value={commentBody}
                    onChange={(e) => setCommentBody(e.target.value)}
                    placeholder="コメントを入力（100文字以内）"
                    className="w-full rounded-lg border border-zinc-800 bg-[#0A0D14] px-3.5 py-2.5 text-sm text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
                  />

                  {commentError && (
                    <p className="text-xs text-rose-400">{commentError}</p>
                  )}

                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={submittingComment || !commentBody.trim()}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
                    >
                      {submittingComment && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                      コメントを投稿
                    </button>
                  </div>
                </form>

                {/* Comment List */}
                {selectedPost.comments.length === 0 ? (
                  <p className="text-xs text-zinc-500 py-2">
                    まだコメントはありません。最初のコメントを投稿できます。
                  </p>
                ) : (
                  <div className="divide-y divide-zinc-800/80 rounded-xl border border-zinc-800/80 bg-[#111520]">
                    {selectedPost.comments.map((cmt) => (
                      <div key={cmt.id} className="p-4 space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                          <span className="font-semibold text-zinc-200">{cmt.author}</span>
                          <span className="font-mono text-[11px] text-zinc-500 tabular-nums">
                            {formatDateTime(cmt.createdAt)} · 期限 {formatDateYmd(cmt.expiresAt)}
                          </span>
                        </div>
                        <p className="text-sm text-zinc-300 leading-relaxed whitespace-pre-wrap break-words">
                          {cmt.body}
                        </p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Image Zoom Lightbox */}
      {zoomSrc && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="拡大表示"
          className="fixed inset-0 z-[60] bg-black/90 p-4 flex items-center justify-center"
          onClick={() => setZoomSrc(null)}
        >
          <button
            type="button"
            onClick={() => setZoomSrc(null)}
            aria-label="拡大表示を閉じる"
            className="absolute top-4 right-4 rounded-lg border border-zinc-700 bg-zinc-900 p-2 text-zinc-200 hover:text-white"
          >
            <X className="w-5 h-5" />
          </button>
          <img
            src={zoomSrc}
            alt="拡大画像"
            className="max-w-full max-h-[92vh] object-contain rounded"
          />
        </div>
      )}
    </section>
  );
}
