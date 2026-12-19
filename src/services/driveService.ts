import { DriveBookFile, DriveFolder } from '../types';
import { clearAccessToken, fetchWorkspaceApi, getAccessToken } from './googleAuth';

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

interface RawDriveFile {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
}

interface DriveListResponse {
  files?: RawDriveFile[];
  nextPageToken?: string;
}

async function listAllFiles(q: string, orderBy = 'name'): Promise<RawDriveFile[]> {
  const results: RawDriveFile[] = [];
  let pageToken: string | undefined;

  do {
    const params = new URLSearchParams({
      q,
      fields: 'nextPageToken,files(id,name,mimeType,size,modifiedTime)',
      orderBy,
      pageSize: '200',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (pageToken) params.set('pageToken', pageToken);

    const data = await fetchWorkspaceApi<DriveListResponse>(
      `${DRIVE_API}/files?${params.toString()}`,
      {},
      { interactive: false }
    );
    if (data.files) results.push(...data.files);
    pageToken = data.nextPageToken;
  } while (pageToken);

  return results;
}

export async function listChildFolders(
  parentId: string,
  mode: 'my-drive' | 'shared' = 'my-drive'
): Promise<DriveFolder[]> {
  const safeParent = parentId.replace(/'/g, "\\'");
  const q =
    mode === 'shared' && parentId === 'root'
      ? `sharedWithMe = true and mimeType = '${FOLDER_MIME}' and trashed = false`
      : `'${safeParent}' in parents and mimeType = '${FOLDER_MIME}' and trashed = false`;

  const files = await listAllFiles(q, 'name');
  return files.map((f) => ({
    id: f.id,
    name: f.name,
    modifiedTime: f.modifiedTime,
  }));
}

export async function getFolderInfo(folderId: string): Promise<DriveFolder> {
  const cleanId = extractFolderIdFromInput(folderId);
  const data = await fetchWorkspaceApi<RawDriveFile>(
    `${DRIVE_API}/files/${encodeURIComponent(cleanId)}?fields=id,name,mimeType&supportsAllDrives=true`,
    {},
    { interactive: false }
  );
  if (data.mimeType !== FOLDER_MIME) {
    throw new Error('這個連結或 ID 不是一個資料夾。');
  }
  return { id: data.id, name: data.name };
}

export function extractFolderIdFromInput(input: string): string {
  const trimmed = input.trim();
  const match = trimmed.match(/\/folders\/([a-zA-Z0-9_-]+)/);
  if (match) return match[1];
  const idParam = trimmed.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (idParam) return idParam[1];
  return trimmed;
}

function isEpubFile(file: RawDriveFile): boolean {
  return (
    file.mimeType === 'application/epub+zip' ||
    file.name.toLowerCase().endsWith('.epub')
  );
}

/**
 * Scans the root folder for:
 * 1. Direct .epub files (grouped under standalone/single books).
 * 2. Immediate subfolders (each treated as a novel/series) and all .epub files inside them.
 */
export async function scanLibraryFolder(rootFolderId: string): Promise<{
  books: DriveBookFile[];
  subfolders: DriveFolder[];
}> {
  const safeRoot = rootFolderId.replace(/'/g, "\\'");
  const rootItems = await listAllFiles(`'${safeRoot}' in parents and trashed = false`, 'name');

  const subfolders: DriveFolder[] = [];
  const books: DriveBookFile[] = [];

  for (const item of rootItems) {
    if (item.mimeType === FOLDER_MIME) {
      subfolders.push({ id: item.id, name: item.name, modifiedTime: item.modifiedTime });
    } else if (isEpubFile(item)) {
      books.push({
        id: item.id,
        name: item.name,
        size: Number(item.size || 0),
        modifiedTime: item.modifiedTime || '',
        folderId: '__root__',
        folderName: '單本小說',
      });
    }
  }

  // Fetch EPUBs inside each novel subfolder in parallel (batches of 6 to avoid bursting).
  const batchSize = 6;
  for (let i = 0; i < subfolders.length; i += batchSize) {
    const batch = subfolders.slice(i, i + batchSize);
    const batchResults = await Promise.all(
      batch.map(async (folder) => {
        const safeId = folder.id.replace(/'/g, "\\'");
        const children = await listAllFiles(
          `'${safeId}' in parents and trashed = false`,
          'name'
        );
        return children.filter(isEpubFile).map<DriveBookFile>((file) => ({
          id: file.id,
          name: file.name,
          size: Number(file.size || 0),
          modifiedTime: file.modifiedTime || '',
          folderId: folder.id,
          folderName: folder.name,
        }));
      })
    );
    for (const list of batchResults) {
      books.push(...list);
    }
  }

  return { books, subfolders };
}

export async function downloadEpubFile(
  fileId: string,
  onProgress?: (loaded: number, total: number) => void,
  signal?: AbortSignal
): Promise<ArrayBuffer> {
  const token = await getAccessToken({ interactive: false });
  const url = `${DRIVE_API}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal,
  });

  if (res.status === 401) {
    clearAccessToken();
    throw new Error('401 Unauthorized: Google 雲端硬碟授權已過期，請重新連接。');
  }
  if (!res.ok) {
    throw new Error(`下載失敗 (${res.status})`);
  }

  const contentLength = Number(res.headers.get('content-length') || 0);
  if (!res.body || !onProgress) {
    return res.arrayBuffer();
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw new DOMException('Download aborted', 'AbortError');
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        loaded += value.byteLength;
        onProgress(loaded, contentLength);
      }
    }
  } catch (err) {
    if (signal?.aborted) {
      await reader.cancel().catch(() => {});
    }
    throw err;
  }

  const combined = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined.buffer;
}
