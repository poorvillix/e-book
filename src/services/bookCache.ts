import {
  CachedBookMeta,
  CachedBookRecord,
  DEFAULT_READER_SETTINGS,
  EMPTY_SYNC_STATE,
  SyncState,
} from '../types';

const DB_NAME = 'inkpage-epub-cache-v1';
const DB_VERSION = 2;
const STORE_BOOKS = 'books';
const STORE_STATE = 'state';
const STATE_KEY_LEGACY = 'syncState';
const LAST_ACCOUNT_KEY = 'lastAccountEmail';

function stateKeyForAccount(accountEmail?: string | null): string {
  const normalized = accountEmail?.trim().toLowerCase();
  return normalized ? `syncState:${normalized}` : STATE_KEY_LEGACY;
}

function openCacheDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_BOOKS)) {
        db.createObjectStore(STORE_BOOKS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_STATE)) {
        db.createObjectStore(STORE_STATE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Failed to open IndexedDB'));
  });
}

function toMeta(record: CachedBookRecord): CachedBookMeta {
  return {
    id: record.id,
    name: record.name,
    folderId: record.folderId,
    folderName: record.folderName,
    size: record.size,
    modifiedTime: record.modifiedTime,
    cachedAt: record.cachedAt,
    title: record.title,
    author: record.author,
    coverDataUrl: record.coverDataUrl,
    hasLocations: Boolean(record.locationsJson),
    ownerEmail: record.ownerEmail,
  };
}

export async function listCachedBooks(accountEmail?: string | null): Promise<CachedBookMeta[]> {
  const db = await openCacheDb();
  const normalized = accountEmail?.trim().toLowerCase() || '';
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_BOOKS, 'readonly');
    const req = tx.objectStore(STORE_BOOKS).getAll();
    req.onsuccess = () => {
      const rows = (req.result as CachedBookRecord[]) || [];
      const filtered = normalized
        ? rows.filter((r) => !r.ownerEmail || r.ownerEmail.toLowerCase() === normalized)
        : rows;
      resolve(filtered.map(toMeta));
    };
    req.onerror = () => reject(req.error);
  });
}

export async function getCachedBook(id: string): Promise<CachedBookRecord | null> {
  const db = await openCacheDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_BOOKS, 'readonly');
    const req = tx.objectStore(STORE_BOOKS).get(id);
    req.onsuccess = () => resolve((req.result as CachedBookRecord) || null);
    req.onerror = () => reject(req.error);
  });
}

export async function saveCachedBook(record: CachedBookRecord): Promise<void> {
  const db = await openCacheDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_BOOKS, 'readwrite');
    tx.objectStore(STORE_BOOKS).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function updateCachedBookMeta(
  id: string,
  patch: Partial<Pick<CachedBookRecord, 'title' | 'author' | 'coverDataUrl' | 'locationsJson'>>
): Promise<void> {
  const existing = await getCachedBook(id);
  if (!existing) return;
  await saveCachedBook({ ...existing, ...patch });
}

export async function deleteCachedBook(id: string): Promise<void> {
  const db = await openCacheDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_BOOKS, 'readwrite');
    tx.objectStore(STORE_BOOKS).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function clearAllCachedBooks(accountEmail?: string | null): Promise<void> {
  const db = await openCacheDb();
  const normalized = accountEmail?.trim().toLowerCase() || '';
  if (!normalized) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_BOOKS, 'readwrite');
      tx.objectStore(STORE_BOOKS).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
  const rows = await listCachedBooks(normalized);
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_BOOKS, 'readwrite');
    const store = tx.objectStore(STORE_BOOKS);
    for (const row of rows) {
      store.delete(row.id);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getLastAccountEmail(): Promise<string | null> {
  const db = await openCacheDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_STATE, 'readonly');
    const req = tx.objectStore(STORE_STATE).get(LAST_ACCOUNT_KEY);
    req.onsuccess = () => resolve(typeof req.result === 'string' && req.result ? req.result : null);
    req.onerror = () => reject(req.error);
  });
}

export async function setLastAccountEmail(email: string | null): Promise<void> {
  const db = await openCacheDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_STATE, 'readwrite');
    const store = tx.objectStore(STORE_STATE);
    if (email) {
      store.put(email.trim().toLowerCase(), LAST_ACCOUNT_KEY);
    } else {
      store.delete(LAST_ACCOUNT_KEY);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

const LOCAL_STATE_STORAGE_KEY = 'inkpage_local_state_v1';
const LAST_OPEN_BOOK_STORAGE_KEY = 'inkpage_last_open_book_v1';

function normalizeSyncState(parsed: Partial<SyncState> | undefined): SyncState {
  if (!parsed) {
    return {
      ...EMPTY_SYNC_STATE,
      settings: { ...DEFAULT_READER_SETTINGS },
      progress: {},
      bookmarks: [],
      deletedBookmarkIds: [],
    };
  }
  return {
    version: 1,
    settings: { ...DEFAULT_READER_SETTINGS, ...(parsed.settings || {}) },
    progress: parsed.progress && typeof parsed.progress === 'object' ? parsed.progress : {},
    bookmarks: Array.isArray(parsed.bookmarks) ? parsed.bookmarks : [],
    deletedBookmarkIds: Array.isArray(parsed.deletedBookmarkIds) ? parsed.deletedBookmarkIds : [],
    updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
  };
}

export function loadLocalSyncStateSync(): SyncState | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(LOCAL_STATE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SyncState>;
    return normalizeSyncState(parsed);
  } catch {
    return null;
  }
}

export function saveLocalSyncStateSync(state: SyncState): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LOCAL_STATE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota / private browsing errors; IndexedDB backup still runs.
  }
}

export function getLastOpenBookId(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const id = window.localStorage.getItem(LAST_OPEN_BOOK_STORAGE_KEY);
    return id && id.trim() ? id.trim() : null;
  } catch {
    return null;
  }
}

export function setLastOpenBookId(bookId: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (bookId) {
      window.localStorage.setItem(LAST_OPEN_BOOK_STORAGE_KEY, bookId);
    } else {
      window.localStorage.removeItem(LAST_OPEN_BOOK_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors.
  }
}

export async function loadLocalSyncState(
  accountEmail?: string | null,
  allowLegacyFallback = false
): Promise<SyncState> {
  const fromLocalStorage = loadLocalSyncStateSync();

  let fromIdb: SyncState | null = null;
  try {
    const db = await openCacheDb();
    const key = stateKeyForAccount(accountEmail);
    fromIdb = await new Promise<SyncState | null>((resolve, reject) => {
      const tx = db.transaction(STORE_STATE, 'readonly');
      const store = tx.objectStore(STORE_STATE);
      const req = store.get(key);
      req.onsuccess = () => {
        const parsed = req.result as Partial<SyncState> | undefined;
        if (parsed) {
          resolve(normalizeSyncState(parsed));
          return;
        }
        if (!allowLegacyFallback) {
          resolve(null);
          return;
        }
        const legacyReq = store.get(STATE_KEY_LEGACY);
        legacyReq.onsuccess = () => {
          const legacyParsed = legacyReq.result as Partial<SyncState> | undefined;
          resolve(legacyParsed ? normalizeSyncState(legacyParsed) : null);
        };
        legacyReq.onerror = () => reject(legacyReq.error);
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    fromIdb = null;
  }

  let best: SyncState;
  if (fromLocalStorage && fromIdb) {
    best = fromLocalStorage.updatedAt >= fromIdb.updatedAt ? fromLocalStorage : fromIdb;
  } else if (fromLocalStorage) {
    best = fromLocalStorage;
  } else if (fromIdb) {
    best = fromIdb;
  } else {
    best = normalizeSyncState(undefined);
  }

  // Keep localStorage seeded so future loads and synchronous writes stay consistent.
  if (best.updatedAt > 0 && (!fromLocalStorage || best.updatedAt > fromLocalStorage.updatedAt)) {
    saveLocalSyncStateSync(best);
  }

  return best;
}

export async function saveLocalSyncState(
  state: SyncState,
  accountEmail?: string | null
): Promise<void> {
  saveLocalSyncStateSync(state);
  const db = await openCacheDb();
  const key = stateKeyForAccount(accountEmail);
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_STATE, 'readwrite');
    tx.objectStore(STORE_STATE).put(state, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, i);
  return `${val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[i]}`;
}
