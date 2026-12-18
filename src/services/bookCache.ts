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
const STATE_KEY = 'syncState';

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
  };
}

export async function listCachedBooks(): Promise<CachedBookMeta[]> {
  const db = await openCacheDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_BOOKS, 'readonly');
    const req = tx.objectStore(STORE_BOOKS).getAll();
    req.onsuccess = () => {
      const rows = (req.result as CachedBookRecord[]) || [];
      resolve(rows.map(toMeta));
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

export async function clearAllCachedBooks(): Promise<void> {
  const db = await openCacheDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_BOOKS, 'readwrite');
    tx.objectStore(STORE_BOOKS).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadLocalSyncState(): Promise<SyncState> {
  const db = await openCacheDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_STATE, 'readonly');
    const req = tx.objectStore(STORE_STATE).get(STATE_KEY);
    req.onsuccess = () => {
      const parsed = req.result as Partial<SyncState> | undefined;
      if (!parsed) {
        resolve({ ...EMPTY_SYNC_STATE, settings: { ...DEFAULT_READER_SETTINGS }, progress: {}, bookmarks: [], deletedBookmarkIds: [] });
        return;
      }
      resolve({
        version: 1,
        settings: { ...DEFAULT_READER_SETTINGS, ...(parsed.settings || {}) },
        progress: parsed.progress && typeof parsed.progress === 'object' ? parsed.progress : {},
        bookmarks: Array.isArray(parsed.bookmarks) ? parsed.bookmarks : [],
        deletedBookmarkIds: Array.isArray(parsed.deletedBookmarkIds) ? parsed.deletedBookmarkIds : [],
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
      });
    };
    req.onerror = () => reject(req.error);
  });
}

export async function saveLocalSyncState(state: SyncState): Promise<void> {
  const db = await openCacheDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_STATE, 'readwrite');
    tx.objectStore(STORE_STATE).put(state, STATE_KEY);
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
