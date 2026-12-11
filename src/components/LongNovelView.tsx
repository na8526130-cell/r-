import JSZip from 'jszip';
import {
  ArrowLeft,
  BookOpenText,
  ChevronLeft,
  ChevronRight,
  Download,
  Loader2,
  RefreshCw,
  Search,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { LongNovelDetail, LongNovelItem, PaginationInfo } from '../types';
import { apiFetch } from '../utils/gasTransport';
import { sanitizeMangaFilename } from '../utils/mangaExporter';
import { triggerBlobDownload } from '../utils/mp4Downloader';

const QUICK_KEYWORDS = ['R-18', '調教', '寝取られ', '異世界', '催眠', '純愛', '姉妹', '人妻'];

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

interface LongNovelViewProps {
  apiBaseUrl: string;
  buildHeaders: () => Record<string, string>;
}

export function LongNovelView({ apiBaseUrl, buildHeaders }: LongNovelViewProps) {
  const [source, setSource] = useState<'pixiv' | 'kakuyomu'>('pixiv');
  const [mode, setMode] = useState<'r18' | 'all'>('r18');
  const [query, setQuery] = useState('');
  const [inputQuery, setInputQuery] = useState('');
  const [page, setPage] = useState(1);
  const [items, setItems] = useState<LongNovelItem[]>([]);
  const [pagination, setPagination] = useState<PaginationInfo>({
    currentPage: 1,
    hasNext: false,
    hasPrev: false,
  });
  const [loadingList, setLoadingList] = useState(false);
  const [error, setError] = useState('');

  // Reader state
  const [novel, setNovel] = useState<LongNovelDetail | null>(null);
  const [loadingNovel, setLoadingNovel] = useState(false);
  const [fontSize, setFontSize] = useState<'sm' | 'md' | 'lg'>('md');
  const [exportProgress, setExportProgress] = useState('');

  const fetchList = useCallback(
    async (opts?: {
      source?: 'pixiv' | 'kakuyomu';
      mode?: 'r18' | 'all';
      q?: string;
      page?: number;
      refresh?: boolean;
    }) => {
      const nextSource = opts?.source ?? source;
      const nextMode = opts?.mode ?? mode;
      const nextQ = opts?.q ?? query;
      const nextPage = opts?.page ?? page;

      setLoadingList(true);
      setError('');
      try {
        const params = new URLSearchParams({
          source: nextSource,
          mode: nextMode,
          page: String(nextPage),
        });
        if (nextQ.trim()) params.set('q', nextQ.trim());
        if (opts?.refresh) params.set('refresh', '1');

        const res = await apiFetch(
          `/api/sites/longnovel/list?${params.toString()}`,
          { headers: buildHeaders() },
          apiBaseUrl,
        );
        const data = (await res.json()) as {
          ok: boolean;
          items?: LongNovelItem[];
          pagination?: PaginationInfo;
          error?: string;
        };
        if (!res.ok || !data.ok) {
          setError(data.error || '小説一覧の取得に失敗しました');
          return;
        }
        setItems(data.items || []);
        setPagination(
          data.pagination || { currentPage: nextPage, hasPrev: nextPage > 1, hasNext: false },
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : '通信エラーが発生しました');
      } finally {
        setLoadingList(false);
      }
    },
    [apiBaseUrl, buildHeaders, mode, page, query, source],
  );

  useEffect(() => {
    void fetchList({ page: 1 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadDetail = async (
    targetSource: 'pixiv' | 'kakuyomu',
    id: string,
    chapterId?: string,
  ) => {
    setLoadingNovel(true);
    setError('');
    try {
      const params = new URLSearchParams({ source: targetSource, id });
      if (chapterId) params.set('chapterId', chapterId);

      const res = await apiFetch(
        `/api/sites/longnovel/detail?${params.toString()}`,
        { headers: buildHeaders() },
        apiBaseUrl,
      );
      const data = (await res.json()) as {
        ok: boolean;
        novel?: LongNovelDetail;
        error?: string;
      };
      if (!res.ok || !data.ok || !data.novel) {
        setError(data.error || '小説本文の取得に失敗しました');
        return;
      }
      setNovel(data.novel);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      setError(err instanceof Error ? err.message : '小説本文の取得に失敗しました');
    } finally {
      setLoadingNovel(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const nextQ = inputQuery.trim();
    setQuery(nextQ);
    setPage(1);
    void fetchList({ q: nextQ, page: 1 });
  };

  const handleExportTxt = () => {
    if (!novel) return;
    const header = [
      novel.seriesTitle ? `${novel.seriesTitle} — ${novel.chapterTitle}` : novel.title,
      `作者: ${novel.author}`,
      `出典: ${novel.url}`,
      '',
      '----------------------------------------',
      '',
    ].join('\n');
    const text = `${header}${novel.paragraphs.join('\n\n')}\n`;
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    triggerBlobDownload(url, `${sanitizeMangaFilename(novel.title || novel.id)}.txt`);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  const handleExportHtml = () => {
    if (!novel) return;
    const bodyHtml = novel.paragraphs
      .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br/>')}</p>`)
      .join('\n');
    const doc = `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"/><title>${escapeHtml(novel.title)}</title><style>body{background:#0a0d14;color:#e4e4e7;font-family:system-ui,sans-serif;line-height:1.9;max-width:760px;margin:0 auto;padding:2rem 1.25rem;}h1{color:#fff;}p{margin:0 0 1.2rem;}</style></head><body><h1>${escapeHtml(novel.title)}</h1><p>作者: ${escapeHtml(novel.author)}</p>${bodyHtml}</body></html>`;
    const blob = new Blob([doc], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    triggerBlobDownload(url, `${sanitizeMangaFilename(novel.title || novel.id)}.html`);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  const handleExportEpub = async (allChapters: boolean) => {
    if (!novel) return;
    const bookTitle = novel.seriesTitle || novel.title;
    const chaptersToPack: Array<{ title: string; paragraphs: string[] }> = [];

    if (!allChapters || novel.chapters.length <= 1) {
      chaptersToPack.push({
        title: novel.chapterTitle || novel.title,
        paragraphs: novel.paragraphs,
      });
    } else {
      const targetChapters = novel.chapters.slice(0, 60);
      for (let i = 0; i < targetChapters.length; i++) {
        const ch = targetChapters[i];
        setExportProgress(`全話EPUB作成中 (${i + 1}/${targetChapters.length})...`);
        const params = new URLSearchParams({
          source: novel.source,
          id: novel.id,
          chapterId: ch.id,
        });
        try {
          const res = await apiFetch(
            `/api/sites/longnovel/detail?${params.toString()}`,
            { headers: buildHeaders() },
            apiBaseUrl,
          );
          const data = (await res.json()) as { ok: boolean; novel?: LongNovelDetail };
          if (data.ok && data.novel) {
            chaptersToPack.push({
              title: data.novel.chapterTitle || ch.title,
              paragraphs: data.novel.paragraphs,
            });
          }
        } catch {
          // skip failed chapter
        }
      }
    }

    if (chaptersToPack.length === 0) {
      setExportProgress('');
      return;
    }

    setExportProgress('EPUBファイルを生成中...');
    try {
      const zip = new JSZip();
      zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
      zip.folder('META-INF')!.file(
        'container.xml',
        `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
      );

      const oebps = zip.folder('OEBPS')!;
      const manifestItems: string[] = [];
      const spineItems: string[] = [];
      const navPoints: string[] = [];

      chaptersToPack.forEach((ch, idx) => {
        const num = idx + 1;
        const fname = `ch_${String(num).padStart(3, '0')}.xhtml`;
        const itemId = `ch${num}`;
        const body = ch.paragraphs
          .map((p) => `<p>${escapeXml(p).replace(/\n/g, '<br/>')}</p>`)
          .join('\n  ');
        oebps.file(
          fname,
          `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="ja" lang="ja">
<head>
  <meta charset="UTF-8"/>
  <title>${escapeXml(ch.title)}</title>
  <style>body{font-family:serif;line-height:1.85;margin:1.2em;}h2{font-size:1.25em;margin-bottom:0.8em;}p{margin:0 0 1em;}</style>
</head>
<body>
  <h2>${escapeXml(ch.title)}</h2>
  ${body}
</body>
</html>`,
        );
        manifestItems.push(`    <item id="${itemId}" href="${fname}" media-type="application/xhtml+xml"/>`);
        spineItems.push(`    <itemref idref="${itemId}"/>`);
        navPoints.push(
          `    <navPoint id="nav${num}" playOrder="${num}"><navLabel><text>${escapeXml(ch.title)}</text></navLabel><content src="${fname}"/></navPoint>`,
        );
      });

      const bookId = `urn:uuid:${novel.source}-${novel.seriesId || novel.id}`;
      oebps.file(
        'toc.ncx',
        `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="${escapeXml(bookId)}"/></head>
  <docTitle><text>${escapeXml(bookTitle)}</text></docTitle>
  <navMap>
${navPoints.join('\n')}
  </navMap>
</ncx>`,
      );

      oebps.file(
        'content.opf',
        `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="BookId">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>${escapeXml(bookTitle)}</dc:title>
    <dc:creator>${escapeXml(novel.author)}</dc:creator>
    <dc:language>ja</dc:language>
    <dc:identifier id="BookId">${escapeXml(bookId)}</dc:identifier>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
${manifestItems.join('\n')}
  </manifest>
  <spine toc="ncx">
${spineItems.join('\n')}
  </spine>
</package>`,
      );

      const blob = await zip.generateAsync({ type: 'blob' });
      const url = URL.createObjectURL(blob);
      triggerBlobDownload(url, `${sanitizeMangaFilename(bookTitle)}.epub`);
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } finally {
      setExportProgress('');
    }
  };

  if (novel || loadingNovel) {
    const currentChapterIdx = novel
      ? novel.chapters.findIndex(
          (c) => c.order === novel.chapterOrder || c.title === novel.chapterTitle,
        )
      : -1;
    const prevChapter =
      novel && currentChapterIdx > 0 ? novel.chapters[currentChapterIdx - 1] : null;
    const nextChapter =
      novel && currentChapterIdx >= 0 && currentChapterIdx + 1 < novel.chapters.length
        ? novel.chapters[currentChapterIdx + 1]
        : null;
    const textClass =
      fontSize === 'sm' ? 'text-sm' : fontSize === 'lg' ? 'text-lg' : 'text-base';

    return (
      <div className="mx-auto max-w-4xl space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800/80 pb-3">
          <button
            type="button"
            onClick={() => setNovel(null)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#111520] px-3.5 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            作品一覧へ戻る
          </button>

          {novel && (
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex rounded-lg border border-zinc-800 bg-[#111520] p-0.5 text-xs">
                {(['sm', 'md', 'lg'] as const).map((sz) => (
                  <button
                    key={sz}
                    type="button"
                    onClick={() => setFontSize(sz)}
                    className={`rounded px-2 py-1 ${
                      fontSize === sz ? 'bg-rose-600 text-white' : 'text-zinc-400'
                    }`}
                  >
                    {sz === 'sm' ? '小' : sz === 'md' ? '中' : '大'}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={handleExportTxt}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-[#111520] px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800"
              >
                <Download className="w-3.5 h-3.5" />
                TXT
              </button>
              <button
                type="button"
                onClick={handleExportHtml}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-[#111520] px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800"
              >
                <Download className="w-3.5 h-3.5" />
                HTML
              </button>
              <button
                type="button"
                disabled={Boolean(exportProgress)}
                onClick={() => void handleExportEpub(false)}
                className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
              >
                <Download className="w-3.5 h-3.5" />
                EPUB保存
              </button>
              {novel.chapters.length > 1 && (
                <button
                  type="button"
                  disabled={Boolean(exportProgress)}
                  onClick={() => void handleExportEpub(true)}
                  className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-50"
                >
                  <Download className="w-3.5 h-3.5" />
                  全話EPUB ({Math.min(novel.chapters.length, 60)}話)
                </button>
              )}
            </div>
          )}
        </div>

        {exportProgress && (
          <div className="rounded-lg border border-amber-800/60 bg-amber-950/30 px-4 py-2 text-xs text-amber-200 inline-flex items-center gap-2">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            {exportProgress}
          </div>
        )}

        {loadingNovel ? (
          <div className="py-24 flex flex-col items-center gap-2 text-zinc-400">
            <Loader2 className="w-7 h-7 animate-spin text-rose-500" />
            <span className="text-sm">本文を読み込み中...</span>
          </div>
        ) : novel ? (
          <article className="rounded-xl border border-zinc-800/80 bg-[#111520] p-5 sm:p-8 space-y-6">
            <header className="space-y-2 border-b border-zinc-800/80 pb-4">
              {novel.seriesTitle && (
                <p className="text-xs text-rose-400 font-medium">{novel.seriesTitle}</p>
              )}
              <h1 className="text-xl sm:text-2xl font-bold text-white">{novel.chapterTitle}</h1>
              <p className="text-xs text-zinc-400">作者: {novel.author}</p>
              {novel.chapters.length > 1 && (
                <div className="flex flex-wrap items-center gap-2 pt-2">
                  <button
                    type="button"
                    disabled={!prevChapter}
                    onClick={() => prevChapter && void loadDetail(novel.source, novel.id, prevChapter.id)}
                    className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-[#0A0D14] px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800 disabled:opacity-35"
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                    前の話
                  </button>
                  <select
                    value={novel.chapters[currentChapterIdx]?.id || ''}
                    onChange={(e) => void loadDetail(novel.source, novel.id, e.target.value)}
                    className="max-w-xs rounded-lg border border-zinc-700 bg-[#0A0D14] px-3 py-1.5 text-xs text-zinc-200"
                  >
                    {novel.chapters.map((ch) => (
                      <option key={ch.id} value={ch.id}>
                        第{ch.order}話: {ch.title}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={!nextChapter}
                    onClick={() => nextChapter && void loadDetail(novel.source, novel.id, nextChapter.id)}
                    className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-[#0A0D14] px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800 disabled:opacity-35"
                  >
                    次の話
                    <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
            </header>

            <div className={`space-y-4 text-zinc-200 leading-[1.95] ${textClass}`}>
              {novel.paragraphs.map((p, idx) => (
                <p key={idx} className="whitespace-pre-wrap break-words">
                  {p}
                </p>
              ))}
            </div>

            {novel.chapters.length > 1 && (
              <footer className="flex items-center justify-between pt-4 border-t border-zinc-800/80">
                <button
                  type="button"
                  disabled={!prevChapter}
                  onClick={() => prevChapter && void loadDetail(novel.source, novel.id, prevChapter.id)}
                  className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-[#0A0D14] px-4 py-2 text-xs text-zinc-200 hover:bg-zinc-800 disabled:opacity-35"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                  前の話
                </button>
                <button
                  type="button"
                  disabled={!nextChapter}
                  onClick={() => nextChapter && void loadDetail(novel.source, novel.id, nextChapter.id)}
                  className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-35"
                >
                  次の話へ
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </footer>
            )}
          </article>
        ) : null}
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => {
            setSource('pixiv');
            setPage(1);
            void fetchList({ source: 'pixiv', page: 1 });
          }}
          className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
            source === 'pixiv'
              ? 'border-rose-500 bg-rose-600 text-white'
              : 'border-zinc-800 bg-[#111520] text-zinc-300 hover:bg-zinc-800'
          }`}
        >
          Pixiv小説 (R-18 / シリーズ)
        </button>
        <button
          type="button"
          onClick={() => {
            setSource('kakuyomu');
            setPage(1);
            void fetchList({ source: 'kakuyomu', page: 1 });
          }}
          className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
            source === 'kakuyomu'
              ? 'border-rose-500 bg-rose-600 text-white'
              : 'border-zinc-800 bg-[#111520] text-zinc-300 hover:bg-zinc-800'
          }`}
        >
          カクヨム (長編・連載)
        </button>

        {source === 'pixiv' && (
          <select
            value={mode}
            onChange={(e) => {
              const nextM = e.target.value as 'r18' | 'all';
              setMode(nextM);
              setPage(1);
              void fetchList({ mode: nextM, page: 1 });
            }}
            className="rounded-lg border border-zinc-800 bg-[#111520] px-3 py-1.5 text-xs text-zinc-200"
          >
            <option value="r18">R-18 指定</option>
            <option value="all">全年齢含む</option>
          </select>
        )}
      </div>

      <form onSubmit={handleSubmit} className="flex gap-2">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={inputQuery}
            onChange={(e) => setInputQuery(e.target.value)}
            placeholder="長編・連載R18小説を検索 (キーワード・シチュ・タグ)..."
            className="w-full rounded-lg border border-zinc-800 bg-[#111520] pl-9 pr-3 py-2 text-sm text-zinc-100 placeholder-zinc-500 focus:border-rose-500 focus:outline-none"
          />
        </div>
        <button
          type="submit"
          className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 transition-colors"
        >
          検索
        </button>
        <button
          type="button"
          onClick={() => void fetchList({ refresh: true })}
          className="rounded-lg border border-zinc-800 bg-[#111520] px-3 py-2 text-xs text-zinc-300 hover:bg-zinc-800"
          title="再読み込み"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loadingList ? 'animate-spin' : ''}`} />
        </button>
      </form>

      <div className="flex flex-wrap gap-1.5">
        {QUICK_KEYWORDS.map((kw) => (
          <button
            key={kw}
            type="button"
            onClick={() => {
              setInputQuery(kw);
              setQuery(kw);
              setPage(1);
              void fetchList({ q: kw, page: 1 });
            }}
            className={`rounded-md border px-2.5 py-1 text-xs transition-colors ${
              query === kw
                ? 'border-rose-500 bg-rose-600/20 text-rose-200'
                : 'border-zinc-800 bg-[#111520] text-zinc-400 hover:text-zinc-200'
            }`}
          >
            {kw}
          </button>
        ))}
      </div>

      {error && (
        <div className="rounded-xl border border-rose-900/60 bg-rose-950/30 px-4 py-3 text-xs text-rose-200">
          {error}
        </div>
      )}

      {loadingList && items.length === 0 ? (
        <div className="py-20 flex flex-col items-center gap-2 text-zinc-400">
          <Loader2 className="w-7 h-7 animate-spin text-rose-500" />
          <span className="text-sm">小説一覧を読み込み中...</span>
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-xl border border-zinc-800/80 bg-[#111520] p-10 text-center text-sm text-zinc-400">
          小説が見つかりませんでした。
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {items.map((item) => (
            <button
              key={`${item.source}-${item.id}`}
              type="button"
              onClick={() => void loadDetail(item.source, item.id)}
              className="group text-left rounded-xl border border-zinc-800/80 bg-[#111520] p-4 space-y-2.5 hover:border-zinc-600 transition-colors"
            >
              <div className="flex items-center justify-between gap-2 text-[11px] font-mono text-zinc-400">
                <span className="rounded bg-zinc-800 px-2 py-0.5 text-zinc-200">
                  {item.source === 'pixiv' ? 'Pixiv小説' : 'カクヨム'}
                </span>
                <span>
                  {item.episodeCount > 1 ? `全${item.episodeCount}話` : '単編'}
                  {item.charCount ? ` / ${item.charCount.toLocaleString()}文字` : ''}
                </span>
              </div>
              {item.seriesTitle && (
                <p className="text-xs text-rose-400 truncate">連載: {item.seriesTitle}</p>
              )}
              <h3 className="text-base font-bold text-white line-clamp-2 group-hover:text-rose-400 transition-colors">
                {item.title}
              </h3>
              <p className="text-xs text-zinc-400">
                <BookOpenText className="w-3.5 h-3.5 inline mr-1" />
                {item.author}
              </p>
              {item.synopsis && (
                <p className="text-xs text-zinc-400 line-clamp-3 leading-relaxed">
                  {item.synopsis}
                </p>
              )}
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
    </div>
  );
}
