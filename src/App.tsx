import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  BookOpen,
  CheckCircle2,
  CloudDownload,
  CloudOff,
  FolderOpen,
  HardDrive,
  Loader2,
  RefreshCw,
  Search,
  Settings,
} from 'lucide-react';
import {
  clearAccessToken,
  fetchUserProfile,
  getAccessToken,
  hasValidAccessToken,
  initGoogleAuth,
  loadSavedUserProfile,
  revokeAccessToken,
  saveUserProfile,
} from './services/googleAuth';
import {
  loadRemoteSyncState,
  mergeSyncStates,
  resetAppDataFileCache,
  saveRemoteSyncState,
} from './services/appDataSync';
import { downloadEpubFile, scanLibraryFolder } from './services/driveService';
import {
  clearAllCachedBooks,
  deleteCachedBook,
  formatBytes,
  getCachedBook,
  getLastAccountEmail,
  listCachedBooks,
  loadLocalSyncState,
  saveCachedBook,
  saveLocalSyncState,
  setLastAccountEmail,
} from './services/bookCache';
import { extractEpubMetadata, stripEpubExtension } from './services/epubMeta';
import {
  BookmarkItem,
  CachedBookMeta,
  CachedBookRecord,
  DriveBookFile,
  DriveFolder,
  EMPTY_SYNC_STATE,
  LibraryBook,
  NovelSeries,
  ReaderSettings,
  ReadingProgress,
  SyncState,
  UserProfile,
} from './types';
import { GoogleAuthorizeButton } from './components/GoogleButton';
import { FolderPickerModal } from './components/FolderPickerModal';
import { SettingsModal } from './components/SettingsModal';
import { ReaderView } from './components/ReaderView';

const SPINE_COLORS = [
  'from-stone-700 to-stone-900',
  'from-amber-800 to-stone-900',
  'from-emerald-800 to-teal-950',
  'from-slate-700 to-slate-900',
  'from-rose-900 to-stone-900',
  'from-indigo-900 to-slate-950',
];

function colorForKey(key: string): string {
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    hash = (hash * 31 + key.charCodeAt(i)) | 0;
  }
  return SPINE_COLORS[Math.abs(hash) % SPINE_COLORS.length];
}

function makeBookmarkId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `bm_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export default function App() {
  const [bootLoading, setBootLoading] = useState(true);
  const [enteredOffline, setEnteredOffline] = useState(false);

  const [driveConnected, setDriveConnected] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const activeEmailRef = useRef<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [driveError, setDriveError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [syncStatus, setSyncStatus] = useState<'idle' | 'syncing' | 'synced' | 'offline' | 'error'>(
    'offline'
  );

  const [syncState, setSyncState] = useState<SyncState>(EMPTY_SYNC_STATE);
  const syncStateRef = useRef<SyncState>(EMPTY_SYNC_STATE);
  syncStateRef.current = syncState;

  const uploadTimerRef = useRef<number | null>(null);
  const dirtyCloudRef = useRef(false);
  const lastRemotePullAtRef = useRef(0);
  const downloadAbortRef = useRef<AbortController | null>(null);

  const [driveBooks, setDriveBooks] = useState<DriveBookFile[]>([]);
  const [cachedMeta, setCachedMeta] = useState<CachedBookMeta[]>([]);

  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState<'all' | 'cached'>('all');
  const [activeFolderId, setActiveFolderId] = useState<string | null>(null);

  const [showFolderPicker, setShowFolderPicker] = useState(false);
  const [showSettings, setShowSettings] = useState(false);

  const [openingBook, setOpeningBook] = useState<CachedBookRecord | null>(null);
  const openingBookRef = useRef<CachedBookRecord | null>(null);
  openingBookRef.current = openingBook;
  const [downloading, setDownloading] = useState<{
    bookId: string;
    title: string;
    loaded: number;
    total: number;
  } | null>(null);

  const settings = syncState.settings;
  const progressMap = syncState.progress;
  const bookmarks = syncState.bookmarks;

  // Initialize GSI client once the Google script loads.
  useEffect(() => {
    initGoogleAuth();
    const timer = window.setInterval(() => {
      if (window.google?.accounts?.oauth2) {
        initGoogleAuth();
        window.clearInterval(timer);
      }
    }, 300);
    return () => window.clearInterval(timer);
  }, []);

  const refreshCachedMeta = useCallback(async (emailOverride?: string | null) => {
    try {
      const targetEmail = emailOverride !== undefined ? emailOverride : activeEmailRef.current;
      const list = await listCachedBooks(targetEmail);
      setCachedMeta(list);
      return list;
    } catch (err) {
      console.error('Failed to load cached books:', err);
      return [];
    }
  }, []);

  const uploadStateNow = useCallback(async (stateToUpload: SyncState) => {
    if (!hasValidAccessToken()) {
      setSyncStatus('offline');
      return;
    }
    try {
      await saveRemoteSyncState(stateToUpload);
      dirtyCloudRef.current = false;
      lastRemotePullAtRef.current = Date.now();
      setSyncStatus('synced');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '同步進度失敗';
      if (msg.includes('401') || msg.includes('Not authenticated')) {
        setDriveConnected(false);
        setSyncStatus('offline');
        setDriveError('登入授權已過期，請重新登入以同步進度與書庫。');
      } else {
        setSyncStatus('error');
        setDriveError(msg);
      }
    }
  }, []);

  const scheduleCloudUpload = useCallback(
    (nextState: SyncState) => {
      dirtyCloudRef.current = true;
      if (!hasValidAccessToken()) {
        setSyncStatus('offline');
        return;
      }
      setSyncStatus('syncing');
      if (uploadTimerRef.current !== null) {
        window.clearTimeout(uploadTimerRef.current);
      }
      uploadTimerRef.current = window.setTimeout(() => {
        uploadTimerRef.current = null;
        void uploadStateNow(nextState);
      }, 800);
    },
    [uploadStateNow]
  );

  // Immediately flush pending cloud upload when hiding/closing tab or PWA, and lightly pull
  // remote progress JSON (with 30s cooldown) when returning to the bookshelf from another device.
  useEffect(() => {
    const flushPendingUpload = () => {
      if (!dirtyCloudRef.current || !hasValidAccessToken()) return;
      if (uploadTimerRef.current !== null) {
        window.clearTimeout(uploadTimerRef.current);
        uploadTimerRef.current = null;
      }
      void uploadStateNow(syncStateRef.current);
    };

    const pullRemoteProgressOnReturn = async () => {
      if (openingBookRef.current || !hasValidAccessToken()) return;
      const now = Date.now();
      if (now - lastRemotePullAtRef.current < 30_000) return;
      lastRemotePullAtRef.current = now;
      try {
        const remote = await loadRemoteSyncState();
        const { merged, localHadNewer } = mergeSyncStates(syncStateRef.current, remote);
        setSyncState(merged);
        syncStateRef.current = merged;
        await saveLocalSyncState(merged, activeEmailRef.current);
        if (localHadNewer || dirtyCloudRef.current) {
          await saveRemoteSyncState(merged);
          dirtyCloudRef.current = false;
        }
        setSyncStatus('synced');
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (msg.includes('401') || msg.includes('Not authenticated')) {
          setDriveConnected(false);
          setSyncStatus('offline');
        }
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        flushPendingUpload();
      } else if (document.visibilityState === 'visible') {
        void pullRemoteProgressOnReturn();
      }
    };

    window.addEventListener('pagehide', flushPendingUpload);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('pagehide', flushPendingUpload);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [uploadStateNow]);

  const commitStateUpdate = useCallback(
    (updater: (prev: SyncState) => SyncState) => {
      setSyncState((prev) => {
        const next = updater(prev);
        syncStateRef.current = next;
        saveLocalSyncState(next, activeEmailRef.current).catch((err) =>
          console.error('Local save failed:', err)
        );
        scheduleCloudUpload(next);
        return next;
      });
    },
    [scheduleCloudUpload]
  );

  const refreshLibraryFromDrive = useCallback(async (folderId: string) => {
    if (!folderId || !hasValidAccessToken()) return;
    setScanning(true);
    setDriveError(null);
    try {
      const { books } = await scanLibraryFolder(folderId);
      setDriveBooks(books);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '掃描書庫資料夾失敗';
      if (msg.includes('401') || msg.includes('Not authenticated')) {
        setDriveConnected(false);
        setSyncStatus('offline');
      }
      setDriveError(msg);
    } finally {
      setScanning(false);
    }
  }, []);

  const syncAfterSignIn = useCallback(async () => {
    setSyncStatus('syncing');
    setDriveError(null);
    try {
      const [profile, remote] = await Promise.all([
        fetchUserProfile().catch(() => null),
        loadRemoteSyncState(),
      ]);

      const nextEmail = profile?.email?.trim().toLowerCase() || null;
      const prevEmail = activeEmailRef.current;
      if (profile) {
        setUserProfile(profile);
        saveUserProfile(profile);
      }

      // Isolate per-account local state so switching Google accounts never merges
      // another account's progress, bookmarks, or Drive folder into the new user's cloud.
      let baseLocalState = syncStateRef.current;
      if (nextEmail) {
        const isFirstMigration = !prevEmail;
        if (nextEmail !== prevEmail) {
          baseLocalState = await loadLocalSyncState(nextEmail, isFirstMigration);
        }
        activeEmailRef.current = nextEmail;
        await setLastAccountEmail(nextEmail).catch(() => {});
        await refreshCachedMeta(nextEmail);
      }

      const { merged, localHadNewer } = mergeSyncStates(baseLocalState, remote);
      setSyncState(merged);
      syncStateRef.current = merged;
      await saveLocalSyncState(merged, nextEmail);

      if (localHadNewer) {
        await saveRemoteSyncState(merged);
      }
      dirtyCloudRef.current = false;
      lastRemotePullAtRef.current = Date.now();
      setSyncStatus('synced');

      if (merged.settings.rootFolderId) {
        await refreshLibraryFromDrive(merged.settings.rootFolderId);
      } else {
        setDriveBooks([]);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '同步資料失敗';
      if (msg.includes('401') || msg.includes('Not authenticated')) {
        setDriveConnected(false);
        setSyncStatus('offline');
      } else {
        setSyncStatus('error');
      }
      setDriveError(msg);
    }
  }, [refreshCachedMeta, refreshLibraryFromDrive]);

  // Restore returning user's bookshelf immediately (no login gate until explicit sign-out),
  // and auto-resume cloud sync when the cached 1-hour access token is still valid.
  useEffect(() => {
    let cancelled = false;
    getLastAccountEmail()
      .then(async (lastEmail) => {
        if (cancelled) return;
        const savedProfile = loadSavedUserProfile();
        const effectiveEmail = lastEmail || savedProfile?.email?.trim().toLowerCase() || null;
        activeEmailRef.current = effectiveEmail;

        const [, localState] = await Promise.all([
          refreshCachedMeta(effectiveEmail),
          loadLocalSyncState(effectiveEmail, true),
        ]);
        if (cancelled) return;

        setSyncState(localState);
        syncStateRef.current = localState;

        if (savedProfile) {
          setUserProfile(savedProfile);
        } else if (effectiveEmail) {
          setUserProfile({ name: effectiveEmail, email: effectiveEmail });
        }

        const hasToken = hasValidAccessToken();
        if (hasToken || effectiveEmail) {
          setEnteredOffline(true);
        }
        if (hasToken) {
          setDriveConnected(true);
          syncAfterSignIn().catch(() => {});
        }
      })
      .catch((err) => {
        console.error('Failed to initialize local storage:', err);
      })
      .finally(() => {
        if (!cancelled) setBootLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [refreshCachedMeta, syncAfterSignIn]);

  const handleSignIn = async (): Promise<boolean> => {
    setSigningIn(true);
    setAuthError(null);
    setDriveError(null);
    try {
      await getAccessToken({
        interactive: true,
        hint: activeEmailRef.current || undefined,
      });
      setDriveConnected(true);
      setEnteredOffline(true);
      await syncAfterSignIn();
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : '登入失敗，請再試一次。';
      if (!msg.includes('popup_closed') && !msg.includes('access_denied')) {
        setAuthError(msg);
        setDriveError(msg);
      } else if (msg.includes('access_denied')) {
        const deniedMsg = '無法完成登入授權（你可能取消了授權，或此帳號目前尚未獲得存取權限）。';
        setAuthError(deniedMsg);
        setDriveError(deniedMsg);
      }
      return false;
    } finally {
      setSigningIn(false);
    }
  };

  const handleSignOut = () => {
    if (uploadTimerRef.current !== null) {
      window.clearTimeout(uploadTimerRef.current);
      uploadTimerRef.current = null;
    }
    downloadAbortRef.current?.abort();
    downloadAbortRef.current = null;
    revokeAccessToken();
    clearAccessToken();
    resetAppDataFileCache();
    activeEmailRef.current = null;
    setLastAccountEmail(null).catch(() => {});
    setDriveConnected(false);
    setUserProfile(null);
    setDriveBooks([]);
    setActiveFolderId(null);
    setSyncState(EMPTY_SYNC_STATE);
    syncStateRef.current = EMPTY_SYNC_STATE;
    setSyncStatus('offline');
    setShowSettings(false);
    setEnteredOffline(false);
    refreshCachedMeta(null).catch(() => {});
  };

  const handleUpdateSettings = useCallback(
    (patch: Partial<Omit<ReaderSettings, 'updatedAt'>>) => {
      const now = Date.now();
      commitStateUpdate((prev) => ({
        ...prev,
        settings: {
          ...prev.settings,
          ...patch,
          fontSize: Math.min(32, Math.max(12, Math.round(patch.fontSize ?? prev.settings.fontSize))),
          lineHeight: Math.min(
            2.6,
            Math.max(1.2, Number((patch.lineHeight ?? prev.settings.lineHeight).toFixed(2)))
          ),
          updatedAt: now,
        },
        updatedAt: now,
      }));
    },
    [commitStateUpdate]
  );

  const handleSelectRootFolder = (folder: DriveFolder) => {
    setActiveFolderId(null);
    handleUpdateSettings({
      rootFolderId: folder.id,
      rootFolderName: folder.name,
    });
    if (hasValidAccessToken()) {
      refreshLibraryFromDrive(folder.id);
    }
  };

  const handleSaveProgress = useCallback(
    (data: {
      bookId: string;
      bookTitle: string;
      folderName: string;
      cfi: string;
      percentage: number;
      chapterTitle: string;
    }) => {
      const now = Date.now();
      commitStateUpdate((prev) => ({
        ...prev,
        progress: {
          ...prev.progress,
          [data.bookId]: {
            bookId: data.bookId,
            bookTitle: data.bookTitle,
            folderName: data.folderName,
            cfi: data.cfi,
            percentage: Math.min(1, Math.max(0, Number(data.percentage.toFixed(4)))),
            chapterTitle: data.chapterTitle,
            updatedAt: now,
          },
        },
        updatedAt: now,
      }));
    },
    [commitStateUpdate]
  );

  const handleAddBookmark = useCallback(
    async (data: {
      bookId: string;
      cfi: string;
      label: string;
      chapterTitle: string;
      percentage: number;
    }) => {
      const now = Date.now();
      const item: BookmarkItem = {
        id: makeBookmarkId(),
        bookId: data.bookId,
        cfi: data.cfi,
        label: data.label,
        chapterTitle: data.chapterTitle,
        percentage: Math.min(1, Math.max(0, Number(data.percentage.toFixed(4)))),
        createdAt: now,
      };
      commitStateUpdate((prev) => ({
        ...prev,
        bookmarks: [item, ...prev.bookmarks],
        updatedAt: now,
      }));
    },
    [commitStateUpdate]
  );

  const handleRemoveBookmark = useCallback(
    async (bookmarkId: string) => {
      const now = Date.now();
      commitStateUpdate((prev) => ({
        ...prev,
        bookmarks: prev.bookmarks.filter((b) => b.id !== bookmarkId),
        deletedBookmarkIds: [...(prev.deletedBookmarkIds || []), bookmarkId].slice(-200),
        updatedAt: now,
      }));
    },
    [commitStateUpdate]
  );

  // Merge Drive book list with locally cached books so offline reading works seamlessly.
  const libraryBooks = useMemo<LibraryBook[]>(() => {
    const map = new Map<string, LibraryBook>();
    const cacheById = new Map(cachedMeta.map((c) => [c.id, c]));

    for (const df of driveBooks) {
      const cached = cacheById.get(df.id);
      const needsUpdate = Boolean(
        cached && df.modifiedTime && cached.modifiedTime && df.modifiedTime !== cached.modifiedTime
      );
      map.set(df.id, {
        id: df.id,
        fileName: df.name,
        displayTitle: cached?.title || stripEpubExtension(df.name),
        author: cached?.author,
        folderId: df.folderId,
        folderName: df.folderName,
        size: df.size || cached?.size || 0,
        modifiedTime: df.modifiedTime || cached?.modifiedTime || '',
        isCached: Boolean(cached),
        needsUpdate,
        coverDataUrl: cached?.coverDataUrl,
        inDrive: true,
      });
    }

    for (const cached of cachedMeta) {
      if (!map.has(cached.id)) {
        map.set(cached.id, {
          id: cached.id,
          fileName: cached.name,
          displayTitle: cached.title || stripEpubExtension(cached.name),
          author: cached.author,
          folderId: cached.folderId || '__root__',
          folderName: cached.folderName || '單本小說',
          size: cached.size,
          modifiedTime: cached.modifiedTime,
          isCached: true,
          needsUpdate: false,
          coverDataUrl: cached.coverDataUrl,
          inDrive: false,
        });
      }
    }

    return Array.from(map.values()).sort((a, b) =>
      a.fileName.localeCompare(b.fileName, 'zh-Hant', { numeric: true })
    );
  }, [driveBooks, cachedMeta]);

  const filteredBooks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return libraryBooks.filter((b) => {
      if (filterMode === 'cached' && !b.isCached) return false;
      if (!q) return true;
      return (
        b.displayTitle.toLowerCase().includes(q) ||
        b.fileName.toLowerCase().includes(q) ||
        b.folderName.toLowerCase().includes(q) ||
        (b.author?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [libraryBooks, searchQuery, filterMode]);

  const seriesList = useMemo<NovelSeries[]>(() => {
    const groups = new Map<string, NovelSeries>();
    for (const book of filteredBooks) {
      if (book.folderId === '__root__') continue;
      let group = groups.get(book.folderId);
      if (!group) {
        group = { folderId: book.folderId, folderName: book.folderName, books: [] };
        groups.set(book.folderId, group);
      }
      group.books.push(book);
    }
    return Array.from(groups.values()).sort((a, b) =>
      a.folderName.localeCompare(b.folderName, 'zh-Hant', { numeric: true })
    );
  }, [filteredBooks]);

  const standaloneBooks = useMemo(
    () => filteredBooks.filter((b) => b.folderId === '__root__'),
    [filteredBooks]
  );

  const activeSeries = useMemo(
    () => (activeFolderId ? seriesList.find((s) => s.folderId === activeFolderId) || null : null),
    [activeFolderId, seriesList]
  );

  const recentProgress = useMemo<ReadingProgress | null>(() => {
    const all = Object.values(progressMap);
    if (all.length === 0) return null;
    all.sort((a, b) => b.updatedAt - a.updatedAt);
    return all[0];
  }, [progressMap]);

  const recentBook = useMemo(
    () => (recentProgress ? libraryBooks.find((b) => b.id === recentProgress.bookId) || null : null),
    [recentProgress, libraryBooks]
  );

  const handleCancelDownload = () => {
    downloadAbortRef.current?.abort();
    downloadAbortRef.current = null;
    setDownloading(null);
  };

  const handleOpenBook = async (book: LibraryBook, forceRedownload = false) => {
    if (downloading) return;
    setDriveError(null);

    const controller = new AbortController();
    downloadAbortRef.current = controller;

    try {
      if (!forceRedownload) {
        const cached = await getCachedBook(book.id);
        if (cached) {
          setOpeningBook(cached);
          return;
        }
      }

      if (!hasValidAccessToken()) {
        const ok = await handleSignIn();
        if (!ok) return;
      }

      setDownloading({
        bookId: book.id,
        title: book.displayTitle,
        loaded: 0,
        total: book.size || 0,
      });

      const buffer = await downloadEpubFile(
        book.id,
        (loaded, total) => {
          setDownloading((prev) => (prev ? { ...prev, loaded, total: total || prev.total } : null));
        },
        controller.signal
      );

      let meta: { title?: string; author?: string; coverDataUrl?: string } = {};
      try {
        meta = await extractEpubMetadata(buffer);
      } catch {
        // Metadata extraction is best-effort.
      }

      const record: CachedBookRecord = {
        id: book.id,
        name: book.fileName,
        folderId: book.folderId,
        folderName: book.folderName,
        size: buffer.byteLength || book.size,
        modifiedTime: book.modifiedTime,
        cachedAt: Date.now(),
        title: meta.title,
        author: meta.author,
        coverDataUrl: meta.coverDataUrl,
        ownerEmail: activeEmailRef.current || undefined,
        arrayBuffer: buffer,
      };

      await saveCachedBook(record);
      await refreshCachedMeta();
      setOpeningBook(record);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      const msg = err instanceof Error ? err.message : '下載或開啟書籍失敗';
      if (msg.includes('401') || msg.includes('Not authenticated')) {
        setDriveConnected(false);
        setSyncStatus('offline');
      }
      setDriveError(msg);
    } finally {
      if (downloadAbortRef.current === controller) {
        downloadAbortRef.current = null;
      }
      setDownloading(null);
    }
  };

  const handleDeleteCachedBook = async (id: string) => {
    await deleteCachedBook(id);
    await refreshCachedMeta();
  };

  const handleClearAllCache = async () => {
    await clearAllCachedBooks(activeEmailRef.current);
    await refreshCachedMeta();
  };

  const handleManualSync = async () => {
    if (!driveConnected) return;
    await syncAfterSignIn();
  };

  if (bootLoading) {
    return (
      <div className="paper-desk-bg flex min-h-screen items-center justify-center text-stone-500">
        <Loader2 className="h-6 w-6 animate-spin" />
      </div>
    );
  }

  // Sign-in gate screen (with optional offline shortcut if cached books exist on this device).
  if (!driveConnected && !enteredOffline) {
    return (
      <div className="paper-desk-bg flex min-h-screen flex-col items-center justify-center px-4 py-12">
        <div className="w-full max-w-md rounded-3xl border border-stone-200/90 bg-white/90 p-8 text-center shadow-xl shadow-stone-900/5 backdrop-blur-xs">
          <div className="mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-2xl bg-stone-900 text-amber-300 shadow-md">
            <BookOpen className="h-7 w-7" />
          </div>
          <h1 className="font-serif-tc text-3xl font-bold tracking-tight text-stone-900">靜閱</h1>
          <p className="mt-2 text-sm text-stone-500">
            你的私人電子書架。登入 Google 後即可讀取專屬資料夾中的 EPUB 小說，下載保存於這台裝置，並跨裝置同步閱讀進度。
          </p>

          {authError && (
            <div
              role="alert"
              className="mt-5 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-left text-xs text-red-700"
            >
              {authError}
            </div>
          )}

          <div className="mt-7 flex flex-col items-center gap-3">
            <GoogleAuthorizeButton
              onClick={handleSignIn}
              disabled={signingIn}
              label={signingIn ? '登入中...' : '使用 Google 帳號登入'}
              variant="dark"
              className="w-full py-3"
            />
            {cachedMeta.length > 0 && (
              <button
                type="button"
                onClick={() => setEnteredOffline(true)}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-stone-200 bg-stone-50 px-4 py-2.5 text-xs font-medium text-stone-700 transition hover:bg-stone-100"
              >
                <CloudOff className="h-3.5 w-3.5" />
                離線閱讀已保存的書（{cachedMeta.length} 本）
              </button>
            )}
          </div>

          <p className="mt-5 text-[11px] leading-relaxed text-stone-400">
            僅請求 Google 雲端硬碟「唯讀」權限來讀取小說，不會修改或刪除你的檔案；閱讀進度會儲存在你自己的專屬隱藏空間中。
          </p>
        </div>
      </div>
    );
  }

  // Active EPUB reader view
  if (openingBook) {
    return (
      <ReaderView
        bookRecord={openingBook}
        initialProgress={progressMap[openingBook.id]}
        settings={settings}
        bookmarks={bookmarks}
        onClose={() => setOpeningBook(null)}
        onUpdateSettings={handleUpdateSettings}
        onSaveProgress={handleSaveProgress}
        onAddBookmark={handleAddBookmark}
        onRemoveBookmark={handleRemoveBookmark}
      />
    );
  }

  const renderBookCard = (book: LibraryBook) => {
    const prog = progressMap[book.id];
    const pct = prog ? Math.round(prog.percentage * 100) : 0;
    return (
      <div
        key={book.id}
        className="group flex flex-col overflow-hidden rounded-2xl border border-stone-200/80 bg-white/95 shadow-xs transition duration-200 hover:-translate-y-1 hover:shadow-lg hover:shadow-stone-900/10"
      >
        <button
          type="button"
          onClick={() => handleOpenBook(book)}
          className="relative aspect-[2/3] w-full overflow-hidden bg-stone-100 text-left"
        >
          {book.coverDataUrl ? (
            <img
              src={book.coverDataUrl}
              alt={book.displayTitle}
              className="h-full w-full object-cover transition duration-300 group-hover:scale-[1.03]"
            />
          ) : (
            <div
              className={`flex h-full w-full flex-col justify-between bg-gradient-to-br p-3.5 text-white ${colorForKey(book.id)}`}
            >
              <div className="flex h-full flex-col justify-between rounded-lg border border-white/15 p-3">
                <span className="text-[9px] font-medium uppercase tracking-[0.22em] text-amber-200/75">
                  EPUB
                </span>
                <div>
                  <p className="font-serif-tc line-clamp-4 text-sm font-semibold leading-snug sm:text-base">
                    {book.displayTitle}
                  </p>
                  {book.author && (
                    <p className="mt-1.5 truncate text-[11px] text-white/70">{book.author}</p>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <div className="h-0.5 w-7 rounded-full bg-amber-300/80" />
                  <div className="h-0.5 w-2 rounded-full bg-amber-300/40" />
                </div>
              </div>
            </div>
          )}

          {/* Subtle physical book spine crease & edge depth */}
          <div aria-hidden="true" className="book-cover-spine pointer-events-none absolute inset-0" />

          {/* Cache badge */}
          <span
            className={`absolute right-2 top-2 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium backdrop-blur-md ${
              book.isCached
                ? 'bg-emerald-950/75 text-emerald-200'
                : 'bg-black/55 text-white/90'
            }`}
          >
            {book.isCached ? (
              <>
                <CheckCircle2 className="h-3 w-3" />
                已保存
              </>
            ) : (
              <>
                <CloudDownload className="h-3 w-3" />
                {book.size ? formatBytes(book.size) : '雲端'}
              </>
            )}
          </span>

          {/* Progress strip */}
          {pct > 0 && (
            <div className="absolute inset-x-0 bottom-0 h-1 bg-black/25">
              <div className="h-full bg-amber-400" style={{ width: `${pct}%` }} />
            </div>
          )}
        </button>

        <div className="flex flex-1 flex-col justify-between p-3">
          <div>
            <button
              type="button"
              onClick={() => handleOpenBook(book)}
              className="line-clamp-2 text-left text-sm font-semibold leading-snug text-stone-900 hover:text-amber-800"
            >
              {book.displayTitle}
            </button>
            {book.author && (
              <p className="mt-0.5 truncate text-xs text-stone-500">{book.author}</p>
            )}
          </div>

          <div className="mt-2.5 flex items-center justify-between text-[11px] text-stone-500">
            <span>{pct > 0 ? `已讀 ${pct}%` : '尚未閱讀'}</span>
            {book.needsUpdate && (
              <button
                type="button"
                onClick={() => handleOpenBook(book, true)}
                className="rounded bg-amber-100 px-1.5 py-0.5 font-medium text-amber-800 hover:bg-amber-200"
              >
                更新
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="paper-desk-bg min-h-screen text-stone-900">
      {/* Header */}
      <header className="sticky top-0 z-30 border-b border-stone-200/80 bg-[#f6f2ea]/88 backdrop-blur-md">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-stone-900 text-amber-300 shadow-xs">
              <BookOpen className="h-5 w-5" />
            </div>
            <div>
              <h1 className="font-serif-tc text-lg font-bold leading-none text-stone-900">靜閱</h1>
              <p className="mt-0.5 max-w-[160px] truncate text-[11px] text-stone-500 sm:max-w-xs">
                {settings.rootFolderName ? `書庫：${settings.rootFolderName}` : '私人電子書架'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {driveConnected && (
              <button
                type="button"
                onClick={handleManualSync}
                disabled={scanning || syncStatus === 'syncing'}
                className="inline-flex items-center gap-1.5 rounded-xl border border-stone-200 bg-white px-3 py-2 text-xs font-medium text-stone-700 shadow-xs hover:bg-stone-50 disabled:opacity-50"
                title="重新整理書庫並同步進度"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${scanning || syncStatus === 'syncing' ? 'animate-spin' : ''}`}
                />
                <span className="hidden sm:inline">同步</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowSettings(true)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-stone-200 bg-white px-3 py-2 text-xs font-medium text-stone-700 shadow-xs hover:bg-stone-50"
              aria-label="設定"
            >
              <Settings className="h-4 w-4" />
              <span className="hidden sm:inline">設定</span>
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl space-y-6 px-4 py-6 sm:px-6 sm:py-8">
        {/* Error alert */}
        {driveError && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-700"
          >
            <span>{driveError}</span>
            {!driveConnected && (
              <button
                type="button"
                onClick={handleSignIn}
                className="rounded-lg bg-red-600 px-3 py-1 font-medium text-white hover:bg-red-700"
              >
                重新登入
              </button>
            )}
          </div>
        )}

        {/* Continue reading banner */}
        {recentProgress && recentBook && !activeSeries && (
          <section className="overflow-hidden rounded-3xl border border-stone-200/80 bg-white/95 p-5 shadow-sm shadow-stone-900/5 sm:p-6">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex min-w-0 flex-1 items-center gap-4">
                <div className="relative h-22 w-15 shrink-0 overflow-hidden rounded-xl shadow-md shadow-stone-900/15">
                  {recentBook.coverDataUrl ? (
                    <img
                      src={recentBook.coverDataUrl}
                      alt={recentBook.displayTitle}
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div
                      className={`h-full w-full bg-gradient-to-br ${colorForKey(recentBook.id)}`}
                    />
                  )}
                  <div aria-hidden="true" className="book-cover-spine pointer-events-none absolute inset-0" />
                </div>
                <div className="min-w-0 flex-1">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-amber-700">
                    繼續閱讀
                  </span>
                  <h2 className="font-serif-tc truncate text-lg font-bold text-stone-900 sm:text-xl">
                    {recentBook.displayTitle}
                  </h2>
                  <p className="mt-0.5 truncate text-xs text-stone-500">
                    {recentBook.folderName !== '單本小說' ? `${recentBook.folderName}・` : ''}
                    {recentProgress.chapterTitle ? `${recentProgress.chapterTitle}・` : ''}
                    {(recentProgress.percentage * 100).toFixed(1)}%
                  </p>
                  <div className="mt-2.5 h-1.5 max-w-xs overflow-hidden rounded-full bg-stone-100">
                    <div
                      className="h-full rounded-full bg-amber-500 transition-[width] duration-300"
                      style={{ width: `${Math.min(100, Math.max(2, recentProgress.percentage * 100))}%` }}
                    />
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => handleOpenBook(recentBook)}
                className="inline-flex shrink-0 items-center justify-center gap-2 rounded-xl bg-stone-900 px-5 py-2.5 text-sm font-medium text-white shadow-xs transition hover:bg-stone-800"
              >
                <BookOpen className="h-4 w-4" />
                接著看
              </button>
            </div>
          </section>
        )}

        {/* Offline reconnect banner */}
        {!driveConnected && (
          <section className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-amber-200/80 bg-amber-50/70 px-5 py-4">
            <div className="flex items-start gap-3">
              <HardDrive className="mt-0.5 h-5 w-5 shrink-0 text-amber-700" />
              <div className="text-xs text-amber-950">
                <p className="font-semibold">
                  目前為離線模式：已保存的書籍可直接閱讀，登入 Google 後會自動同步進度與新書清單
                </p>
              </div>
            </div>
            <GoogleAuthorizeButton
              onClick={handleSignIn}
              disabled={signingIn}
              label={signingIn ? '登入中...' : '登入並同步'}
              className="px-4 py-2 text-xs"
            />
          </section>
        )}

        {/* Root folder setup prompt */}
        {driveConnected && !settings.rootFolderId && (
          <section className="flex flex-col items-center justify-center rounded-3xl border border-dashed border-stone-300 bg-white/70 px-6 py-14 text-center">
            <FolderOpen className="mb-3 h-10 w-10 text-amber-600" />
            <h2 className="text-base font-semibold text-stone-900">尚未設定書庫主資料夾</h2>
            <p className="mt-1 max-w-md text-xs text-stone-500">
              請選擇你存放小說的主資料夾。在主資料夾裡為每部小說建立子資料夾（例如「小說A/第一卷.epub」），書架就會自動整理好！
            </p>
            <button
              type="button"
              onClick={() => setShowFolderPicker(true)}
              className="mt-5 inline-flex items-center gap-2 rounded-xl bg-stone-900 px-5 py-2.5 text-sm font-medium text-white shadow-xs hover:bg-stone-800"
            >
              <FolderOpen className="h-4 w-4" />
              選擇主資料夾
            </button>
          </section>
        )}

        {/* Search & filter bar */}
        {(libraryBooks.length > 0 || settings.rootFolderId) && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="relative min-w-[200px] max-w-sm flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-stone-400" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="搜尋書名、系列或作者..."
                className="w-full rounded-xl border border-stone-200 bg-white py-2 pl-9 pr-3 text-sm text-stone-800 placeholder:text-stone-400 focus:border-amber-500 focus:outline-none"
              />
            </div>

            <div className="flex items-center gap-1 rounded-xl border border-stone-200 bg-white p-1 text-xs font-medium">
              <button
                type="button"
                onClick={() => setFilterMode('all')}
                className={`rounded-lg px-3 py-1.5 transition ${
                  filterMode === 'all' ? 'bg-stone-900 text-white' : 'text-stone-600 hover:bg-stone-100'
                }`}
              >
                全部 ({libraryBooks.length})
              </button>
              <button
                type="button"
                onClick={() => setFilterMode('cached')}
                className={`rounded-lg px-3 py-1.5 transition ${
                  filterMode === 'cached'
                    ? 'bg-stone-900 text-white'
                    : 'text-stone-600 hover:bg-stone-100'
                }`}
              >
                已保存 ({cachedMeta.length})
              </button>
            </div>
          </div>
        )}

        {/* Series drill-down view */}
        {activeSeries ? (
          <section className="space-y-4">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setActiveFolderId(null)}
                className="inline-flex items-center gap-1 rounded-xl px-2.5 py-1.5 text-sm font-medium text-stone-600 hover:bg-stone-200/70 hover:text-stone-900"
              >
                <ArrowLeft className="h-4 w-4" />
                所有小說
              </button>
              <span className="text-stone-300">/</span>
              <h2 className="font-serif-tc text-lg font-bold text-stone-900">
                {activeSeries.folderName}
              </h2>
              <span className="rounded-full bg-stone-200 px-2 py-0.5 text-xs text-stone-600">
                {activeSeries.books.length} 本
              </span>
            </div>
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
              {activeSeries.books.map(renderBookCard)}
            </div>
          </section>
        ) : (
          <>
            {/* Novel subfolders (series) */}
            {seriesList.length > 0 && (
              <section className="space-y-3">
                <h2 className="text-sm font-semibold text-stone-700">小說系列資料夾</h2>
                <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
                  {seriesList.map((series) => {
                    const firstCover = series.books.find((b) => b.coverDataUrl)?.coverDataUrl;
                    const cachedCount = series.books.filter((b) => b.isCached).length;
                    return (
                      <button
                        key={series.folderId}
                        type="button"
                        onClick={() => setActiveFolderId(series.folderId)}
                        className="group flex flex-col overflow-hidden rounded-2xl border border-stone-200/80 bg-white/95 text-left shadow-xs transition duration-200 hover:-translate-y-1 hover:shadow-lg hover:shadow-stone-900/10"
                      >
                        <div className="relative aspect-[2/3] w-full overflow-hidden bg-stone-100">
                          {firstCover ? (
                            <img
                              src={firstCover}
                              alt={series.folderName}
                              className="h-full w-full object-cover transition duration-300 group-hover:scale-[1.03]"
                            />
                          ) : (
                            <div
                              className={`flex h-full w-full flex-col justify-between bg-gradient-to-br p-3.5 text-white ${colorForKey(series.folderId)}`}
                            >
                              <div className="flex h-full flex-col justify-between rounded-lg border border-white/15 p-3">
                                <FolderOpen className="h-5 w-5 text-amber-300/90" />
                                <p className="font-serif-tc line-clamp-4 text-base font-bold leading-snug">
                                  {series.folderName}
                                </p>
                                <span className="text-[11px] text-white/70">
                                  {series.books.length} 本 EPUB
                                </span>
                              </div>
                            </div>
                          )}
                          <div aria-hidden="true" className="book-cover-spine pointer-events-none absolute inset-0" />
                          <span className="absolute right-2 top-2 rounded-full bg-black/65 px-2 py-0.5 text-[10px] font-medium text-white backdrop-blur-md">
                            {series.books.length} 卷
                          </span>
                        </div>
                        <div className="p-3">
                          <p className="line-clamp-2 text-sm font-semibold text-stone-900 group-hover:text-amber-800">
                            {series.folderName}
                          </p>
                          <p className="mt-1 text-[11px] text-stone-500">
                            {cachedCount > 0 ? `已保存 ${cachedCount} / ${series.books.length} 本` : '點擊展開'}
                          </p>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </section>
            )}

            {/* Standalone EPUBs directly in root folder */}
            {standaloneBooks.length > 0 && (
              <section className="space-y-3">
                <h2 className="text-sm font-semibold text-stone-700">單本小說</h2>
                <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
                  {standaloneBooks.map(renderBookCard)}
                </div>
              </section>
            )}

            {/* Empty library state */}
            {!scanning &&
              settings.rootFolderId &&
              driveConnected &&
              filteredBooks.length === 0 && (
                <div className="rounded-3xl border border-dashed border-stone-300 bg-white/60 py-14 text-center text-sm text-stone-500">
                  {searchQuery || filterMode === 'cached'
                    ? '找不到符合條件的書籍。'
                    : '目前主資料夾中還沒有 .epub 檔案，拖曳檔案進去後點右上角「同步」即可！'}
                </div>
              )}

            {scanning && libraryBooks.length === 0 && (
              <div className="flex items-center justify-center gap-2 py-16 text-sm text-stone-500">
                <Loader2 className="h-5 w-5 animate-spin" />
                正在掃描你的小說資料夾...
              </div>
            )}
          </>
        )}
      </main>

      {/* Download overlay */}
      {downloading && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-xs rounded-2xl bg-white p-6 text-center shadow-2xl">
            <Loader2 className="mx-auto h-7 w-7 animate-spin text-amber-600" />
            <p className="mt-3 line-clamp-2 text-sm font-semibold text-stone-900">
              正在下載並保存
            </p>
            <p className="mt-1 line-clamp-1 text-xs text-stone-500">{downloading.title}</p>
            <div className="mt-4 h-2 w-full overflow-hidden rounded-full bg-stone-100">
              <div
                className="h-full bg-amber-500 transition-all"
                style={{
                  width:
                    downloading.total > 0
                      ? `${Math.min(100, Math.round((downloading.loaded / downloading.total) * 100))}%`
                      : '40%',
                }}
              />
            </div>
            <p className="mt-2 text-[11px] tabular-nums text-stone-500">
              {downloading.total > 0
                ? `${formatBytes(downloading.loaded)} / ${formatBytes(downloading.total)}`
                : `${formatBytes(downloading.loaded)}`}
            </p>
            <button
              type="button"
              onClick={handleCancelDownload}
              className="mt-4 inline-flex items-center justify-center rounded-xl border border-stone-200 px-4 py-1.5 text-xs font-medium text-stone-600 transition hover:bg-stone-100 hover:text-stone-900"
            >
              取消下載
            </button>
          </div>
        </div>
      )}

      {/* Modals */}
      <FolderPickerModal
        isOpen={showFolderPicker}
        onClose={() => setShowFolderPicker(false)}
        onSelect={handleSelectRootFolder}
        currentFolderId={settings.rootFolderId}
      />

      <SettingsModal
        isOpen={showSettings}
        onClose={() => setShowSettings(false)}
        userEmail={userProfile?.email || ''}
        userName={userProfile?.name || ''}
        rootFolderName={settings.rootFolderName}
        driveConnected={driveConnected}
        syncStatus={syncStatus}
        onConnectDrive={handleSignIn}
        onChangeFolder={() => setShowFolderPicker(true)}
        onSignOut={handleSignOut}
        cachedBooks={cachedMeta}
        onDeleteCachedBook={handleDeleteCachedBook}
        onClearAllCache={handleClearAllCache}
      />
    </div>
  );
}
