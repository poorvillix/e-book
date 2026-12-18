import ePub from 'epubjs';

async function blobToResizedDataUrl(blob: Blob, maxWidth = 360, quality = 0.8): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(blob);
    img.onload = () => {
      try {
        const scale = img.width > maxWidth ? maxWidth / img.width : 1;
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          URL.revokeObjectURL(url);
          reject(new Error('Canvas context unavailable'));
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        URL.revokeObjectURL(url);
        resolve(dataUrl);
      } catch (err) {
        URL.revokeObjectURL(url);
        reject(err);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Image load failed'));
    };
    img.src = url;
  });
}

export async function extractEpubMetadata(buffer: ArrayBuffer): Promise<{
  title?: string;
  author?: string;
  coverDataUrl?: string;
}> {
  // Pass a copy so epub.js does not detach the caller's ArrayBuffer.
  const copy = buffer.slice(0);
  const book = ePub(copy);
  try {
    await book.ready;
    const meta = await book.loaded.metadata;
    let coverDataUrl: string | undefined;
    try {
      const coverUrl = await book.coverUrl();
      if (coverUrl) {
        const res = await fetch(coverUrl);
        if (res.ok) {
          const blob = await res.blob();
          coverDataUrl = await blobToResizedDataUrl(blob);
        }
        URL.revokeObjectURL(coverUrl);
      }
    } catch {
      // Cover is optional; ignore extraction failures.
    }
    return {
      title: meta?.title?.trim() || undefined,
      author: meta?.creator?.trim() || undefined,
      coverDataUrl,
    };
  } finally {
    try {
      book.destroy();
    } catch {
      // Ignore cleanup errors.
    }
  }
}

export function stripEpubExtension(fileName: string): string {
  return fileName.replace(/\.epub$/i, '').trim();
}
