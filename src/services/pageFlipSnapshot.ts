import { ReaderTheme } from '../types';

export interface SnapshotTurnOptions {
  mainEl: HTMLElement | null;
  viewerEl: HTMLElement | null;
  overlayHost: HTMLElement | null;
  effect: 'flip' | 'cover';
  dir: 'next' | 'prev';
  isSpread: boolean;
  theme: ReaderTheme;
  bgColor: string;
}

const BACK_FACE_BG: Record<ReaderTheme, string> = {
  light: '#f1efea',
  sepia: '#e8dec5',
  dark: '#1c1f24',
};

const MAX_SNAPSHOT_HTML_CHARS = 700_000;

function collectInlineStyles(doc: Document): string {
  const parts: string[] = [];
  for (const sheet of Array.from(doc.styleSheets)) {
    try {
      const rules = sheet.cssRules;
      if (!rules) continue;
      for (const rule of Array.from(rules)) {
        parts.push(rule.cssText);
      }
    } catch {
      // Skip cross-origin stylesheets that block cssRules access.
    }
  }
  return parts.join('\n');
}

function buildClonedDocumentRoot(doc: Document): HTMLElement | null {
  const htmlLen = doc.body?.innerHTML?.length || 0;
  if (htmlLen === 0 || htmlLen > MAX_SNAPSHOT_HTML_CHARS) return null;

  const clonedRoot = doc.documentElement.cloneNode(true) as HTMLElement;
  clonedRoot.querySelectorAll('script').forEach((el) => el.remove());

  // Inline readable stylesheets synchronously to avoid any flash of unstyled text
  // while the cloned iframe mounts for the flip animation.
  const cssText = collectInlineStyles(doc);
  if (cssText) {
    clonedRoot.querySelectorAll('link[rel="stylesheet"]').forEach((el) => el.remove());
    let head = clonedRoot.querySelector('head');
    if (!head) {
      head = doc.createElement('head');
      clonedRoot.insertBefore(head, clonedRoot.firstChild);
    }
    const styleEl = doc.createElement('style');
    styleEl.setAttribute('data-snapshot-css', 'true');
    styleEl.textContent = cssText;
    head.appendChild(styleEl);
  }

  return clonedRoot;
}

/**
 * Captures a fast, synchronous DOM snapshot of the currently visible epub.js page
 * (no html2canvas / pixel rasterization) and animates it flipping or sliding off
 * while the real reader switches to the next page underneath immediately.
 */
export function launchPageSnapshotTurn(opts: SnapshotTurnOptions): boolean {
  const { mainEl, viewerEl, overlayHost, effect, dir, isSpread, theme, bgColor } = opts;
  if (!mainEl || !viewerEl || !overlayHost) return false;

  const container = viewerEl.querySelector('.epub-container') as HTMLElement | null;
  const iframe = viewerEl.querySelector('iframe') as HTMLIFrameElement | null;
  const doc = iframe?.contentDocument;
  if (!container || !iframe || !doc?.documentElement) return false;

  const mainRect = mainEl.getBoundingClientRect();
  const containerRect = container.getBoundingClientRect();
  const iframeRect = iframe.getBoundingClientRect();
  if (mainRect.width <= 0 || containerRect.width <= 0 || iframeRect.width <= 0) return false;

  let clonedRoot: HTMLElement | null = null;
  try {
    clonedRoot = buildClonedDocumentRoot(doc);
  } catch {
    return false;
  }
  if (!clonedRoot) return false;

  // Clear any previous in-flight overlay immediately before mounting a new one.
  overlayHost.innerHTML = '';

  const stage = document.createElement('div');
  stage.setAttribute('aria-hidden', 'true');
  stage.className = 'book-stage pointer-events-none absolute inset-0 z-10 overflow-hidden';

  // Soft shadow fading out on the newly revealed page underneath.
  const underShadow = document.createElement('div');
  underShadow.className = 'animate-flip-shadow absolute inset-0';
  if (effect === 'flip' && isSpread) {
    underShadow.style.background =
      dir === 'next'
        ? 'linear-gradient(to right, transparent 48%, rgba(0,0,0,0.22) 50%, rgba(0,0,0,0.03) 80%, transparent)'
        : 'linear-gradient(to left, transparent 48%, rgba(0,0,0,0.22) 50%, rgba(0,0,0,0.03) 80%, transparent)';
  } else {
    underShadow.style.background =
      dir === 'next'
        ? 'linear-gradient(to right, rgba(0,0,0,0.2), rgba(0,0,0,0.04) 55%, transparent)'
        : 'linear-gradient(to left, rgba(0,0,0,0.2), rgba(0,0,0,0.04) 55%, transparent)';
  }
  stage.appendChild(underShadow);

  // Leaf wrapper (full screen for single-page / cover; half screen for spread 3D flip).
  const leaf = document.createElement('div');
  leaf.style.position = 'absolute';
  leaf.style.top = '0';
  leaf.style.bottom = '0';
  leaf.style.pointerEvents = 'none';

  const isSpreadFlip = effect === 'flip' && isSpread;
  if (isSpreadFlip) {
    leaf.style.width = '50%';
    leaf.style.left = dir === 'next' ? '50%' : '0';
  } else {
    leaf.style.left = '0';
    leaf.style.right = '0';
  }

  leaf.style.boxShadow =
    dir === 'next'
      ? '14px 0 38px rgba(0,0,0,0.26), -2px 0 6px rgba(0,0,0,0.1)'
      : '-14px 0 38px rgba(0,0,0,0.26), 2px 0 6px rgba(0,0,0,0.1)';

  // Front face showing the actual old page text.
  const frontFace = document.createElement('div');
  frontFace.className = effect === 'flip' ? 'flip-face' : 'absolute inset-0 overflow-hidden';
  frontFace.style.backgroundColor = bgColor;

  // Full-size canvas matching <main> 1:1 (shifted left by -100% when showing right half of a spread).
  const fullCanvas = document.createElement('div');
  fullCanvas.style.position = 'absolute';
  fullCanvas.style.top = '0';
  fullCanvas.style.bottom = '0';
  fullCanvas.style.width = isSpreadFlip ? '200%' : '100%';
  fullCanvas.style.left = isSpreadFlip && dir === 'next' ? '-100%' : '0';
  fullCanvas.style.overflow = 'hidden';
  fullCanvas.style.backgroundColor = bgColor;

  const clipBox = document.createElement('div');
  clipBox.style.position = 'absolute';
  clipBox.style.left = `${containerRect.left - mainRect.left}px`;
  clipBox.style.top = `${containerRect.top - mainRect.top}px`;
  clipBox.style.width = `${containerRect.width}px`;
  clipBox.style.height = `${containerRect.height}px`;
  clipBox.style.overflow = 'hidden';

  const snapIframe = document.createElement('iframe');
  snapIframe.setAttribute('sandbox', 'allow-same-origin');
  snapIframe.setAttribute('tabindex', '-1');
  snapIframe.style.position = 'absolute';
  snapIframe.style.left = '0';
  snapIframe.style.top = '0';
  snapIframe.style.width = `${iframeRect.width}px`;
  snapIframe.style.height = `${iframeRect.height}px`;
  snapIframe.style.border = '0';
  snapIframe.style.pointerEvents = 'none';
  snapIframe.style.transform = `translate(${iframeRect.left - containerRect.left}px, ${iframeRect.top - containerRect.top}px)`;

  clipBox.appendChild(snapIframe);
  fullCanvas.appendChild(clipBox);
  frontFace.appendChild(fullCanvas);

  // Subtle shading overlay on front face during flip to enhance 3D depth.
  if (effect === 'flip') {
    const frontShade = document.createElement('div');
    frontShade.className = 'animate-flip-front-shade pointer-events-none absolute inset-0';
    frontShade.style.background =
      dir === 'next'
        ? 'linear-gradient(to left, rgba(0,0,0,0.28), rgba(0,0,0,0.05) 35%, transparent)'
        : 'linear-gradient(to right, rgba(0,0,0,0.28), rgba(0,0,0,0.05) 35%, transparent)';
    frontFace.appendChild(frontShade);
  }

  leaf.appendChild(frontFace);

  // Back face (tinted paper back so text never appears mirrored after crossing 90deg).
  if (effect === 'flip') {
    const backFace = document.createElement('div');
    backFace.className = 'flip-face flip-face-back';
    backFace.style.backgroundColor = BACK_FACE_BG[theme];
    backFace.style.backgroundImage =
      theme === 'dark'
        ? dir === 'next'
          ? 'linear-gradient(to left, rgba(0,0,0,0.45), rgba(255,255,255,0.03) 20%, rgba(0,0,0,0.2))'
          : 'linear-gradient(to right, rgba(0,0,0,0.45), rgba(255,255,255,0.03) 20%, rgba(0,0,0,0.2))'
        : dir === 'next'
          ? 'linear-gradient(to left, rgba(0,0,0,0.12), rgba(255,255,255,0.2) 18%, rgba(0,0,0,0.04))'
          : 'linear-gradient(to right, rgba(0,0,0,0.12), rgba(255,255,255,0.2) 18%, rgba(0,0,0,0.04))';
    leaf.appendChild(backFace);
  }

  stage.appendChild(leaf);
  overlayHost.appendChild(stage);

  // Populate cloned DOM synchronously once the iframe is attached to the document.
  try {
    const snapDoc = snapIframe.contentDocument;
    if (!snapDoc || !snapDoc.documentElement) {
      stage.remove();
      return false;
    }
    const imported = snapDoc.importNode(clonedRoot, true);
    snapDoc.replaceChild(imported, snapDoc.documentElement);
  } catch {
    stage.remove();
    return false;
  }

  // Assign animation class and force reflow so the snapshot paints at 0% immediately.
  if (effect === 'cover') {
    leaf.className = dir === 'next' ? 'animate-cover-next' : 'animate-cover-prev';
  } else if (isSpread) {
    leaf.className = `flip-leaf ${dir === 'next' ? 'animate-flip-spread-next' : 'animate-flip-spread-prev'}`;
  } else {
    leaf.className = `flip-leaf ${dir === 'next' ? 'animate-flip-single-next' : 'animate-flip-single-prev'}`;
  }
  void leaf.offsetWidth;

  const durationMs = effect === 'cover' ? 320 : isSpread ? 480 : 420;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    stage.remove();
  };
  leaf.addEventListener('animationend', cleanup, { once: true });
  window.setTimeout(cleanup, durationMs + 160);

  return true;
}
