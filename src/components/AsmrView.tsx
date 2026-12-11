import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Clock,
  Download,
  FileAudio,
  Folder,
  FolderOpen,
  Headphones,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Repeat,
  Repeat1,
  Search,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { AsmrDetail, AsmrTrackNode, AsmrWorkItem, PaginationInfo } from '../types';
import { buildCdnImageUrl, DEFAULT_CDN_BASE } from '../utils/apiBase';
import { apiFetch, gasProxyImageDataUrl, isGasRuntime } from '../utils/gasTransport';
import { triggerBlobDownload } from '../utils/mp4Downloader';

const SAFE_BASE64_IMAGE_RE =
  /^data:image\/(jpeg|jpg|png|webp|gif|avif);base64,[A-Za-z0-9+/=]+$/i;

const ASMR_SORTS = [
  { value: 'dl_count', label: '人気 (DL数)' },
  { value: 'rate_average_2dp', label: '高評価' },
  { value: 'create_date', label: '追加順' },
  { value: 'release', label: '発売日順' },
  { value: 'random', label: 'ランダム' },
];

const QUICK_TAGS = ['耳かき', 'バイノーラル', '催眠', 'ささやき', 'オナサポ', '添い寝', 'ASMR', 'KU100'];

interface FlatAudioTrack {
  id: string;
  title: string;
  folderPath: string;
  durationSec?: number;
  sizeBytes?: number;
  url: string;
  ext: string;
}

function collectAudioTracks(
  nodes: AsmrTrackNode[],
  prefix = '',
): FlatAudioTrack[] {
  const out: FlatAudioTrack[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (node.type === 'folder' && Array.isArray(node.children)) {
      const nextPrefix = prefix ? `${prefix} / ${node.title}` : node.title;
      out.push(...collectAudioTracks(node.children, nextPrefix));
    } else if (node.type === 'audio') {
      const url = node.mediaDownloadUrl || node.mediaStreamUrl || '';
      if (!url) continue;
      const cleanName = node.title.split(/[?#]/)[0].toLowerCase();
      const dot = cleanName.lastIndexOf('.');
      const ext = dot >= 0 ? cleanName.slice(dot + 1) : 'mp3';
      out.push({
        id: `${prefix}::${node.title}::${i}::${node.hash || url.slice(-16)}`,
        title: node.title,
        folderPath: prefix || 'ルート',
        durationSec: node.durationSec,
        sizeBytes: node.sizeBytes,
        url,
        ext,
      });
    }
  }
  return out;
}

function formatSec(sec?: number): string {
  if (!sec || !Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

function base64ToUint8Array(b64: string): Uint8Array {
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function AsmrCover({
  src,
  alt,
  code,
  apiBaseUrl,
  cdnBaseUrl,
}: {
  src: string;
  alt: string;
  code: string;
  apiBaseUrl: string;
  cdnBaseUrl: string;
}) {
  const [gasSrc, setGasSrc] = useState('');
  const [failed, setFailed] = useState(false);

  const isB64 = SAFE_BASE64_IMAGE_RE.test(src);
  const needsGas = Boolean(src && !isB64 && isGasRuntime(apiBaseUrl));

  useEffect(() => {
    setFailed(false);
    setGasSrc('');
    if (!needsGas) return;
    let cancelled = false;
    void gasProxyImageDataUrl(src).then((res) => {
      if (!cancelled && res && SAFE_BASE64_IMAGE_RE.test(res)) {
        setGasSrc(res);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [src, needsGas]);

  const resolved = isB64
    ? src
    : isGasRuntime(apiBaseUrl)
      ? gasSrc
      : src
        ? buildCdnImageUrl(src, { referer: 'https://asmr.one/', apiBaseUrl, cdnBaseUrl, kind: 'image' })
        : '';

  if (!resolved || failed) {
    return (
      <div className="aspect-[4/3] w-full rounded-lg bg-[#16161C] border border-zinc-800/80 flex flex-col items-center justify-center p-3 text-center">
        <Headphones className="w-7 h-7 text-zinc-600 mb-1.5" />
        <span className="text-[11px] font-mono text-zinc-400">{code}</span>
      </div>
    );
  }

  return (
    <div className="aspect-[4/3] w-full overflow-hidden rounded-lg bg-[#121216] border border-zinc-800/80">
      <img
        src={resolved}
        alt={alt}
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
      />
    </div>
  );
}

interface AsmrViewProps {
  apiBaseUrl: string;
  cdnBaseUrl?: string;
  buildHeaders: () => Record<string, string>;
}

export function AsmrView({
  apiBaseUrl,
  cdnBaseUrl = DEFAULT_CDN_BASE,
  buildHeaders,
}: AsmrViewProps) {
  const [query, setQuery] = useState('');
  const [inputQuery, setInputQuery] = useState('');
  const [order, setOrder] = useState('dl_count');
  const [sortDir, setSortDir] = useState<'desc' | 'asc'>('desc');
  const [page, setPage] = useState(1);
  const [works, setWorks] = useState<AsmrWorkItem[]>([]);
  const [pagination, setPagination] = useState<PaginationInfo>({
    currentPage: 1,
    hasNext: false,
    hasPrev: false,
  });
  const [loadingList, setLoadingList] = useState(false);
  const [error, setError] = useState('');

  // Detail & Audio Base64 Player state
  const [detail, setDetail] = useState<AsmrDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [preferCompactFormat, setPreferCompactFormat] = useState(true);
  const [collapsedFolders, setCollapsedFolders] = useState<Record<string, boolean>>({});

  const [currentTrack, setCurrentTrack] = useState<FlatAudioTrack | null>(null);
  const [audioBlobUrl, setAudioBlobUrl] = useState('');
  const [loadingAudio, setLoadingAudio] = useState(false);
  const [audioProgressPct, setAudioProgressPct] = useState(0);
  const [audioProgressBytes, setAudioProgressBytes] = useState<{ loaded: number; total: number }>({
    loaded: 0,
    total: 0,
  });
  const [audioError, setAudioError] = useState('');
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(0.9);
  const [muted, setMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [autoNext, setAutoNext] = useState(true);
  const [loopMode, setLoopMode] = useState<'off' | 'one' | 'all'>('off');
  const [sleepTimerMode, setSleepTimerMode] = useState<
    'off' | '15' | '30' | '45' | '60' | 'track_end'
  >('off');
  const [sleepEndsAt, setSleepEndsAt] = useState<number | null>(null);
  const [sleepRemainingSec, setSleepRemainingSec] = useState(0);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const loadAbortRef = useRef<AbortController | null>(null);
  const audioCacheRef = useRef<Map<string, { blobUrl: string; mimeType: string; sizeBytes: number }>>(
    new Map(),
  );

  // Revoke cached blob URLs on unmount
  useEffect(() => {
    const cacheMap = audioCacheRef.current;
    return () => {
      loadAbortRef.current?.abort();
      for (const entry of cacheMap.values()) {
        URL.revokeObjectURL(entry.blobUrl);
      }
      cacheMap.clear();
    };
  }, []);

  const fetchList = useCallback(
    async (opts?: { q?: string; order?: string; sort?: 'desc' | 'asc'; page?: number; refresh?: boolean }) => {
      const nextQ = opts?.q ?? query;
      const nextOrder = opts?.order ?? order;
      const nextSort = opts?.sort ?? sortDir;
      const nextPage = opts?.page ?? page;

      setLoadingList(true);
      setError('');
      try {
        const params = new URLSearchParams({
          order: nextOrder,
          sort: nextSort,
          page: String(nextPage),
        });
        if (nextQ.trim()) params.set('q', nextQ.trim());
        if (opts?.refresh) params.set('refresh', '1');

        const res = await apiFetch(
          `/api/sites/asmr/list?${params.toString()}`,
          { headers: buildHeaders() },
          apiBaseUrl,
        );
        const data = (await res.json()) as {
          ok: boolean;
          works?: AsmrWorkItem[];
          pagination?: PaginationInfo;
          error?: string;
        };
        if (!res.ok || !data.ok) {
          setError(data.error || 'ASMR一覧の取得に失敗しました');
          return;
        }
        setWorks(data.works || []);
        setPagination(
          data.pagination || { currentPage: nextPage, hasPrev: nextPage > 1, hasNext: false },
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : '通信エラーが発生しました');
      } finally {
        setLoadingList(false);
      }
    },
    [apiBaseUrl, buildHeaders, order, page, query, sortDir],
  );

  useEffect(() => {
    void fetchList({ page: 1 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const openWork = async (work: AsmrWorkItem) => {
    setLoadingDetail(true);
    setError('');
    setDetail(null);
    setCollapsedFolders({});
    try {
      const res = await apiFetch(
        `/api/sites/asmr/detail?id=${work.id}`,
        { headers: buildHeaders() },
        apiBaseUrl,
      );
      const data = (await res.json()) as { ok: boolean; detail?: AsmrDetail; error?: string };
      if (!res.ok || !data.ok || !data.detail) {
        setError(data.error || '作品詳細の取得に失敗しました');
        return;
      }
      setDetail(data.detail);
    } catch (err) {
      setError(err instanceof Error ? err.message : '作品詳細の取得に失敗しました');
    } finally {
      setLoadingDetail(false);
    }
  };

  const allTracks = useMemo(() => {
    if (!detail) return [];
    const raw = collectAudioTracks(detail.tracks);
    if (!preferCompactFormat) return raw;
    const compact = raw.filter((t) => ['mp3', 'm4a', 'aac', 'ogg', 'opus'].includes(t.ext));
    return compact.length > 0 ? compact : raw;
  }, [detail, preferCompactFormat]);

  const playTrackBase64 = useCallback(
    async (track: FlatAudioTrack) => {
      loadAbortRef.current?.abort();
      const controller = new AbortController();
      loadAbortRef.current = controller;

      setCurrentTrack(track);
      setAudioError('');
      setCurrentTime(0);
      setDuration(track.durationSec || 0);

      const cached = audioCacheRef.current.get(track.url);
      if (cached) {
        setLoadingAudio(false);
        setAudioProgressPct(100);
        setAudioBlobUrl(cached.blobUrl);
        return;
      }

      setLoadingAudio(true);
      setAudioProgressPct(0);
      setAudioProgressBytes({ loaded: 0, total: track.sizeBytes || 0 });
      setAudioBlobUrl('');

      try {
        const chunks: Uint8Array[] = [];
        let start = 0;
        let totalBytes = 0;
        let mimeType = 'audio/mpeg';
        const chunkSize = 1536 * 1024;
        const maxChunks = 64; // ~96MB upper guard

        for (let step = 0; step < maxChunks; step++) {
          if (controller.signal.aborted) return;
          const params = new URLSearchParams({
            url: track.url,
            start: String(start),
            chunkSize: String(chunkSize),
          });
          const res = await apiFetch(
            `/api/sites/asmr/audio-base64?${params.toString()}`,
            { headers: buildHeaders(), signal: controller.signal },
            apiBaseUrl,
          );
          const data = (await res.json()) as {
            ok: boolean;
            base64?: string;
            mimeType?: string;
            start?: number;
            end?: number;
            totalBytes?: number;
            hasMore?: boolean;
            error?: string;
          };
          if (!res.ok || !data.ok || !data.base64) {
            throw new Error(data.error || 'Base64音声の取得に失敗しました');
          }

          if (data.mimeType) mimeType = data.mimeType;
          const bytes = base64ToUint8Array(data.base64);
          chunks.push(bytes);

          totalBytes = data.totalBytes || Math.max(totalBytes, (data.end ?? 0) + 1);
          const loaded = (data.end ?? start + bytes.length - 1) + 1;
          setAudioProgressBytes({ loaded, total: totalBytes });
          setAudioProgressPct(totalBytes > 0 ? Math.min(99, Math.round((loaded / totalBytes) * 100)) : 50);

          if (!data.hasMore || loaded >= totalBytes || bytes.length === 0) {
            break;
          }
          start = loaded;
        }

        if (controller.signal.aborted) return;

        const blob = new Blob(chunks as BlobPart[], { type: mimeType });
        const blobUrl = URL.createObjectURL(blob);

        // Keep at most 6 tracks cached in memory
        if (audioCacheRef.current.size >= 6) {
          const oldestKey = audioCacheRef.current.keys().next().value;
          if (oldestKey) {
            const old = audioCacheRef.current.get(oldestKey);
            if (old) URL.revokeObjectURL(old.blobUrl);
            audioCacheRef.current.delete(oldestKey);
          }
        }
        audioCacheRef.current.set(track.url, { blobUrl, mimeType, sizeBytes: blob.size });

        setAudioProgressPct(100);
        setAudioBlobUrl(blobUrl);
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') return;
        setAudioError(err instanceof Error ? err.message : 'Base64音声の読み込みに失敗しました');
      } finally {
        if (!controller.signal.aborted) {
          setLoadingAudio(false);
        }
      }
    },
    [apiBaseUrl, buildHeaders],
  );

  // Auto play when new audioBlobUrl arrives
  useEffect(() => {
    const el = audioRef.current;
    if (!el || !audioBlobUrl) return;
    el.volume = muted ? 0 : volume;
    el.playbackRate = playbackRate;
    void el.play().catch(() => {
      // Autoplay might wait for user click on strict mobile browsers
    });
  }, [audioBlobUrl, muted, playbackRate, volume]);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    el.volume = muted ? 0 : volume;
    el.playbackRate = playbackRate;
  }, [volume, muted, playbackRate]);

  // Sleep timer countdown
  useEffect(() => {
    if (sleepTimerMode === 'off' || sleepTimerMode === 'track_end') {
      setSleepEndsAt(null);
      setSleepRemainingSec(0);
      return;
    }
    const mins = Number.parseInt(sleepTimerMode, 10);
    const target = Date.now() + mins * 60 * 1000;
    setSleepEndsAt(target);
    setSleepRemainingSec(mins * 60);
  }, [sleepTimerMode]);

  useEffect(() => {
    if (!sleepEndsAt) return;
    const id = window.setInterval(() => {
      const rem = Math.max(0, Math.ceil((sleepEndsAt - Date.now()) / 1000));
      setSleepRemainingSec(rem);
      if (rem <= 0) {
        audioRef.current?.pause();
        setIsPlaying(false);
        setSleepTimerMode('off');
        setSleepEndsAt(null);
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [sleepEndsAt]);

  const currentTrackIndex = useMemo(() => {
    if (!currentTrack) return -1;
    return allTracks.findIndex((t) => t.id === currentTrack.id);
  }, [allTracks, currentTrack]);

  const handlePrevTrack = () => {
    if (allTracks.length === 0) return;
    const prevIdx = currentTrackIndex > 0 ? currentTrackIndex - 1 : allTracks.length - 1;
    void playTrackBase64(allTracks[prevIdx]);
  };

  const handleNextTrack = useCallback(() => {
    if (allTracks.length === 0) return;
    if (currentTrackIndex >= 0 && currentTrackIndex + 1 < allTracks.length) {
      void playTrackBase64(allTracks[currentTrackIndex + 1]);
    } else if (loopMode === 'all') {
      void playTrackBase64(allTracks[0]);
    }
  }, [allTracks, currentTrackIndex, loopMode, playTrackBase64]);

  const handleAudioEnded = () => {
    if (sleepTimerMode === 'track_end') {
      setIsPlaying(false);
      setSleepTimerMode('off');
      return;
    }
    if (loopMode === 'one' && audioRef.current) {
      audioRef.current.currentTime = 0;
      void audioRef.current.play();
      return;
    }
    if (autoNext) {
      handleNextTrack();
    } else {
      setIsPlaying(false);
    }
  };

  const handleSearchSubmit = (e: FormEvent) => {
    e.preventDefault();
    const nextQ = inputQuery.trim();
    setQuery(nextQ);
    setPage(1);
    void fetchList({ q: nextQ, page: 1 });
  };

  const renderTrackTree = (nodes: AsmrTrackNode[], prefix = ''): React.ReactNode => {
    return (
      <div className="space-y-1">
        {nodes.map((node, idx) => {
          const key = `${prefix}/${node.title}/${idx}`;
          if (node.type === 'folder' && Array.isArray(node.children)) {
            const collapsed = Boolean(collapsedFolders[key]);
            return (
              <div key={key} className="rounded-lg border border-zinc-800/70 bg-[#0D111A]">
                <button
                  type="button"
                  onClick={() =>
                    setCollapsedFolders((prev) => ({ ...prev, [key]: !prev[key] }))
                  }
                  className="w-full flex items-center gap-2 px-3 py-2 text-left text-xs font-medium text-zinc-200 hover:bg-zinc-800/40"
                >
                  {collapsed ? (
                    <ChevronRight className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                  )}
                  {collapsed ? (
                    <Folder className="w-3.5 h-3.5 text-amber-400/80 shrink-0" />
                  ) : (
                    <FolderOpen className="w-3.5 h-3.5 text-amber-400/80 shrink-0" />
                  )}
                  <span className="truncate">{node.title}</span>
                </button>
                {!collapsed && <div className="pl-4 pr-2 pb-2">{renderTrackTree(node.children, key)}</div>}
              </div>
            );
          }

          if (node.type !== 'audio') return null;
          const url = node.mediaDownloadUrl || node.mediaStreamUrl || '';
          const ext = node.title.split('.').pop()?.toLowerCase() || '';
          if (preferCompactFormat && allTracks.some((t) => t.url !== url) && !['mp3', 'm4a', 'aac', 'ogg', 'opus'].includes(ext)) {
            // Keep non-compact visible but dimmed if compact exists
          }
          const active = currentTrack?.url === url;
          return (
            <button
              key={key}
              type="button"
              disabled={!url}
              onClick={() => {
                if (!url) return;
                void playTrackBase64({
                  id: `${prefix || 'ルート'}::${node.title}::${idx}::${node.hash || url.slice(-16)}`,
                  title: node.title,
                  folderPath: prefix || 'ルート',
                  durationSec: node.durationSec,
                  sizeBytes: node.sizeBytes,
                  url,
                  ext,
                });
              }}
              className={`w-full flex items-center justify-between gap-3 rounded-md px-3 py-2 text-left text-xs transition-colors ${
                active
                  ? 'bg-rose-600/20 border border-rose-500/40 text-rose-200'
                  : 'hover:bg-zinc-800/60 text-zinc-300 border border-transparent'
              }`}
            >
              <span className="flex items-center gap-2 min-w-0">
                <FileAudio className={`w-3.5 h-3.5 shrink-0 ${active ? 'text-rose-400' : 'text-zinc-500'}`} />
                <span className="truncate">{node.title}</span>
              </span>
              <span className="flex items-center gap-2 shrink-0 text-[11px] font-mono text-zinc-500">
                {node.sizeBytes ? <span>{formatBytes(node.sizeBytes)}</span> : null}
                {node.durationSec ? <span>{formatSec(node.durationSec)}</span> : null}
              </span>
            </button>
          );
        })}
      </div>
    );
  };

  return (
    <div className="space-y-6">
      {/* Search & Controls */}
      <form onSubmit={handleSearchSubmit} className="flex flex-col sm:flex-row gap-2.5">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={inputQuery}
            onChange={(e) => setInputQuery(e.target.value)}
            placeholder="ASMR・シチュエーションボイスを検索 (例: 耳かき, 催眠, CV名, RJ番号)..."
            className="w-full rounded-lg border border-zinc-800 bg-[#111520] pl-9 pr-3 py-2 text-sm text-zinc-100 placeholder-zinc-500 focus:border-rose-500 focus:outline-none"
          />
        </div>
        <div className="flex items-center gap-2">
          <select
            value={order}
            onChange={(e) => {
              const nextOrder = e.target.value;
              setOrder(nextOrder);
              setPage(1);
              void fetchList({ order: nextOrder, page: 1 });
            }}
            className="rounded-lg border border-zinc-800 bg-[#111520] px-3 py-2 text-xs text-zinc-200 focus:border-rose-500 focus:outline-none"
          >
            {ASMR_SORTS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <button
            type="submit"
            className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 transition-colors whitespace-nowrap"
          >
            検索
          </button>
          <button
            type="button"
            onClick={() => void fetchList({ refresh: true })}
            className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 bg-[#111520] px-3 py-2 text-xs text-zinc-300 hover:bg-zinc-800 transition-colors"
            title="再読み込み"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingList ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </form>

      {/* Quick tags */}
      <div className="flex flex-wrap gap-1.5">
        {QUICK_TAGS.map((tag) => (
          <button
            key={tag}
            type="button"
            onClick={() => {
              setInputQuery(tag);
              setQuery(tag);
              setPage(1);
              void fetchList({ q: tag, page: 1 });
            }}
            className={`rounded-md border px-2.5 py-1 text-xs transition-colors ${
              query === tag
                ? 'border-rose-500 bg-rose-600/20 text-rose-200'
                : 'border-zinc-800 bg-[#111520] text-zinc-400 hover:text-zinc-200 hover:border-zinc-700'
            }`}
          >
            #{tag}
          </button>
        ))}
        {query && (
          <button
            type="button"
            onClick={() => {
              setInputQuery('');
              setQuery('');
              setPage(1);
              void fetchList({ q: '', page: 1 });
            }}
            className="rounded-md border border-zinc-700 bg-zinc-800/60 px-2.5 py-1 text-xs text-zinc-300 hover:text-white"
          >
            検索クリア
          </button>
        )}
      </div>

      {error && (
        <div className="rounded-xl border border-rose-900/60 bg-rose-950/30 px-4 py-3 text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* Detail + Base64 Audio Player */}
      {(loadingDetail || detail) && (
        <section className="rounded-xl border border-zinc-800/80 bg-[#111520] p-4 sm:p-5 space-y-5">
          <div className="flex items-center justify-between gap-3 border-b border-zinc-800/80 pb-3">
            <button
              type="button"
              onClick={() => setDetail(null)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#0A0D14] px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              作品一覧へ戻る
            </button>
            <label className="inline-flex items-center gap-2 text-xs text-zinc-400 cursor-pointer">
              <input
                type="checkbox"
                checked={preferCompactFormat}
                onChange={(e) => setPreferCompactFormat(e.target.checked)}
                className="accent-rose-600"
              />
              MP3/M4A 軽量版を優先（連続再生）
            </label>
          </div>

          {loadingDetail ? (
            <div className="py-14 flex flex-col items-center gap-2 text-zinc-400">
              <Loader2 className="w-6 h-6 animate-spin text-rose-500" />
              <span className="text-xs">トラック一覧を取得中...</span>
            </div>
          ) : detail ? (
            <div className="space-y-5">
              <div className="flex flex-col sm:flex-row gap-4">
                <div className="w-full sm:w-52 shrink-0">
                  <AsmrCover
                    src={detail.work.thumbnail}
                    alt={detail.work.title}
                    code={detail.work.sourceId}
                    apiBaseUrl={apiBaseUrl}
                    cdnBaseUrl={cdnBaseUrl}
                  />
                </div>
                <div className="flex-1 min-w-0 space-y-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-zinc-400">
                    <span className="rounded bg-zinc-800 px-2 py-0.5 text-zinc-200">
                      {detail.work.sourceId}
                    </span>
                    {detail.work.circleName && <span>{detail.work.circleName}</span>}
                    {detail.work.durationSec ? (
                      <span>{formatSec(detail.work.durationSec)}</span>
                    ) : null}
                  </div>
                  <h2 className="text-base sm:text-lg font-bold text-white leading-snug">
                    {detail.work.title}
                  </h2>
                  {detail.work.vas.length > 0 && (
                    <p className="text-xs text-rose-300">CV: {detail.work.vas.join(', ')}</p>
                  )}
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {detail.work.tags.slice(0, 12).map((t) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => {
                          setDetail(null);
                          setInputQuery(t);
                          setQuery(t);
                          setPage(1);
                          void fetchList({ q: t, page: 1 });
                        }}
                        className="rounded border border-zinc-800 bg-[#0A0D14] px-2 py-0.5 text-[11px] text-zinc-400 hover:text-zinc-200"
                      >
                        {t}
                      </button>
                    ))}
                  </div>
                  {allTracks.length > 0 && (
                    <div className="pt-2">
                      <button
                        type="button"
                        onClick={() => void playTrackBase64(allTracks[0])}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-rose-500 transition-colors"
                      >
                        <Play className="w-3.5 h-3.5" />
                        最初から連続再生 ({allTracks.length}トラック)
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {/* Base64 Audio Player Panel */}
              <div className="rounded-xl border border-zinc-800 bg-[#0A0D14] p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-[11px] font-mono text-rose-400">
                      BASE64 AUDIO PLAYER
                    </p>
                    <p className="text-sm font-medium text-white truncate">
                      {currentTrack ? currentTrack.title : '下のトラックを選択して再生'}
                    </p>
                  </div>
                  {audioBlobUrl && currentTrack && (
                    <button
                      type="button"
                      onClick={() => triggerBlobDownload(audioBlobUrl, currentTrack.title)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800"
                    >
                      <Download className="w-3.5 h-3.5" />
                      保存
                    </button>
                  )}
                </div>

                {loadingAudio && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs text-zinc-400">
                      <span className="inline-flex items-center gap-1.5">
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-rose-500" />
                        音声をBase64チャンク取得中... {audioProgressPct}%
                      </span>
                      <span className="font-mono">
                        {formatBytes(audioProgressBytes.loaded)}
                        {audioProgressBytes.total > 0
                          ? ` / ${formatBytes(audioProgressBytes.total)}`
                          : ''}
                      </span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-zinc-800 overflow-hidden">
                      <div
                        className="h-full bg-rose-500 transition-all duration-150"
                        style={{ width: `${audioProgressPct}%` }}
                      />
                    </div>
                  </div>
                )}

                {audioError && (
                  <p className="text-xs text-rose-400">{audioError}</p>
                )}

                <audio
                  ref={audioRef}
                  src={audioBlobUrl || undefined}
                  onPlay={() => setIsPlaying(true)}
                  onPause={() => setIsPlaying(false)}
                  onTimeUpdate={() => setCurrentTime(audioRef.current?.currentTime || 0)}
                  onLoadedMetadata={() =>
                    setDuration(audioRef.current?.duration || currentTrack?.durationSec || 0)
                  }
                  onEnded={handleAudioEnded}
                  className="hidden"
                />

                {/* Seek bar */}
                <div className="flex items-center gap-2.5 text-[11px] font-mono text-zinc-400">
                  <span className="w-11 text-right">{formatSec(currentTime)}</span>
                  <input
                    type="range"
                    min={0}
                    max={Math.max(1, duration)}
                    step={0.5}
                    value={Math.min(currentTime, Math.max(1, duration))}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      if (audioRef.current) {
                        audioRef.current.currentTime = val;
                        setCurrentTime(val);
                      }
                    }}
                    disabled={!audioBlobUrl}
                    className="flex-1 accent-rose-500"
                  />
                  <span className="w-11">{formatSec(duration)}</span>
                </div>

                {/* Controls Row */}
                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={handlePrevTrack}
                      disabled={allTracks.length === 0}
                      className="rounded-lg border border-zinc-800 bg-[#111520] p-2 text-zinc-300 hover:text-white disabled:opacity-40"
                      title="前のトラック"
                    >
                      <SkipBack className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      disabled={!audioBlobUrl}
                      onClick={() => {
                        const el = audioRef.current;
                        if (!el) return;
                        if (el.paused) void el.play();
                        else el.pause();
                      }}
                      className="rounded-lg bg-rose-600 px-4 py-2 text-white hover:bg-rose-500 disabled:opacity-40"
                    >
                      {isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
                    </button>
                    <button
                      type="button"
                      onClick={handleNextTrack}
                      disabled={allTracks.length === 0}
                      className="rounded-lg border border-zinc-800 bg-[#111520] p-2 text-zinc-300 hover:text-white disabled:opacity-40"
                      title="次のトラック"
                    >
                      <SkipForward className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setLoopMode((m) => (m === 'off' ? 'all' : m === 'all' ? 'one' : 'off'))
                      }
                      className={`rounded-lg border px-2.5 py-2 text-xs inline-flex items-center gap-1 ${
                        loopMode !== 'off'
                          ? 'border-rose-500 bg-rose-600/20 text-rose-200'
                          : 'border-zinc-800 bg-[#111520] text-zinc-400'
                      }`}
                      title="ループ切替"
                    >
                      {loopMode === 'one' ? (
                        <Repeat1 className="w-3.5 h-3.5" />
                      ) : (
                        <Repeat className="w-3.5 h-3.5" />
                      )}
                      <span>{loopMode === 'one' ? '1曲' : loopMode === 'all' ? '全曲' : 'ループ無'}</span>
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5 text-xs">
                    <label className="inline-flex items-center gap-1 text-zinc-400 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={autoNext}
                        onChange={(e) => setAutoNext(e.target.checked)}
                        className="accent-rose-500"
                      />
                      連続再生
                    </label>

                    <select
                      value={String(playbackRate)}
                      onChange={(e) => setPlaybackRate(Number(e.target.value))}
                      className="rounded border border-zinc-800 bg-[#111520] px-2 py-1 text-xs text-zinc-200"
                      title="再生速度"
                    >
                      <option value="0.75">0.75x</option>
                      <option value="1">1.0x</option>
                      <option value="1.25">1.25x</option>
                      <option value="1.5">1.5x</option>
                    </select>

                    <div className="inline-flex items-center gap-1">
                      <Clock className="w-3.5 h-3.5 text-zinc-400" />
                      <select
                        value={sleepTimerMode}
                        onChange={(e) =>
                          setSleepTimerMode(
                            e.target.value as 'off' | '15' | '30' | '45' | '60' | 'track_end',
                          )
                        }
                        className="rounded border border-zinc-800 bg-[#111520] px-2 py-1 text-xs text-zinc-200"
                      >
                        <option value="off">タイマーOFF</option>
                        <option value="15">15分後停止</option>
                        <option value="30">30分後停止</option>
                        <option value="45">45分後停止</option>
                        <option value="60">60分後停止</option>
                        <option value="track_end">この曲で停止</option>
                      </select>
                      {sleepRemainingSec > 0 && (
                        <span className="font-mono text-rose-400">
                          {formatSec(sleepRemainingSec)}
                        </span>
                      )}
                    </div>

                    <div className="inline-flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setMuted((m) => !m)}
                        className="text-zinc-400 hover:text-white"
                      >
                        {muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
                      </button>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.05}
                        value={muted ? 0 : volume}
                        onChange={(e) => {
                          setMuted(false);
                          setVolume(Number(e.target.value));
                        }}
                        className="w-16 accent-rose-500"
                      />
                    </div>
                  </div>
                </div>
              </div>

              {/* Track Tree */}
              <div className="space-y-2">
                <h3 className="text-xs font-semibold text-zinc-400">トラック・フォルダ一覧</h3>
                <div className="max-h-80 overflow-y-auto pr-1">{renderTrackTree(detail.tracks)}</div>
              </div>
            </div>
          ) : null}
        </section>
      )}

      {/* Works Grid */}
      {!detail && !loadingDetail && (
        <>
          {loadingList && works.length === 0 ? (
            <div className="py-20 flex flex-col items-center gap-2 text-zinc-400">
              <Loader2 className="w-7 h-7 animate-spin text-rose-500" />
              <span className="text-sm">ASMR作品を読み込み中...</span>
            </div>
          ) : works.length === 0 ? (
            <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-10 text-center text-sm text-zinc-400">
              作品が見つかりませんでした。キーワードを変更してお試しください。
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
              {works.map((w) => (
                <button
                  key={w.id}
                  type="button"
                  onClick={() => void openWork(w)}
                  className="group text-left rounded-xl border border-zinc-800/80 bg-[#111520] p-3 space-y-2.5 hover:border-zinc-600 transition-colors"
                >
                  <div className="relative">
                    <AsmrCover
                      src={w.thumbnail}
                      alt={w.title}
                      code={w.sourceId}
                      apiBaseUrl={apiBaseUrl}
                      cdnBaseUrl={cdnBaseUrl}
                    />
                    <span className="absolute top-2 left-2 rounded bg-black/75 px-1.5 py-0.5 text-[10px] font-mono text-zinc-200">
                      {w.sourceId}
                    </span>
                    {w.durationSec ? (
                      <span className="absolute bottom-2 right-2 rounded bg-black/75 px-1.5 py-0.5 text-[10px] font-mono text-zinc-200">
                        {formatSec(w.durationSec)}
                      </span>
                    ) : null}
                  </div>
                  <div className="space-y-1">
                    <h3 className="text-sm font-medium text-zinc-100 line-clamp-2 group-hover:text-rose-400 transition-colors">
                      {w.title}
                    </h3>
                    <p className="text-xs text-zinc-400 truncate">
                      {w.circleName}
                      {w.vas.length > 0 ? ` / CV: ${w.vas.join(', ')}` : ''}
                    </p>
                  </div>
                </button>
              ))}
            </div>
          )}

          {(pagination.hasPrev || pagination.hasNext) && (
            <div className="flex items-center justify-center gap-3 pt-2">
              <button
                type="button"
                disabled={!pagination.hasPrev || loadingList}
                onClick={() => {
                  const p = Math.max(1, page - 1);
                  setPage(p);
                  void fetchList({ page: p });
                }}
                className="rounded-lg border border-zinc-800 bg-[#111520] px-4 py-2 text-xs text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
              >
                前のページ
              </button>
              <span className="text-xs font-mono text-zinc-400">Page {page}</span>
              <button
                type="button"
                disabled={!pagination.hasNext || loadingList}
                onClick={() => {
                  const p = page + 1;
                  setPage(p);
                  void fetchList({ page: p });
                }}
                className="rounded-lg border border-zinc-800 bg-[#111520] px-4 py-2 text-xs text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
              >
                次のページ
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
