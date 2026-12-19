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
  sage: '#d8e5d8',
  dark: '#1c1f24',
  oled: '#0c0d10',
};

const MAX_SNAPSHOT_HTML_CHARS = 700_000;

// Cache serialized Shadow DOM stylesheets per iframe Document so repeated page turns
// within the same chapter skip regex rewriting of CSS rules.
const styleSheetCache = new WeakMap<Document, { key: string; css: string }>();

function isDarkTheme(theme: ReaderTheme): boolean {
  return theme === 'dark' || theme === 'oled';
}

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

function collectShadowStyles(doc: Document, cacheHint: string): string {
  let ruleCountSig = '';
  for (const sheet of Array.from(doc.styleSheets)) {
    try {
      ruleCountSig += `${sheet.cssRules?.length ?? 0},`;
    } catch {
      ruleCountSig += 'x,';
    }
  }
  const cacheKey = `${cacheHint}|${doc.styleSheets.length}|${ruleCountSig}`;
  const cached = styleSheetCache.get(doc);
  if (cached && cached.key === cacheKey) {
    return cached.css;
  }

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
  const css = parts.join('\n');
  styleSheetCache.set(doc, { key: cacheKey, css });
  return css;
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

interface PreparedPageCapture {
  bgColor: string;
  clipLeft: number;
  clipTop: number;
  clipWidth: number;
  clipHeight: number;
  iframeWidth: number;
  iframeHeight: number;
  iframeOffsetX: number;
  iframeOffsetY: number;
  shadowCss: string;
  snapHtmlTemplate: HTMLDivElement;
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
 * Prepares a sanitized Shadow DOM snapshot template ONCE so callers (like spread flip)
 * can instantiate multiple halves without duplicating DOM traversal, sanitization, or style parsing.
 */
function preparePageCaptureData(
  mainEl: HTMLElement,
  viewerEl: HTMLElement,
  bgColor: string,
  cacheHint: string
): PreparedPageCapture | null {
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

  try {
    const shadowCss = collectShadowStyles(doc, cacheHint);

    const snapHtml = document.createElement('div');
    snapHtml.className = `snap-html ${doc.documentElement.className || ''}`.trim();
    snapHtml.style.cssText = doc.documentElement.style.cssText;
    snapHtml.style.width = `${iframeRect.width}px`;
    snapHtml.style.height = `${iframeRect.height}px`;
    snapHtml.style.setProperty('overflow', 'visible', 'important');
    snapHtml.lang = doc.documentElement.lang || 'zh-Hant';
    if (doc.documentElement.dir) snapHtml.dir = doc.documentElement.dir;

    const snapBody = document.createElement('div');
    snapBody.className = `snap-body ${doc.body.className || ''}`.trim();
    snapBody.style.cssText = doc.body.style.cssText;
    // In an iframe, `overflow-y: hidden` on <body> propagates to the viewport instead of
    // clipping horizontal CSS columns; on a <div>, it forces computed `overflow-x: auto`,
    // clipping every column past page 1. Force `overflow: visible` here (clipBox clips it).
    snapBody.style.setProperty('overflow', 'visible', 'important');
    if (doc.body.dir) snapBody.dir = doc.body.dir;
    if (doc.body.lang) snapBody.lang = doc.body.lang;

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
      snapBody.style.paddingTop = bodyCs.paddingTop;
      snapBody.style.paddingBottom = bodyCs.paddingBottom;
      snapBody.style.paddingLeft = bodyCs.paddingLeft;
      snapBody.style.paddingRight = bodyCs.paddingRight;
      snapBody.style.marginTop = bodyCs.marginTop;
      snapBody.style.marginBottom = bodyCs.marginBottom;
      snapBody.style.marginLeft = bodyCs.marginLeft;
      snapBody.style.marginRight = bodyCs.marginRight;
      snapBody.style.columnWidth = bodyCs.columnWidth;
      snapBody.style.columnGap = bodyCs.columnGap;
      snapBody.style.wordBreak = bodyCs.wordBreak;
      snapBody.style.overflowWrap = bodyCs.overflowWrap;
    }

    const clonedBody = document.importNode(doc.body, true) as HTMLElement;
    sanitizeClonedSubtree(clonedBody);
    while (clonedBody.firstChild) {
      snapBody.appendChild(clonedBody.firstChild);
    }

    snapHtml.appendChild(snapBody);

    return {
      bgColor,
      clipLeft: containerRect.left - mainRect.left,
      clipTop: containerRect.top - mainRect.top,
      clipWidth: containerRect.width,
      clipHeight: containerRect.height,
      iframeWidth: iframeRect.width,
      iframeHeight: iframeRect.height,
      iframeOffsetX: iframeRect.left - containerRect.left,
      iframeOffsetY: iframeRect.top - containerRect.top,
      shadowCss,
      snapHtmlTemplate: snapHtml,
    };
  } catch {
    return null;
  }
}

function buildCanvasFromData(data: PreparedPageCapture, cloneTemplate: boolean): CapturedPageCanvas | null {
  const fullCanvas = document.createElement('div');
  fullCanvas.style.position = 'absolute';
  fullCanvas.style.top = '0';
  fullCanvas.style.bottom = '0';
  fullCanvas.style.left = '0';
  fullCanvas.style.width = '100%';
  fullCanvas.style.overflow = 'hidden';
  fullCanvas.style.backgroundColor = data.bgColor;

  const clipBox = document.createElement('div');
  clipBox.style.position = 'absolute';
  clipBox.style.left = `${data.clipLeft}px`;
  clipBox.style.top = `${data.clipTop}px`;
  clipBox.style.width = `${data.clipWidth}px`;
  clipBox.style.height = `${data.clipHeight}px`;
  clipBox.style.overflow = 'hidden';

  const shadowHost = document.createElement('div');
  shadowHost.style.position = 'absolute';
  shadowHost.style.left = '0';
  shadowHost.style.top = '0';
  shadowHost.style.width = `${data.iframeWidth}px`;
  shadowHost.style.height = `${data.iframeHeight}px`;
  shadowHost.style.transform = `translate(${data.iframeOffsetX}px, ${data.iframeOffsetY}px)`;

  try {
    const shadow = shadowHost.attachShadow({ mode: 'open' });
    const styleEl = document.createElement('style');
    styleEl.textContent = data.shadowCss;
    shadow.appendChild(styleEl);
    shadow.appendChild(
      cloneTemplate ? (data.snapHtmlTemplate.cloneNode(true) as HTMLElement) : data.snapHtmlTemplate
    );
  } catch {
    return null;
  }

  clipBox.appendChild(shadowHost);
  fullCanvas.appendChild(clipBox);
  return { canvas: fullCanvas };
}

function captureVisiblePageCanvas(
  mainEl: HTMLElement,
  viewerEl: HTMLElement,
  bgColor: string,
  cacheHint: string
): CapturedPageCanvas | null {
  const prepared = preparePageCaptureData(mainEl, viewerEl, bgColor, cacheHint);
  if (!prepared) return null;
  return buildCanvasFromData(prepared, false);
}

function createPaperBackFace(theme: ReaderTheme, shadowOnLeft: boolean): HTMLDivElement {
  const dark = isDarkTheme(theme);
  const backFace = document.createElement('div');
  backFace.className = 'flip-face flip-face-back';
  backFace.style.backgroundColor = BACK_FACE_BG[theme];
  backFace.style.backgroundImage = dark
    ? shadowOnLeft
      ? 'linear-gradient(to left, rgba(0,0,0,0.45), rgba(255,255,255,0.03) 20%, rgba(0,0,0,0.2))'
      : 'linear-gradient(to right, rgba(0,0,0,0.45), rgba(255,255,255,0.03) 20%, rgba(0,0,0,0.2))'
    : shadowOnLeft
      ? 'linear-gradient(to left, rgba(0,0,0,0.12), rgba(255,255,255,0.2) 18%, rgba(0,0,0,0.04))'
      : 'linear-gradient(to right, rgba(0,0,0,0.12), rgba(255,255,255,0.2) 18%, rgba(0,0,0,0.04))';
  return backFace;
}

function createPaperSpecular(isDark: boolean, towardLeft: boolean, className: string): HTMLDivElement {
  const sheen = document.createElement('div');
  sheen.className = `${className} pointer-events-none absolute inset-0`;
  const peak = isDark ? 'rgba(255,255,255,0.07)' : 'rgba(255,255,255,0.34)';
  const edge = isDark ? 'rgba(255,255,255,0.02)' : 'rgba(255,255,255,0.1)';
  sheen.style.background = towardLeft
    ? `linear-gradient(105deg, transparent 15%, ${edge} 38%, ${peak} 50%, ${edge} 62%, transparent 85%)`
    : `linear-gradient(75deg, transparent 15%, ${edge} 38%, ${peak} 50%, ${edge} 62%, transparent 85%)`;
  return sheen;
}

function attachCleanup(leaf: HTMLElement, stage: HTMLElement, durationMs: number): void {
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    stage.remove();
  };
  leaf.addEventListener('animationend', (e) => {
    if (e.target === leaf) cleanup();
  });
  window.setTimeout(cleanup, durationMs + 180);
}

/**
 * Animates the OLD page lifting/sliding/curling away to reveal the new page underneath.
 */
export function launchTurnOutSnapshot(
  ctx: SnapshotContext & {
    effect: 'flip' | 'cover' | 'curl';
    isSpread: boolean;
    visualDir: 'next' | 'prev';
    writingMode: WritingMode;
  }
): boolean {
  const { mainEl, viewerEl, overlayHost, effect, isSpread, visualDir, writingMode, theme, bgColor } =
    ctx;
  if (!mainEl || !viewerEl || !overlayHost) return false;

  const captured = captureVisiblePageCanvas(mainEl, viewerEl, bgColor, `${theme}:${bgColor}`);
  if (!captured) return false;

  overlayHost.innerHTML = '';

  const stage = document.createElement('div');
  stage.setAttribute('aria-hidden', 'true');
  stage.className = 'book-stage pointer-events-none absolute inset-0 z-10';

  const dark = isDarkTheme(theme);
  const isSpreadFlip = effect === 'flip' && isSpread;
  const spineLeft = isSpreadFlip ? visualDir === 'next' : writingMode !== 'vertical';
  const towardLeft = isSpread ? visualDir === 'next' : spineLeft;

  const underShadow = document.createElement('div');
  underShadow.className =
    effect === 'curl'
      ? 'animate-curl-shadow-out absolute inset-0'
      : 'animate-flip-shadow-out absolute inset-0';
  if (isSpreadFlip) {
    underShadow.style.background =
      visualDir === 'next'
        ? 'linear-gradient(to right, transparent 48%, rgba(0,0,0,0.22) 50%, rgba(0,0,0,0.03) 80%, transparent)'
        : 'linear-gradient(to left, transparent 48%, rgba(0,0,0,0.22) 50%, rgba(0,0,0,0.03) 80%, transparent)';
  } else if (effect === 'curl') {
    underShadow.style.background = towardLeft
      ? 'linear-gradient(125deg, transparent 25%, rgba(0,0,0,0.14) 65%, rgba(0,0,0,0.24))'
      : 'linear-gradient(235deg, transparent 25%, rgba(0,0,0,0.14) 65%, rgba(0,0,0,0.24))';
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

  if (effect !== 'curl') {
    leaf.style.boxShadow = towardLeft
      ? '14px 0 38px rgba(0,0,0,0.26), -2px 0 6px rgba(0,0,0,0.1)'
      : '-14px 0 38px rgba(0,0,0,0.26), 2px 0 6px rgba(0,0,0,0.1)';
  }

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
      ? 'linear-gradient(to left, rgba(0,0,0,0.26), rgba(0,0,0,0.05) 35%, transparent)'
      : 'linear-gradient(to right, rgba(0,0,0,0.26), rgba(0,0,0,0.05) 35%, transparent)';
    frontFace.appendChild(shade);
    frontFace.appendChild(createPaperSpecular(dark, towardLeft, 'animate-flip-specular-out'));
  }

  leaf.appendChild(frontFace);
  if (isSpreadFlip) {
    leaf.appendChild(createPaperBackFace(theme, towardLeft));
  }

  stage.appendChild(leaf);

  // Lightweight folded paper corner flap for CSS curl effect
  if (effect === 'curl') {
    const flap = document.createElement('div');
    flap.className = towardLeft ? 'curl-flap animate-curl-flap-out-left' : 'curl-flap animate-curl-flap-out-right';
    flap.style.background = dark
      ? towardLeft
        ? `linear-gradient(135deg, ${BACK_FACE_BG[theme]} 0%, rgba(255,255,255,0.08) 46%, rgba(0,0,0,0.5) 100%)`
        : `linear-gradient(225deg, ${BACK_FACE_BG[theme]} 0%, rgba(255,255,255,0.08) 46%, rgba(0,0,0,0.5) 100%)`
      : towardLeft
        ? `linear-gradient(135deg, ${BACK_FACE_BG[theme]} 0%, rgba(255,255,255,0.75) 42%, rgba(0,0,0,0.14) 100%)`
        : `linear-gradient(225deg, ${BACK_FACE_BG[theme]} 0%, rgba(255,255,255,0.75) 42%, rgba(0,0,0,0.14) 100%)`;
    stage.appendChild(flap);
  }

  overlayHost.appendChild(stage);

  if (effect === 'cover') {
    leaf.className = towardLeft ? 'animate-cover-out-left' : 'animate-cover-out-right';
  } else if (effect === 'curl') {
    leaf.className = towardLeft ? 'animate-curl-out-left' : 'animate-curl-out-right';
  } else if (isSpreadFlip) {
    leaf.className = `flip-leaf ${visualDir === 'next' ? 'animate-flip-spread-next' : 'animate-flip-spread-prev'}`;
  } else {
    leaf.className = spineLeft ? 'animate-flip-out-left' : 'animate-flip-out-right';
  }
  void leaf.offsetWidth;

  const durationMs = effect === 'cover' ? 320 : effect === 'curl' ? 420 : isSpreadFlip ? 460 : 380;
  attachCleanup(leaf, stage, durationMs);
  return true;
}

/**
 * Step 1 of single-page backward turn: freezes the OLD page as a flat static base layer.
 */
export function mountStaticOldPageStage(ctx: SnapshotContext): HTMLDivElement | null {
  const { mainEl, viewerEl, overlayHost, theme, bgColor } = ctx;
  if (!mainEl || !viewerEl || !overlayHost) return null;

  const captured = captureVisiblePageCanvas(mainEl, viewerEl, bgColor, `${theme}:${bgColor}`);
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
 * and flips/slides/uncurls it back down from the fixed book spine over the static old page.
 */
export function animateNewPageInOverStage(
  stage: HTMLDivElement,
  ctx: SnapshotContext & {
    effect: 'flip' | 'cover' | 'curl';
    writingMode: WritingMode;
  }
): boolean {
  const { mainEl, viewerEl, effect, writingMode, theme, bgColor } = ctx;
  if (!mainEl || !viewerEl || !stage.isConnected) return false;

  const captured = captureVisiblePageCanvas(mainEl, viewerEl, bgColor, `${theme}:${bgColor}`);
  if (!captured) {
    stage.remove();
    return false;
  }

  const dark = isDarkTheme(theme);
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
  if (effect !== 'curl') {
    leaf.style.boxShadow = spineLeft
      ? '14px 0 38px rgba(0,0,0,0.26), -2px 0 6px rgba(0,0,0,0.1)'
      : '-14px 0 38px rgba(0,0,0,0.26), 2px 0 6px rgba(0,0,0,0.1)';
  }

  const frontFace = document.createElement('div');
  frontFace.className = 'absolute inset-0 overflow-hidden';
  frontFace.style.backgroundColor = bgColor;
  frontFace.appendChild(captured.canvas);

  if (effect === 'flip') {
    const shade = document.createElement('div');
    shade.className = 'animate-flip-front-shade-in pointer-events-none absolute inset-0';
    shade.style.background = spineLeft
      ? 'linear-gradient(to left, rgba(0,0,0,0.26), rgba(0,0,0,0.05) 35%, transparent)'
      : 'linear-gradient(to right, rgba(0,0,0,0.26), rgba(0,0,0,0.05) 35%, transparent)';
    frontFace.appendChild(shade);
    frontFace.appendChild(createPaperSpecular(dark, spineLeft, 'animate-flip-specular-in'));
  }

  leaf.appendChild(frontFace);
  stage.appendChild(leaf);

  if (effect === 'curl') {
    const flap = document.createElement('div');
    flap.className = spineLeft ? 'curl-flap animate-curl-flap-in-left' : 'curl-flap animate-curl-flap-in-right';
    flap.style.background = dark
      ? spineLeft
        ? `linear-gradient(135deg, ${BACK_FACE_BG[theme]} 0%, rgba(255,255,255,0.08) 46%, rgba(0,0,0,0.5) 100%)`
        : `linear-gradient(225deg, ${BACK_FACE_BG[theme]} 0%, rgba(255,255,255,0.08) 46%, rgba(0,0,0,0.5) 100%)`
      : spineLeft
        ? `linear-gradient(135deg, ${BACK_FACE_BG[theme]} 0%, rgba(255,255,255,0.75) 42%, rgba(0,0,0,0.14) 100%)`
        : `linear-gradient(225deg, ${BACK_FACE_BG[theme]} 0%, rgba(255,255,255,0.75) 42%, rgba(0,0,0,0.14) 100%)`;
    stage.appendChild(flap);
  }

  if (effect === 'cover') {
    leaf.className = spineLeft ? 'animate-cover-in-left' : 'animate-cover-in-right';
  } else if (effect === 'curl') {
    leaf.className = spineLeft ? 'animate-curl-in-left' : 'animate-curl-in-right';
  } else {
    leaf.className = spineLeft ? 'animate-flip-in-left' : 'animate-flip-in-right';
  }
  void leaf.offsetWidth;

  const durationMs = effect === 'cover' ? 320 : effect === 'curl' ? 420 : 380;
  attachCleanup(leaf, stage, durationMs);
  return true;
}

export interface SpreadTurnHandle {
  stage: HTMLDivElement;
  leaf: HTMLDivElement;
  visualDir: 'next' | 'prev';
}

/**
 * Step 1 of double-page spread 3D flip:
 * Prepares the OLD spread ONCE and builds both halves from the single sanitized template.
 */
export function mountSpreadTurnStage(
  ctx: SnapshotContext,
  visualDir: 'next' | 'prev'
): SpreadTurnHandle | null {
  const { mainEl, viewerEl, overlayHost, theme, bgColor } = ctx;
  if (!mainEl || !viewerEl || !overlayHost) return null;

  const prepared = preparePageCaptureData(mainEl, viewerEl, bgColor, `${theme}:${bgColor}`);
  if (!prepared) return null;

  const oldStationary = buildCanvasFromData(prepared, true);
  const oldTurning = buildCanvasFromData(prepared, false);
  if (!oldStationary || !oldTurning) return null;

  overlayHost.innerHTML = '';

  const stage = document.createElement('div');
  stage.setAttribute('aria-hidden', 'true');
  stage.className = 'book-stage pointer-events-none absolute inset-0 z-10';

  const isNext = visualDir === 'next';
  const dark = isDarkTheme(theme);

  const stationaryHalf = document.createElement('div');
  stationaryHalf.style.position = 'absolute';
  stationaryHalf.style.top = '0';
  stationaryHalf.style.bottom = '0';
  stationaryHalf.style.width = '50%';
  stationaryHalf.style.left = isNext ? '0' : '50%';
  stationaryHalf.style.overflow = 'hidden';
  stationaryHalf.style.backgroundColor = bgColor;
  stationaryHalf.style.zIndex = '1';
  oldStationary.canvas.style.width = '200%';
  oldStationary.canvas.style.left = isNext ? '0' : '-100%';
  stationaryHalf.appendChild(oldStationary.canvas);
  stage.appendChild(stationaryHalf);

  const leaf = document.createElement('div');
  leaf.className = 'flip-leaf';
  leaf.style.position = 'absolute';
  leaf.style.top = '0';
  leaf.style.bottom = '0';
  leaf.style.width = '50%';
  leaf.style.left = isNext ? '50%' : '0';
  leaf.style.pointerEvents = 'none';
  leaf.style.zIndex = '3';

  const frontFace = document.createElement('div');
  frontFace.className = 'flip-face flip-face-front';
  frontFace.style.backgroundColor = bgColor;
  oldTurning.canvas.style.width = '200%';
  oldTurning.canvas.style.left = isNext ? '-100%' : '0';
  frontFace.appendChild(oldTurning.canvas);

  const frontShade = document.createElement('div');
  frontShade.className = 'animate-spread-front-shade pointer-events-none absolute inset-0';
  frontShade.style.opacity = '0';
  frontShade.style.animationPlayState = 'paused';
  frontShade.style.background = dark
    ? isNext
      ? 'linear-gradient(to left, rgba(0,0,0,0.28), rgba(0,0,0,0.08) 40%, transparent 75%)'
      : 'linear-gradient(to right, rgba(0,0,0,0.28), rgba(0,0,0,0.08) 40%, transparent 75%)'
    : isNext
      ? 'linear-gradient(to left, rgba(0,0,0,0.14), rgba(0,0,0,0.04) 40%, transparent 75%)'
      : 'linear-gradient(to right, rgba(0,0,0,0.14), rgba(0,0,0,0.04) 40%, transparent 75%)';
  frontShade.setAttribute('data-front-shade', 'true');
  frontFace.appendChild(frontShade);

  const frontSpecular = createPaperSpecular(dark, isNext, 'animate-spread-front-specular');
  frontSpecular.style.opacity = '0';
  frontSpecular.style.animationPlayState = 'paused';
  frontSpecular.setAttribute('data-front-specular', 'true');
  frontFace.appendChild(frontSpecular);

  leaf.appendChild(frontFace);
  stage.appendChild(leaf);
  overlayHost.appendChild(stage);
  void stage.offsetWidth;

  return { stage, leaf, visualDir };
}

/**
 * Step 2 of double-page spread 3D flip.
 */
export function animateSpreadTurnStage(handle: SpreadTurnHandle, ctx: SnapshotContext): boolean {
  const { stage, leaf, visualDir } = handle;
  const { mainEl, viewerEl, theme, bgColor } = ctx;
  if (!mainEl || !viewerEl || !stage.isConnected) return false;

  const isNext = visualDir === 'next';
  const dark = isDarkTheme(theme);
  const newBack = captureVisiblePageCanvas(mainEl, viewerEl, bgColor, `${theme}:${bgColor}`);

  const underShadowReveal = document.createElement('div');
  underShadowReveal.className = 'animate-spread-shadow-bell pointer-events-none absolute inset-y-0';
  underShadowReveal.style.width = '50%';
  underShadowReveal.style.left = isNext ? '50%' : '0';
  underShadowReveal.style.zIndex = '2';
  const peakAlpha = dark ? 0.28 : 0.14;
  underShadowReveal.style.background = isNext
    ? `linear-gradient(to right, rgba(0,0,0,${peakAlpha}), rgba(0,0,0,${peakAlpha * 0.25}) 32%, transparent 60%)`
    : `linear-gradient(to left, rgba(0,0,0,${peakAlpha}), rgba(0,0,0,${peakAlpha * 0.25}) 32%, transparent 60%)`;
  stage.insertBefore(underShadowReveal, leaf);

  const underShadowCover = document.createElement('div');
  underShadowCover.className = 'animate-spread-shadow-bell pointer-events-none absolute inset-y-0';
  underShadowCover.style.width = '50%';
  underShadowCover.style.left = isNext ? '0' : '50%';
  underShadowCover.style.zIndex = '2';
  underShadowCover.style.background = isNext
    ? `linear-gradient(to left, rgba(0,0,0,${peakAlpha}), rgba(0,0,0,${peakAlpha * 0.25}) 32%, transparent 60%)`
    : `linear-gradient(to right, rgba(0,0,0,${peakAlpha}), rgba(0,0,0,${peakAlpha * 0.25}) 32%, transparent 60%)`;
  stage.insertBefore(underShadowCover, leaf);

  const backFace = newBack
    ? (() => {
        const face = document.createElement('div');
        face.className = 'flip-face flip-face-back';
        face.style.backgroundColor = bgColor;
        newBack.canvas.style.width = '200%';
        newBack.canvas.style.left = isNext ? '0' : '-100%';
        face.appendChild(newBack.canvas);

        const backShade = document.createElement('div');
        backShade.className = 'animate-spread-back-shade pointer-events-none absolute inset-0';
        backShade.style.background = dark
          ? isNext
            ? 'linear-gradient(to left, rgba(0,0,0,0.28), rgba(0,0,0,0.08) 40%, transparent 75%)'
            : 'linear-gradient(to right, rgba(0,0,0,0.28), rgba(0,0,0,0.08) 40%, transparent 75%)'
          : isNext
            ? 'linear-gradient(to left, rgba(0,0,0,0.14), rgba(0,0,0,0.04) 40%, transparent 75%)'
            : 'linear-gradient(to right, rgba(0,0,0,0.14), rgba(0,0,0,0.04) 40%, transparent 75%)';
        face.appendChild(backShade);
        face.appendChild(createPaperSpecular(dark, !isNext, 'animate-spread-back-specular'));
        return face;
      })()
    : createPaperBackFace(theme, isNext);

  leaf.appendChild(backFace);

  const frontShade = leaf.querySelector('[data-front-shade="true"]') as HTMLElement | null;
  if (frontShade) {
    frontShade.style.opacity = '';
    frontShade.style.animationPlayState = 'running';
  }
  const frontSpecular = leaf.querySelector('[data-front-specular="true"]') as HTMLElement | null;
  if (frontSpecular) {
    frontSpecular.style.opacity = '';
    frontSpecular.style.animationPlayState = 'running';
  }

  leaf.className = `flip-leaf ${isNext ? 'animate-flip-spread-next' : 'animate-flip-spread-prev'}`;
  void leaf.offsetWidth;

  attachCleanup(leaf, stage, 460);
  return true;
}

export interface InteractiveDragHandle {
  update: (dx: number) => void;
  finish: (commit: boolean, onComplete?: () => void) => void;
  destroy: () => void;
  width: number;
  towardLeft: boolean;
}

/**
 * GPU-composited finger-following cover drag turn (Kindle / Apple Books style).
 * Only updates `transform: translate3d(...)` and `opacity` during touchmove for 60/120fps.
 */
export function startInteractiveDragTurn(
  ctx: SnapshotContext,
  towardLeft: boolean
): InteractiveDragHandle | null {
  const { mainEl, viewerEl, overlayHost, theme, bgColor } = ctx;
  if (!mainEl || !viewerEl || !overlayHost) return null;

  const width = mainEl.getBoundingClientRect().width || window.innerWidth || 360;
  const captured = captureVisiblePageCanvas(mainEl, viewerEl, bgColor, `${theme}:${bgColor}`);
  if (!captured) return null;

  overlayHost.innerHTML = '';

  const stage = document.createElement('div');
  stage.setAttribute('aria-hidden', 'true');
  stage.className = 'pointer-events-none absolute inset-0 z-10 overflow-hidden';

  // Soft underlying dim veil that brightens smoothly as the top page moves away.
  const underDim = document.createElement('div');
  underDim.className = 'pointer-events-none absolute inset-0';
  underDim.style.backgroundColor = isDarkTheme(theme) ? 'rgba(0,0,0,0.45)' : 'rgba(0,0,0,0.16)';
  underDim.style.opacity = '1';
  underDim.style.willChange = 'opacity';
  stage.appendChild(underDim);

  const leaf = document.createElement('div');
  leaf.style.position = 'absolute';
  leaf.style.inset = '0';
  leaf.style.backgroundColor = bgColor;
  leaf.style.willChange = 'transform';
  leaf.style.transform = 'translate3d(0px, 0, 0)';
  leaf.style.boxShadow = towardLeft
    ? '14px 0 36px rgba(0,0,0,0.28), 2px 0 6px rgba(0,0,0,0.1)'
    : '-14px 0 36px rgba(0,0,0,0.28), -2px 0 6px rgba(0,0,0,0.1)';
  leaf.appendChild(captured.canvas);
  stage.appendChild(leaf);

  overlayHost.appendChild(stage);

  let finished = false;

  const update = (dx: number) => {
    if (finished || !stage.isConnected) return;
    const clamped = towardLeft
      ? Math.min(0, Math.max(-width, dx))
      : Math.max(0, Math.min(width, dx));
    const progress = Math.min(1, Math.abs(clamped) / width);
    leaf.style.transform = `translate3d(${clamped}px, 0, 0)`;
    underDim.style.opacity = `${Math.max(0, 1 - progress * 1.15).toFixed(3)}`;
  };

  const destroy = () => {
    finished = true;
    stage.remove();
  };

  const finish = (commit: boolean, onComplete?: () => void) => {
    if (finished) return;
    finished = true;
    if (!stage.isConnected) {
      onComplete?.();
      return;
    }

    const durationMs = commit ? 230 : 210;
    leaf.style.transition = `transform ${durationMs}ms cubic-bezier(0.22, 1, 0.36, 1)`;
    underDim.style.transition = `opacity ${durationMs}ms ease-out`;

    const targetX = commit ? (towardLeft ? -width * 1.04 : width * 1.04) : 0;
    leaf.style.transform = `translate3d(${targetX}px, 0, 0)`;
    underDim.style.opacity = commit ? '0' : '1';

    let cleaned = false;
    const done = () => {
      if (cleaned) return;
      cleaned = true;
      stage.remove();
      onComplete?.();
    };
    leaf.addEventListener('transitionend', done, { once: true });
    window.setTimeout(done, durationMs + 90);
  };

  return { update, finish, destroy, width, towardLeft };
}
