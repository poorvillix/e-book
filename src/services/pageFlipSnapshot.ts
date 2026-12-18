import { ReaderTheme, WritingMode } from '../types';

export interface SnapshotContext {
  mainEl: HTMLElement | null;
  viewerEl: HTMLElement | null;
  overlayHost: HTMLElement | null;
  theme: ReaderTheme;
  bgColor: string;
}

const BACK_FACE_BG: Record<ReaderTheme, string> = {
  light: '#f1efea',
  sepia: '#e8dec5',
  dark: '#1c1f24',
};

const MAX_SNAPSHOT_HTML_CHARS = 700_000;

function rewriteRootSelectors(selector: string): string {
  return selector
    .split(',')
    .map((part) =>
      part
        .replace(/(^|[\s>+~,(])html(?=$|[\s>+~,.#:[)])/gi, '$1.snap-html')
        .replace(/(^|[\s>+~,(])body(?=$|[\s>+~,.#:[)])/gi, '$1.snap-body')
    )
    .join(',');
}

function serializeRuleList(rules: CSSRuleList): string {
  const parts: string[] = [];
  for (const rule of Array.from(rules)) {
    // Use numeric rule.type instead of `instanceof CSSStyleRule` because rules come from
    // the iframe's Window realm, where `instanceof window.CSSStyleRule` is always false.
    if (rule.type === 1) {
      const sr = rule as CSSStyleRule;
      parts.push(`${rewriteRootSelectors(sr.selectorText)} { ${sr.style.cssText} }`);
    } else if (rule.type === 4) {
      const mr = rule as CSSMediaRule;
      parts.push(`@media ${mr.conditionText} { ${serializeRuleList(mr.cssRules)} }`);
    } else if (rule.type === 12) {
      const sup = rule as CSSSupportsRule;
      parts.push(`@supports ${sup.conditionText} { ${serializeRuleList(sup.cssRules)} }`);
    } else {
      parts.push(rule.cssText);
    }
  }
  return parts.join('\n');
}

function collectShadowStyles(doc: Document): string {
  const parts: string[] = [
    ':host { display: block; pointer-events: none; }',
    '.snap-html { display: block; margin: 0; padding: 0; box-sizing: border-box; }',
    '.snap-body { display: block; box-sizing: border-box; }',
  ];
  for (const sheet of Array.from(doc.styleSheets)) {
    try {
      if (sheet.cssRules) parts.push(serializeRuleList(sheet.cssRules));
    } catch {
      // Skip cross-origin stylesheets.
    }
  }
  return parts.join('\n');
}

function sanitizeClonedSubtree(root: HTMLElement): void {
  root.querySelectorAll('script, iframe, object, embed').forEach((el) => el.remove());
  const all = [root, ...Array.from(root.querySelectorAll<HTMLElement>('*'))];
  for (const el of all) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on')) {
        el.removeAttribute(attr.name);
      } else if (
        (name === 'href' || name === 'src' || name === 'xlink:href') &&
        attr.value.trim().toLowerCase().startsWith('javascript:')
      ) {
        el.removeAttribute(attr.name);
      }
    }
  }
}

interface CapturedPageCanvas {
  canvas: HTMLDivElement;
}

function findActiveIframe(viewerEl: HTMLElement): HTMLIFrameElement | null {
  const iframes = Array.from(viewerEl.querySelectorAll('iframe')) as HTMLIFrameElement[];
  for (let i = iframes.length - 1; i >= 0; i--) {
    const candidate = iframes[i];
    const rect = candidate.getBoundingClientRect();
    const cs = window.getComputedStyle(candidate);
    const bodyLen = candidate.contentDocument?.body?.innerHTML?.length || 0;
    if (
      cs.visibility !== 'hidden' &&
      cs.display !== 'none' &&
      rect.width > 0 &&
      rect.height > 0 &&
      bodyLen > 0
    ) {
      return candidate;
    }
  }
  return null;
}

/**
 * Captures the currently visible epub.js page into a Shadow DOM div matching <main> 1:1.
 * Uses Shadow DOM (no <iframe>) to avoid sandboxed about:blank console warnings and
 * keep style isolation while remaining fast and synchronous.
 */
function captureVisiblePageCanvas(
  mainEl: HTMLElement,
  viewerEl: HTMLElement,
  bgColor: string
): CapturedPageCanvas | null {
  const container = viewerEl.querySelector('.epub-container') as HTMLElement | null;
  const iframe = findActiveIframe(viewerEl);
  const doc = iframe?.contentDocument;
  if (!container || !iframe || !doc?.documentElement || !doc?.body) return null;

  const htmlLen = doc.body.innerHTML?.length || 0;
  if (htmlLen === 0 || htmlLen > MAX_SNAPSHOT_HTML_CHARS) return null;

  const mainRect = mainEl.getBoundingClientRect();
  const containerRect = container.getBoundingClientRect();
  const iframeRect = iframe.getBoundingClientRect();
  if (mainRect.width <= 0 || containerRect.width <= 0 || iframeRect.width <= 0) return null;

  const fullCanvas = document.createElement('div');
  fullCanvas.style.position = 'absolute';
  fullCanvas.style.top = '0';
  fullCanvas.style.bottom = '0';
  fullCanvas.style.left = '0';
  fullCanvas.style.width = '100%';
  fullCanvas.style.overflow = 'hidden';
  fullCanvas.style.backgroundColor = bgColor;

  const clipBox = document.createElement('div');
  clipBox.style.position = 'absolute';
  clipBox.style.left = `${containerRect.left - mainRect.left}px`;
  clipBox.style.top = `${containerRect.top - mainRect.top}px`;
  clipBox.style.width = `${containerRect.width}px`;
  clipBox.style.height = `${containerRect.height}px`;
  clipBox.style.overflow = 'hidden';

  const shadowHost = document.createElement('div');
  shadowHost.style.position = 'absolute';
  shadowHost.style.left = '0';
  shadowHost.style.top = '0';
  shadowHost.style.width = `${iframeRect.width}px`;
  shadowHost.style.height = `${iframeRect.height}px`;
  shadowHost.style.transform = `translate(${iframeRect.left - containerRect.left}px, ${iframeRect.top - containerRect.top}px)`;

  try {
    const shadow = shadowHost.attachShadow({ mode: 'open' });
    const styleEl = document.createElement('style');
    styleEl.textContent = collectShadowStyles(doc);
    shadow.appendChild(styleEl);

    const snapHtml = document.createElement('div');
    snapHtml.className = `snap-html ${doc.documentElement.className || ''}`.trim();
    snapHtml.style.cssText = doc.documentElement.style.cssText;
    snapHtml.style.width = `${iframeRect.width}px`;
    snapHtml.style.height = `${iframeRect.height}px`;
    snapHtml.style.overflow = 'visible';
    if (doc.documentElement.dir) snapHtml.dir = doc.documentElement.dir;

    const snapBody = document.createElement('div');
    snapBody.className = `snap-body ${doc.body.className || ''}`.trim();
    snapBody.style.cssText = doc.body.style.cssText;
    // In an iframe, `overflow-y: hidden` on <body> propagates to the viewport instead of
    // clipping horizontal CSS columns; on a <div>, it forces computed `overflow-x: auto`,
    // clipping every column past page 1. Force `overflow: visible` here (clipBox clips it).
    snapBody.style.overflow = 'visible';
    if (doc.body.dir) snapBody.dir = doc.body.dir;

    // Copy key computed typography/layout properties so column pagination matches
    // the iframe even if inherited from a root/user-agent rule.
    const iframeWin = doc.defaultView;
    if (iframeWin) {
      const bodyCs = iframeWin.getComputedStyle(doc.body);
      const htmlCs = iframeWin.getComputedStyle(doc.documentElement);
      snapHtml.style.fontSize = htmlCs.fontSize;
      snapHtml.style.direction = htmlCs.direction;
      snapHtml.style.writingMode = htmlCs.writingMode;
      snapBody.style.fontFamily = bodyCs.fontFamily;
      snapBody.style.fontSize = bodyCs.fontSize;
      snapBody.style.lineHeight = bodyCs.lineHeight;
      snapBody.style.color = bodyCs.color;
      snapBody.style.backgroundColor = bodyCs.backgroundColor;
      snapBody.style.writingMode = bodyCs.writingMode;
      snapBody.style.direction = bodyCs.direction;
      snapBody.style.letterSpacing = bodyCs.letterSpacing;
      snapBody.style.textAlign = bodyCs.textAlign;
    }

    const clonedBody = document.importNode(doc.body, true) as HTMLElement;
    sanitizeClonedSubtree(clonedBody);
    while (clonedBody.firstChild) {
      snapBody.appendChild(clonedBody.firstChild);
    }

    snapHtml.appendChild(snapBody);
    shadow.appendChild(snapHtml);
  } catch {
    return null;
  }

  clipBox.appendChild(shadowHost);
  fullCanvas.appendChild(clipBox);
  return { canvas: fullCanvas };
}

function createPaperBackFace(theme: ReaderTheme, shadowOnLeft: boolean): HTMLDivElement {
  const backFace = document.createElement('div');
  backFace.className = 'flip-face flip-face-back';
  backFace.style.backgroundColor = BACK_FACE_BG[theme];
  backFace.style.backgroundImage =
    theme === 'dark'
      ? shadowOnLeft
        ? 'linear-gradient(to left, rgba(0,0,0,0.45), rgba(255,255,255,0.03) 20%, rgba(0,0,0,0.2))'
        : 'linear-gradient(to right, rgba(0,0,0,0.45), rgba(255,255,255,0.03) 20%, rgba(0,0,0,0.2))'
      : shadowOnLeft
        ? 'linear-gradient(to left, rgba(0,0,0,0.12), rgba(255,255,255,0.2) 18%, rgba(0,0,0,0.04))'
        : 'linear-gradient(to right, rgba(0,0,0,0.12), rgba(255,255,255,0.2) 18%, rgba(0,0,0,0.04))';
  return backFace;
}

function attachCleanup(leaf: HTMLElement, stage: HTMLElement, durationMs: number): void {
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    stage.remove();
  };
  leaf.addEventListener(
    'animationend',
    (e) => {
      if (e.target === leaf) cleanup();
    }
  );
  window.setTimeout(cleanup, durationMs + 180);
}

/**
 * Animates the OLD page lifting/sliding away to reveal the new page underneath.
 * Used for:
 * - Single-page forward turns (hinged on fixed spine: left for horizontal, right for vertical)
 * - Double-page spread turns in either direction (hinged on center spine)
 */
export function launchTurnOutSnapshot(
  ctx: SnapshotContext & {
    effect: 'flip' | 'cover';
    isSpread: boolean;
    visualDir: 'next' | 'prev';
    writingMode: WritingMode;
  }
): boolean {
  const { mainEl, viewerEl, overlayHost, effect, isSpread, visualDir, writingMode, theme, bgColor } =
    ctx;
  if (!mainEl || !viewerEl || !overlayHost) return false;

  const captured = captureVisiblePageCanvas(mainEl, viewerEl, bgColor);
  if (!captured) return false;

  overlayHost.innerHTML = '';

  const stage = document.createElement('div');
  stage.setAttribute('aria-hidden', 'true');
  stage.className = 'book-stage pointer-events-none absolute inset-0 z-10';

  const isSpreadFlip = effect === 'flip' && isSpread;
  const spineLeft = isSpreadFlip
    ? visualDir === 'next'
    : writingMode !== 'vertical';
  const towardLeft = isSpread ? visualDir === 'next' : spineLeft;

  const underShadow = document.createElement('div');
  underShadow.className = 'animate-flip-shadow-out absolute inset-0';
  if (isSpreadFlip) {
    underShadow.style.background =
      visualDir === 'next'
        ? 'linear-gradient(to right, transparent 48%, rgba(0,0,0,0.22) 50%, rgba(0,0,0,0.03) 80%, transparent)'
        : 'linear-gradient(to left, transparent 48%, rgba(0,0,0,0.22) 50%, rgba(0,0,0,0.03) 80%, transparent)';
  } else {
    underShadow.style.background = towardLeft
      ? 'linear-gradient(to right, rgba(0,0,0,0.2), rgba(0,0,0,0.04) 55%, transparent)'
      : 'linear-gradient(to left, rgba(0,0,0,0.2), rgba(0,0,0,0.04) 55%, transparent)';
  }
  stage.appendChild(underShadow);

  const leaf = document.createElement('div');
  leaf.style.position = 'absolute';
  leaf.style.top = '0';
  leaf.style.bottom = '0';
  leaf.style.pointerEvents = 'none';

  if (isSpreadFlip) {
    leaf.style.width = '50%';
    leaf.style.left = visualDir === 'next' ? '50%' : '0';
    captured.canvas.style.width = '200%';
    captured.canvas.style.left = visualDir === 'next' ? '-100%' : '0';
  } else {
    leaf.style.left = '0';
    leaf.style.right = '0';
  }

  leaf.style.boxShadow = towardLeft
    ? '14px 0 38px rgba(0,0,0,0.26), -2px 0 6px rgba(0,0,0,0.1)'
    : '-14px 0 38px rgba(0,0,0,0.26), 2px 0 6px rgba(0,0,0,0.1)';

  const frontFace = document.createElement('div');
  frontFace.className = isSpreadFlip
    ? 'flip-face flip-face-front'
    : 'absolute inset-0 overflow-hidden';
  frontFace.style.backgroundColor = bgColor;
  frontFace.appendChild(captured.canvas);

  if (effect === 'flip') {
    const shade = document.createElement('div');
    shade.className = 'animate-flip-front-shade-out pointer-events-none absolute inset-0';
    shade.style.background = towardLeft
      ? 'linear-gradient(to left, rgba(0,0,0,0.28), rgba(0,0,0,0.05) 35%, transparent)'
      : 'linear-gradient(to right, rgba(0,0,0,0.28), rgba(0,0,0,0.05) 35%, transparent)';
    frontFace.appendChild(shade);
  }

  leaf.appendChild(frontFace);
  if (isSpreadFlip) {
    leaf.appendChild(createPaperBackFace(theme, towardLeft));
  }

  stage.appendChild(leaf);
  overlayHost.appendChild(stage);

  if (effect === 'cover') {
    leaf.className = towardLeft ? 'animate-cover-out-left' : 'animate-cover-out-right';
  } else if (isSpreadFlip) {
    leaf.className = `flip-leaf ${visualDir === 'next' ? 'animate-flip-spread-next' : 'animate-flip-spread-prev'}`;
  } else {
    leaf.className = spineLeft ? 'animate-flip-out-left' : 'animate-flip-out-right';
  }
  void leaf.offsetWidth;

  const durationMs = effect === 'cover' ? 320 : isSpreadFlip ? 480 : 380;
  attachCleanup(leaf, stage, durationMs);
  return true;
}

/**
 * Step 1 of single-page backward turn: freezes the OLD page as a flat static base layer
 * so we can switch epub.js underneath and then flip the NEW (previous) page back down
 * from the fixed book spine (left for horizontal, right for vertical).
 */
export function mountStaticOldPageStage(ctx: SnapshotContext): HTMLDivElement | null {
  const { mainEl, viewerEl, overlayHost, bgColor } = ctx;
  if (!mainEl || !viewerEl || !overlayHost) return null;

  const captured = captureVisiblePageCanvas(mainEl, viewerEl, bgColor);
  if (!captured) return null;

  overlayHost.innerHTML = '';

  const stage = document.createElement('div');
  stage.setAttribute('aria-hidden', 'true');
  stage.className = 'book-stage pointer-events-none absolute inset-0 z-10';

  const base = document.createElement('div');
  base.className = 'absolute inset-0 overflow-hidden';
  base.style.backgroundColor = bgColor;
  base.appendChild(captured.canvas);
  stage.appendChild(base);

  overlayHost.appendChild(stage);
  void stage.offsetWidth;
  return stage;
}

/**
 * Step 2 of single-page backward turn: captures the newly displayed previous page
 * and flips/slides it back down from the fixed book spine over the static old page.
 */
export function animateNewPageInOverStage(
  stage: HTMLDivElement,
  ctx: SnapshotContext & {
    effect: 'flip' | 'cover';
    writingMode: WritingMode;
  }
): boolean {
  const { mainEl, viewerEl, effect, writingMode, theme, bgColor } = ctx;
  if (!mainEl || !viewerEl || !stage.isConnected) return false;

  const captured = captureVisiblePageCanvas(mainEl, viewerEl, bgColor);
  if (!captured) {
    stage.remove();
    return false;
  }

  const spineLeft = writingMode !== 'vertical';

  const underShadow = document.createElement('div');
  underShadow.className = 'animate-flip-shadow-in absolute inset-0';
  underShadow.style.background = spineLeft
    ? 'linear-gradient(to right, rgba(0,0,0,0.22), rgba(0,0,0,0.04) 55%, transparent)'
    : 'linear-gradient(to left, rgba(0,0,0,0.22), rgba(0,0,0,0.04) 55%, transparent)';
  stage.appendChild(underShadow);

  const leaf = document.createElement('div');
  leaf.style.position = 'absolute';
  leaf.style.inset = '0';
  leaf.style.pointerEvents = 'none';
  leaf.style.boxShadow = spineLeft
    ? '14px 0 38px rgba(0,0,0,0.26), -2px 0 6px rgba(0,0,0,0.1)'
    : '-14px 0 38px rgba(0,0,0,0.26), 2px 0 6px rgba(0,0,0,0.1)';

  const frontFace = document.createElement('div');
  frontFace.className = 'absolute inset-0 overflow-hidden';
  frontFace.style.backgroundColor = bgColor;
  frontFace.appendChild(captured.canvas);

  if (effect === 'flip') {
    const shade = document.createElement('div');
    shade.className = 'animate-flip-front-shade-in pointer-events-none absolute inset-0';
    shade.style.background = spineLeft
      ? 'linear-gradient(to left, rgba(0,0,0,0.28), rgba(0,0,0,0.05) 35%, transparent)'
      : 'linear-gradient(to right, rgba(0,0,0,0.28), rgba(0,0,0,0.05) 35%, transparent)';
    frontFace.appendChild(shade);
  }

  leaf.appendChild(frontFace);
  stage.appendChild(leaf);

  if (effect === 'cover') {
    leaf.className = spineLeft ? 'animate-cover-in-left' : 'animate-cover-in-right';
  } else {
    leaf.className = spineLeft ? 'animate-flip-in-left' : 'animate-flip-in-right';
  }
  void leaf.offsetWidth;

  const durationMs = effect === 'cover' ? 320 : 380;
  attachCleanup(leaf, stage, durationMs);
  return true;
}
