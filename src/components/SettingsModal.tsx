import React, { useState } from 'react';
import {
  CheckCircle2,
  CloudOff,
  FolderCog,
  HardDriveDownload,
  Loader2,
  LogOut,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { CachedBookMeta } from '../types';
import { formatBytes } from '../services/bookCache';
import { stripEpubExtension } from '../services/epubMeta';
import { GoogleAuthorizeButton } from './GoogleButton';

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  userEmail: string;
  userName: string;
  rootFolderName: string;
  driveConnected: boolean;
  syncStatus: 'idle' | 'syncing' | 'synced' | 'offline' | 'error';
  onConnectDrive: () => void;
  onChangeFolder: () => void;
  onSignOut: () => void;
  cachedBooks: CachedBookMeta[];
  onDeleteCachedBook: (id: string) => Promise<void>;
  onClearAllCache: () => Promise<void>;
}

export function SettingsModal({
  isOpen,
  onClose,
  userEmail,
  userName,
  rootFolderName,
  driveConnected,
  syncStatus,
  onConnectDrive,
  onChangeFolder,
  onSignOut,
  cachedBooks,
  onDeleteCachedBook,
  onClearAllCache,
}: SettingsModalProps) {
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  if (!isOpen) return null;

  const totalBytes = cachedBooks.reduce((sum, b) => sum + (b.size || 0), 0);

  const handleDeleteOne = async (id: string) => {
    setBusyId(id);
    try {
      await onDeleteCachedBook(id);
    } finally {
      setBusyId(null);
    }
  };

  const handleClearAll = async () => {
    setBusyId('__all__');
    try {
      await onClearAllCache();
      setConfirmClearAll(false);
    } finally {
      setBusyId(null);
    }
  };

  const renderSyncBadge = () => {
    if (syncStatus === 'syncing') {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-medium text-amber-800">
          <Loader2 className="h-3 w-3 animate-spin" />
          同步進度中
        </span>
      );
    }
    if (syncStatus === 'synced') {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-medium text-emerald-800">
          <CheckCircle2 className="h-3 w-3" />
          已同步至雲端
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-stone-200 px-2.5 py-0.5 text-[11px] font-medium text-stone-700">
        <CloudOff className="h-3 w-3" />
        本機離線模式
      </span>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-title"
    >
      <div className="flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-stone-200 bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-stone-200 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <h2 id="settings-title" className="text-base font-semibold text-stone-900">
              設定與離線快取
            </h2>
            {renderSyncBadge()}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-stone-500 hover:bg-stone-100 hover:text-stone-800"
            aria-label="關閉"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {/* Account */}
          <section className="rounded-xl border border-stone-200 bg-stone-50/70 p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-stone-900">
                  {userName || (driveConnected ? '已登入 Google 帳號' : '尚未連接 Google 帳號')}
                </p>
                <p className="truncate text-xs text-stone-500">
                  {userEmail
                    ? driveConnected
                      ? userEmail
                      : `${userEmail}（雲端連線已休眠，可離線閱讀）`
                    : '目前僅瀏覽這台裝置已保存的書籍'}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {!driveConnected && (
                  <GoogleAuthorizeButton
                    onClick={onConnectDrive}
                    label={userEmail ? '重新連線' : '登入 Google'}
                    className="shrink-0 px-3 py-1.5 text-xs"
                  />
                )}
                {(driveConnected || Boolean(userEmail)) && (
                  <button
                    type="button"
                    onClick={onSignOut}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-100"
                  >
                    <LogOut className="h-3.5 w-3.5" />
                    登出
                  </button>
                )}
              </div>
            </div>
            <p className="mt-2.5 text-xs text-stone-500">
              你的閱讀進度、書籤與排版偏好只會儲存在「你自己」的 Google 雲端硬碟專屬隱藏空間裡，不同帳號登入完全獨立、互不影響。
            </p>
          </section>

          {/* Drive folder */}
          <section className="space-y-2.5">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-stone-500">
              <FolderCog className="h-3.5 w-3.5" />
              Google 雲端硬碟書庫
            </h3>
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-stone-200 p-3.5">
              <div className="min-w-0">
                <p className="text-xs text-stone-500">目前主資料夾</p>
                <p className="truncate text-sm font-medium text-stone-900">
                  {rootFolderName || '尚未設定'}
                </p>
              </div>
              {driveConnected ? (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onChangeFolder();
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-stone-800"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  {rootFolderName ? '更換資料夾' : '選擇資料夾'}
                </button>
              ) : (
                <span className="text-xs text-stone-400">登入後可更換</span>
              )}
            </div>
          </section>

          {/* Offline cache */}
          <section className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-stone-500">
                <HardDriveDownload className="h-3.5 w-3.5" />
                本機已保存書籍（{cachedBooks.length} 本・{formatBytes(totalBytes)}）
              </h3>
              {cachedBooks.length > 0 && !confirmClearAll && (
                <button
                  type="button"
                  onClick={() => setConfirmClearAll(true)}
                  className="text-xs font-medium text-red-600 hover:underline"
                >
                  全部清除
                </button>
              )}
            </div>

            {confirmClearAll && (
              <div
                role="dialog"
                aria-modal="true"
                className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-800"
              >
                <p className="font-medium">
                  確定要移除本機所有 {cachedBooks.length} 本快取書籍嗎？（不會刪除雲端硬碟原檔與閱讀進度）
                </p>
                <div className="mt-2.5 flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setConfirmClearAll(false)}
                    className="rounded-lg bg-white px-2.5 py-1 font-medium text-stone-700 ring-1 ring-stone-200 hover:bg-stone-50"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={handleClearAll}
                    disabled={busyId === '__all__'}
                    className="rounded-lg bg-red-600 px-2.5 py-1 font-medium text-white hover:bg-red-700 disabled:opacity-50"
                  >
                    {busyId === '__all__' ? '清除中...' : '確認清除'}
                  </button>
                </div>
              </div>
            )}

            {cachedBooks.length === 0 ? (
              <div className="rounded-xl border border-dashed border-stone-200 py-6 text-center text-xs text-stone-400">
                尚未下載任何書籍到這台裝置。開啟書籍後會自動保存。
              </div>
            ) : (
              <ul className="divide-y divide-stone-100 rounded-xl border border-stone-200">
                {cachedBooks.map((book) => (
                  <li key={book.id} className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-stone-800">
                        {book.title || stripEpubExtension(book.name)}
                      </p>
                      <p className="truncate text-xs text-stone-500">
                        {book.folderName}・{formatBytes(book.size)}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleDeleteOne(book.id)}
                      disabled={busyId === book.id}
                      className="rounded-lg p-1.5 text-stone-400 hover:bg-red-50 hover:text-red-600 disabled:opacity-40"
                      title="移除此本快取"
                      aria-label={`移除 ${book.title || book.name} 快取`}
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>

        <div className="border-t border-stone-100 bg-stone-50/60 px-5 py-2.5 text-center text-[11px] tabular-nums text-stone-400">
          版本 v{__APP_VERSION__} ({__BUILD_HASH__}) ·{' '}
          {new Date(__BUILD_TIME__).toLocaleString('zh-TW', {
            timeZone: 'Asia/Taipei',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
          })}
        </div>
      </div>
    </div>
  );
}
