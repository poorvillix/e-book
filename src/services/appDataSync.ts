import { BookmarkItem, DEFAULT_READER_SETTINGS, ReadingProgress, SyncState } from '../types';
import { clearAccessToken, fetchWorkspaceApi, getAccessToken } from './googleAuth';

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
// Distinct filename so it never collides with other apps sharing the same GCP project.
const STATE_FILENAME = 'inkpage-novel-reader-state.json';

let cachedAppDataFileId: string | null = null;

export function resetAppDataFileCache(): void {
  cachedAppDataFileId = null;
}

async function findStateFileId(): Promise<string | null> {
  if (cachedAppDataFileId) return cachedAppDataFileId;
  const params = new URLSearchParams({
    spaces: 'appDataFolder',
    q: `name = '${STATE_FILENAME}' and trashed = false`,
    fields: 'files(id,modifiedTime)',
    pageSize: '1',
  });
  const data = await fetchWorkspaceApi<{ files?: Array<{ id: string }> }>(
    `${DRIVE_API}/files?${params.toString()}`,
    {},
    { interactive: false }
  );
  const id = data.files?.[0]?.id || null;
  cachedAppDataFileId = id;
  return id;
}

export async function loadRemoteSyncState(): Promise<SyncState | null> {
  const fileId = await findStateFileId();
  if (!fileId) return null;

  const token = await getAccessToken({ interactive: false });
  const res = await fetch(`${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (res.status === 401) {
    clearAccessToken();
    throw new Error('401 Unauthorized: 登入授權已過期，請重新登入。');
  }
  if (res.status === 404) {
    cachedAppDataFileId = null;
    return null;
  }
  if (!res.ok) {
    throw new Error(`無法讀取雲端同步進度 (${res.status})`);
  }

  try {
    const parsed = (await res.json()) as Partial<SyncState>;
    return {
      version: 1,
      settings: {
        ...DEFAULT_READER_SETTINGS,
        ...(parsed.settings || {}),
      },
      progress: parsed.progress && typeof parsed.progress === 'object' ? parsed.progress : {},
      bookmarks: Array.isArray(parsed.bookmarks) ? parsed.bookmarks : [],
      deletedBookmarkIds: Array.isArray(parsed.deletedBookmarkIds) ? parsed.deletedBookmarkIds : [],
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

export async function saveRemoteSyncState(state: SyncState): Promise<void> {
  const token = await getAccessToken({ interactive: false });
  const fileId = await findStateFileId();
  const payload = JSON.stringify(state);

  if (fileId) {
    const res = await fetch(
      `${DRIVE_UPLOAD_API}/files/${encodeURIComponent(fileId)}?uploadType=media`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json; charset=UTF-8',
        },
        body: payload,
      }
    );
    if (res.status === 401) {
      clearAccessToken();
      throw new Error('401 Unauthorized: 登入授權已過期，請重新登入。');
    }
    if (res.status === 404) {
      cachedAppDataFileId = null;
    } else if (!res.ok) {
      throw new Error(`無法儲存雲端進度 (${res.status})`);
    } else {
      return;
    }
  }

  // Create new hidden file inside the signed-in user's appDataFolder.
  const boundary = `inkpage_boundary_${Date.now()}`;
  const metadata = JSON.stringify({
    name: STATE_FILENAME,
    parents: ['appDataFolder'],
    mimeType: 'application/json',
  });
  const body =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${metadata}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${payload}\r\n` +
    `--${boundary}--`;

  const res = await fetch(`${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body,
  });

  if (res.status === 401) {
    clearAccessToken();
    throw new Error('401 Unauthorized: 登入授權已過期，請重新登入。');
  }
  if (!res.ok) {
    throw new Error(`無法建立雲端進度檔 (${res.status})`);
  }
  const created = (await res.json()) as { id?: string };
  if (created.id) cachedAppDataFileId = created.id;
}

/**
 * Merges local (possibly offline-edited) state with remote appDataFolder state.
 * Newest timestamp wins per book progress and for settings; bookmarks merge by ID.
 */
export function mergeSyncStates(local: SyncState, remote: SyncState | null): {
  merged: SyncState;
  localHadNewer: boolean;
} {
  if (!remote) {
    return {
      merged: local,
      localHadNewer: local.updatedAt > 0,
    };
  }

  let localHadNewer = false;

  // Settings: newest updatedAt wins (but keep rootFolderId if the other side is blank and timestamp is 0).
  const settings =
    local.settings.updatedAt > remote.settings.updatedAt
      ? ((localHadNewer = true), local.settings)
      : remote.settings.updatedAt > local.settings.updatedAt
        ? remote.settings
        : local.settings.rootFolderId
          ? local.settings
          : remote.settings;

  // Per-book progress: newest updatedAt wins.
  const progress: Record<string, ReadingProgress> = { ...remote.progress };
  for (const [bookId, lp] of Object.entries(local.progress)) {
    const rp = remote.progress[bookId];
    if (!rp || lp.updatedAt > rp.updatedAt) {
      progress[bookId] = lp;
      localHadNewer = true;
    }
  }

  // Bookmarks: union by ID, minus tombstone deletions.
  const deletedSet = new Set<string>([
    ...(remote.deletedBookmarkIds || []),
    ...(local.deletedBookmarkIds || []),
  ]);
  if ((local.deletedBookmarkIds || []).some((id) => !(remote.deletedBookmarkIds || []).includes(id))) {
    localHadNewer = true;
  }

  const bmMap = new Map<string, BookmarkItem>();
  for (const bm of remote.bookmarks) {
    if (!deletedSet.has(bm.id)) bmMap.set(bm.id, bm);
  }
  for (const bm of local.bookmarks) {
    if (!deletedSet.has(bm.id) && !bmMap.has(bm.id)) {
      bmMap.set(bm.id, bm);
      localHadNewer = true;
    }
  }
  const bookmarks = Array.from(bmMap.values()).sort((a, b) => b.createdAt - a.createdAt);

  // Cap tombstone list to last 200 entries to keep JSON tiny.
  const deletedBookmarkIds = Array.from(deletedSet).slice(-200);

  return {
    merged: {
      version: 1,
      settings,
      progress,
      bookmarks,
      deletedBookmarkIds,
      updatedAt: Math.max(local.updatedAt, remote.updatedAt),
    },
    localHadNewer,
  };
}
