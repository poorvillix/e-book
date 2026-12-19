export type ReaderTheme = 'light' | 'sepia' | 'sage' | 'dark' | 'oled';
export type FontFamily = 'serif' | 'sans';
export type FlowMode = 'paginated' | 'scrolled';
export type WritingMode = 'horizontal' | 'vertical';
export type SpreadMode = 'auto' | 'none';
export type PageTurnEffect = 'flip' | 'cover' | 'curl' | 'slide' | 'none';
export type PageMargin = 'narrow' | 'normal' | 'wide';

export interface UserProfile {
  name: string;
  email: string;
  picture?: string;
}

export interface ReaderSettings {
  rootFolderId: string;
  rootFolderName: string;
  theme: ReaderTheme;
  fontSize: number;
  lineHeight: number;
  fontFamily: FontFamily;
  flowMode: FlowMode;
  writingMode: WritingMode;
  spreadMode: SpreadMode;
  pageTurnEffect: PageTurnEffect;
  marginSize?: PageMargin;
  showHeaderFooter?: boolean;
  updatedAt: number;
}

export const DEFAULT_READER_SETTINGS: ReaderSettings = {
  rootFolderId: '',
  rootFolderName: '',
  theme: 'sepia',
  fontSize: 19,
  lineHeight: 1.8,
  fontFamily: 'serif',
  flowMode: 'paginated',
  writingMode: 'horizontal',
  spreadMode: 'auto',
  pageTurnEffect: 'flip',
  marginSize: 'normal',
  showHeaderFooter: true,
  updatedAt: 0,
};

export interface ReadingProgress {
  bookId: string;
  bookTitle: string;
  folderName: string;
  cfi: string;
  percentage: number;
  chapterTitle: string;
  updatedAt: number;
}

export interface BookmarkItem {
  id: string;
  bookId: string;
  cfi: string;
  label: string;
  chapterTitle: string;
  percentage: number;
  createdAt: number;
}

export interface SyncState {
  version: 1;
  settings: ReaderSettings;
  progress: Record<string, ReadingProgress>;
  bookmarks: BookmarkItem[];
  deletedBookmarkIds?: string[];
  updatedAt: number;
}

export const EMPTY_SYNC_STATE: SyncState = {
  version: 1,
  settings: { ...DEFAULT_READER_SETTINGS },
  progress: {},
  bookmarks: [],
  deletedBookmarkIds: [],
  updatedAt: 0,
};

export interface DriveFolder {
  id: string;
  name: string;
  modifiedTime?: string;
}

export interface DriveBookFile {
  id: string;
  name: string;
  size: number;
  modifiedTime: string;
  folderId: string;
  folderName: string;
}

export interface CachedBookMeta {
  id: string;
  name: string;
  folderId: string;
  folderName: string;
  size: number;
  modifiedTime: string;
  cachedAt: number;
  title?: string;
  author?: string;
  coverDataUrl?: string;
  hasLocations?: boolean;
  ownerEmail?: string;
}

export interface CachedBookRecord extends CachedBookMeta {
  arrayBuffer: ArrayBuffer;
  locationsJson?: string;
}

export interface LibraryBook {
  id: string;
  fileName: string;
  displayTitle: string;
  author?: string;
  folderId: string;
  folderName: string;
  size: number;
  modifiedTime: string;
  isCached: boolean;
  needsUpdate: boolean;
  coverDataUrl?: string;
  inDrive: boolean;
}

export interface NovelSeries {
  folderId: string;
  folderName: string;
  books: LibraryBook[];
}
