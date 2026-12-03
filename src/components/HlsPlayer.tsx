import Hls from 'hls.js';
import {
  Check,
  Clock,
  Copy,
  Download,
  ExternalLink,
  ListChecks,
  Loader2,
  Maximize2,
  Play,
  RefreshCw,
  Share2,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  EnqueueDownloadInput,
  ReadyFileEntry,
  SaveFileState,
} from '../hooks/useDownloadManager';
import type { DownloadQueueItem, ExtractedStream, SourceSite } from '../types';
import {
  buildCdnImageUrl,
  buildCdnMediaUrl,
  DEFAULT_CDN_BASE,
  DEFAULT_WORKER_API_BASE,
} from '../utils/apiBase';
import {
  apiFetch,
  createGasHlsLoaderClass,
  gasFetchHlsProxy,
  gasProxyImageDataUrl,
  isGasRuntime,
} from '../utils/gasTransport';

interface HlsPlayerProps {
  streams: ExtractedStream[];
  poster?: string;
  title?: string;
  code?: string;
  slug?: string;
  site?: SourceSite;
  pageUrl?: string;
  filenameBase?: string;
  apiBaseUrl?: string;
  cdnBaseUrl?: string;
  buildHeaders?: () => Record<string, string>;
  queue: DownloadQueueItem[];
  readyFileForCurrent?: ReadyFileEntry | null;
  savingStateForCurrent?: SaveFileState | null;
  canShareFiles?: boolean;
  onEnqueueDownload: (input: EnqueueDownloadInput) => void;
  onCancelDownload: (id: string) => void;
  onSaveReadyFile: (readyFile: ReadyFileEntry) => void;
  onDirectSaveReadyFile: (readyFile: ReadyFileEntry) => void;
  onShareReadyFile?: (readyFile: ReadyFileEntry) => void;
  onOpenDownloadsTab: () => void;
}

interface HlsLevelOption {
  index: number;
  label: string;
  bitrate: number;
}

type PlayerEngine = 'hls' | 'html5';

const SAFE_BASE64_IMAGE_RE =
  /^data:image\/(jpeg|jpg|png|webp|gif|avif);base64,[A-Za-z0-9+/=]+$/i;

function resolvePosterSrc(
  poster?: string,
  apiBaseUrl = '',
  cdnBaseUrl = DEFAULT_CDN_BASE,
): string | undefined {
  if (!poster) return undefined;
  if (SAFE_BASE64_IMAGE_RE.test(poster)) return poster;
  if (poster.startsWith('https://') || poster.startsWith('http://')) {
    if (isGasRuntime(apiBaseUrl)) return undefined;
    return buildCdnImageUrl(poster, { apiBaseUrl, cdnBaseUrl, kind: 'image' }) || undefined;
  }
  return undefined;
}

interface HlsVariantOption {
  label: string;
  resolution: string;
  bandwidth: number;
  url: string;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(0)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatSpeed(bytesPerSec: number): string {
  if (bytesPerSec <= 0) return '';
  if (bytesPerSec < 1024 * 1024) {
    return `${(bytesPerSec / 1024).toFixed(0)} KB/s`;
  }
  return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
}

export function HlsPlayer({
  streams,
  poster,
  title,
  code,
  slug,
  site,
  pageUrl,
  filenameBase,
  apiBaseUrl = DEFAULT_WORKER_API_BASE,
  cdnBaseUrl = DEFAULT_CDN_BASE,
  buildHeaders,
  queue,
  readyFileForCurrent,
  savingStateForCurrent,
  canShareFiles = false,
  onEnqueueDownload,
  onCancelDownload,
  onSaveReadyFile,
  onDirectSaveReadyFile,
  onShareReadyFile,
  onOpenDownloadsTab,
}: HlsPlayerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);

  const [engine, setEngine] = useState<PlayerEngine>('hls');
  const [selectedStreamIndex, setSelectedStreamIndex] = useState(0);
  const [useProxy, setUseProxy] = useState(true);
  const [levels, setLevels] = useState<HlsLevelOption[]>([]);
  const [activeLevel, setActiveLevel] = useState(-1); // -1 = Auto
  const [playbackRate, setPlaybackRate] = useState(1);
  const [statusMessage, setStatusMessage] = useState<string>('');
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const triedStreamIndicesRef = useRef<Set<number>>(new Set());

  // MP4 download target quality selector
  const [variants, setVariants] = useState<HlsVariantOption[]>([]);
  const [downloadTargetUrl, setDownloadTargetUrl] = useState('');

  const activeStream = streams[selectedStreamIndex] ?? null;

  const playbackUrl = useMemo(() => {
    if (!activeStream) return '';
    const supportsNativeHls =
      typeof document !== 'undefined' &&
      Boolean(document.createElement('video').canPlayType('application/vnd.apple.mpegurl'));

    if (activeStream.url.startsWith('/api/cdn/stripchat-live/')) {
      if (supportsNativeHls) {
        const hlsFallback = streams.find((s) => s.type === 'hls');
        if (hlsFallback) {
          if (!useProxy) return hlsFallback.url;
          const refParam = hlsFallback.referer ? `&ref=${encodeURIComponent(hlsFallback.referer)}` : '';
          return buildCdnMediaUrl(
            `/api/hls-proxy?url=${encodeURIComponent(hlsFallback.url)}${refParam}`,
            { apiBaseUrl, cdnBaseUrl },
          );
        }
      }
      return buildCdnMediaUrl(activeStream.url, { apiBaseUrl, cdnBaseUrl });
    }
    if (activeStream.url.startsWith('/api/')) {
      return buildCdnMediaUrl(activeStream.url, { apiBaseUrl, cdnBaseUrl });
    }
    if (
      engine === 'hls' &&
      activeStream.type === 'mp4' &&
      !isGasRuntime(apiBaseUrl)
    ) {
      const refParam = activeStream.referer ? `&ref=${encodeURIComponent(activeStream.referer)}` : '';
      return buildCdnMediaUrl(
        `/api/mp4-hls/playlist.m3u8?url=${encodeURIComponent(activeStream.url)}${refParam}`,
        { apiBaseUrl, cdnBaseUrl },
      );
    }
    if (engine === 'html5' && activeStream.type === 'hls') {
      const stripchatMatch = activeStream.url.match(
        /^https:\/\/edge-hls\.doppiocdn\.(?:media|org)\/hls\/([a-zA-Z0-9_-]{1,64})\/(?:master\/)?/i,
      );
      if (stripchatMatch && !supportsNativeHls) {
        return buildCdnMediaUrl(
          `/api/cdn/stripchat-live/${encodeURIComponent(stripchatMatch[1])}.mp4`,
          { apiBaseUrl, cdnBaseUrl },
        );
      }
    }
    if (!useProxy) return activeStream.url;
    const refParam = activeStream.referer ? `&ref=${encodeURIComponent(activeStream.referer)}` : '';
    return buildCdnMediaUrl(
      `/api/hls-proxy?url=${encodeURIComponent(activeStream.url)}${refParam}`,
      { apiBaseUrl, cdnBaseUrl },
    );
  }, [activeStream, streams, engine, useProxy, apiBaseUrl, cdnBaseUrl]);

  const [gasPoster, setGasPoster] = useState<string | undefined>(undefined);

  useEffect(() => {
    setGasPoster(undefined);
    if (!poster || SAFE_BASE64_IMAGE_RE.test(poster)) return;
    if (!isGasRuntime(apiBaseUrl)) return;
    if (!poster.startsWith('https://') && !poster.startsWith('http://')) return;

    let cancelled = false;
    void gasProxyImageDataUrl(poster).then((dataUrl) => {
      if (!cancelled && dataUrl && SAFE_BASE64_IMAGE_RE.test(dataUrl)) {
        setGasPoster(dataUrl);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [poster, apiBaseUrl]);

  const safePoster = useMemo(
    () => (isGasRuntime(apiBaseUrl) && poster && !SAFE_BASE64_IMAGE_RE.test(poster)
      ? gasPoster
      : resolvePosterSrc(poster, apiBaseUrl, cdnBaseUrl)),
    [poster, apiBaseUrl, cdnBaseUrl, gasPoster],
  );

  useEffect(() => {
    triedStreamIndicesRef.current = new Set([0]);
    setSelectedStreamIndex(0);
    const first = streams[0];
    const shouldDefaultHtml5 =
      Boolean(first?.type === 'mp4' && (first.url.startsWith('/api/') || isGasRuntime(apiBaseUrl)));
    setEngine(shouldDefaultHtml5 ? 'html5' : 'hls');
  }, [streams, apiBaseUrl]);

  useEffect(() => {
    if (!activeStream) {
      setVariants([]);
      setDownloadTargetUrl('');
      return;
    }

    if (activeStream.type === 'mp4') {
      const hlsFallback = streams.find((s) => s.type === 'hls')?.url ?? '';
      setDownloadTargetUrl(activeStream.url.startsWith('/api/') ? hlsFallback : activeStream.url);
      setVariants([]);
      if (activeStream.url.startsWith('/api/') || isGasRuntime(apiBaseUrl)) {
        setEngine('html5');
      }
      return;
    }
    setDownloadTargetUrl(activeStream.url);

    let cancelled = false;
    let fetchTimer: ReturnType<typeof setTimeout> | null = null;
    const refParam = activeStream.referer ? `&ref=${encodeURIComponent(activeStream.referer)}` : '';

    const loadVariants = () => {
      apiFetch(
        `/api/hls-variants?url=${encodeURIComponent(activeStream.url)}${refParam}`,
        { headers: buildHeaders?.() },
        apiBaseUrl,
      )
        .then((r) => r.json())
        .then((data: { ok?: boolean; variants?: HlsVariantOption[] }) => {
          if (cancelled) return;
          const list = data.variants ?? [];
          setVariants(list);
          if (list.length > 0) {
            setDownloadTargetUrl(list[0].url);
          }
        })
        .catch(() => {
          if (!cancelled) setVariants([]);
        });
    };

    if (isGasRuntime(apiBaseUrl)) {
      fetchTimer = setTimeout(loadVariants, 1200);
    } else {
      loadVariants();
    }

    return () => {
      cancelled = true;
      if (fetchTimer !== null) {
        clearTimeout(fetchTimer);
      }
    };
  }, [activeStream, streams, apiBaseUrl, buildHeaders]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !playbackUrl) return;

    setErrorMessage('');
    setLevels([]);
    setActiveLevel(-1);

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    const isDirectStreamMp4 =
      (activeStream?.type === 'mp4' &&
        engine !== 'hls' &&
        !playbackUrl.includes('/api/hls-proxy') &&
        !playbackUrl.includes('/api/mp4-hls/')) ||
      playbackUrl.includes('/api/cdn/stripchat-live/');
    const useNativeHtml5 =
      engine === 'html5' || isDirectStreamMp4 || !Hls.isSupported();

    if (!useNativeHtml5 && Hls.isSupported()) {
      setStatusMessage(
        playbackUrl.includes('/api/mp4-hls/')
          ? 'MP4をHLS変換・読み込み中...'
          : 'HLSマニフェストを読み込み中...',
      );
      const isGas = isGasRuntime(apiBaseUrl);
      let networkRecoveryAttempts = 0;
      const hls = new Hls({
        enableWorker: !isGas,
        lowLatencyMode: false,
        backBufferLength: 60,
        maxBufferLength: isGas ? 45 : 35,
        maxMaxBufferLength: isGas ? 90 : 60,
        maxBufferHole: 0.5,
        highBufferWatchdogPeriod: 2,
        nudgeOffset: 0.25,
        nudgeMaxRetry: 8,
        startFragPrefetch: true,
        liveSyncDurationCount: isGas ? 5 : 3,
        liveMaxLatencyDurationCount: isGas ? 18 : 12,
        manifestLoadingTimeOut: 20000,
        levelLoadingTimeOut: 20000,
        fragLoadingTimeOut: 20000,
        levelLoadingMaxRetry: 4,
        fragLoadingMaxRetry: 6,
        fragLoadingRetryDelay: 700,
        ...(isGas && useProxy
          ? { loader: createGasHlsLoaderClass(buildHeaders) }
          : {}),
      });

      hlsRef.current = hls;
      hls.loadSource(playbackUrl);
      hls.attachMedia(video);

      let stallTimer: ReturnType<typeof setTimeout> | null = null;
      const clearStallTimer = () => {
        if (stallTimer !== null) {
          clearTimeout(stallTimer);
          stallTimer = null;
        }
      };

      const attemptStallRecovery = () => {
        clearStallTimer();
        if (video.paused || video.ended || hlsRef.current !== hls) return;

        const cur = video.currentTime;
        const buffered = video.buffered;
        let hasAhead = false;
        let jumpTarget: number | null = null;

        for (let i = 0; i < buffered.length; i++) {
          const start = buffered.start(i);
          const end = buffered.end(i);
          if (cur >= start - 0.1 && cur < end - 0.35) {
            hasAhead = true;
            break;
          }
          if (start > cur && start - cur <= 2.0) {
            jumpTarget = start + 0.05;
            break;
          }
        }

        if (jumpTarget !== null) {
          video.currentTime = jumpTarget;
          return;
        }

        if (!hasAhead) {
          hls.startLoad();
        }
      };

      const scheduleStallWatchdog = () => {
        if (video.paused || video.ended) return;
        clearStallTimer();
        stallTimer = setTimeout(attemptStallRecovery, 4000);
      };

      video.addEventListener('waiting', scheduleStallWatchdog);
      video.addEventListener('stalled', scheduleStallWatchdog);
      video.addEventListener('playing', clearStallTimer);
      video.addEventListener('timeupdate', clearStallTimer);
      video.addEventListener('pause', clearStallTimer);
      video.addEventListener('ended', clearStallTimer);

      hls.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
        setStatusMessage('');
        const parsedLevels: HlsLevelOption[] = data.levels.map((lvl, idx) => ({
          index: idx,
          label: lvl.height ? `${lvl.height}p` : `Track ${idx + 1}`,
          bitrate: lvl.bitrate,
        }));
        setLevels(parsedLevels);
        video.playbackRate = playbackRate;
      });

      hls.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
        if (hls.autoLevelEnabled) {
          setActiveLevel(-1);
        } else {
          setActiveLevel(data.level);
        }
      });

      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) {
          if (
            data.type === Hls.ErrorTypes.MEDIA_ERROR &&
            data.details === Hls.ErrorDetails.BUFFER_STALLED_ERROR
          ) {
            attemptStallRecovery();
          }
          return;
        }

        if (data.fatal) {
          switch (data.type) {
            case Hls.ErrorTypes.NETWORK_ERROR: {
              const nextHlsIdx = streams.findIndex(
                (s, idx) => s.type === 'hls' && !triedStreamIndicesRef.current.has(idx),
              );
              if (nextHlsIdx >= 0) {
                triedStreamIndicesRef.current.add(nextHlsIdx);
                setStatusMessage('別ミラーCDNへ切替中...');
                setSelectedStreamIndex(nextHlsIdx);
                return;
              }
              if (networkRecoveryAttempts < 1) {
                networkRecoveryAttempts++;
                setStatusMessage('ライブストリームへ再接続中...');
                hls.startLoad();
                return;
              }
              setErrorMessage(
                `ストリーム通信エラー (${data.details})。HTML5モードへの切替またはプロキシ設定をお試しください。`,
              );
              setStatusMessage('');
              break;
            }
            case Hls.ErrorTypes.MEDIA_ERROR:
              setErrorMessage('メディアデコードエラーが発生しました。復旧を試行しています...');
              hls.recoverMediaError();
              break;
            default:
              setErrorMessage(`再生エラー: ${data.details}`);
              setStatusMessage('');
              hls.destroy();
              if (hlsRef.current === hls) {
                hlsRef.current = null;
              }
              break;
          }
        }
      });

      return () => {
        clearStallTimer();
        video.removeEventListener('waiting', scheduleStallWatchdog);
        video.removeEventListener('stalled', scheduleStallWatchdog);
        video.removeEventListener('playing', clearStallTimer);
        video.removeEventListener('timeupdate', clearStallTimer);
        video.removeEventListener('pause', clearStallTimer);
        video.removeEventListener('ended', clearStallTimer);
        hls.destroy();
        hlsRef.current = null;
      };
    }

    // Native HTML5 <video> playback mode
    setStatusMessage('');
    let cancelled = false;
    let objectBlobUrl = '';

    const handleVideoError = () => {
      setErrorMessage(
        'HTML5プレイヤーで再生できませんでした。非Safariブラウザの .m3u8 再生には HLS モードをご利用ください。',
      );
    };

    video.addEventListener('error', handleVideoError);

    if (isGasRuntime(apiBaseUrl) && useProxy && activeStream?.type === 'mp4') {
      const controller = new AbortController();
      const customUa = buildHeaders?.()['x-custom-ua'];
      void gasFetchHlsProxy(playbackUrl, { signal: controller.signal }, customUa)
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const blob = await res.blob();
          if (cancelled) return;
          objectBlobUrl = URL.createObjectURL(blob);
          video.src = objectBlobUrl;
          video.playbackRate = playbackRate;
        })
        .catch(() => {
          if (!cancelled) handleVideoError();
        });

      return () => {
        cancelled = true;
        controller.abort();
        video.removeEventListener('error', handleVideoError);
        video.removeAttribute('src');
        video.load();
        if (objectBlobUrl) {
          URL.revokeObjectURL(objectBlobUrl);
        }
      };
    }

    video.src = playbackUrl;
    video.playbackRate = playbackRate;

    return () => {
      video.removeEventListener('error', handleVideoError);
      video.removeAttribute('src');
      video.load();
    };
  }, [playbackUrl, engine, activeStream?.type, useProxy, apiBaseUrl, buildHeaders, reloadNonce]);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.playbackRate = playbackRate;
    }
  }, [playbackRate]);

  const effectiveTargetUrl = downloadTargetUrl || activeStream?.url || '';
  const selectedVariant = variants.find((v) => v.url === effectiveTargetUrl);
  const matchingQueueItem = effectiveTargetUrl
    ? queue.find((item) => item.m3u8Url === effectiveTargetUrl) ?? null
    : null;
  const matchingQueueIndex = matchingQueueItem
    ? queue.filter((q) => q.status === 'queued').findIndex((q) => q.id === matchingQueueItem.id)
    : -1;

  const handleEnqueueCurrent = () => {
    if (!effectiveTargetUrl) return;
    const qualityLabel =
      selectedVariant?.label || activeStream?.label || activeStream?.quality || 'MP4';
    onEnqueueDownload({
      title: title || filenameBase || '動画',
      code: code || filenameBase || 'VIDEO',
      slug,
      site,
      pageUrl,
      thumbnail: poster,
      m3u8Url: effectiveTargetUrl,
      qualityLabel,
      filenameBase: filenameBase || title || 'video',
    });
  };

  const handleLevelChange = (levelIndex: number) => {
    if (!hlsRef.current) return;
    hlsRef.current.currentLevel = levelIndex;
    setActiveLevel(levelIndex);
  };

  const handleReload = () => {
    setErrorMessage('');
    if (!playbackUrl) return;
    triedStreamIndicesRef.current = new Set([selectedStreamIndex]);
    if (engine === 'hls' && activeStream?.type !== 'mp4') {
      setStatusMessage('再接続中...');
    }
    setReloadNonce((prev) => prev + 1);
  };

  const handleCopy = async () => {
    if (!activeStream) return;
    try {
      await navigator.clipboard.writeText(activeStream.url);
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 1800);
    } catch {
      // Clipboard API unavailable
    }
  };

  const handleFullscreen = () => {
    const video = videoRef.current;
    if (!video) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen();
    } else if (video.requestFullscreen) {
      void video.requestFullscreen();
    }
  };

  if (!activeStream) {
    return (
      <div className="aspect-video w-full rounded-xl border border-zinc-800/80 bg-[#111520] flex flex-col items-center justify-center p-8 text-center">
        <Play className="w-10 h-10 text-zinc-600 mb-3" />
        <p className="text-base font-medium text-zinc-200">再生可能なストリームが未選択です</p>
        <p className="text-sm text-zinc-500 mt-1 max-w-md">
          動画一覧・検索から動画を選ぶか、上部の入力欄から .m3u8 / .mp4 URL を読み込んでください。
        </p>
      </div>
    );
  }

  const progressPct =
    matchingQueueItem && matchingQueueItem.totalSegments > 0
      ? Math.round(
          (matchingQueueItem.completedSegments / matchingQueueItem.totalSegments) * 100,
        )
      : 0;

  return (
    <div className="space-y-4">
      <div className="relative aspect-video w-full overflow-hidden rounded-xl border border-zinc-800/80 bg-black">
        <video
          ref={videoRef}
          controls
          playsInline
          poster={safePoster}
          className="h-full w-full object-contain bg-black"
          aria-label={title || 'Video Player'}
        />

        {statusMessage && !errorMessage && (
          <div className="pointer-events-none absolute top-3 left-3 rounded-md bg-black/75 px-3 py-1.5 text-xs text-zinc-200 backdrop-blur-sm border border-white/10">
            {statusMessage}
          </div>
        )}
      </div>

      {errorMessage && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-rose-500/30 bg-rose-950/30 px-4 py-3 text-sm text-rose-200">
          <span>{errorMessage}</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setEngine((prev) => (prev === 'hls' ? 'html5' : 'hls'))}
              className="px-3 py-1.5 rounded-md bg-zinc-900 border border-zinc-700 text-xs font-medium text-zinc-200 hover:bg-zinc-800 transition-colors whitespace-nowrap shrink-0"
            >
              {engine === 'hls' ? 'HTML5に切替' : 'HLSに切替'}
            </button>
            <button
              type="button"
              onClick={() => setUseProxy((prev) => !prev)}
              className="px-3 py-1.5 rounded-md bg-zinc-900 border border-zinc-700 text-xs font-medium text-zinc-200 hover:bg-zinc-800 transition-colors whitespace-nowrap shrink-0"
            >
              {useProxy ? '直接再生に切替' : 'プロキシ経由に切替'}
            </button>
            <button
              type="button"
              onClick={handleReload}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-rose-600 text-xs font-medium text-white hover:bg-rose-500 transition-colors whitespace-nowrap shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              再読み込み
            </button>
          </div>
        </div>
      )}

      {/* Player Control Strip */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-zinc-800/80 bg-[#111520] px-4 py-3">
        <div className="flex flex-wrap items-center gap-3">
          {/* Playback Engine Selector: HLS or HTML5 */}
          <div className="flex items-center gap-2">
            <span className="text-xs text-zinc-400 whitespace-nowrap">再生方法</span>
            <div
              className="inline-flex items-center rounded-lg border border-zinc-700/80 bg-[#0A0D14] p-0.5"
              role="group"
              aria-label="再生エンジン選択"
            >
              <button
                type="button"
                onClick={() => {
                  if (activeStream?.type === 'mp4') {
                    const hlsIdx = streams.findIndex((s) => s.type === 'hls');
                    if (hlsIdx >= 0) {
                      setSelectedStreamIndex(hlsIdx);
                    }
                  }
                  setEngine('hls');
                }}
                className={`rounded-md px-3 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  engine === 'hls'
                    ? 'bg-rose-600 text-white'
                    : 'text-zinc-400 hover:text-zinc-100'
                }`}
              >
                HLS
              </button>
              <button
                type="button"
                onClick={() => setEngine('html5')}
                className={`rounded-md px-3 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  engine === 'html5'
                    ? 'bg-rose-600 text-white'
                    : 'text-zinc-400 hover:text-zinc-100'
                }`}
              >
                HTML5
              </button>
            </div>
          </div>

          {streams.length > 1 && (
            <div className="flex items-center gap-2">
              <label htmlFor="stream-select" className="text-xs text-zinc-400 whitespace-nowrap">
                ソース
              </label>
              <select
                id="stream-select"
                value={selectedStreamIndex}
                onChange={(e) => setSelectedStreamIndex(Number(e.target.value))}
                className="rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
              >
                {streams.map((s, idx) => (
                  <option key={s.url} value={idx}>
                    {s.label}
                  </option>
                ))}
              </select>
            </div>
          )}

          {engine === 'hls' && levels.length > 0 && (
            <div className="flex items-center gap-2">
              <label htmlFor="quality-select" className="text-xs text-zinc-400 whitespace-nowrap">
                画質
              </label>
              <select
                id="quality-select"
                value={activeLevel}
                onChange={(e) => handleLevelChange(Number(e.target.value))}
                className="rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-100 tabular-nums focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
              >
                <option value={-1}>自動 (ABR)</option>
                {levels.map((lvl) => (
                  <option key={lvl.index} value={lvl.index}>
                    {lvl.label} ({Math.round(lvl.bitrate / 1000)} kbps)
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="flex items-center gap-2">
            <label htmlFor="speed-select" className="text-xs text-zinc-400 whitespace-nowrap">
              速度
            </label>
            <select
              id="speed-select"
              value={playbackRate}
              onChange={(e) => setPlaybackRate(Number(e.target.value))}
              className="rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-100 tabular-nums focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
            >
              {[0.75, 1, 1.25, 1.5, 2].map((rate) => (
                <option key={rate} value={rate}>
                  {rate}x
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            onClick={() => setUseProxy((p) => !p)}
            className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              useProxy
                ? 'border-emerald-500/40 bg-emerald-950/30 text-emerald-300'
                : 'border-zinc-700 bg-zinc-900 text-zinc-300 hover:text-white'
            }`}
          >
            <ShieldCheck className="w-3.5 h-3.5" />
            {useProxy ? 'CORSプロキシ有効' : 'プロキシ無効'}
          </button>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 transition-colors whitespace-nowrap shrink-0"
          >
            {copiedUrl ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
            {copiedUrl ? 'コピー済み' : 'URLコピー'}
          </button>

          <a
            href={
              activeStream.url.startsWith('/api/')
                ? buildCdnMediaUrl(activeStream.url, { apiBaseUrl, cdnBaseUrl })
                : activeStream.url
            }
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 transition-colors whitespace-nowrap shrink-0"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            元URL
          </a>

          <button
            type="button"
            onClick={handleFullscreen}
            className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 transition-colors whitespace-nowrap shrink-0"
            aria-label="フルスクリーン"
          >
            <Maximize2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* MP4 Background Queue & Download Strip */}
      <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="text-xs font-medium text-zinc-300 whitespace-nowrap">
              MP4 ダウンロード
            </span>

            {variants.length > 0 && (
              <select
                aria-label="ダウンロード画質"
                value={effectiveTargetUrl}
                onChange={(e) => setDownloadTargetUrl(e.target.value)}
                className="rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-100 tabular-nums focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
              >
                {variants.map((v) => (
                  <option key={v.url} value={v.url}>
                    {v.label}
                  </option>
                ))}
              </select>
            )}

            {matchingQueueItem ? (
              <button
                type="button"
                onClick={() => onCancelDownload(matchingQueueItem.id)}
                className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900 px-3.5 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 transition-colors whitespace-nowrap shrink-0"
              >
                <X className="w-3.5 h-3.5" />
                {matchingQueueItem.status === 'queued' ? 'キュー解除' : 'キャンセル'}
              </button>
            ) : (
              <button
                type="button"
                onClick={handleEnqueueCurrent}
                className="inline-flex items-center gap-1.5 rounded-md bg-rose-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 transition-colors whitespace-nowrap shrink-0"
              >
                <Download className="w-3.5 h-3.5" />
                {queue.length > 0 ? 'キューに追加' : 'MP4 ダウンロード'}
              </button>
            )}

            {queue.length > 0 && (
              <button
                type="button"
                onClick={onOpenDownloadsTab}
                className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 transition-colors whitespace-nowrap shrink-0"
              >
                <ListChecks className="w-3.5 h-3.5 text-rose-400" />
                キュー ({queue.length})
              </button>
            )}
          </div>

          <div className="flex items-center gap-2 min-w-0 max-w-full">
            <span className="text-xs text-zinc-500 whitespace-nowrap shrink-0">
              {engine === 'hls' ? 'HLS 再生中' : 'HTML5 再生中'}
            </span>
            <code className="text-xs font-mono text-zinc-400 truncate max-w-[260px] sm:max-w-[340px]">
              {activeStream.url}
            </code>
          </div>
        </div>

        {/* Live Progress for Current Stream */}
        {matchingQueueItem && matchingQueueItem.status !== 'queued' && (
          <div className="space-y-2 pt-2 border-t border-zinc-800/80">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-300 font-mono tabular-nums">
              <span className="inline-flex items-center gap-2">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-rose-500" />
                {matchingQueueItem.status === 'preparing' ||
                matchingQueueItem.status === 'resolving'
                  ? 'MP4変換を準備中...'
                  : matchingQueueItem.status === 'finalizing'
                    ? 'MP4ファイルを生成中...'
                    : `取得中 ${matchingQueueItem.completedSegments} / ${matchingQueueItem.totalSegments} (${progressPct}%)`}
              </span>
              <span className="inline-flex items-center gap-2">
                <span>{formatBytes(matchingQueueItem.downloadedBytes)}</span>
                {matchingQueueItem.bytesPerSec > 0 && (
                  <span className="text-zinc-400">
                    • {formatSpeed(matchingQueueItem.bytesPerSec)}
                  </span>
                )}
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
              <div
                className="h-full bg-rose-600 transition-all duration-150"
                style={{
                  width: `${
                    matchingQueueItem.status === 'preparing' ||
                    matchingQueueItem.status === 'resolving'
                      ? 5
                      : Math.max(4, progressPct)
                  }%`,
                }}
              />
            </div>
            <p className="text-[11px] text-zinc-400">
              他の画面で検索やサイト閲覧、別の動画の再生をしてもバックグラウンドでダウンロードを継続します。
            </p>
          </div>
        )}

        {matchingQueueItem && matchingQueueItem.status === 'queued' && (
          <div className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/70 px-3.5 py-2 text-xs text-zinc-300">
            <Clock className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
            <span>
              ダウンロードキューで待機中です（順番 #{matchingQueueIndex + 1}）。このまま別の操作を続けられます。
            </span>
          </div>
        )}

        {/* Ready-to-save MP4 button for current video */}
        {readyFileForCurrent && !matchingQueueItem && (
          <div className="space-y-2 rounded-lg border border-emerald-500/30 bg-emerald-950/25 px-3.5 py-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-emerald-200">
                MP4の準備が完了しました（{formatBytes(readyFileForCurrent.sizeBytes)}）
              </span>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {savingStateForCurrent?.status === 'saving' ? (
                  <button
                    type="button"
                    disabled
                    className="inline-flex items-center gap-1.5 rounded-md bg-emerald-700/80 px-3 py-1.5 text-xs font-semibold text-white cursor-wait whitespace-nowrap shrink-0"
                  >
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    保存中 {savingStateForCurrent.progress}%
                  </button>
                ) : savingStateForCurrent?.status === 'ready' && savingStateForCurrent.blobUrl ? (
                  <a
                    href={savingStateForCurrent.blobUrl}
                    download={readyFileForCurrent.filename}
                    className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 transition-colors whitespace-nowrap shrink-0"
                  >
                    <Download className="w-3.5 h-3.5" />
                    {readyFileForCurrent.filename} を保存（再実行）
                  </a>
                ) : (
                  <button
                    type="button"
                    onClick={() => onSaveReadyFile(readyFileForCurrent)}
                    className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 transition-colors whitespace-nowrap shrink-0"
                  >
                    <Download className="w-3.5 h-3.5" />
                    {savingStateForCurrent?.status === 'done'
                      ? `${readyFileForCurrent.filename} 保存済み`
                      : `${readyFileForCurrent.filename} を保存`}
                  </button>
                )}

                <button
                  type="button"
                  disabled={savingStateForCurrent?.status === 'saving'}
                  onClick={() => onDirectSaveReadyFile(readyFileForCurrent)}
                  className="inline-flex items-center gap-1 rounded-md border border-emerald-500/40 bg-emerald-950/40 px-2.5 py-1.5 text-xs font-medium text-emerald-200 hover:bg-emerald-900/40 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  <Download className="w-3 h-3" />
                  直接保存
                </button>

                {canShareFiles && onShareReadyFile && (
                  <button
                    type="button"
                    disabled={savingStateForCurrent?.status === 'saving'}
                    onClick={() => onShareReadyFile(readyFileForCurrent)}
                    className="inline-flex items-center gap-1 rounded-md border border-emerald-500/40 bg-emerald-950/40 px-2.5 py-1.5 text-xs font-medium text-emerald-200 hover:bg-emerald-900/40 transition-colors disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    <Share2 className="w-3 h-3" />
                    共有保存
                  </button>
                )}
              </div>
            </div>

            {savingStateForCurrent?.status === 'ready' && (
              <p className="text-[11px] text-emerald-300/90">
                自動保存が始まらない場合は「{readyFileForCurrent.filename} を保存（再実行）」または「直接保存」を押してください。
              </p>
            )}
            {savingStateForCurrent?.status === 'error' && savingStateForCurrent.error && (
              <p className="text-[11px] text-rose-300">{savingStateForCurrent.error}</p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
