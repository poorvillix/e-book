import React, { useEffect, useState } from 'react';
import {
  Check,
  ChevronRight,
  Folder,
  FolderOpen,
  HardDrive,
  Link2,
  Loader2,
  Users,
  X,
} from 'lucide-react';
import { DriveFolder } from '../types';
import { getFolderInfo, listChildFolders } from '../services/driveService';

interface FolderPickerModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSelect: (folder: DriveFolder) => void;
  currentFolderId?: string;
}

interface Breadcrumb {
  id: string;
  name: string;
}

export function FolderPickerModal({
  isOpen,
  onClose,
  onSelect,
  currentFolderId,
}: FolderPickerModalProps) {
  const [mode, setMode] = useState<'my-drive' | 'shared'>('my-drive');
  const [breadcrumbs, setBreadcrumbs] = useState<Breadcrumb[]>([
    { id: 'root', name: '我的雲端硬碟' },
  ]);
  const [folders, setFolders] = useState<DriveFolder[]>([]);
  const [selected, setSelected] = useState<DriveFolder | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [urlInput, setUrlInput] = useState('');
  const [resolvingUrl, setResolvingUrl] = useState(false);

  const currentParent = breadcrumbs[breadcrumbs.length - 1];

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setSelected(null);
    listChildFolders(currentParent.id, mode)
      .then((list) => {
        if (!cancelled) setFolders(list);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : '無法讀取資料夾清單');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, currentParent.id, mode]);

  if (!isOpen) return null;

  const switchMode = (next: 'my-drive' | 'shared') => {
    setMode(next);
    setBreadcrumbs([{ id: 'root', name: next === 'my-drive' ? '我的雲端硬碟' : '與我共用' }]);
  };

  const enterFolder = (folder: DriveFolder) => {
    setBreadcrumbs((prev) => [...prev, { id: folder.id, name: folder.name }]);
  };

  const jumpToBreadcrumb = (index: number) => {
    setBreadcrumbs((prev) => prev.slice(0, index + 1));
  };

  const handleResolveUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!urlInput.trim()) return;
    setResolvingUrl(true);
    setError(null);
    try {
      const folder = await getFolderInfo(urlInput);
      onSelect(folder);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '找不到這個資料夾');
    } finally {
      setResolvingUrl(false);
    }
  };

  const handleConfirm = () => {
    if (selected) {
      onSelect(selected);
      onClose();
    } else if (currentParent.id !== 'root') {
      onSelect({ id: currentParent.id, name: currentParent.name });
      onClose();
    }
  };

  const canConfirm = Boolean(selected || currentParent.id !== 'root');
  const confirmLabel = selected
    ? `選擇「${selected.name}」`
    : currentParent.id !== 'root'
      ? `設目前「${currentParent.name}」為主資料夾`
      : '請選擇一個資料夾';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="folder-picker-title"
    >
      <div className="flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-stone-200 bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-stone-200 px-5 py-4">
          <div>
            <h2 id="folder-picker-title" className="text-base font-semibold text-stone-900">
              選擇書庫主資料夾
            </h2>
            <p className="mt-0.5 text-xs text-stone-500">
              每個子資料夾會視為一部小說，裡面可放一本或多本 .epub
            </p>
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

        {/* Source tabs */}
        <div className="flex gap-2 border-b border-stone-100 bg-stone-50/70 px-5 py-2.5">
          <button
            type="button"
            onClick={() => switchMode('my-drive')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
              mode === 'my-drive'
                ? 'bg-stone-900 text-white shadow-xs'
                : 'text-stone-600 hover:bg-stone-200/70'
            }`}
          >
            <HardDrive className="h-3.5 w-3.5" />
            我的雲端硬碟
          </button>
          <button
            type="button"
            onClick={() => switchMode('shared')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
              mode === 'shared'
                ? 'bg-stone-900 text-white shadow-xs'
                : 'text-stone-600 hover:bg-stone-200/70'
            }`}
          >
            <Users className="h-3.5 w-3.5" />
            與我共用
          </button>
        </div>

        {/* Breadcrumbs */}
        <div className="flex flex-wrap items-center gap-1 border-b border-stone-100 px-5 py-2 text-xs text-stone-600">
          {breadcrumbs.map((crumb, idx) => (
            <React.Fragment key={`${crumb.id}-${idx}`}>
              {idx > 0 && <ChevronRight className="h-3.5 w-3.5 text-stone-400" />}
              <button
                type="button"
                onClick={() => jumpToBreadcrumb(idx)}
                className={`rounded px-1.5 py-0.5 hover:bg-stone-100 ${
                  idx === breadcrumbs.length - 1 ? 'font-semibold text-stone-900' : ''
                }`}
              >
                {crumb.name}
              </button>
            </React.Fragment>
          ))}
        </div>

        {/* Folder list */}
        <div className="min-h-[220px] flex-1 overflow-y-auto px-3 py-2">
          {error && (
            <div
              role="alert"
              className="mx-2 my-2 rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700"
            >
              {error}
            </div>
          )}
          {loading ? (
            <div className="flex h-48 items-center justify-center gap-2 text-sm text-stone-500">
              <Loader2 className="h-4 w-4 animate-spin" />
              讀取資料夾中...
            </div>
          ) : folders.length === 0 ? (
            <div className="flex h-48 flex-col items-center justify-center text-center text-sm text-stone-400">
              <FolderOpen className="mb-2 h-8 w-8 text-stone-300" />
              <p>這裡沒有子資料夾</p>
              {currentParent.id !== 'root' && (
                <p className="mt-1 text-xs text-stone-500">你可以直接點下方按鈕設目前資料夾為主資料夾</p>
              )}
            </div>
          ) : (
            <ul className="space-y-1">
              {folders.map((folder) => {
                const isSelected = selected?.id === folder.id;
                const isCurrent = currentFolderId === folder.id;
                return (
                  <li key={folder.id}>
                    <div
                      className={`group flex items-center justify-between rounded-xl px-3 py-2.5 transition ${
                        isSelected
                          ? 'bg-amber-50 ring-1 ring-amber-400'
                          : 'hover:bg-stone-100/80'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => setSelected(isSelected ? null : folder)}
                        onDoubleClick={() => enterFolder(folder)}
                        className="flex min-w-0 flex-1 items-center gap-3 text-left"
                      >
                        <Folder
                          className={`h-5 w-5 shrink-0 ${
                            isSelected ? 'fill-amber-400 text-amber-600' : 'fill-amber-100 text-amber-600'
                          }`}
                        />
                        <span className="truncate text-sm font-medium text-stone-800">
                          {folder.name}
                        </span>
                        {isCurrent && (
                          <span className="shrink-0 rounded-full bg-stone-200 px-2 py-0.5 text-[10px] font-medium text-stone-700">
                            目前使用
                          </span>
                        )}
                      </button>
                      <div className="ml-2 flex items-center gap-1">
                        {isSelected && <Check className="h-4 w-4 text-amber-700" />}
                        <button
                          type="button"
                          onClick={() => enterFolder(folder)}
                          className="rounded-lg px-2 py-1 text-xs text-stone-500 hover:bg-stone-200/70 hover:text-stone-900"
                          title="進入資料夾"
                        >
                          開啟
                        </button>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Direct URL/ID paste */}
        <form
          onSubmit={handleResolveUrl}
          className="border-t border-stone-100 bg-stone-50/70 px-5 py-3"
        >
          <label className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-stone-600">
            <Link2 className="h-3.5 w-3.5" />
            或直接貼上資料夾連結／ID
          </label>
          <div className="flex gap-2">
            <input
              type="text"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder="https://drive.google.com/drive/folders/..."
              className="min-w-0 flex-1 rounded-xl border border-stone-300 bg-white px-3 py-1.5 text-xs text-stone-800 placeholder:text-stone-400 focus:border-amber-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={resolvingUrl || !urlInput.trim()}
              className="rounded-xl bg-stone-200 px-3 py-1.5 text-xs font-medium text-stone-800 hover:bg-stone-300 disabled:opacity-50"
            >
              {resolvingUrl ? '查詢中...' : '套用'}
            </button>
          </div>
        </form>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-stone-200 px-5 py-3.5">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl px-4 py-2 text-sm font-medium text-stone-600 hover:bg-stone-100"
          >
            取消
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={!canConfirm}
            className="rounded-xl bg-stone-900 px-4 py-2 text-sm font-medium text-white shadow-xs hover:bg-stone-800 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
