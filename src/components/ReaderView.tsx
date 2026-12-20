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
  PageMargin,
  PageTurnEffect,
  ReaderSettings,
  ReaderTheme,
  ReadingProgress,
  SpreadMode,
  WritingMode,
} from '../types';
import { updateCachedBookMeta } from '../services/bookCache';
import { stripEpubExtension } from '../services/epubMeta';
import {
  animateNewPageInOverStage,
  animateSpreadTurnStage,
  InteractiveDragHandle,
  launchTurnOutSnapshot,
  mountInteractiveDragInOverStage,
  mountSpreadCurlTurnStage,
  mountSpreadTurnStage,
  mountStaticOldPageStage,
  startInteractiveDragTurn,
  startInteractiveSpreadCoverDrag,
  startInteractiveSpreadCurlDrag,
  startInteractiveSpreadFlipDrag,
} from '../services/pageFlipSnapshot';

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
  {
    bg: string;
    text: string;
    uiBg: string;
    uiBorder: string;
    uiText: string;
    label: string;
    isDark: boolean;
  }
> = {
  light: {
    bg: '#ffffff',
    text: '#1c1917',
    uiBg: 'bg-white/95',
    uiBorder: 'border-stone-200',
    uiText: 'text-stone-900',
    label: '紙白',
    isDark: false,
  },
  sepia: {
    bg: '#f4ecd8',
    text: '#3b2f23',
    uiBg: 'bg-[#efe5cd]/95',
    uiBorder: 'border-[#dfd2b5]',
    uiText: 'text-[#3b2f23]',
    label: '暖紙',
    isDark: false,
  },
  sage: {
    bg: '#e5efe5',
    text: '#223127',
    uiBg: 'bg-[#dce8dc]/95',
    uiBorder: 'border-[#c5d8c5]',
    uiText: 'text-[#223127]',
    label: '墨綠',
    isDark: false,
  },
  dark: {
    bg: '#16181c',
    text: '#d6d3d1',
    uiBg: 'bg-[#1f2228]/95',
    uiBorder: 'border-stone-700',
    uiText: 'text-stone-100',
    label: '夜間',
    isDark: true,
  },
  oled: {
    bg: '#000000',
    text: '#c9c9c9',
    uiBg: 'bg-[#0c0d10]/95',
    uiBorder: 'border-stone-800',
    uiText: 'text-stone-200',
    label: '純黑',
    isDark: true,
  },
};

const SCROLLED_MAX_WIDTH: Record<PageMargin, string> = {
  narrow: '860px',
  normal: '760px',
  wide: '640px',
};

const VIEWER_MARGIN_CLASSES: Record<PageMargin, string> = {
  narrow: 'px-2 sm:px-5',
  normal: 'px-3 sm:px-10',
  wide: 'px-6 sm:px-20 md:px-28',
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

function buildThemeRules(s: ReaderSettings) {
  const t = THEME_STYLES[s.theme] || THEME_STYLES.sepia;
  const fontStack =
    s.fontFamily === 'serif'
      ? '"Noto Serif TC", "Songti TC", "PMingLiU", Georgia, serif'
      : '"Noto Sans TC", "PingFang TC", "Microsoft JhengHei", system-ui, sans-serif';
  const isVertical = s.writingMode === 'vertical';
  const isScrolled = s.flowMode === 'scrolled';
  const marginSize: PageMargin = s.marginSize || 'normal';

  return {
    'html, body': {
      background: `${t.bg} !important`,
      color: `${t.text} !important`,
      'font-family': `${fontStack} !important`,
      'font-size': `${s.fontSize}px !important`,
      'line-height': `${s.lineHeight} !important`,
      'writing-mode': isVertical ? 'vertical-rl !important' : 'horizontal-tb !important',
      '-webkit-writing-mode': isVertical ? 'vertical-rl !important' : 'horizontal-tb !important',
      'text-align': isVertical ? 'start' : 'justify',
      'box-sizing': 'border-box !important',
      'user-select': 'none !important',
      '-webkit-user-select': 'none !important',
      '-webkit-touch-callout': 'none !important',
      '-webkit-tap-highlight-color': 'transparent !important',
      ...(!isScrolled ? { 'touch-action': 'none !important' } : {}),
      // Only constrain max-width for horizontal scrolling; vertical-rl scrolls horizontally.
      ...(isScrolled && !isVertical
        ? {
            'padding-top': '22px !important',
            'padding-bottom': '32px !important',
            'max-width': `${SCROLLED_MAX_WIDTH[marginSize]} !important`,
            margin: '0 auto !important',
          }
        : isScrolled && isVertical
          ? {
              'padding-top': '22px !important',
              'padding-bottom': '28px !important',
            }
          : {}),
    },
    'p, div, span, li': {
      color: `${t.text} !important`,
      'font-family': `${fontStack} !important`,
      'line-height': `${s.lineHeight} !important`,
      'user-select': 'none !important',
      '-webkit-user-select': 'none !important',
      '-webkit-touch-callout': 'none !important',
    },
    a: {
      color: t.isDark ? '#fbbf24 !important' : '#b45309 !important',
    },
    img: {
      'max-width': '100% !important',
      'max-height': '85vh !important',
      height: 'auto !important',
    },
  };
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
  const mainRef = useRef<HTMLElement | null>(null);
  const viewerRef = useRef<HTMLDivElement | null>(null);
  const overlayHostRef = useRef<HTMLDivElement | null>(null);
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
  const animTimerRef = useRef<number | null>(null);
  const isScrubbingRef = useRef(false);
  const scrubChangedRef = useRef(false);
  const scrubValueRef = useRef<number | null>(null);
  const scrubSeqRef = useRef(0);
  const pendingScrubSeqRef = useRef(0);
  const scrubDebounceRef = useRef<number | null>(null);
  const scrubSettleRef = useRef<number | null>(null);
  const scrubCleanupRef = useRef<(() => void) | null>(null);
  const touchStartRef = useRef<{
    x: number;
    y: number;
    time: number;
    lockedAxis: 'x' | 'y' | null;
    dragHandle: InteractiveDragHandle | null;
    dragGoBack: boolean;
    deferredNav: 'next' | 'prev' | null;
    backStage: HTMLDivElement | null;
    lastDx: number;
    ended: boolean;
    pendingCommit: boolean | null;
  } | null>(null);
  const endDragRef = useRef<
    ((screenX: number | null, screenY: number | null, isCancel: boolean) => void) | null
  >(null);
  const lastTurnAtRef = useRef(0);
  const lastSwipeTurnAtRef = useRef(0);
  const writingModeRef = useRef<WritingMode>(settings.writingMode);
  const flowModeRef = useRef<FlowMode>(settings.flowMode);
  const settingsRef = useRef<ReaderSettings>(settings);
  const isSpreadRef = useRef(false);

  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toc, setToc] = useState<NavItem[]>([]);
  const [currentCfi, setCurrentCfi] = useState<string>(initialProgress?.cfi || '');
  const [chapterTitle, setChapterTitle] = useState(initialProgress?.chapterTitle || '');
  const [percentage, setPercentage] = useState(initialProgress?.percentage || 0);
  const [scrubPercentage, setScrubPercentage] = useState<number | null>(null);
  const [scrubChapter, setScrubChapter] = useState<string | null>(null);
  const [locationsReady, setLocationsReady] = useState(Boolean(bookRecord.locationsJson));
  // Default hidden for immersive full-screen reading; tap center to toggle.
  const [showChrome, setShowChrome] = useState(false);
  const [showHint, setShowHint] = useState(true);
  const [drawerTab, setDrawerTab] = useState<'toc' | 'bookmarks' | null>(null);
  const [showTypography, setShowTypography] = useState(false);
  const [savingBookmark, setSavingBookmark] = useState(false);
  const [turnState, setTurnState] = useState<{ dir: 'next' | 'prev'; key: number } | null>(null);
  const turnKeyRef = useRef(0);
  const [isWideScreen, setIsWideScreen] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 800 : false
  );

  const displayTitle = bookRecord.title || stripEpubExtension(bookRecord.name);
  const themeStyle = THEME_STYLES[settings.theme] || THEME_STYLES.sepia;
  const bookBookmarks = bookmarks.filter((b) => b.bookId === bookRecord.id);
  const pageTurnEffect: PageTurnEffect = settings.pageTurnEffect || 'flip';
  const marginSize: PageMargin = settings.marginSize || 'normal';
  const showHeaderFooter = settings.showHeaderFooter ?? true;
  const isSpread =
    settings.flowMode === 'paginated' && (settings.spreadMode || 'auto') === 'auto' && isWideScreen;

  writingModeRef.current = settings.writingMode;
  flowModeRef.current = settings.flowMode;
  settingsRef.current = settings;
  isSpreadRef.current = isSpread;

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 800px)');
    const onChange = (e: MediaQueryListEvent) => setIsWideScreen(e.matches);
    setIsWideScreen(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // Auto-hide the brief onboarding hint shortly after the book becomes ready.
  useEffect(() => {
    if (!ready || !showHint) return;
    const tid = window.setTimeout(() => setShowHint(false), 2800);
    return () => window.clearTimeout(tid);
  }, [ready, showHint]);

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
        saveTimerRef.current = null;
      }
      // Write immediately to local IndexedDB (0ms delay); cloud upload is debounced in App.tsx.
      flushProgress();
    },
    [flushProgress]
  );

  // Flush latest progress immediately if the user locks the phone, switches apps, or closes the tab.
  useEffect(() => {
    const handlePageExit = () => {
      flushProgress();
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        flushProgress();
      }
    };
    window.addEventListener('pagehide', handlePageExit);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('pagehide', handlePageExit);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [flushProgress]);

  const safeApplyTheme = useCallback((rendition: Rendition | null, s: ReaderSettings) => {
    if (!rendition) return;
    try {
      // Guard against epub.js throwing replaceCss when a view/contents isn't mounted yet.
      const views = (rendition as unknown as { manager?: { views?: { _views?: Array<{ contents?: unknown }> } } })
        .manager?.views?._views;
      if (Array.isArray(views) && views.some((v) => !v?.contents)) return;
      rendition.themes.default(buildThemeRules(s));
    } catch {
      // Will be re-applied when the next view finishes rendering.
    }
  }, []);

  const triggerSlideAnim = useCallback((dir: 'next' | 'prev') => {
    if (animTimerRef.current !== null) {
      window.clearTimeout(animTimerRef.current);
    }
    turnKeyRef.current += 1;
    const key = turnKeyRef.current;
    setTurnState({ dir, key });
    animTimerRef.current = window.setTimeout(() => {
      setTurnState((prev) => (prev && prev.key === key ? null : prev));
    }, 220);
  }, []);

  const performTurn = useCallback(
    async (visualDir: 'next' | 'prev') => {
      const r = renditionRef.current;
      if (!r) return;

      const isPaginated = flowModeRef.current === 'paginated';
      const currentSettings = settingsRef.current;
      const effect = currentSettings.pageTurnEffect || 'flip';
      const cooldownMs = !isPaginated || effect === 'none' ? 60 : effect === 'slide' ? 160 : 280;

      const now = Date.now();
      if (now - lastTurnAtRef.current < cooldownMs) return;
      lastTurnAtRef.current = now;

      setShowChrome(false);
      setShowTypography(false);
      setShowHint(false);

      turnKeyRef.current += 1;
      const token = turnKeyRef.current;

      const writingMode = writingModeRef.current;
      const spreadNow = isSpreadRef.current;
      const goBack =
        visualDir === 'prev' ? writingMode !== 'vertical' : writingMode === 'vertical';

      if (!isPaginated || effect === 'none') {
        if (goBack) r.prev();
        else r.next();
        return;
      }

      if (effect === 'slide') {
        triggerSlideAnim(visualDir);
        if (goBack) r.prev();
        else r.next();
        return;
      }

      const t = THEME_STYLES[currentSettings.theme] || THEME_STYLES.sepia;
      const ctx = {
        mainEl: mainRef.current,
        viewerEl: viewerRef.current,
        overlayHost: overlayHostRef.current,
        theme: currentSettings.theme,
        bgColor: t.bg,
      };

      // Single-page backward turn: freeze old page, load previous page underneath,
      // then flip/slide the previous page back down from the fixed book spine.
      if (goBack && !spreadNow) {
        const beforeCfi = currentCfiRef.current;
        const containerEl = viewerRef.current?.querySelector('.epub-container') as HTMLElement | null;
        const beforeScrollLeft = containerEl?.scrollLeft ?? 0;
        const stage = mountStaticOldPageStage(ctx);
        if (!stage) {
          triggerSlideAnim(visualDir);
          r.prev();
          return;
        }

        const safetyTimer = window.setTimeout(() => {
          if (stage.isConnected) stage.remove();
        }, 1200);

        try {
          await r.prev();
        } catch {
          window.clearTimeout(safetyTimer);
          stage.remove();
          return;
        }

        await new Promise<void>((resolve) =>
          window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()))
        );
        window.clearTimeout(safetyTimer);

        const afterScrollLeft =
          (viewerRef.current?.querySelector('.epub-container') as HTMLElement | null)?.scrollLeft ?? 0;
        const didMove =
          currentCfiRef.current !== beforeCfi || afterScrollLeft !== beforeScrollLeft;

        if (
          turnKeyRef.current !== token ||
          renditionRef.current !== r ||
          !stage.isConnected ||
          !didMove
        ) {
          stage.remove();
          return;
        }

        animateNewPageInOverStage(stage, { ...ctx, effect, writingMode });
        return;
      }

      // Double-page spread 3D flip or open-book curl: freeze both old halves, navigate epub.js underneath,
      // then print the new opposite half onto the turning leaf's back face so all 4 faces show real text.
      if (spreadNow && (effect === 'flip' || effect === 'curl')) {
        const beforeCfi = currentCfiRef.current;
        const containerEl = viewerRef.current?.querySelector('.epub-container') as HTMLElement | null;
        const beforeScrollLeft = containerEl?.scrollLeft ?? 0;

        const flipHandle = effect === 'flip' ? mountSpreadTurnStage(ctx, visualDir) : null;
        const curlHandle = effect === 'curl' ? mountSpreadCurlTurnStage(ctx, visualDir) : null;
        const activeStage = flipHandle?.stage || curlHandle?.stage || null;

        if (!activeStage) {
          triggerSlideAnim(visualDir);
          if (goBack) r.prev();
          else r.next();
          return;
        }

        const cleanupStage = () => {
          if (curlHandle) curlHandle.destroy();
          else activeStage.remove();
        };

        const safetyTimer = window.setTimeout(() => {
          if (activeStage.isConnected) cleanupStage();
        }, 1400);

        try {
          await (goBack ? r.prev() : r.next());
        } catch {
          window.clearTimeout(safetyTimer);
          cleanupStage();
          return;
        }

        await new Promise<void>((resolve) =>
          window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()))
        );
        window.clearTimeout(safetyTimer);

        const afterScrollLeft =
          (viewerRef.current?.querySelector('.epub-container') as HTMLElement | null)?.scrollLeft ?? 0;
        const didMove =
          currentCfiRef.current !== beforeCfi || afterScrollLeft !== beforeScrollLeft;

        if (
          turnKeyRef.current !== token ||
          renditionRef.current !== r ||
          !activeStage.isConnected ||
          !didMove
        ) {
          cleanupStage();
          return;
        }

        if (flipHandle) {
          animateSpreadTurnStage(flipHandle, ctx);
        } else if (curlHandle) {
          curlHandle.animate(ctx);
        }
        return;
      }

      // Single-page forward turn or cover-mode turn: lift/slide old page away immediately.
      const mounted = launchTurnOutSnapshot({
        ...ctx,
        effect,
        isSpread: spreadNow,
        visualDir,
        writingMode,
      });
      if (!mounted) triggerSlideAnim(visualDir);

      if (goBack) r.prev();
      else r.next();
    },
    [triggerSlideAnim]
  );

  const goPrev = useCallback(() => performTurn('prev'), [performTurn]);
  const goNext = useCallback(() => performTurn('next'), [performTurn]);

  const goPrevChapter = useCallback(() => {
    const r = renditionRef.current;
    if (!r) return;
    setShowTypography(false);
    r.prev();
  }, []);

  const goNextChapter = useCallback(() => {
    const r = renditionRef.current;
    if (!r) return;
    setShowTypography(false);
    r.next();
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

    // Strip embedded <script> tags from EPUB chapters before they enter the sandboxed
    // srcdoc iframe so we stay secure (allowScriptedContent: false) without console noise.
    const spineHooks = (
      book.spine as unknown as {
        hooks?: {
          content?: { register: (fn: (doc: Document) => void) => void };
          serialize?: { register: (fn: (output: string) => string) => void };
        };
      }
    )?.hooks;
    spineHooks?.content?.register((doc: Document) => {
      try {
        doc.querySelectorAll('script').forEach((el) => el.remove());
      } catch {
        // Ignore
      }
    });
    spineHooks?.serialize?.register((output: string) =>
      output
        .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
        .replace(/<script\b[^>]*\/>/gi, '')
    );

    const isScrolled = settings.flowMode === 'scrolled';
    // Use 'default' manager for both modes to avoid epub.js 0.3.93's continuous-manager
    // passive touchmove preventDefault warnings while keeping native scrolling in scrolled mode.
    const rendition = book.renderTo(container, {
      width: '100%',
      height: '100%',
      flow: isScrolled ? 'scrolled-doc' : 'paginated',
      manager: 'default',
      spread: isScrolled ? 'none' : settings.spreadMode || 'auto',
      minSpreadWidth: 800,
      allowScriptedContent: false,
    });
    renditionRef.current = rendition;

    // Register initial theme via hook so each rendered chapter gets styled safely once mounted.
    rendition.themes.default(buildThemeRules(settingsRef.current));

    // Inject the exact same Google Fonts stylesheet used in index.html into each chapter
    // iframe so both the live reader and Shadow DOM flip snapshot render identical font metrics.
    const GOOGLE_FONTS_HREF =
      'https://fonts.googleapis.com/css2?family=Noto+Sans+TC:wght@400;500;600;700&family=Noto+Serif+TC:wght@400;500;600;700&display=swap';
    rendition.hooks.content.register((contents: { document?: Document }) => {
      const iframeDoc = contents?.document;
      if (!iframeDoc?.head) return;
      if (!iframeDoc.documentElement.lang) {
        iframeDoc.documentElement.lang = 'zh-Hant';
      }
      // epub.js does not include `touchcancel` in its DOM_EVENTS whitelist, so attach it
      // directly on each chapter document to ensure interrupted drags never freeze on screen.
      if (!iframeDoc.documentElement.hasAttribute('data-inkpage-touchcancel')) {
        iframeDoc.documentElement.setAttribute('data-inkpage-touchcancel', 'true');
        iframeDoc.addEventListener(
          'touchcancel',
          (ev: TouchEvent) => {
            const t = ev.changedTouches?.[0];
            endDragRef.current?.(t ? t.screenX : null, t ? t.screenY : null, true);
          },
          { passive: true }
        );
      }
      if (!iframeDoc.head.querySelector('link[data-inkpage-fonts="true"]')) {
        const link = iframeDoc.createElement('link');
        link.rel = 'stylesheet';
        link.href = GOOGLE_FONTS_HREF;
        link.setAttribute('data-inkpage-fonts', 'true');
        iframeDoc.head.appendChild(link);
      }
      // Wait briefly for cached fonts to resolve before epub.js finalizes column layout (bounded for offline).
      if (iframeDoc.fonts?.ready) {
        return Promise.race([
          iframeDoc.fonts.ready.then(() => undefined),
          new Promise<void>((resolve) => window.setTimeout(resolve, 120)),
        ]);
      }
    });

    rendition.on('rendered', () => {
      if (cancelled) return;
      safeApplyTheme(rendition, settingsRef.current);
      // If a chapter iframe swap occurred while a touch drag was still active, the old iframe
      // that owned the touch sequence is gone and will never emit touchend; finish/clear it now
      // so the page-turn overlay can never freeze on screen.
      const activeDrag = touchStartRef.current;
      if (activeDrag && !activeDrag.ended && !activeDrag.deferredNav) {
        activeDrag.ended = true;
        touchStartRef.current = null;
        if (activeDrag.dragHandle) {
          activeDrag.dragHandle.finish(true);
        } else if (activeDrag.backStage) {
          activeDrag.backStage.remove();
          activeDrag.backStage = null;
        }
      }
    });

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
        try {
          await rendition.display(startTarget);
        } catch {
          if (startTarget) {
            await rendition.display();
          }
        }
        // Patch epub.js default manager.next() so subpixel rounding or column-gap/delta
        // never makes `scrollLeft + offsetWidth + delta > scrollWidth` skip the last page
        // of a chapter and jump straight into the next chapter.
        const mgrAny = (
          rendition as unknown as {
            manager?: {
              __inkpageNextPatched?: boolean;
              isPaginated?: boolean;
              views?: { length?: number };
              container?: HTMLElement;
              layout?: { delta?: number; height?: number };
              settings?: { axis?: string; direction?: string; rtlScrollType?: string };
              next?: () => unknown;
              scrollBy?: (x: number, y: number, silent?: boolean) => void;
            };
          }
        ).manager;
        if (mgrAny && typeof mgrAny.next === 'function' && !mgrAny.__inkpageNextPatched) {
          mgrAny.__inkpageNextPatched = true;
          const origNext = mgrAny.next.bind(mgrAny);
          mgrAny.next = function () {
            const c = this.container;
            if (!this.isPaginated || !this.views?.length || !c || typeof this.scrollBy !== 'function') {
              return origNext();
            }
            const axis = this.settings?.axis || 'horizontal';
            const dir = this.settings?.direction;
            const delta = this.layout?.delta ?? c.offsetWidth;
            if (axis === 'horizontal' && (!dir || dir === 'ltr')) {
              const remaining = c.scrollWidth - c.offsetWidth - c.scrollLeft;
              if (remaining > 2) {
                this.scrollBy(Math.min(delta, remaining), 0, true);
                return;
              }
            } else if (axis === 'horizontal' && dir === 'rtl') {
              if (this.settings?.rtlScrollType === 'default') {
                if (c.scrollLeft > 2) {
                  this.scrollBy(Math.min(delta, c.scrollLeft), 0, true);
                  return;
                }
                if (c.scrollLeft > 0) c.scrollLeft = 0;
              } else {
                const remaining = c.scrollWidth - c.offsetWidth - Math.abs(c.scrollLeft);
                if (remaining > 2) {
                  this.scrollBy(Math.min(delta, remaining), 0, true);
                  return;
                }
              }
            } else if (axis === 'vertical') {
              const remaining = c.scrollHeight - c.offsetHeight - c.scrollTop;
              if (remaining > 2) {
                this.scrollBy(0, Math.min(this.layout?.height ?? c.offsetHeight, remaining), true);
                return;
              }
            }
            return origNext();
          };
        }
        if (!cancelled) {
          setReady(true);
        }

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

    rendition.on(
      'relocated',
      (location: { start?: { cfi?: string; href?: string; percentage?: number } }) => {
        const cfi = location?.start?.cfi || '';
        if (!cfi) return;
        currentCfiRef.current = cfi;
        setCurrentCfi(cfi);

        let pct = 0;
        if (book.locations.length() > 0) {
          const computed = book.locations.percentageFromCfi(cfi);
          pct = Number.isFinite(computed) ? computed : 0;
        } else if (typeof location?.start?.percentage === 'number' && location.start.percentage > 0) {
          pct = location.start.percentage;
        } else if (initialProgress?.cfi === cfi && initialProgress.percentage > 0) {
          pct = initialProgress.percentage;
        }
        const ch = findChapterTitle(tocRef.current, location?.start?.href);
        setPercentage(pct);
        setChapterTitle(ch);
        if (!isScrubbingRef.current) {
          scheduleProgressSave(cfi, pct, ch);
        }
      }
    );

    rendition.on('click', (e: MouseEvent) => {
      // Ignore synthetic click emitted immediately after a touch swipe turn.
      if (Date.now() - lastSwipeTurnAtRef.current < 450) return;

      // Allow clicking links inside the EPUB (e.g., internal TOC) without hijacking.
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('a[href]')) return;

      const iframeWin = e.view as Window | null;
      const selection = iframeWin?.getSelection?.() || window.getSelection();
      if (selection && selection.toString().length > 0) return;

      setShowHint(false);

      if (flowModeRef.current === 'scrolled') {
        setShowChrome((prev) => !prev);
        setShowTypography(false);
        return;
      }

      // Compute viewport-relative X accurately even when the epub.js iframe is wider or scrolled.
      const iframe = iframeWin?.frameElement as HTMLElement | null;
      const rect = iframe?.getBoundingClientRect();
      const globalX = rect ? rect.left + e.clientX : e.clientX;
      const width = window.innerWidth || 1;
      const ratio = globalX / width;

      if (ratio < 0.28) {
        goPrev();
      } else if (ratio > 0.72) {
        goNext();
      } else {
        setShowChrome((prev) => !prev);
        setShowTypography(false);
      }
    });

    const isCrossingChapter = (goBack: boolean): boolean => {
      try {
        // Mirror epub.js default manager's exact next()/prev() boundary checks first,
        // because displayed.page / displayed.total can disagree by 1 page due to subpixel rounding.
        const mgr = (
          rendition as unknown as {
            manager?: {
              isPaginated?: boolean;
              container?: HTMLElement;
              layout?: { delta?: number };
              settings?: { axis?: string; direction?: string; rtlScrollType?: string };
            };
          }
        ).manager;
        const containerEl = mgr?.container;
        if (mgr?.isPaginated && containerEl) {
          const axis = mgr.settings?.axis || 'horizontal';
          const dir = mgr.settings?.direction;
          if (axis === 'horizontal' && (!dir || dir === 'ltr')) {
            if (goBack) {
              return containerEl.scrollLeft <= 2;
            }
            return containerEl.scrollLeft + containerEl.offsetWidth >= containerEl.scrollWidth - 2;
          } else if (axis === 'horizontal' && dir === 'rtl') {
            if (mgr.settings?.rtlScrollType === 'default') {
              if (goBack) {
                return containerEl.scrollLeft + containerEl.offsetWidth >= containerEl.scrollWidth - 2;
              }
              return containerEl.scrollLeft <= 2;
            }
            if (goBack) {
              return containerEl.scrollLeft >= -2;
            }
            return (
              Math.abs(containerEl.scrollLeft) + containerEl.offsetWidth >=
              containerEl.scrollWidth - 2
            );
          } else if (axis === 'vertical') {
            if (goBack) {
              return containerEl.scrollTop <= 2;
            }
            return containerEl.scrollTop + containerEl.offsetHeight >= containerEl.scrollHeight - 2;
          }
        }

        const loc = rendition.currentLocation() as unknown as {
          start?: { displayed?: { page?: number; total?: number } };
          end?: { displayed?: { page?: number; total?: number } };
        };
        if (goBack) {
          const startPage = loc?.start?.displayed?.page;
          if (typeof startPage !== 'number') return true;
          return startPage <= 1;
        }
        const endPage = loc?.end?.displayed?.page;
        const endTotal = loc?.end?.displayed?.total;
        if (typeof endPage !== 'number' || typeof endTotal !== 'number' || endTotal <= 0) {
          return true;
        }
        return endPage >= endTotal;
      } catch {
        return true;
      }
    };

    const beginDrag = (screenX: number, screenY: number) => {
      touchStartRef.current?.dragHandle?.destroy();
      touchStartRef.current?.backStage?.remove();
      touchStartRef.current = {
        x: screenX,
        y: screenY,
        time: Date.now(),
        lockedAxis: null,
        dragHandle: null,
        dragGoBack: false,
        deferredNav: null,
        backStage: null,
        lastDx: 0,
        ended: false,
        pendingCommit: null,
      };
    };

    const moveDrag = (screenX: number, screenY: number, onLockedX?: () => void) => {
      const start = touchStartRef.current;
      if (flowModeRef.current === 'scrolled' || !start) return;

      const dx = screenX - start.x;
      const dy = screenY - start.y;
      start.lastDx = dx;

      if (!start.lockedAxis) {
        if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
        start.lockedAxis = Math.abs(dx) > Math.abs(dy) * 1.2 ? 'x' : 'y';
      }
      if (start.lockedAxis !== 'x') return;
      onLockedX?.();

      const currentSettings = settingsRef.current;
      const effect = currentSettings.pageTurnEffect || 'flip';
      if (effect !== 'cover' && effect !== 'flip' && effect !== 'curl') return;

      if (!start.dragHandle && !start.backStage && Math.abs(dx) >= 12) {
        const visualDir: 'next' | 'prev' = dx < 0 ? 'next' : 'prev';
        const writingMode = writingModeRef.current;
        const spreadNow = isSpreadRef.current;
        const goBack =
          visualDir === 'prev' ? writingMode !== 'vertical' : writingMode === 'vertical';
        const crossingChapter = isCrossingChapter(goBack);
        const t = THEME_STYLES[currentSettings.theme] || THEME_STYLES.sepia;
        const dragCtx = {
          mainEl: mainRef.current,
          viewerEl: viewerRef.current,
          overlayHost: overlayHostRef.current,
          theme: currentSettings.theme,
          bgColor: t.bg,
        };

        // Double-page spread (open book): keep the opposite half stationary and turn only the single leaf
        if (spreadNow && (effect === 'flip' || effect === 'curl' || effect === 'cover')) {
          const beforeCfi = currentCfiRef.current;
          const containerEl = viewerRef.current?.querySelector('.epub-container') as HTMLElement | null;
          const beforeScrollLeft = containerEl?.scrollLeft ?? 0;
          const spreadDrag =
            effect === 'flip'
              ? startInteractiveSpreadFlipDrag(dragCtx, visualDir)
              : effect === 'curl'
                ? startInteractiveSpreadCurlDrag(dragCtx, visualDir)
                : startInteractiveSpreadCoverDrag(dragCtx, visualDir);
          if (spreadDrag) {
            setShowChrome(false);
            setShowTypography(false);
            setShowHint(false);
            start.dragHandle = spreadDrag;
            start.dragGoBack = goBack;

            // At a chapter boundary, defer epub.js navigation until pointer release so the
            // active iframe isn't destroyed mid-touch (which would orphan touchend on mobile).
            if (crossingChapter) {
              start.deferredNav = goBack ? 'prev' : 'next';
            } else {
              Promise.resolve(goBack ? rendition.prev() : rendition.next())
                .then(
                  () =>
                    new Promise<void>((resolve) =>
                      window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()))
                    )
                )
                .then(() => {
                  if (!spreadDrag.stage.isConnected || renditionRef.current !== rendition) return;
                  const afterScrollLeft =
                    (viewerRef.current?.querySelector('.epub-container') as HTMLElement | null)
                      ?.scrollLeft ?? 0;
                  const didMove =
                    currentCfiRef.current !== beforeCfi || afterScrollLeft !== beforeScrollLeft;
                  if (!didMove) {
                    spreadDrag.destroy();
                    if (start.dragHandle === spreadDrag) start.dragHandle = null;
                    return;
                  }
                  spreadDrag.attachBackFace(dragCtx);
                })
                .catch(() => {
                  spreadDrag.destroy();
                });
            }
          }
        } else if (!goBack || crossingChapter) {
          // Single-page forward drag, or chapter-boundary drag (defer nav until release so
          // mobile touch events keep firing smoothly without destroying the chapter iframe).
          const handle = startInteractiveDragTurn(dragCtx, dx < 0, effect);
          if (handle) {
            setShowChrome(false);
            setShowTypography(false);
            setShowHint(false);
            start.dragHandle = handle;
            start.dragGoBack = goBack;
            if (crossingChapter) {
              start.deferredNav = goBack ? 'prev' : 'next';
            } else {
              rendition.next();
            }
          }
        } else {
          // Backward bidirectional drag within the same chapter: freeze old page, navigate prev
          // underneath, then mount the previous page rotating/sliding/uncurling live with the pointer.
          const beforeCfi = currentCfiRef.current;
          const containerEl = viewerRef.current?.querySelector('.epub-container') as HTMLElement | null;
          const beforeScrollLeft = containerEl?.scrollLeft ?? 0;
          const stage = mountStaticOldPageStage(dragCtx);
          if (stage) {
            setShowChrome(false);
            setShowTypography(false);
            setShowHint(false);
            start.backStage = stage;
            start.dragGoBack = true;

            const safetyTimer = window.setTimeout(() => {
              if (stage.isConnected && !start.dragHandle) {
                stage.remove();
              }
            }, 1400);

            Promise.resolve(rendition.prev())
              .then(
                () =>
                  new Promise<void>((resolve) =>
                    window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()))
                  )
              )
              .then(() => {
                window.clearTimeout(safetyTimer);
                if (!stage.isConnected || renditionRef.current !== rendition) {
                  stage.remove();
                  return;
                }
                const afterScrollLeft =
                  (viewerRef.current?.querySelector('.epub-container') as HTMLElement | null)
                    ?.scrollLeft ?? 0;
                const didMove =
                  currentCfiRef.current !== beforeCfi || afterScrollLeft !== beforeScrollLeft;
                if (!didMove) {
                  stage.remove();
                  start.backStage = null;
                  return;
                }

                const handle = mountInteractiveDragInOverStage(stage, dragCtx, {
                  effect,
                  spineLeft: writingMode !== 'vertical',
                  initialDx: start.lastDx,
                });
                if (!handle) return;

                start.dragHandle = handle;
                if (start.ended) {
                  const commit = Boolean(start.pendingCommit);
                  if (!commit) {
                    rendition.next();
                  }
                  handle.finish(commit);
                }
              })
              .catch(() => {
                window.clearTimeout(safetyTimer);
                stage.remove();
              });
          }
        }
      }

      if (start.dragHandle) {
        start.dragHandle.update(dx);
      }
    };

    const endDrag = (screenX: number | null, screenY: number | null, isCancel: boolean) => {
      const start = touchStartRef.current;
      touchStartRef.current = null;
      if (flowModeRef.current === 'scrolled' || !start) {
        start?.dragHandle?.destroy();
        start?.backStage?.remove();
        return;
      }

      start.ended = true;
      const dx = screenX !== null ? screenX - start.x : start.lastDx;
      const dy = screenY !== null ? screenY - start.y : 0;
      const elapsed = Math.max(1, Date.now() - start.time);
      const velocity = Math.abs(dx) / elapsed;

      if (start.dragHandle) {
        const commit = !isCancel && (Math.abs(dx) > start.dragHandle.width * 0.2 || velocity > 0.35);
        lastSwipeTurnAtRef.current = Date.now();
        lastTurnAtRef.current = Date.now();
        if (start.deferredNav) {
          if (commit) {
            if (start.deferredNav === 'prev') rendition.prev();
            else rendition.next();
          }
        } else if (!commit) {
          if (start.dragGoBack) rendition.next();
          else rendition.prev();
        }
        start.dragHandle.finish(commit);
        return;
      }

      if (start.backStage) {
        const width = mainRef.current?.getBoundingClientRect().width || window.innerWidth || 360;
        const commit = !isCancel && (Math.abs(dx) > width * 0.2 || velocity > 0.35);
        start.pendingCommit = commit;
        lastSwipeTurnAtRef.current = Date.now();
        lastTurnAtRef.current = Date.now();
        return;
      }

      if (!isCancel && Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.15) {
        lastSwipeTurnAtRef.current = Date.now();
        if (dx > 0) goPrev();
        else goNext();
      }
    };
    endDragRef.current = endDrag;

    // Touch drag (mobile / tablet)
    rendition.on('touchstart', (e: TouchEvent) => {
      if (e.changedTouches?.length) {
        beginDrag(e.changedTouches[0].screenX, e.changedTouches[0].screenY);
      }
    });
    rendition.on('touchmove', (e: TouchEvent) => {
      if (e.changedTouches?.length) {
        moveDrag(e.changedTouches[0].screenX, e.changedTouches[0].screenY);
      }
    });
    rendition.on('touchend', (e: TouchEvent) => {
      const t = e.changedTouches?.[0];
      endDrag(t ? t.screenX : null, t ? t.screenY : null, false);
    });

    // Cancel any active drag if the app loses focus or is interrupted by OS gestures
    const handleInterruptedDrag = () => {
      if (touchStartRef.current) {
        endDrag(null, null, true);
      }
    };
    window.addEventListener('blur', handleInterruptedDrag);
    window.addEventListener('touchcancel', handleInterruptedDrag);
    document.addEventListener('visibilitychange', handleInterruptedDrag);

    // Mouse drag (desktop — same direction semantics as touch)
    let mouseDragging = false;
    rendition.on('mousedown', (e: MouseEvent) => {
      if (e.button !== 0 || flowModeRef.current === 'scrolled') return;
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('a[href]')) return;
      mouseDragging = true;
      beginDrag(e.screenX, e.screenY);
    });
    const handleMouseMove = (e: MouseEvent) => {
      if (!mouseDragging) return;
      if (e.buttons === 0) {
        mouseDragging = false;
        endDrag(e.screenX, e.screenY, false);
        return;
      }
      moveDrag(e.screenX, e.screenY, () => {
        if (e.cancelable) e.preventDefault();
      });
    };
    const handleMouseUp = (e: MouseEvent) => {
      if (!mouseDragging) return;
      mouseDragging = false;
      endDrag(e.screenX, e.screenY, false);
    };
    rendition.on('mousemove', handleMouseMove);
    rendition.on('mouseup', handleMouseUp);
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);

    const handleKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        return;
      }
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
        setShowChrome(false);
      }
    };

    rendition.on('keydown', handleKey);
    window.addEventListener('keydown', handleKey);

    return () => {
      cancelled = true;
      mouseDragging = false;
      endDragRef.current = null;
      window.removeEventListener('blur', handleInterruptedDrag);
      window.removeEventListener('touchcancel', handleInterruptedDrag);
      document.removeEventListener('visibilitychange', handleInterruptedDrag);
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
      window.removeEventListener('keydown', handleKey);
      touchStartRef.current?.dragHandle?.destroy();
      touchStartRef.current?.backStage?.remove();
      touchStartRef.current = null;
      if (animTimerRef.current !== null) {
        window.clearTimeout(animTimerRef.current);
      }
      if (scrubDebounceRef.current !== null) {
        window.clearTimeout(scrubDebounceRef.current);
      }
      if (scrubSettleRef.current !== null) {
        window.clearTimeout(scrubSettleRef.current);
      }
      scrubCleanupRef.current?.();
      scrubCleanupRef.current = null;
      if (overlayHostRef.current) {
        overlayHostRef.current.innerHTML = '';
      }
      flushProgress();
      try {
        rendition.destroy();
      } catch {
        // Ignore cleanup errors.
      }
      try {
        book.destroy();
      } catch {
        // Ignore cleanup errors.
      }
      renditionRef.current = null;
      bookRef.current = null;
    };
    // Re-init only when book ID or structural layout mode changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookRecord.id, settings.flowMode, settings.writingMode, settings.spreadMode]);

  // Apply theme / font / spacing updates live only after rendition is mounted and ready.
  useEffect(() => {
    if (!ready || !renditionRef.current) return;
    safeApplyTheme(renditionRef.current, settingsRef.current);
  }, [
    ready,
    safeApplyTheme,
    settings.theme,
    settings.fontSize,
    settings.lineHeight,
    settings.fontFamily,
    settings.marginSize,
  ]);

  // Reflow epub.js smoothly when horizontal padding (marginSize) changes in paginated mode.
  useEffect(() => {
    if (!ready || !renditionRef.current || settings.flowMode !== 'paginated') return;
    const raf = window.requestAnimationFrame(() => {
      try {
        (renditionRef.current as unknown as { resize?: () => void })?.resize?.();
      } catch {
        // Ignore resize error during transition.
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [ready, settings.marginSize, settings.flowMode]);

  const commitSliderJump = useCallback((rawVal: number) => {
    const val = Math.min(1, Math.max(0, rawVal));
    if (scrubDebounceRef.current !== null) {
      window.clearTimeout(scrubDebounceRef.current);
      scrubDebounceRef.current = null;
    }
    if (scrubSettleRef.current !== null) {
      window.clearTimeout(scrubSettleRef.current);
      scrubSettleRef.current = null;
    }

    const book = bookRef.current;
    const rendition = renditionRef.current;
    const cfi: unknown =
      book && rendition && book.locations.length() > 0
        ? book.locations.cfiFromPercentage(val)
        : null;

    if (!rendition || typeof cfi !== 'string' || !cfi) {
      pendingScrubSeqRef.current = 0;
      setScrubPercentage(null);
      setScrubChapter(null);
      return;
    }

    const seq = ++scrubSeqRef.current;
    pendingScrubSeqRef.current = seq;
    setScrubPercentage(val);

    Promise.resolve(rendition.display(cfi))
      .catch(() => {})
      .finally(() => {
        if (pendingScrubSeqRef.current !== seq) return;
        // Let epub.js's queued reportedLocation emit `relocated` before releasing the thumb lock.
        scrubSettleRef.current = window.setTimeout(() => {
          if (pendingScrubSeqRef.current !== seq || isScrubbingRef.current) return;
          pendingScrubSeqRef.current = 0;
          setScrubPercentage(null);
          setScrubChapter(null);
        }, 120);
      });
  }, []);

  const handleSliderPointerDown = () => {
    if (!locationsReady) return;
    isScrubbingRef.current = true;
    scrubChangedRef.current = false;
    if (scrubDebounceRef.current !== null) {
      window.clearTimeout(scrubDebounceRef.current);
      scrubDebounceRef.current = null;
    }
    if (scrubSettleRef.current !== null) {
      window.clearTimeout(scrubSettleRef.current);
      scrubSettleRef.current = null;
    }
    scrubCleanupRef.current?.();

    const finishScrub = () => {
      scrubCleanupRef.current?.();
      scrubCleanupRef.current = null;
      if (!isScrubbingRef.current) return;
      isScrubbingRef.current = false;

      if (scrubChangedRef.current && scrubValueRef.current !== null) {
        commitSliderJump(scrubValueRef.current);
      } else {
        setScrubPercentage(null);
        setScrubChapter(null);
      }
    };

    window.addEventListener('pointerup', finishScrub, { once: true });
    window.addEventListener('pointercancel', finishScrub, { once: true });
    scrubCleanupRef.current = () => {
      window.removeEventListener('pointerup', finishScrub);
      window.removeEventListener('pointercancel', finishScrub);
    };
  };

  const handleSliderChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = Math.min(1, Math.max(0, Number(e.target.value) / 1000));
    scrubValueRef.current = val;
    scrubChangedRef.current = true;
    setScrubPercentage(val);

    const book = bookRef.current;
    if (book && book.locations.length() > 0) {
      try {
        const cfi: unknown = book.locations.cfiFromPercentage(val);
        if (typeof cfi === 'string' && cfi) {
          const item = book.spine.get(cfi);
          setScrubChapter(findChapterTitle(tocRef.current, item?.href));
        }
      } catch {
        // Keep previous preview title if spine lookup fails for an edge CFI.
      }
    }

    // For keyboard or non-pointer changes, debounce the jump instead of waiting for pointerup.
    if (!isScrubbingRef.current) {
      if (scrubDebounceRef.current !== null) {
        window.clearTimeout(scrubDebounceRef.current);
      }
      scrubDebounceRef.current = window.setTimeout(() => {
        commitSliderJump(val);
      }, 150);
    }
  };

  const handleJumpHref = (href: string) => {
    renditionRef.current?.display(href);
    setDrawerTab(null);
    setShowChrome(false);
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
    currentCfi && bookBookmarks.some((b) => b.cfi === currentCfi)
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
                ? 'bg-amber-500/15 font-semibold text-amber-600'
                : themeStyle.isDark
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

  const animClass = turnState
    ? turnState.dir === 'next'
      ? 'animate-page-next'
      : 'animate-page-prev'
    : '';

  return (
    <div
      className="fixed inset-0 z-40 flex flex-col select-none transition-colors duration-200"
      style={{ backgroundColor: themeStyle.bg, color: themeStyle.text }}
    >
      {/* Top toolbar (hidden by default; tap center to show) */}
      <header
        className={`absolute inset-x-0 top-0 z-20 flex h-14 items-center justify-between border-b px-3 backdrop-blur-md transition-transform duration-200 sm:px-5 ${themeStyle.uiBg} ${themeStyle.uiBorder} ${themeStyle.uiText} ${
          showChrome ? 'translate-y-0' : 'pointer-events-none -translate-y-full'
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
            {chapterTitle && <p className="truncate text-[11px] opacity-65">{chapterTitle}</p>}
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

      {/* Typography panel: bottom sheet on mobile, floating popover on desktop */}
      {showTypography && showChrome && (
        <div
          className={`fixed inset-x-0 bottom-0 z-30 max-h-[78vh] overflow-y-auto rounded-t-3xl border-t px-5 pb-[max(20px,env(safe-area-inset-bottom))] pt-3 shadow-2xl backdrop-blur-md sm:absolute sm:inset-x-auto sm:bottom-auto sm:right-5 sm:top-16 sm:max-h-[82vh] sm:w-80 sm:rounded-2xl sm:border sm:p-4 ${themeStyle.uiBg} ${themeStyle.uiBorder} ${themeStyle.uiText}`}
        >
          <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-current/20 sm:hidden" />
          <div className="space-y-4 text-xs">
            {/* Theme */}
            <div>
              <p className="mb-2 font-medium opacity-70">背景主題</p>
              <div className="grid grid-cols-5 gap-1.5">
                {(['light', 'sepia', 'sage', 'dark', 'oled'] as ReaderTheme[]).map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => onUpdateSettings({ theme: t })}
                    style={{ backgroundColor: THEME_STYLES[t].bg, color: THEME_STYLES[t].text }}
                    className={`rounded-xl border py-2 text-[11px] font-medium transition ${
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

            {/* Page margin */}
            <div>
              <p className="mb-1.5 font-medium opacity-70">版面邊距</p>
              <div className="grid grid-cols-3 gap-2">
                {(
                  [
                    { id: 'narrow', label: '窄' },
                    { id: 'normal', label: '適中' },
                    { id: 'wide', label: '寬' },
                  ] as { id: PageMargin; label: string }[]
                ).map((mg) => (
                  <button
                    key={mg.id}
                    type="button"
                    onClick={() => onUpdateSettings({ marginSize: mg.id })}
                    className={`rounded-xl border py-1.5 font-medium ${
                      marginSize === mg.id
                        ? 'border-amber-500 bg-amber-500/15'
                        : 'border-current/15 hover:bg-black/5'
                    }`}
                  >
                    {mg.label}
                  </button>
                ))}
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

            {/* Spread mode & page-turn effect (only in paginated mode) */}
            {settings.flowMode === 'paginated' && (
              <>
                <div>
                  <p className="mb-1.5 font-medium opacity-70">版面</p>
                  <div className="grid grid-cols-2 gap-2">
                    {(
                      [
                        { id: 'auto', label: '雙頁（自動）' },
                        { id: 'none', label: '單頁' },
                      ] as { id: SpreadMode; label: string }[]
                    ).map((sp) => (
                      <button
                        key={sp.id}
                        type="button"
                        onClick={() => onUpdateSettings({ spreadMode: sp.id })}
                        className={`rounded-xl border py-1.5 font-medium ${
                          (settings.spreadMode || 'auto') === sp.id
                            ? 'border-amber-500 bg-amber-500/15'
                            : 'border-current/15 hover:bg-black/5'
                        }`}
                      >
                        {sp.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <p className="mb-1.5 font-medium opacity-70">翻頁效果（支援雙向跟手拖曳）</p>
                  <div className="grid grid-cols-3 gap-1.5">
                    {(
                      [
                        { id: 'curl', label: '仿真捲頁' },
                        { id: 'cover', label: '平滑覆蓋' },
                        { id: 'flip', label: '立體翻書' },
                        { id: 'slide', label: '滑動' },
                        { id: 'none', label: '無' },
                      ] as { id: PageTurnEffect; label: string }[]
                    ).map((ef) => (
                      <button
                        key={ef.id}
                        type="button"
                        onClick={() => onUpdateSettings({ pageTurnEffect: ef.id })}
                        className={`rounded-xl border py-1.5 font-medium ${
                          pageTurnEffect === ef.id
                            ? 'border-amber-500 bg-amber-500/15'
                            : 'border-current/15 hover:bg-black/5'
                        }`}
                      >
                        {ef.label}
                      </button>
                    ))}
                  </div>
                </div>
              </>
            )}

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

            {/* Running header & footer toggle */}
            <div className="flex items-center justify-between pt-0.5">
              <span className="font-medium opacity-70">頁眉與進度顯示</span>
              <button
                type="button"
                role="switch"
                aria-checked={showHeaderFooter}
                onClick={() => onUpdateSettings({ showHeaderFooter: !showHeaderFooter })}
                className={`relative inline-flex h-5 w-9 items-center rounded-full transition ${
                  showHeaderFooter ? 'bg-amber-600' : 'bg-current/20'
                }`}
              >
                <span
                  className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow-xs transition ${
                    showHeaderFooter ? 'translate-x-4.5' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main reader viewport with generous safe-area margins */}
      <main ref={mainRef} className="book-stage relative flex-1 select-none overflow-hidden">
        <div
          ref={viewerRef}
          className={`h-full w-full pb-[max(26px,env(safe-area-inset-bottom))] pt-[max(26px,env(safe-area-inset-top))] sm:py-8 ${VIEWER_MARGIN_CLASSES[marginSize]} ${
            settings.flowMode === 'paginated' ? 'touch-none' : ''
          } ${animClass}`}
        />

        {/* Subtle center spine crease shadow in double-page spread mode (stays above flip overlay) */}
        {isSpread && ready && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 left-1/2 z-[12] w-12 -translate-x-1/2"
            style={{
              background: themeStyle.isDark
                ? 'linear-gradient(to right, rgba(0,0,0,0), rgba(0,0,0,0.42) 48%, rgba(255,255,255,0.04) 50%, rgba(0,0,0,0.42) 52%, rgba(0,0,0,0))'
                : 'linear-gradient(to right, rgba(0,0,0,0), rgba(0,0,0,0.08) 47%, rgba(0,0,0,0.16) 50%, rgba(0,0,0,0.08) 53%, rgba(0,0,0,0))',
            }}
          />
        )}

        {/* Host for synchronous real-text DOM snapshot page-turn overlays */}
        <div
          ref={overlayHostRef}
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-10 overflow-hidden"
        />

        {!ready && !loadError && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-sm opacity-70">
            <Loader2 className="h-6 w-6 animate-spin" />
            <span>開啟書籍中...</span>
          </div>
        )}

        {loadError && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center">
            <p
              role="alert"
              className="max-w-sm rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-700"
            >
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

        {/* Brief onboarding hint when entering immersive reading */}
        {ready && showHint && !showChrome && (
          <div className="pointer-events-none absolute inset-x-0 bottom-6 z-10 flex justify-center px-4">
            <span className="rounded-full bg-black/65 px-4 py-1.5 text-xs text-white/95 shadow-lg backdrop-blur-md">
              {settings.flowMode === 'paginated'
                ? '點畫面中央顯示選單・左右點擊或拖曳翻頁'
                : '點畫面中央顯示選單與切換章節'}
            </span>
          </div>
        )}

        {/* Subtle running header & footer when chrome is hidden */}
        {ready && !showChrome && showHeaderFooter && (
          <>
            <div className="pointer-events-none absolute inset-x-4 top-1.5 flex items-center justify-between gap-4 text-[10px] opacity-35 sm:inset-x-10">
              <span className="max-w-[45%] truncate">{displayTitle}</span>
              {chapterTitle && <span className="max-w-[45%] truncate">{chapterTitle}</span>}
            </div>
            {!showHint && (
              <>
                <div className="pointer-events-none absolute bottom-1.5 right-4 text-[10px] tabular-nums opacity-40 sm:right-10">
                  {(percentage * 100).toFixed(1)}%
                </div>
                <div className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-current/5">
                  <div
                    className="h-full bg-amber-600/45 transition-[width] duration-300"
                    style={{ width: `${Math.min(100, Math.max(0, percentage * 100))}%` }}
                  />
                </div>
              </>
            )}
          </>
        )}

        {/* Side desktop arrows for paginated mode */}
        {settings.flowMode === 'paginated' && ready && (
          <>
            <button
              type="button"
              onClick={goPrev}
              className="absolute left-1 top-1/2 hidden -translate-y-1/2 rounded-full p-2.5 opacity-20 transition hover:bg-black/10 hover:opacity-100 md:block"
              aria-label={settings.writingMode === 'vertical' ? '下一頁' : '上一頁'}
            >
              <ChevronLeft className="h-6 w-6" />
            </button>
            <button
              type="button"
              onClick={goNext}
              className="absolute right-1 top-1/2 hidden -translate-y-1/2 rounded-full p-2.5 opacity-20 transition hover:bg-black/10 hover:opacity-100 md:block"
              aria-label={settings.writingMode === 'vertical' ? '上一頁' : '下一頁'}
            >
              <ChevronRight className="h-6 w-6" />
            </button>
          </>
        )}
      </main>

      {/* Bottom progress bar (hidden by default; tap center to show) */}
      <footer
        className={`absolute inset-x-0 bottom-0 z-20 border-t px-4 py-3 backdrop-blur-md transition-transform duration-200 sm:px-6 ${themeStyle.uiBg} ${themeStyle.uiBorder} ${themeStyle.uiText} ${
          showChrome ? 'translate-y-0' : 'pointer-events-none translate-y-full'
        }`}
      >
        <div className="mx-auto flex max-w-3xl flex-col gap-2">
          <div className="flex items-center gap-3">
            <span className="w-12 text-right text-xs font-medium tabular-nums opacity-75">
              {((scrubPercentage ?? percentage) * 100).toFixed(1)}%
            </span>
            <input
              type="range"
              min={0}
              max={1000}
              value={Math.round((scrubPercentage ?? percentage) * 1000)}
              onPointerDown={handleSliderPointerDown}
              onChange={handleSliderChange}
              disabled={!locationsReady}
              aria-label="閱讀進度"
              className="h-1.5 flex-1 cursor-pointer touch-none accent-amber-600 disabled:cursor-not-allowed disabled:opacity-40"
            />
            <span className="hidden max-w-[160px] truncate text-xs opacity-60 sm:inline">
              {locationsReady ? (scrubChapter ?? chapterTitle) || '閱讀中' : '計算頁數中...'}
            </span>
          </div>

          {settings.flowMode === 'scrolled' && ready && (
            <div className="flex items-center justify-between pt-0.5 text-xs">
              <button
                type="button"
                onClick={goPrevChapter}
                className="inline-flex items-center gap-1 rounded-lg border border-current/15 px-3 py-1 font-medium hover:bg-black/5"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                上一章
              </button>
              <button
                type="button"
                onClick={goNextChapter}
                className="inline-flex items-center gap-1 rounded-lg border border-current/15 px-3 py-1 font-medium hover:bg-black/5"
              >
                下一章
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      </footer>

      {/* TOC & Bookmarks Drawer */}
      {drawerTab && (
        <div className="fixed inset-0 z-40 flex justify-end bg-black/40 backdrop-blur-xs">
          <div className="flex-1" onClick={() => setDrawerTab(null)} aria-hidden="true" />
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
