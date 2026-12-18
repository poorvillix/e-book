import React, { useCallback, useEffect, useRef, useState } from 'react';
import ePub, { Book, NavItem, Rendition } from 'epubjs';
import {
  ArrowLeft,
  Bookmark,
  ChevronLeft,
  ChevronRight,
  List,
  Loader2,
  Minus,
  Plus,
  Trash2,
  Type,
  X,
} from 'lucide-react';
import {
  BookmarkItem,
  CachedBookRecord,
  FlowMode,
  FontFamily,
  ReaderSettings,
  ReaderTheme,
  ReadingProgress,
  WritingMode,
} from '../types';
import { updateCachedBookMeta } from '../services/bookCache';
import { stripEpubExtension } from '../services/epubMeta';

interface ReaderViewProps {
  bookRecord: CachedBookRecord;
  initialProgress?: ReadingProgress;
  settings: ReaderSettings;
  bookmarks: BookmarkItem[];
  onClose: () => void;
  onUpdateSettings: (patch: Partial<Omit<ReaderSettings, 'updatedAt'>>) => void;
  onSaveProgress: (data: {
    bookId: string;
    bookTitle: string;
    folderName: string;
    cfi: string;
    percentage: number;
    chapterTitle: string;
  }) => void;
  onAddBookmark: (data: {
    bookId: string;
    cfi: string;
    label: string;
    chapterTitle: string;
    percentage: number;
  }) => Promise<void>;
  onRemoveBookmark: (bookmarkId: string) => Promise<void>;
}

const THEME_STYLES: Record<
  ReaderTheme,
  { bg: string; text: string; uiBg: string; uiBorder: string; uiText: string; label: string }
> = {
  light: {
    bg: '#ffffff',
    text: '#1c1917',
    uiBg: 'bg-white/95',
    uiBorder: 'border-stone-200',
    uiText: 'text-stone-900',
    label: '紙白',
  },
  sepia: {
    bg: '#f4ecd8',
    text: '#3b2f23',
    uiBg: 'bg-[#efe5cd]/95',
    uiBorder: 'border-[#dfd2b5]',
    uiText: 'text-[#3b2f23]',
    label: '暖紙',
  },
  dark: {
    bg: '#16181c',
    text: '#d6d3d1',
    uiBg: 'bg-[#1f2228]/95',
    uiBorder: 'border-stone-700',
    uiText: 'text-stone-100',
    label: '夜間',
  },
};

function findChapterTitle(toc: NavItem[], href?: string): string {
  if (!href) return '';
  const clean = href.split('#')[0];
  for (const item of toc) {
    if (item.href && item.href.split('#')[0] === clean) {
      return item.label.trim();
    }
    if (item.subitems?.length) {
      const nested = findChapterTitle(item.subitems, href);
      if (nested) return nested;
    }
  }
  return '';
}

export function ReaderView({
  bookRecord,
  initialProgress,
  settings,
  bookmarks,
  onClose,
  onUpdateSettings,
  onSaveProgress,
  onAddBookmark,
  onRemoveBookmark,
}: ReaderViewProps) {
  const viewerRef = useRef<HTMLDivElement | null>(null);
  const bookRef = useRef<Book | null>(null);
  const renditionRef = useRef<Rendition | null>(null);
  const tocRef = useRef<NavItem[]>([]);
  const currentCfiRef = useRef<string>(initialProgress?.cfi || '');
  const latestProgressRef = useRef<{
    cfi: string;
    percentage: number;
    chapterTitle: string;
  } | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const writingModeRef = useRef<WritingMode>(settings.writingMode);
  const flowModeRef = useRef<FlowMode>(settings.flowMode);

  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toc, setToc] = useState<NavItem[]>([]);
  const [chapterTitle, setChapterTitle] = useState(initialProgress?.chapterTitle || '');
  const [percentage, setPercentage] = useState(initialProgress?.percentage || 0);
  const [locationsReady, setLocationsReady] = useState(Boolean(bookRecord.locationsJson));
  const [showChrome, setShowChrome] = useState(true);
  const [drawerTab, setDrawerTab] = useState<'toc' | 'bookmarks' | null>(null);
  const [showTypography, setShowTypography] = useState(false);
  const [savingBookmark, setSavingBookmark] = useState(false);

  const displayTitle = bookRecord.title || stripEpubExtension(bookRecord.name);
  const themeStyle = THEME_STYLES[settings.theme];
  const bookBookmarks = bookmarks.filter((b) => b.bookId === bookRecord.id);

  writingModeRef.current = settings.writingMode;
  flowModeRef.current = settings.flowMode;

  const flushProgress = useCallback(() => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const latest = latestProgressRef.current;
    if (latest && latest.cfi) {
      onSaveProgress({
        bookId: bookRecord.id,
        bookTitle: displayTitle,
        folderName: bookRecord.folderName,
        cfi: latest.cfi,
        percentage: latest.percentage,
        chapterTitle: latest.chapterTitle,
      });
    }
  }, [bookRecord.folderName, bookRecord.id, displayTitle, onSaveProgress]);

  const scheduleProgressSave = useCallback(
    (cfi: string, pct: number, chTitle: string) => {
      latestProgressRef.current = { cfi, percentage: pct, chapterTitle: chTitle };
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
      saveTimerRef.current = window.setTimeout(() => {
        flushProgress();
      }, 1400);
    },
    [flushProgress]
  );

  const applyThemeAndTypography = useCallback(
    (rendition: Rendition, s: ReaderSettings) => {
      const t = THEME_STYLES[s.theme];
      const fontStack =
        s.fontFamily === 'serif'
          ? '"Noto Serif TC", "Songti TC", "PMingLiU", Georgia, serif'
          : '"Noto Sans TC", "PingFang TC", "Microsoft JhengHei", system-ui, sans-serif';

      const isVertical = s.writingMode === 'vertical';

      rendition.themes.default({
        'html, body': {
          background: `${t.bg} !important`,
          color: `${t.text} !important`,
          'font-family': `${fontStack} !important`,
          'font-size': `${s.fontSize}px !important`,
          'line-height': `${s.lineHeight} !important`,
          'writing-mode': isVertical ? 'vertical-rl !important' : 'horizontal-tb !important',
          '-webkit-writing-mode': isVertical ? 'vertical-rl !important' : 'horizontal-tb !important',
          'text-align': isVertical ? 'start' : 'justify',
        },
        'p, div, span, li': {
          color: `${t.text} !important`,
          'font-family': `${fontStack} !important`,
          'line-height': `${s.lineHeight} !important`,
        },
        a: {
          color: s.theme === 'dark' ? '#fbbf24 !important' : '#b45309 !important',
        },
        img: {
          'max-width': '100% !important',
          'max-height': '85vh !important',
          height: 'auto !important',
        },
      });
    },
    []
  );

  const goPrev = useCallback(() => {
    const r = renditionRef.current;
    if (!r) return;
    if (writingModeRef.current === 'vertical') {
      r.next();
    } else {
      r.prev();
    }
  }, []);

  const goNext = useCallback(() => {
    const r = renditionRef.current;
    if (!r) return;
    if (writingModeRef.current === 'vertical') {
      r.prev();
    } else {
      r.next();
    }
  }, []);

  // Initialize EPUB book and rendition when book or layout mode changes.
  useEffect(() => {
    const container = viewerRef.current;
    if (!container) return;

    let cancelled = false;
    setReady(false);
    setLoadError(null);
    container.innerHTML = '';

    const book = ePub(bookRecord.arrayBuffer.slice(0));
    bookRef.current = book;

    const isScrolled = settings.flowMode === 'scrolled';
    const rendition = book.renderTo(container, {
      width: '100%',
      height: '100%',
      flow: isScrolled ? 'scrolled-doc' : 'paginated',
      manager: isScrolled ? 'continuous' : 'default',
      spread: isScrolled ? 'none' : 'auto',
      allowScriptedContent: false,
    });
    renditionRef.current = rendition;

    applyThemeAndTypography(rendition, settings);

    book.ready
      .then(async () => {
        if (cancelled) return;
        const nav = await book.loaded.navigation;
        if (!cancelled) {
          tocRef.current = nav?.toc || [];
          setToc(nav?.toc || []);
        }

        if (bookRecord.locationsJson) {
          try {
            book.locations.load(bookRecord.locationsJson);
            if (!cancelled) setLocationsReady(true);
          } catch {
            // Will regenerate below.
          }
        }

        const startTarget = currentCfiRef.current || undefined;
        await rendition.display(startTarget);
        if (!cancelled) setReady(true);

        if (!bookRecord.locationsJson && !cancelled) {
          book.locations
            .generate(1600)
            .then(() => {
              if (cancelled) return;
              setLocationsReady(true);
              const json = book.locations.save();
              updateCachedBookMeta(bookRecord.id, { locationsJson: json }).catch(() => {});
              if (currentCfiRef.current) {
                const pct = book.locations.percentageFromCfi(currentCfiRef.current);
                if (Number.isFinite(pct)) setPercentage(pct);
              }
            })
            .catch(() => {});
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : '無法解析此 EPUB 檔案');
        }
      });

    rendition.on('relocated', (location: { start?: { cfi?: string; href?: string; percentage?: number } }) => {
      const cfi = location?.start?.cfi || '';
      if (!cfi) return;
      currentCfiRef.current = cfi;

      let pct = 0;
      if (book.locations.length() > 0) {
        const computed = book.locations.percentageFromCfi(cfi);
        pct = Number.isFinite(computed) ? computed : 0;
      } else if (typeof location?.start?.percentage === 'number') {
        pct = location.start.percentage;
      }
      const ch = findChapterTitle(tocRef.current, location?.start?.href);
      setPercentage(pct);
      setChapterTitle(ch);
      scheduleProgressSave(cfi, pct, ch);
    });

    rendition.on('click', (e: MouseEvent) => {
      const selection = window.getSelection();
      if (selection && selection.toString().length > 0) return;

      if (flowModeRef.current === 'scrolled') {
        setShowChrome((prev) => !prev);
        setShowTypography(false);
        return;
      }

      const width = window.innerWidth || 1;
      const ratio = e.clientX / width;
      if (ratio < 0.28) {
        goPrev();
      } else if (ratio > 0.72) {
        goNext();
      } else {
        setShowChrome((prev) => !prev);
        setShowTypography(false);
      }
    });

    rendition.on('touchstart', (e: TouchEvent) => {
      if (e.changedTouches?.length) {
        touchStartRef.current = {
          x: e.changedTouches[0].screenX,
          y: e.changedTouches[0].screenY,
        };
      }
    });

    rendition.on('touchend', (e: TouchEvent) => {
      if (flowModeRef.current === 'scrolled' || !touchStartRef.current || !e.changedTouches?.length) {
        touchStartRef.current = null;
        return;
      }
      const dx = e.changedTouches[0].screenX - touchStartRef.current.x;
      const dy = e.changedTouches[0].screenY - touchStartRef.current.y;
      touchStartRef.current = null;
      if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        if (dx > 0) goPrev();
        else goNext();
      }
    });

    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        if (flowModeRef.current === 'paginated') {
          e.preventDefault();
          goPrev();
        }
      } else if (e.key === 'ArrowRight' || e.key === 'PageDown') {
        if (flowModeRef.current === 'paginated') {
          e.preventDefault();
          goNext();
        }
      } else if (e.key === 'Escape') {
        setDrawerTab(null);
        setShowTypography(false);
      }
    };

    rendition.on('keydown', handleKey);
    window.addEventListener('keydown', handleKey);

    return () => {
      cancelled = true;
      window.removeEventListener('keydown', handleKey);
      flushProgress();
      try {
        rendition.destroy();
      } catch {
        // Ignore
      }
      try {
        book.destroy();
      } catch {
        // Ignore
      }
      renditionRef.current = null;
      bookRef.current = null;
    };
    // Re-init only when book ID or layout mode changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookRecord.id, settings.flowMode, settings.writingMode]);

  // Apply theme / font / spacing updates live without destroying rendition.
  useEffect(() => {
    if (renditionRef.current) {
      applyThemeAndTypography(renditionRef.current, settings);
    }
  }, [
    applyThemeAndTypography,
    settings,
    settings.theme,
    settings.fontSize,
    settings.lineHeight,
    settings.fontFamily,
  ]);

  const handleSliderChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = Number(e.target.value) / 1000;
    setPercentage(val);
    const book = bookRef.current;
    const rendition = renditionRef.current;
    if (book && rendition && book.locations.length() > 0) {
      const cfi = book.locations.cfiFromPercentage(val);
      if (cfi) rendition.display(cfi);
    }
  };

  const handleJumpHref = (href: string) => {
    renditionRef.current?.display(href);
    setDrawerTab(null);
  };

  const handleToggleBookmark = async () => {
    const cfi = currentCfiRef.current;
    if (!cfi || savingBookmark) return;
    setSavingBookmark(true);
    try {
      const existing = bookBookmarks.find((b) => b.cfi === cfi);
      if (existing) {
        await onRemoveBookmark(existing.id);
      } else {
        await onAddBookmark({
          bookId: bookRecord.id,
          cfi,
          label: chapterTitle || `位置 ${(percentage * 100).toFixed(1)}%`,
          chapterTitle: chapterTitle || '',
          percentage,
        });
      }
    } finally {
      setSavingBookmark(false);
    }
  };

  const isCurrentBookmarked = Boolean(
    currentCfiRef.current && bookBookmarks.some((b) => b.cfi === currentCfiRef.current)
  );

  const renderTocItems = (items: NavItem[], depth = 0) =>
    items.map((item, idx) => {
      const active = chapterTitle && item.label.trim() === chapterTitle;
      return (
        <React.Fragment key={`${item.id || item.href}-${idx}`}>
          <button
            type="button"
            onClick={() => handleJumpHref(item.href)}
            style={{ paddingLeft: `${16 + depth * 14}px` }}
            className={`w-full rounded-lg py-2 pr-3 text-left text-sm transition ${
              active
                ? 'bg-amber-500/15 font-semibold text-amber-700'
                : settings.theme === 'dark'
                  ? 'text-stone-300 hover:bg-stone-700/60'
                  : 'text-stone-700 hover:bg-black/5'
            }`}
          >
            <span className="line-clamp-2">{item.label.trim()}</span>
          </button>
          {item.subitems?.length ? renderTocItems(item.subitems, depth + 1) : null}
        </React.Fragment>
      );
    });

  return (
    <div
      className="fixed inset-0 z-40 flex flex-col select-none transition-colors duration-200"
      style={{ backgroundColor: themeStyle.bg, color: themeStyle.text }}
    >
      {/* Top toolbar */}
      <header
        className={`absolute inset-x-0 top-0 z-20 flex h-14 items-center justify-between border-b px-3 backdrop-blur-md transition-transform duration-200 sm:px-5 ${themeStyle.uiBg} ${themeStyle.uiBorder} ${themeStyle.uiText} ${
          showChrome ? 'translate-y-0' : '-translate-y-full'
        }`}
      >
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => {
              flushProgress();
              onClose();
            }}
            className="rounded-xl p-2 hover:bg-black/5"
            aria-label="返回書架"
          >
            <ArrowLeft className="h-5 w-5" />
          </button>
          <div className="min-w-0">
            <h1 className="truncate text-sm font-semibold">{displayTitle}</h1>
            {chapterTitle && (
              <p className="truncate text-[11px] opacity-65">{chapterTitle}</p>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={handleToggleBookmark}
            disabled={savingBookmark || !ready}
            className="rounded-xl p-2 hover:bg-black/5 disabled:opacity-40"
            title={isCurrentBookmarked ? '移除書籤' : '加入書籤'}
            aria-label={isCurrentBookmarked ? '移除書籤' : '加入書籤'}
          >
            <Bookmark
              className={`h-5 w-5 ${isCurrentBookmarked ? 'fill-amber-500 text-amber-500' : ''}`}
            />
          </button>
          <button
            type="button"
            onClick={() => {
              setShowTypography((prev) => !prev);
              setDrawerTab(null);
            }}
            className={`rounded-xl p-2 hover:bg-black/5 ${showTypography ? 'bg-black/10' : ''}`}
            title="排版設定"
            aria-label="排版設定"
          >
            <Type className="h-5 w-5" />
          </button>
          <button
            type="button"
            onClick={() => {
              setDrawerTab(drawerTab === 'toc' ? null : 'toc');
              setShowTypography(false);
            }}
            className={`rounded-xl p-2 hover:bg-black/5 ${drawerTab ? 'bg-black/10' : ''}`}
            title="目錄與書籤"
            aria-label="目錄與書籤"
          >
            <List className="h-5 w-5" />
          </button>
        </div>
      </header>

      {/* Typography popover */}
      {showTypography && showChrome && (
        <div
          className={`absolute right-3 top-16 z-30 w-72 rounded-2xl border p-4 shadow-2xl backdrop-blur-md sm:right-5 ${themeStyle.uiBg} ${themeStyle.uiBorder} ${themeStyle.uiText}`}
        >
          <div className="space-y-4 text-xs">
            {/* Theme */}
            <div>
              <p className="mb-2 font-medium opacity-70">背景主題</p>
              <div className="grid grid-cols-3 gap-2">
                {(['light', 'sepia', 'dark'] as ReaderTheme[]).map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => onUpdateSettings({ theme: t })}
                    style={{ backgroundColor: THEME_STYLES[t].bg, color: THEME_STYLES[t].text }}
                    className={`rounded-xl border py-2 font-medium transition ${
                      settings.theme === t
                        ? 'border-amber-500 ring-2 ring-amber-500/40'
                        : 'border-black/15'
                    }`}
                  >
                    {THEME_STYLES[t].label}
                  </button>
                ))}
              </div>
            </div>

            {/* Font size */}
            <div className="flex items-center justify-between">
              <span className="font-medium opacity-70">字體大小</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => onUpdateSettings({ fontSize: Math.max(13, settings.fontSize - 1) })}
                  className="rounded-lg border border-current/20 p-1.5 hover:bg-black/5"
                  aria-label="縮小字體"
                >
                  <Minus className="h-3.5 w-3.5" />
                </button>
                <span className="w-8 text-center font-semibold">{settings.fontSize}</span>
                <button
                  type="button"
                  onClick={() => onUpdateSettings({ fontSize: Math.min(28, settings.fontSize + 1) })}
                  className="rounded-lg border border-current/20 p-1.5 hover:bg-black/5"
                  aria-label="放大字體"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            {/* Line height */}
            <div className="flex items-center justify-between">
              <span className="font-medium opacity-70">行距</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    onUpdateSettings({
                      lineHeight: Math.max(1.3, Number((settings.lineHeight - 0.1).toFixed(1))),
                    })
                  }
                  className="rounded-lg border border-current/20 p-1.5 hover:bg-black/5"
                  aria-label="縮小行距"
                >
                  <Minus className="h-3.5 w-3.5" />
                </button>
                <span className="w-8 text-center font-semibold">{settings.lineHeight.toFixed(1)}</span>
                <button
                  type="button"
                  onClick={() =>
                    onUpdateSettings({
                      lineHeight: Math.min(2.4, Number((settings.lineHeight + 0.1).toFixed(1))),
                    })
                  }
                  className="rounded-lg border border-current/20 p-1.5 hover:bg-black/5"
                  aria-label="加大行距"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            {/* Font family */}
            <div>
              <p className="mb-1.5 font-medium opacity-70">字體</p>
              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    { id: 'serif', label: '明體' },
                    { id: 'sans', label: '黑體' },
                  ] as { id: FontFamily; label: string }[]
                ).map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => onUpdateSettings({ fontFamily: f.id })}
                    className={`rounded-xl border py-1.5 font-medium ${
                      settings.fontFamily === f.id
                        ? 'border-amber-500 bg-amber-500/15'
                        : 'border-current/15 hover:bg-black/5'
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Flow mode */}
            <div>
              <p className="mb-1.5 font-medium opacity-70">閱讀模式</p>
              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    { id: 'paginated', label: '翻頁' },
                    { id: 'scrolled', label: '捲動' },
                  ] as { id: FlowMode; label: string }[]
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => onUpdateSettings({ flowMode: m.id })}
                    className={`rounded-xl border py-1.5 font-medium ${
                      settings.flowMode === m.id
                        ? 'border-amber-500 bg-amber-500/15'
                        : 'border-current/15 hover:bg-black/5'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Writing mode */}
            <div>
              <p className="mb-1.5 font-medium opacity-70">文字方向</p>
              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    { id: 'horizontal', label: '橫排' },
                    { id: 'vertical', label: '直排' },
                  ] as { id: WritingMode; label: string }[]
                ).map((w) => (
                  <button
                    key={w.id}
                    type="button"
                    onClick={() => onUpdateSettings({ writingMode: w.id })}
                    className={`rounded-xl border py-1.5 font-medium ${
                      settings.writingMode === w.id
                        ? 'border-amber-500 bg-amber-500/15'
                        : 'border-current/15 hover:bg-black/5'
                    }`}
                  >
                    {w.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Main reader viewport */}
      <main className="relative flex-1 overflow-hidden">
        <div
          ref={viewerRef}
          className="h-full w-full px-2 py-4 sm:px-8 sm:py-6"
        />

        {!ready && !loadError && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-sm opacity-70">
            <Loader2 className="h-6 w-6 animate-spin" />
            <span>開啟書籍中...</span>
          </div>
        )}

        {loadError && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center">
            <p role="alert" className="max-w-sm rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-700">
              {loadError}
            </p>
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl bg-stone-900 px-4 py-2 text-sm text-white"
            >
              返回書架
            </button>
          </div>
        )}

        {/* Side desktop arrows for paginated mode */}
        {settings.flowMode === 'paginated' && ready && (
          <>
            <button
              type="button"
              onClick={goPrev}
              className="absolute left-1 top-1/2 hidden -translate-y-1/2 rounded-full p-2.5 opacity-25 transition hover:bg-black/10 hover:opacity-100 md:block"
              aria-label="上一頁"
            >
              <ChevronLeft className="h-6 w-6" />
            </button>
            <button
              type="button"
              onClick={goNext}
              className="absolute right-1 top-1/2 hidden -translate-y-1/2 rounded-full p-2.5 opacity-25 transition hover:bg-black/10 hover:opacity-100 md:block"
              aria-label="下一頁"
            >
              <ChevronRight className="h-6 w-6" />
            </button>
          </>
        )}
      </main>

      {/* Bottom progress bar */}
      <footer
        className={`absolute inset-x-0 bottom-0 z-20 border-t px-4 py-3 backdrop-blur-md transition-transform duration-200 sm:px-6 ${themeStyle.uiBg} ${themeStyle.uiBorder} ${themeStyle.uiText} ${
          showChrome ? 'translate-y-0' : 'translate-y-full'
        }`}
      >
        <div className="mx-auto flex max-w-3xl items-center gap-3">
          <span className="w-12 text-right text-xs font-medium tabular-nums opacity-75">
            {(percentage * 100).toFixed(1)}%
          </span>
          <input
            type="range"
            min={0}
            max={1000}
            value={Math.round(percentage * 1000)}
            onChange={handleSliderChange}
            disabled={!locationsReady}
            aria-label="閱讀進度"
            className="h-1.5 flex-1 cursor-pointer accent-amber-600 disabled:cursor-not-allowed disabled:opacity-40"
          />
          <span className="hidden max-w-[160px] truncate text-xs opacity-60 sm:inline">
            {locationsReady ? chapterTitle || '閱讀中' : '計算頁數中...'}
          </span>
        </div>
      </footer>

      {/* TOC & Bookmarks Drawer */}
      {drawerTab && (
        <div className="fixed inset-0 z-40 flex justify-end bg-black/40 backdrop-blur-xs">
          <div
            className="flex-1"
            onClick={() => setDrawerTab(null)}
            aria-hidden="true"
          />
          <aside
            className={`flex h-full w-80 max-w-[85vw] flex-col border-l shadow-2xl ${themeStyle.uiBg} ${themeStyle.uiBorder} ${themeStyle.uiText}`}
          >
            <div className="flex items-center justify-between border-b border-current/10 px-4 py-3">
              <div className="flex gap-1 rounded-xl bg-black/5 p-1 text-xs font-medium">
                <button
                  type="button"
                  onClick={() => setDrawerTab('toc')}
                  className={`rounded-lg px-3 py-1.5 transition ${
                    drawerTab === 'toc' ? 'bg-amber-600 text-white shadow-xs' : 'opacity-70'
                  }`}
                >
                  目錄
                </button>
                <button
                  type="button"
                  onClick={() => setDrawerTab('bookmarks')}
                  className={`rounded-lg px-3 py-1.5 transition ${
                    drawerTab === 'bookmarks' ? 'bg-amber-600 text-white shadow-xs' : 'opacity-70'
                  }`}
                >
                  書籤 ({bookBookmarks.length})
                </button>
              </div>
              <button
                type="button"
                onClick={() => setDrawerTab(null)}
                className="rounded-lg p-1.5 hover:bg-black/5"
                aria-label="關閉側欄"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-3">
              {drawerTab === 'toc' ? (
                toc.length === 0 ? (
                  <p className="py-10 text-center text-xs opacity-50">此書沒有章節目錄</p>
                ) : (
                  <nav className="space-y-0.5">{renderTocItems(toc)}</nav>
                )
              ) : bookBookmarks.length === 0 ? (
                <p className="py-10 text-center text-xs opacity-50">
                  尚未加入書籤。點右上角書籤圖示即可記錄目前位置。
                </p>
              ) : (
                <ul className="space-y-2">
                  {bookBookmarks.map((bm) => (
                    <li
                      key={bm.id}
                      className="flex items-start justify-between gap-2 rounded-xl border border-current/10 p-3"
                    >
                      <button
                        type="button"
                        onClick={() => handleJumpHref(bm.cfi)}
                        className="min-w-0 flex-1 text-left"
                      >
                        <p className="line-clamp-2 text-sm font-medium">{bm.label}</p>
                        <p className="mt-1 text-[11px] opacity-60">
                          {(bm.percentage * 100).toFixed(1)}%・
                          {new Date(bm.createdAt).toLocaleDateString('zh-TW')}
                        </p>
                      </button>
                      <button
                        type="button"
                        onClick={() => onRemoveBookmark(bm.id)}
                        className="rounded-lg p-1 opacity-50 hover:bg-red-500/10 hover:text-red-500 hover:opacity-100"
                        aria-label="刪除書籤"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}
