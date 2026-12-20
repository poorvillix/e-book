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

interface PaperCurlController {
  setProgress: (p: number) => void;
  animateTo: (targetP: number, durationMs: number, easing: 'easeInOut' | 'easeOut', onComplete?: () => void) => void;
  cancelAnimation: () => void;
  destroy: () => void;
  getProgress: () => number;
  width: number;
}

/**
 * Google Play Books-style cylindrical paper-curl engine.
 * Synchronizes 4 GPU layers via requestAnimationFrame:
 * 1. Fold-locked cast shadow onto the page underneath
 * 2. Front page clipped strictly at fold x (using double counter-translate for zero reflow)
 * 3. Outer drop shadow cast by the curled-over flap onto the front page
 * 4. Curled back-face containing real horizontally mirrored page text (bleed-through)
 *    + cylindrical ridge highlight and crease shading locked to the fold line.
 */
function createPaperCurlController(
  stage: HTMLDivElement,
  prepared: PreparedPageCapture,
  opts: {
    width: number;
    theme: ReaderTheme;
    bgColor: string;
    towardLeft: boolean;
    initialProgress: number;
  }
): PaperCurlController | null {
  const { width: W, theme, bgColor, towardLeft } = opts;
  const frontCanvas = buildCanvasFromData(prepared, true);
  const backCanvas = buildCanvasFromData(prepared, false);
  if (!frontCanvas || !backCanvas) return null;

  const dark = isDarkTheme(theme);
  const castShadowWidth = Math.min(92, Math.max(54, Math.round(W * 0.16)));
  const outerShadowWidth = Math.min(44, Math.max(26, Math.round(W * 0.08)));
  const cylinderWidth = Math.min(150, Math.max(90, Math.round(W * 0.28)));

  const curlRoot = document.createElement('div');
  curlRoot.className = 'pointer-events-none absolute inset-0 overflow-hidden';

  // Layer 1: Cast shadow onto the revealed page underneath
  const castShadow = document.createElement('div');
  castShadow.style.position = 'absolute';
  castShadow.style.top = '0';
  castShadow.style.bottom = '0';
  castShadow.style.left = '0';
  castShadow.style.width = `${castShadowWidth}px`;
  castShadow.style.zIndex = '1';
  castShadow.style.willChange = 'transform, opacity';
  castShadow.style.background = dark
    ? towardLeft
      ? 'linear-gradient(to right, rgba(0,0,0,0.62), rgba(0,0,0,0.28) 38%, rgba(0,0,0,0.06) 72%, transparent)'
      : 'linear-gradient(to left, rgba(0,0,0,0.62), rgba(0,0,0,0.28) 38%, rgba(0,0,0,0.06) 72%, transparent)'
    : towardLeft
      ? 'linear-gradient(to right, rgba(0,0,0,0.3), rgba(0,0,0,0.12) 38%, rgba(0,0,0,0.03) 72%, transparent)'
      : 'linear-gradient(to left, rgba(0,0,0,0.3), rgba(0,0,0,0.12) 38%, rgba(0,0,0,0.03) 72%, transparent)';
  curlRoot.appendChild(castShadow);

  // Layer 2: Front page clipped at fold x via counter-translate (pure GPU, zero layout thrash)
  const frontClip = document.createElement('div');
  frontClip.style.position = 'absolute';
  frontClip.style.inset = '0';
  frontClip.style.overflow = 'hidden';
  frontClip.style.zIndex = '2';
  frontClip.style.willChange = 'transform';

  const frontInner = document.createElement('div');
  frontInner.style.position = 'absolute';
  frontInner.style.inset = '0';
  frontInner.style.backgroundColor = bgColor;
  frontInner.style.willChange = 'transform';
  frontInner.appendChild(frontCanvas.canvas);
  frontClip.appendChild(frontInner);

  // Concave shading along the front page right before it lifts into the curl
  const frontBendShade = document.createElement('div');
  frontBendShade.style.position = 'absolute';
  frontBendShade.style.top = '0';
  frontBendShade.style.bottom = '0';
  frontBendShade.style.width = '40px';
  if (towardLeft) {
    frontBendShade.style.right = '0';
    frontBendShade.style.background = dark
      ? 'linear-gradient(to left, rgba(0,0,0,0.38), rgba(0,0,0,0.1) 50%, transparent)'
      : 'linear-gradient(to left, rgba(0,0,0,0.14), rgba(0,0,0,0.04) 50%, transparent)';
  } else {
    frontBendShade.style.left = '0';
    frontBendShade.style.background = dark
      ? 'linear-gradient(to right, rgba(0,0,0,0.38), rgba(0,0,0,0.1) 50%, transparent)'
      : 'linear-gradient(to right, rgba(0,0,0,0.14), rgba(0,0,0,0.04) 50%, transparent)';
  }
  frontClip.appendChild(frontBendShade);
  curlRoot.appendChild(frontClip);

  // Layer 3: Outer drop shadow cast by the folded-over flap onto the front page
  const outerShadow = document.createElement('div');
  outerShadow.style.position = 'absolute';
  outerShadow.style.top = '0';
  outerShadow.style.bottom = '0';
  outerShadow.style.left = '0';
  outerShadow.style.width = `${outerShadowWidth}px`;
  outerShadow.style.zIndex = '3';
  outerShadow.style.willChange = 'transform, opacity';
  outerShadow.style.background = dark
    ? towardLeft
      ? 'linear-gradient(to left, rgba(0,0,0,0.52), rgba(0,0,0,0.18) 45%, transparent)'
      : 'linear-gradient(to right, rgba(0,0,0,0.52), rgba(0,0,0,0.18) 45%, transparent)'
    : towardLeft
      ? 'linear-gradient(to left, rgba(0,0,0,0.22), rgba(0,0,0,0.07) 45%, transparent)'
      : 'linear-gradient(to right, rgba(0,0,0,0.22), rgba(0,0,0,0.07) 45%, transparent)';
  curlRoot.appendChild(outerShadow);

  // Layer 4: Curled back-face with real mirrored page bleed-through + cylindrical ridge lighting
  const backFlap = document.createElement('div');
  backFlap.style.position = 'absolute';
  backFlap.style.top = '0';
  backFlap.style.bottom = '0';
  backFlap.style.left = '0';
  backFlap.style.width = `${W}px`;
  backFlap.style.overflow = 'hidden';
  backFlap.style.zIndex = '4';
  backFlap.style.backgroundColor = BACK_FACE_BG[theme];
  backFlap.style.willChange = 'transform, clip-path';

  const mirrorWrap = document.createElement('div');
  mirrorWrap.style.position = 'absolute';
  mirrorWrap.style.inset = '0';
  mirrorWrap.style.transform = 'scaleX(-1)';
  mirrorWrap.style.opacity = dark ? '0.22' : '0.28';
  mirrorWrap.appendChild(backCanvas.canvas);
  backFlap.appendChild(mirrorWrap);

  // Cylindrical specular ridge highlight + crease shading tracking the fold edge
  const cylinderLight = document.createElement('div');
  cylinderLight.style.position = 'absolute';
  cylinderLight.style.top = '0';
  cylinderLight.style.bottom = '0';
  cylinderLight.style.left = '0';
  cylinderLight.style.width = `${cylinderWidth}px`;
  cylinderLight.style.willChange = 'transform';
  cylinderLight.style.background = dark
    ? towardLeft
      ? 'linear-gradient(to right, rgba(0,0,0,0) 0%, rgba(0,0,0,0.26) 44%, rgba(255,255,255,0.13) 76%, rgba(255,255,255,0.03) 90%, rgba(0,0,0,0.48) 100%)'
      : 'linear-gradient(to left, rgba(0,0,0,0) 0%, rgba(0,0,0,0.26) 44%, rgba(255,255,255,0.13) 76%, rgba(255,255,255,0.03) 90%, rgba(0,0,0,0.48) 100%)'
    : towardLeft
      ? 'linear-gradient(to right, rgba(0,0,0,0) 0%, rgba(0,0,0,0.07) 44%, rgba(255,255,255,0.56) 76%, rgba(255,255,255,0.2) 89%, rgba(0,0,0,0.18) 100%)'
      : 'linear-gradient(to left, rgba(0,0,0,0) 0%, rgba(0,0,0,0.07) 44%, rgba(255,255,255,0.56) 76%, rgba(255,255,255,0.2) 89%, rgba(0,0,0,0.18) 100%)';
  backFlap.appendChild(cylinderLight);

  curlRoot.appendChild(backFlap);
  stage.appendChild(curlRoot);

  let currentP = 0;
  let rafId: number | null = null;
  let safetyTid: number | null = null;
  let destroyed = false;

  const setProgress = (rawP: number) => {
    if (destroyed) return;
    const p = Math.min(1, Math.max(0, rawP));
    currentP = p;

    const shadowBell = Math.pow(Math.sin(Math.PI * p), 0.35);
    const flapBell = Math.min(1, p * 5) * Math.min(1, (1 - p) * 5);

    if (towardLeft) {
      const x = W * (1 - p);
      const d = W - x;
      frontClip.style.transform = `translate3d(${x - W}px, 0, 0)`;
      frontInner.style.transform = `translate3d(${W - x}px, 0, 0)`;
      frontBendShade.style.opacity = `${shadowBell.toFixed(3)}`;

      castShadow.style.transform = `translate3d(${x}px, 0, 0)`;
      castShadow.style.opacity = `${shadowBell.toFixed(3)}`;

      backFlap.style.clipPath = `inset(0 ${x.toFixed(2)}px 0 0)`;
      backFlap.style.transform = `translate3d(${2 * x - W}px, 0, 0)`;
      cylinderLight.style.transform = `translate3d(${d - cylinderWidth}px, 0, 0)`;

      outerShadow.style.transform = `translate3d(${2 * x - W - outerShadowWidth}px, 0, 0)`;
      outerShadow.style.opacity = `${flapBell.toFixed(3)}`;
    } else {
      const x = W * p;
      frontClip.style.transform = `translate3d(${x}px, 0, 0)`;
      frontInner.style.transform = `translate3d(${-x}px, 0, 0)`;
      frontBendShade.style.opacity = `${shadowBell.toFixed(3)}`;

      castShadow.style.transform = `translate3d(${x - castShadowWidth}px, 0, 0)`;
      castShadow.style.opacity = `${shadowBell.toFixed(3)}`;

      backFlap.style.clipPath = `inset(0 0 0 ${(W - x).toFixed(2)}px)`;
      backFlap.style.transform = `translate3d(${2 * x - W}px, 0, 0)`;
      cylinderLight.style.transform = `translate3d(${W - x}px, 0, 0)`;

      outerShadow.style.transform = `translate3d(${2 * x}px, 0, 0)`;
      outerShadow.style.opacity = `${flapBell.toFixed(3)}`;
    }
  };

  const cancelAnimation = () => {
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (safetyTid !== null) {
      window.clearTimeout(safetyTid);
      safetyTid = null;
    }
  };

  const destroy = () => {
    destroyed = true;
    cancelAnimation();
    curlRoot.remove();
  };

  const animateTo = (
    targetP: number,
    durationMs: number,
    easing: 'easeInOut' | 'easeOut',
    onComplete?: () => void
  ) => {
    cancelAnimation();
    const startP = currentP;
    const delta = targetP - startP;
    if (Math.abs(delta) < 0.001 || durationMs <= 0) {
      setProgress(targetP);
      onComplete?.();
      return;
    }
    let completed = false;
    const finishOnce = () => {
      if (completed) return;
      completed = true;
      cancelAnimation();
      if (!destroyed) setProgress(targetP);
      onComplete?.();
    };
    const startAt = performance.now();
    const step = (now: number) => {
      if (destroyed || !stage.isConnected) {
        finishOnce();
        return;
      }
      const t = Math.min(1, (now - startAt) / durationMs);
      const eased =
        easing === 'easeOut'
          ? 1 - Math.pow(1 - t, 3)
          : t < 0.5
            ? 4 * t * t * t
            : 1 - Math.pow(-2 * t + 2, 3) / 2;
      setProgress(startP + delta * eased);
      if (t < 1) {
        rafId = window.requestAnimationFrame(step);
      } else {
        finishOnce();
      }
    };
    rafId = window.requestAnimationFrame(step);
    safetyTid = window.setTimeout(finishOnce, durationMs + 240);
  };

  setProgress(opts.initialProgress);
  return {
    setProgress,
    animateTo,
    cancelAnimation,
    destroy,
    getProgress: () => currentP,
    width: W,
  };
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

  const isSpreadFlip = effect === 'flip' && isSpread;
  const spineLeft = isSpreadFlip ? visualDir === 'next' : writingMode !== 'vertical';
  const towardLeft = isSpread ? visualDir === 'next' : spineLeft;

  // Real Google Play Books-style cylindrical paper curl
  if (effect === 'curl') {
    const prepared = preparePageCaptureData(mainEl, viewerEl, bgColor, `${theme}:${bgColor}`);
    if (!prepared) return false;

    overlayHost.innerHTML = '';
    const stage = document.createElement('div');
    stage.setAttribute('aria-hidden', 'true');
    stage.className = 'pointer-events-none absolute inset-0 z-10 overflow-hidden';
    overlayHost.appendChild(stage);

    const width = mainEl.getBoundingClientRect().width || window.innerWidth || 360;
    const ctrl = createPaperCurlController(stage, prepared, {
      width,
      theme,
      bgColor,
      towardLeft,
      initialProgress: 0,
    });
    if (!ctrl) {
      stage.remove();
      return false;
    }
    ctrl.animateTo(1, 440, 'easeInOut', () => {
      ctrl.destroy();
      stage.remove();
    });
    return true;
  }

  const captured = captureVisiblePageCanvas(mainEl, viewerEl, bgColor, `${theme}:${bgColor}`);
  if (!captured) return false;

  overlayHost.innerHTML = '';

  const stage = document.createElement('div');
  stage.setAttribute('aria-hidden', 'true');
  stage.className = 'book-stage pointer-events-none absolute inset-0 z-10';

  const dark = isDarkTheme(theme);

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
  overlayHost.appendChild(stage);

  if (effect === 'cover') {
    leaf.className = towardLeft ? 'animate-cover-out-left' : 'animate-cover-out-right';
  } else if (isSpreadFlip) {
    leaf.className = `flip-leaf ${visualDir === 'next' ? 'animate-flip-spread-next' : 'animate-flip-spread-prev'}`;
  } else {
    leaf.className = spineLeft ? 'animate-flip-out-left' : 'animate-flip-out-right';
  }
  void leaf.offsetWidth;

  const durationMs = effect === 'cover' ? 320 : isSpreadFlip ? 460 : 380;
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

  const spineLeft = writingMode !== 'vertical';

  // Real Google Play Books-style cylindrical paper uncurl back down from the spine
  if (effect === 'curl') {
    const prepared = preparePageCaptureData(mainEl, viewerEl, bgColor, `${theme}:${bgColor}`);
    if (!prepared) {
      stage.remove();
      return false;
    }
    const width = mainEl.getBoundingClientRect().width || window.innerWidth || 360;
    const ctrl = createPaperCurlController(stage, prepared, {
      width,
      theme,
      bgColor,
      towardLeft: spineLeft,
      initialProgress: 1,
    });
    if (!ctrl) {
      stage.remove();
      return false;
    }
    ctrl.animateTo(0, 440, 'easeInOut', () => {
      ctrl.destroy();
      stage.remove();
    });
    return true;
  }

  const captured = captureVisiblePageCanvas(mainEl, viewerEl, bgColor, `${theme}:${bgColor}`);
  if (!captured) {
    stage.remove();
    return false;
  }

  const dark = isDarkTheme(theme);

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
      ? 'linear-gradient(to left, rgba(0,0,0,0.26), rgba(0,0,0,0.05) 35%, transparent)'
      : 'linear-gradient(to right, rgba(0,0,0,0.26), rgba(0,0,0,0.05) 35%, transparent)';
    frontFace.appendChild(shade);
    frontFace.appendChild(createPaperSpecular(dark, spineLeft, 'animate-flip-specular-in'));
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

export interface InteractiveSpreadDragHandle extends InteractiveDragHandle {
  attachBackFace: (ctx: SnapshotContext) => void;
  stage: HTMLDivElement;
}

interface SpreadCurlController {
  setProgress: (p: number) => void;
  animateTo: (
    targetP: number,
    durationMs: number,
    easing: 'easeInOut' | 'easeOut',
    onComplete?: () => void
  ) => void;
  attachNewOppositePage: (ctx: SnapshotContext) => void;
  destroy: () => void;
  getProgress: () => number;
  stage: HTMLDivElement;
  halfWidth: number;
}

/**
 * Physically accurate 2-page open-book paper curl (hinged at center spine M = W / 2).
 * - Non-turning half stays 100% flat and stationary on the desk.
 * - Only the turning half (width M) peels from outer edge to center spine while its back face
 *   unrolls the REAL upright opposite page of the new spread over the stationary half:
 *   tip t = W * (1 - p), fold f = W * (1 - p / 2), flap width = M * p (exact length conservation).
 */
function createSpreadCurlController(
  ctx: SnapshotContext,
  visualDir: 'next' | 'prev'
): SpreadCurlController | null {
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
  stage.className = 'pointer-events-none absolute inset-0 z-10 overflow-hidden';

  const W = mainEl.getBoundingClientRect().width || window.innerWidth || 800;
  const M = W / 2;
  const isNext = visualDir === 'next';
  const dark = isDarkTheme(theme);

  const castShadowWidth = Math.min(76, Math.max(44, Math.round(M * 0.18)));
  const outerShadowWidth = Math.min(34, Math.max(20, Math.round(M * 0.08)));
  const cylinderWidth = Math.min(110, Math.max(68, Math.round(M * 0.28)));

  // 1. Stationary half (stays completely flat; covered gradually by the incoming new opposite page)
  const stationaryHalf = document.createElement('div');
  stationaryHalf.style.position = 'absolute';
  stationaryHalf.style.top = '0';
  stationaryHalf.style.bottom = '0';
  stationaryHalf.style.width = `${M}px`;
  stationaryHalf.style.left = isNext ? '0' : `${M}px`;
  stationaryHalf.style.overflow = 'hidden';
  stationaryHalf.style.backgroundColor = bgColor;
  stationaryHalf.style.zIndex = '1';
  oldStationary.canvas.style.width = `${W}px`;
  oldStationary.canvas.style.left = isNext ? '0' : `${-M}px`;
  stationaryHalf.appendChild(oldStationary.canvas);
  stage.appendChild(stationaryHalf);

  // 2. Cast shadow onto the revealed new turning half underneath (at fold f)
  const castShadow = document.createElement('div');
  castShadow.style.position = 'absolute';
  castShadow.style.top = '0';
  castShadow.style.bottom = '0';
  castShadow.style.left = '0';
  castShadow.style.width = `${castShadowWidth}px`;
  castShadow.style.zIndex = '2';
  castShadow.style.willChange = 'transform, opacity';
  castShadow.style.background = dark
    ? isNext
      ? 'linear-gradient(to right, rgba(0,0,0,0.58), rgba(0,0,0,0.24) 40%, transparent)'
      : 'linear-gradient(to left, rgba(0,0,0,0.58), rgba(0,0,0,0.24) 40%, transparent)'
    : isNext
      ? 'linear-gradient(to right, rgba(0,0,0,0.26), rgba(0,0,0,0.1) 40%, transparent)'
      : 'linear-gradient(to left, rgba(0,0,0,0.26), rgba(0,0,0,0.1) 40%, transparent)';
  stage.appendChild(castShadow);

  // 3. Turning front half (clipped strictly between center spine M and fold f)
  const turningHalfWrap = document.createElement('div');
  turningHalfWrap.style.position = 'absolute';
  turningHalfWrap.style.top = '0';
  turningHalfWrap.style.bottom = '0';
  turningHalfWrap.style.width = `${M}px`;
  turningHalfWrap.style.left = isNext ? `${M}px` : '0';
  turningHalfWrap.style.overflow = 'hidden';
  turningHalfWrap.style.zIndex = '3';

  const frontClip = document.createElement('div');
  frontClip.style.position = 'absolute';
  frontClip.style.inset = '0';
  frontClip.style.overflow = 'hidden';
  frontClip.style.willChange = 'transform';

  const frontInner = document.createElement('div');
  frontInner.style.position = 'absolute';
  frontInner.style.inset = '0';
  frontInner.style.backgroundColor = bgColor;
  frontInner.style.willChange = 'transform';
  oldTurning.canvas.style.width = `${W}px`;
  oldTurning.canvas.style.left = isNext ? `${-M}px` : '0';
  frontInner.appendChild(oldTurning.canvas);
  frontClip.appendChild(frontInner);

  const frontBendShade = document.createElement('div');
  frontBendShade.style.position = 'absolute';
  frontBendShade.style.top = '0';
  frontBendShade.style.bottom = '0';
  frontBendShade.style.width = '34px';
  if (isNext) {
    frontBendShade.style.right = '0';
    frontBendShade.style.background = dark
      ? 'linear-gradient(to left, rgba(0,0,0,0.34), rgba(0,0,0,0.08) 55%, transparent)'
      : 'linear-gradient(to left, rgba(0,0,0,0.13), rgba(0,0,0,0.03) 55%, transparent)';
  } else {
    frontBendShade.style.left = '0';
    frontBendShade.style.background = dark
      ? 'linear-gradient(to right, rgba(0,0,0,0.34), rgba(0,0,0,0.08) 55%, transparent)'
      : 'linear-gradient(to right, rgba(0,0,0,0.13), rgba(0,0,0,0.03) 55%, transparent)';
  }
  frontClip.appendChild(frontBendShade);
  turningHalfWrap.appendChild(frontClip);
  stage.appendChild(turningHalfWrap);

  // 4. Outer drop shadow cast by the curled back-flap's tip onto the stationary/front page
  const outerShadow = document.createElement('div');
  outerShadow.style.position = 'absolute';
  outerShadow.style.top = '0';
  outerShadow.style.bottom = '0';
  outerShadow.style.left = '0';
  outerShadow.style.width = `${outerShadowWidth}px`;
  outerShadow.style.zIndex = '4';
  outerShadow.style.willChange = 'transform, opacity';
  outerShadow.style.background = dark
    ? isNext
      ? 'linear-gradient(to left, rgba(0,0,0,0.48), rgba(0,0,0,0.15) 45%, transparent)'
      : 'linear-gradient(to right, rgba(0,0,0,0.48), rgba(0,0,0,0.15) 45%, transparent)'
    : isNext
      ? 'linear-gradient(to left, rgba(0,0,0,0.2), rgba(0,0,0,0.06) 45%, transparent)'
      : 'linear-gradient(to right, rgba(0,0,0,0.2), rgba(0,0,0,0.06) 45%, transparent)';
  stage.appendChild(outerShadow);

  // 5. Curled back-face flap (width M, displays the REAL upright new opposite page once ready)
  const backFlap = document.createElement('div');
  backFlap.style.position = 'absolute';
  backFlap.style.top = '0';
  backFlap.style.bottom = '0';
  backFlap.style.left = '0';
  backFlap.style.width = `${M}px`;
  backFlap.style.overflow = 'hidden';
  backFlap.style.zIndex = '5';
  backFlap.style.backgroundColor = BACK_FACE_BG[theme];
  backFlap.style.willChange = 'transform, clip-path';

  const backContentHost = document.createElement('div');
  backContentHost.style.position = 'absolute';
  backContentHost.style.inset = '0';
  backFlap.appendChild(backContentHost);

  const cylinderLight = document.createElement('div');
  cylinderLight.style.position = 'absolute';
  cylinderLight.style.top = '0';
  cylinderLight.style.bottom = '0';
  cylinderLight.style.left = '0';
  cylinderLight.style.width = `${cylinderWidth}px`;
  cylinderLight.style.willChange = 'transform, opacity';
  cylinderLight.style.background = dark
    ? isNext
      ? 'linear-gradient(to right, rgba(0,0,0,0) 0%, rgba(0,0,0,0.24) 44%, rgba(255,255,255,0.12) 76%, rgba(255,255,255,0.03) 90%, rgba(0,0,0,0.42) 100%)'
      : 'linear-gradient(to left, rgba(0,0,0,0) 0%, rgba(0,0,0,0.24) 44%, rgba(255,255,255,0.12) 76%, rgba(255,255,255,0.03) 90%, rgba(0,0,0,0.42) 100%)'
    : isNext
      ? 'linear-gradient(to right, rgba(0,0,0,0) 0%, rgba(0,0,0,0.06) 44%, rgba(255,255,255,0.52) 76%, rgba(255,255,255,0.18) 89%, rgba(0,0,0,0.16) 100%)'
      : 'linear-gradient(to left, rgba(0,0,0,0) 0%, rgba(0,0,0,0.06) 44%, rgba(255,255,255,0.52) 76%, rgba(255,255,255,0.18) 89%, rgba(0,0,0,0.16) 100%)';
  backFlap.appendChild(cylinderLight);

  stage.appendChild(backFlap);
  overlayHost.appendChild(stage);

  let currentP = 0;
  let rafId: number | null = null;
  let safetyTid: number | null = null;
  let destroyed = false;

  const setProgress = (rawP: number) => {
    if (destroyed) return;
    const p = Math.min(1, Math.max(0, rawP));
    currentP = p;

    const shadowBell = Math.pow(Math.sin(Math.PI * p), 0.35);
    const flapBell = Math.min(1, p * 5) * Math.min(1, (1 - p) * 5);
    const flapW = M * p;

    if (isNext) {
      // Right page curls left around center spine M:
      // tip t: W -> 0, fold f: W -> M, flap spans [t, f] with width M * p.
      const t = W * (1 - p);
      const f = W * (1 - p / 2);
      const localShift = M - (f - M); // 0 -> M

      frontClip.style.transform = `translate3d(${-localShift}px, 0, 0)`;
      frontInner.style.transform = `translate3d(${localShift}px, 0, 0)`;
      frontBendShade.style.opacity = shadowBell.toFixed(3);

      castShadow.style.transform = `translate3d(${f}px, 0, 0)`;
      castShadow.style.opacity = shadowBell.toFixed(3);

      backFlap.style.transform = `translate3d(${t}px, 0, 0)`;
      backFlap.style.clipPath = `inset(0 ${(M - flapW).toFixed(2)}px 0 0)`;
      cylinderLight.style.transform = `translate3d(${flapW - cylinderWidth}px, 0, 0)`;
      cylinderLight.style.opacity = shadowBell.toFixed(3);

      outerShadow.style.transform = `translate3d(${t - outerShadowWidth}px, 0, 0)`;
      outerShadow.style.opacity = flapBell.toFixed(3);
    } else {
      // Left page curls right around center spine M:
      // tip t: 0 -> W, fold f: 0 -> M, flap spans [f, t] with width M * p.
      const t = W * p;
      const f = M * p;

      frontClip.style.transform = `translate3d(${f}px, 0, 0)`;
      frontInner.style.transform = `translate3d(${-f}px, 0, 0)`;
      frontBendShade.style.opacity = shadowBell.toFixed(3);

      castShadow.style.transform = `translate3d(${f - castShadowWidth}px, 0, 0)`;
      castShadow.style.opacity = shadowBell.toFixed(3);

      backFlap.style.transform = `translate3d(${t - M}px, 0, 0)`;
      backFlap.style.clipPath = `inset(0 0 0 ${(M - flapW).toFixed(2)}px)`;
      cylinderLight.style.transform = `translate3d(${M - flapW}px, 0, 0)`;
      cylinderLight.style.opacity = shadowBell.toFixed(3);

      outerShadow.style.transform = `translate3d(${t}px, 0, 0)`;
      outerShadow.style.opacity = flapBell.toFixed(3);
    }
  };

  const attachNewOppositePage = (backCtx: SnapshotContext) => {
    if (destroyed || !stage.isConnected || !backCtx.mainEl || !backCtx.viewerEl) return;
    const newBack = captureVisiblePageCanvas(
      backCtx.mainEl,
      backCtx.viewerEl,
      backCtx.bgColor,
      `${backCtx.theme}:${backCtx.bgColor}`
    );
    if (!newBack) return;
    backFlap.style.backgroundColor = bgColor;
    backContentHost.innerHTML = '';
    newBack.canvas.style.width = `${W}px`;
    newBack.canvas.style.left = isNext ? '0' : `${-M}px`;
    backContentHost.appendChild(newBack.canvas);
  };

  const cancelAnimation = () => {
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (safetyTid !== null) {
      window.clearTimeout(safetyTid);
      safetyTid = null;
    }
  };

  const destroy = () => {
    destroyed = true;
    cancelAnimation();
    stage.remove();
  };

  const animateTo = (
    targetP: number,
    durationMs: number,
    easing: 'easeInOut' | 'easeOut',
    onComplete?: () => void
  ) => {
    cancelAnimation();
    const startP = currentP;
    const delta = targetP - startP;
    if (Math.abs(delta) < 0.001 || durationMs <= 0) {
      setProgress(targetP);
      onComplete?.();
      return;
    }
    let completed = false;
    const finishOnce = () => {
      if (completed) return;
      completed = true;
      cancelAnimation();
      if (!destroyed) setProgress(targetP);
      onComplete?.();
    };
    const startAt = performance.now();
    const step = (now: number) => {
      if (destroyed || !stage.isConnected) {
        finishOnce();
        return;
      }
      const t = Math.min(1, (now - startAt) / durationMs);
      const eased =
        easing === 'easeOut'
          ? 1 - Math.pow(1 - t, 3)
          : t < 0.5
            ? 4 * t * t * t
            : 1 - Math.pow(-2 * t + 2, 3) / 2;
      setProgress(startP + delta * eased);
      if (t < 1) {
        rafId = window.requestAnimationFrame(step);
      } else {
        finishOnce();
      }
    };
    rafId = window.requestAnimationFrame(step);
    safetyTid = window.setTimeout(finishOnce, durationMs + 240);
  };

  setProgress(0);
  return {
    setProgress,
    animateTo,
    attachNewOppositePage,
    destroy,
    getProgress: () => currentP,
    stage,
    halfWidth: M,
  };
}

/**
 * Tap/keyboard 2-page spread curl (mounts stationary half + turning half, then animates
 * once the new spread renders underneath so the back face shows the real new opposite page).
 */
export function mountSpreadCurlTurnStage(
  ctx: SnapshotContext,
  visualDir: 'next' | 'prev'
): {
  stage: HTMLDivElement;
  animate: (nextCtx: SnapshotContext) => void;
  destroy: () => void;
} | null {
  const ctrl = createSpreadCurlController(ctx, visualDir);
  if (!ctrl) return null;
  return {
    stage: ctrl.stage,
    animate: (nextCtx: SnapshotContext) => {
      ctrl.attachNewOppositePage(nextCtx);
      ctrl.animateTo(1, 440, 'easeInOut', () => ctrl.destroy());
    },
    destroy: () => ctrl.destroy(),
  };
}

/**
 * Interactive 2-page spread curl drag (mouse/touch drag span = 1 single page width M).
 */
export function startInteractiveSpreadCurlDrag(
  ctx: SnapshotContext,
  visualDir: 'next' | 'prev'
): InteractiveSpreadDragHandle | null {
  const ctrl = createSpreadCurlController(ctx, visualDir);
  if (!ctrl) return null;

  const isNext = visualDir === 'next';
  const dragSpan = Math.max(220, ctrl.halfWidth);
  let finished = false;

  return {
    stage: ctrl.stage,
    width: dragSpan,
    towardLeft: isNext,
    attachBackFace: (backCtx: SnapshotContext) => ctrl.attachNewOppositePage(backCtx),
    update: (dx: number) => {
      if (finished || !ctrl.stage.isConnected) return;
      const signed = isNext ? -dx : dx;
      ctrl.setProgress(Math.max(0, signed) / dragSpan);
    },
    finish: (commit: boolean, onComplete?: () => void) => {
      if (finished) return;
      finished = true;
      const target = commit ? 1 : 0;
      const remaining = Math.abs(target - ctrl.getProgress());
      const duration = Math.max(150, Math.round(remaining * 340));
      ctrl.animateTo(target, duration, 'easeOut', () => {
        ctrl.destroy();
        onComplete?.();
      });
    },
    destroy: () => {
      finished = true;
      ctrl.destroy();
    },
  };
}

/**
 * Interactive 2-page spread cover drag (slides only the turning half toward the center spine,
 * revealing the new turning half underneath while the opposite half stays calm).
 */
export function startInteractiveSpreadCoverDrag(
  ctx: SnapshotContext,
  visualDir: 'next' | 'prev'
): InteractiveSpreadDragHandle | null {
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
  stage.className = 'pointer-events-none absolute inset-0 z-10 overflow-hidden';

  const W = mainEl.getBoundingClientRect().width || window.innerWidth || 800;
  const M = W / 2;
  const isNext = visualDir === 'next';
  const dark = isDarkTheme(theme);

  // Stationary half stays flat until the turning half finishes sliding into the spine
  const stationaryHalf = document.createElement('div');
  stationaryHalf.style.position = 'absolute';
  stationaryHalf.style.top = '0';
  stationaryHalf.style.bottom = '0';
  stationaryHalf.style.width = `${M}px`;
  stationaryHalf.style.left = isNext ? '0' : `${M}px`;
  stationaryHalf.style.overflow = 'hidden';
  stationaryHalf.style.backgroundColor = bgColor;
  stationaryHalf.style.zIndex = '3';
  oldStationary.canvas.style.width = `${W}px`;
  oldStationary.canvas.style.left = isNext ? '0' : `${-M}px`;
  stationaryHalf.appendChild(oldStationary.canvas);
  stage.appendChild(stationaryHalf);

  // Turning half container clips the sliding sheet strictly to its own half of the book
  const turningSlot = document.createElement('div');
  turningSlot.style.position = 'absolute';
  turningSlot.style.top = '0';
  turningSlot.style.bottom = '0';
  turningSlot.style.width = `${M}px`;
  turningSlot.style.left = isNext ? `${M}px` : '0';
  turningSlot.style.overflow = 'hidden';
  turningSlot.style.zIndex = '2';

  const underDim = document.createElement('div');
  underDim.className = 'pointer-events-none absolute inset-0';
  underDim.style.backgroundColor = dark ? 'rgba(0,0,0,0.42)' : 'rgba(0,0,0,0.14)';
  underDim.style.opacity = '1';
  underDim.style.willChange = 'opacity';
  turningSlot.appendChild(underDim);

  const leaf = document.createElement('div');
  leaf.style.position = 'absolute';
  leaf.style.inset = '0';
  leaf.style.backgroundColor = bgColor;
  leaf.style.willChange = 'transform';
  leaf.style.transform = 'translate3d(0px, 0, 0)';
  leaf.style.boxShadow = isNext
    ? '12px 0 32px rgba(0,0,0,0.24)'
    : '-12px 0 32px rgba(0,0,0,0.24)';
  oldTurning.canvas.style.width = `${W}px`;
  oldTurning.canvas.style.left = isNext ? `${-M}px` : '0';
  leaf.appendChild(oldTurning.canvas);
  turningSlot.appendChild(leaf);

  stage.appendChild(turningSlot);
  overlayHost.appendChild(stage);

  let finished = false;
  const dragSpan = Math.max(220, M);

  return {
    stage,
    width: dragSpan,
    towardLeft: isNext,
    attachBackFace: () => {},
    update: (dx: number) => {
      if (finished || !stage.isConnected) return;
      const clamped = isNext
        ? Math.min(0, Math.max(-M, dx))
        : Math.max(0, Math.min(M, dx));
      const p = Math.min(1, Math.abs(clamped) / M);
      leaf.style.transform = `translate3d(${clamped}px, 0, 0)`;
      underDim.style.opacity = Math.max(0, 1 - p * 1.15).toFixed(3);
    },
    finish: (commit: boolean, onComplete?: () => void) => {
      if (finished) return;
      finished = true;
      if (!stage.isConnected) {
        onComplete?.();
        return;
      }
      const durationMs = commit ? 220 : 200;
      leaf.style.transition = `transform ${durationMs}ms cubic-bezier(0.22, 1, 0.36, 1)`;
      underDim.style.transition = `opacity ${durationMs}ms ease-out`;
      stationaryHalf.style.transition = `opacity ${durationMs}ms ease-out`;
      const targetX = commit ? (isNext ? -M * 1.02 : M * 1.02) : 0;
      leaf.style.transform = `translate3d(${targetX}px, 0, 0)`;
      underDim.style.opacity = commit ? '0' : '1';
      if (commit) stationaryHalf.style.opacity = '0';

      let cleaned = false;
      const done = () => {
        if (cleaned) return;
        cleaned = true;
        stage.remove();
        onComplete?.();
      };
      leaf.addEventListener('transitionend', done, { once: true });
      window.setTimeout(done, durationMs + 90);
    },
    destroy: () => {
      finished = true;
      stage.remove();
    },
  };
}

/**
 * Interactive 3D spread flip drag (0deg <-> ±180deg around center spine).
 * Drag span = 1 single page width (half screen) for effortless desktop book turning.
 */
export function startInteractiveSpreadFlipDrag(
  ctx: SnapshotContext,
  visualDir: 'next' | 'prev'
): InteractiveSpreadDragHandle | null {
  const { mainEl, theme, bgColor } = ctx;
  if (!mainEl) return null;

  const spreadHandle = mountSpreadTurnStage(ctx, visualDir);
  if (!spreadHandle) return null;

  const { stage, leaf } = spreadHandle;
  const width = mainEl.getBoundingClientRect().width || window.innerWidth || 800;
  const isNext = visualDir === 'next';
  const dark = isDarkTheme(theme);

  leaf.style.transformOrigin = isNext ? 'left center' : 'right center';
  leaf.style.transform = 'rotateY(0deg)';

  // Dynamic bell-curve shadows on both halves driven by drag progress (0 -> 1 -> 0)
  const peakAlpha = dark ? 0.28 : 0.14;
  const underShadowReveal = document.createElement('div');
  underShadowReveal.className = 'pointer-events-none absolute inset-y-0';
  underShadowReveal.style.width = '50%';
  underShadowReveal.style.left = isNext ? '50%' : '0';
  underShadowReveal.style.zIndex = '2';
  underShadowReveal.style.opacity = '0';
  underShadowReveal.style.willChange = 'opacity';
  underShadowReveal.style.background = isNext
    ? `linear-gradient(to right, rgba(0,0,0,${peakAlpha}), rgba(0,0,0,${peakAlpha * 0.25}) 32%, transparent 60%)`
    : `linear-gradient(to left, rgba(0,0,0,${peakAlpha}), rgba(0,0,0,${peakAlpha * 0.25}) 32%, transparent 60%)`;
  stage.insertBefore(underShadowReveal, leaf);

  const underShadowCover = document.createElement('div');
  underShadowCover.className = 'pointer-events-none absolute inset-y-0';
  underShadowCover.style.width = '50%';
  underShadowCover.style.left = isNext ? '0' : '50%';
  underShadowCover.style.zIndex = '2';
  underShadowCover.style.opacity = '0';
  underShadowCover.style.willChange = 'opacity';
  underShadowCover.style.background = isNext
    ? `linear-gradient(to left, rgba(0,0,0,${peakAlpha}), rgba(0,0,0,${peakAlpha * 0.25}) 32%, transparent 60%)`
    : `linear-gradient(to right, rgba(0,0,0,${peakAlpha}), rgba(0,0,0,${peakAlpha * 0.25}) 32%, transparent 60%)`;
  stage.insertBefore(underShadowCover, leaf);

  const frontShade = leaf.querySelector('[data-front-shade="true"]') as HTMLElement | null;
  if (frontShade) {
    frontShade.className = 'pointer-events-none absolute inset-0';
    frontShade.style.animation = 'none';
    frontShade.style.opacity = '0';
  }
  const frontSpecular = leaf.querySelector('[data-front-specular="true"]') as HTMLElement | null;
  if (frontSpecular) {
    frontSpecular.className = 'pointer-events-none absolute inset-0';
    frontSpecular.style.animation = 'none';
    frontSpecular.style.opacity = '0';
  }

  // Fallback paper back face mounted immediately so even rapid drags past 90deg look solid
  let backFaceEl: HTMLDivElement = createPaperBackFace(theme, isNext);
  let backShadeEl: HTMLDivElement | null = null;
  leaf.appendChild(backFaceEl);

  const attachBackFace = (backCtx: SnapshotContext) => {
    if (!stage.isConnected || !backCtx.mainEl || !backCtx.viewerEl) return;
    const newBack = captureVisiblePageCanvas(
      backCtx.mainEl,
      backCtx.viewerEl,
      backCtx.bgColor,
      `${backCtx.theme}:${backCtx.bgColor}`
    );
    if (!newBack) return;

    const face = document.createElement('div');
    face.className = 'flip-face flip-face-back';
    face.style.backgroundColor = bgColor;
    newBack.canvas.style.width = '200%';
    newBack.canvas.style.left = isNext ? '0' : '-100%';
    face.appendChild(newBack.canvas);

    const shade = document.createElement('div');
    shade.className = 'pointer-events-none absolute inset-0';
    shade.style.opacity = '0';
    shade.style.background = dark
      ? isNext
        ? 'linear-gradient(to left, rgba(0,0,0,0.28), rgba(0,0,0,0.08) 40%, transparent 75%)'
        : 'linear-gradient(to right, rgba(0,0,0,0.28), rgba(0,0,0,0.08) 40%, transparent 75%)'
      : isNext
        ? 'linear-gradient(to left, rgba(0,0,0,0.14), rgba(0,0,0,0.04) 40%, transparent 75%)'
        : 'linear-gradient(to right, rgba(0,0,0,0.14), rgba(0,0,0,0.04) 40%, transparent 75%)';
    face.appendChild(shade);
    backShadeEl = shade;

    backFaceEl.replaceWith(face);
    backFaceEl = face;
  };

  let finished = false;
  let currentProgress = 0;

  const applyProgress = (p: number) => {
    const clampedP = Math.min(1, Math.max(0, p));
    currentProgress = clampedP;
    const angle = isNext ? -180 * clampedP : 180 * clampedP;
    leaf.style.transform = `rotateY(${angle.toFixed(2)}deg)`;

    const bell = Math.sin(Math.PI * clampedP);
    underShadowReveal.style.opacity = bell.toFixed(3);
    underShadowCover.style.opacity = bell.toFixed(3);
    if (frontShade) {
      frontShade.style.opacity = (clampedP < 0.5 ? clampedP * 2 : 0).toFixed(3);
    }
    if (frontSpecular) {
      frontSpecular.style.opacity = (clampedP < 0.5 ? Math.sin(clampedP * 2 * Math.PI) * 0.7 : 0).toFixed(3);
    }
    if (backShadeEl) {
      backShadeEl.style.opacity = (clampedP > 0.5 ? (1 - clampedP) * 2 : 0).toFixed(3);
    }
  };

  const dragSpan = Math.max(220, width * 0.5);

  return {
    stage,
    width: dragSpan,
    towardLeft: isNext,
    attachBackFace,
    update: (dx: number) => {
      if (finished || !stage.isConnected) return;
      const signed = isNext ? -dx : dx;
      applyProgress(Math.max(0, signed) / dragSpan);
    },
    finish: (commit: boolean, onComplete?: () => void) => {
      if (finished) return;
      finished = true;
      if (!stage.isConnected) {
        onComplete?.();
        return;
      }
      const targetP = commit ? 1 : 0;
      const remaining = Math.abs(targetP - currentProgress);
      const durationMs = Math.max(160, Math.round(remaining * 340));
      leaf.style.transition = `transform ${durationMs}ms cubic-bezier(0.22, 1, 0.36, 1)`;
      underShadowReveal.style.transition = `opacity ${durationMs}ms ease-out`;
      underShadowCover.style.transition = `opacity ${durationMs}ms ease-out`;
      if (frontShade) frontShade.style.transition = `opacity ${durationMs}ms ease-out`;
      if (backShadeEl) backShadeEl.style.transition = `opacity ${durationMs}ms ease-out`;

      const targetAngle = commit ? (isNext ? -180 : 180) : 0;
      leaf.style.transform = `rotateY(${targetAngle}deg)`;
      underShadowReveal.style.opacity = '0';
      underShadowCover.style.opacity = '0';
      if (frontShade) frontShade.style.opacity = '0';
      if (backShadeEl) backShadeEl.style.opacity = '0';

      let cleaned = false;
      const done = () => {
        if (cleaned) return;
        cleaned = true;
        stage.remove();
        onComplete?.();
      };
      leaf.addEventListener('transitionend', done, { once: true });
      window.setTimeout(done, durationMs + 100);
    },
    destroy: () => {
      finished = true;
      stage.remove();
    },
  };
}

/**
 * Forward interactive finger/mouse-following drag turn (single-page).
 * - `curl`: live Google Play Books cylindrical paper curl.
 * - `flip`: live 3D rotateY book page lift around the spine.
 * - `cover`: GPU-composited Kindle / Readmoo cover slide with under-dimming.
 */
export function startInteractiveDragTurn(
  ctx: SnapshotContext,
  towardLeft: boolean,
  effect: 'cover' | 'curl' | 'flip' = 'cover'
): InteractiveDragHandle | null {
  const { mainEl, viewerEl, overlayHost, theme, bgColor } = ctx;
  if (!mainEl || !viewerEl || !overlayHost) return null;

  const width = mainEl.getBoundingClientRect().width || window.innerWidth || 360;
  const dark = isDarkTheme(theme);

  if (effect === 'curl') {
    const prepared = preparePageCaptureData(mainEl, viewerEl, bgColor, `${theme}:${bgColor}`);
    if (!prepared) return null;

    overlayHost.innerHTML = '';
    const stage = document.createElement('div');
    stage.setAttribute('aria-hidden', 'true');
    stage.className = 'pointer-events-none absolute inset-0 z-10 overflow-hidden';
    overlayHost.appendChild(stage);

    const ctrl = createPaperCurlController(stage, prepared, {
      width,
      theme,
      bgColor,
      towardLeft,
      initialProgress: 0,
    });
    if (!ctrl) {
      stage.remove();
      return null;
    }

    let finished = false;
    return {
      width,
      towardLeft,
      update: (dx: number) => {
        if (finished) return;
        const clamped = towardLeft
          ? Math.min(0, Math.max(-width, dx))
          : Math.max(0, Math.min(width, dx));
        ctrl.setProgress(Math.abs(clamped) / width);
      },
      finish: (commit: boolean, onComplete?: () => void) => {
        if (finished) return;
        finished = true;
        const target = commit ? 1 : 0;
        const remaining = Math.abs(target - ctrl.getProgress());
        const duration = Math.max(140, Math.round(remaining * 340));
        ctrl.animateTo(target, duration, 'easeOut', () => {
          ctrl.destroy();
          stage.remove();
          onComplete?.();
        });
      },
      destroy: () => {
        finished = true;
        ctrl.destroy();
        stage.remove();
      },
    };
  }

  const captured = captureVisiblePageCanvas(mainEl, viewerEl, bgColor, `${theme}:${bgColor}`);
  if (!captured) return null;

  overlayHost.innerHTML = '';

  const stage = document.createElement('div');
  stage.setAttribute('aria-hidden', 'true');
  stage.className =
    effect === 'flip'
      ? 'book-stage pointer-events-none absolute inset-0 z-10 overflow-hidden'
      : 'pointer-events-none absolute inset-0 z-10 overflow-hidden';

  if (effect === 'flip') {
    const underShadow = document.createElement('div');
    underShadow.className = 'pointer-events-none absolute inset-0';
    underShadow.style.willChange = 'opacity';
    underShadow.style.opacity = '0';
    underShadow.style.background = towardLeft
      ? 'linear-gradient(to right, rgba(0,0,0,0.26), rgba(0,0,0,0.06) 55%, transparent)'
      : 'linear-gradient(to left, rgba(0,0,0,0.26), rgba(0,0,0,0.06) 55%, transparent)';
    stage.appendChild(underShadow);

    const leaf = document.createElement('div');
    leaf.style.position = 'absolute';
    leaf.style.inset = '0';
    leaf.style.backgroundColor = bgColor;
    leaf.style.transformOrigin = towardLeft ? 'left center' : 'right center';
    leaf.style.willChange = 'transform';
    leaf.style.transform = 'rotateY(0deg)';
    leaf.style.boxShadow = towardLeft
      ? '14px 0 38px rgba(0,0,0,0.28), -2px 0 6px rgba(0,0,0,0.1)'
      : '-14px 0 38px rgba(0,0,0,0.28), 2px 0 6px rgba(0,0,0,0.1)';
    leaf.appendChild(captured.canvas);

    const frontShade = document.createElement('div');
    frontShade.className = 'pointer-events-none absolute inset-0';
    frontShade.style.opacity = '0';
    frontShade.style.willChange = 'opacity';
    frontShade.style.background = towardLeft
      ? 'linear-gradient(to left, rgba(0,0,0,0.28), rgba(0,0,0,0.06) 38%, transparent)'
      : 'linear-gradient(to right, rgba(0,0,0,0.28), rgba(0,0,0,0.06) 38%, transparent)';
    leaf.appendChild(frontShade);

    const sheen = createPaperSpecular(dark, towardLeft, '');
    sheen.style.opacity = '0';
    sheen.style.willChange = 'opacity';
    leaf.appendChild(sheen);

    stage.appendChild(leaf);
    overlayHost.appendChild(stage);

    let finished = false;
    let currentP = 0;

    return {
      width,
      towardLeft,
      update: (dx: number) => {
        if (finished || !stage.isConnected) return;
        const clamped = towardLeft
          ? Math.min(0, Math.max(-width, dx))
          : Math.max(0, Math.min(width, dx));
        const p = Math.min(1, Math.abs(clamped) / width);
        currentP = p;
        const angle = towardLeft ? -88 * p : 88 * p;
        leaf.style.transform = `rotateY(${angle.toFixed(2)}deg)`;
        frontShade.style.opacity = (0.85 * p).toFixed(3);
        underShadow.style.opacity = (Math.sin(Math.PI * p) * 0.85).toFixed(3);
        sheen.style.opacity = (Math.sin(Math.PI * p) * 0.75).toFixed(3);
      },
      finish: (commit: boolean, onComplete?: () => void) => {
        if (finished) return;
        finished = true;
        if (!stage.isConnected) {
          onComplete?.();
          return;
        }
        const remaining = commit ? 1 - currentP : currentP;
        const durationMs = Math.max(160, Math.round(remaining * 300));
        leaf.style.transition = `transform ${durationMs}ms cubic-bezier(0.22, 1, 0.36, 1)`;
        frontShade.style.transition = `opacity ${durationMs}ms ease-out`;
        underShadow.style.transition = `opacity ${durationMs}ms ease-out`;
        sheen.style.transition = `opacity ${durationMs}ms ease-out`;

        const targetAngle = commit ? (towardLeft ? -88 : 88) : 0;
        leaf.style.transform = `rotateY(${targetAngle}deg)`;
        frontShade.style.opacity = commit ? '0.85' : '0';
        underShadow.style.opacity = '0';
        sheen.style.opacity = '0';

        let cleaned = false;
        const done = () => {
          if (cleaned) return;
          cleaned = true;
          stage.remove();
          onComplete?.();
        };
        leaf.addEventListener('transitionend', done, { once: true });
        window.setTimeout(done, durationMs + 90);
      },
      destroy: () => {
        finished = true;
        stage.remove();
      },
    };
  }

  const underDim = document.createElement('div');
  underDim.className = 'pointer-events-none absolute inset-0';
  underDim.style.backgroundColor = dark ? 'rgba(0,0,0,0.45)' : 'rgba(0,0,0,0.16)';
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

/**
 * Backward interactive finger/mouse-following drag turn (mounted over a static old-page stage
 * once epub.js finishes navigating to the previous page).
 */
export function mountInteractiveDragInOverStage(
  stage: HTMLDivElement,
  ctx: SnapshotContext,
  opts: {
    effect: 'cover' | 'curl' | 'flip';
    spineLeft: boolean;
    initialDx: number;
  }
): InteractiveDragHandle | null {
  const { mainEl, viewerEl, theme, bgColor } = ctx;
  const { effect, spineLeft, initialDx } = opts;
  if (!mainEl || !viewerEl || !stage.isConnected) return null;

  const width = mainEl.getBoundingClientRect().width || window.innerWidth || 360;
  const dark = isDarkTheme(theme);

  if (effect === 'curl') {
    const prepared = preparePageCaptureData(mainEl, viewerEl, bgColor, `${theme}:${bgColor}`);
    if (!prepared) {
      stage.remove();
      return null;
    }

    const clampedInit = spineLeft
      ? Math.max(0, Math.min(width, initialDx))
      : Math.min(0, Math.max(-width, initialDx));
    const ctrl = createPaperCurlController(stage, prepared, {
      width,
      theme,
      bgColor,
      towardLeft: spineLeft,
      initialProgress: 1 - Math.abs(clampedInit) / width,
    });
    if (!ctrl) {
      stage.remove();
      return null;
    }

    let finished = false;
    return {
      width,
      towardLeft: !spineLeft,
      update: (dx: number) => {
        if (finished) return;
        const clamped = spineLeft
          ? Math.max(0, Math.min(width, dx))
          : Math.min(0, Math.max(-width, dx));
        ctrl.setProgress(1 - Math.abs(clamped) / width);
      },
      finish: (commit: boolean, onComplete?: () => void) => {
        if (finished) return;
        finished = true;
        const target = commit ? 0 : 1;
        const remaining = Math.abs(target - ctrl.getProgress());
        const duration = Math.max(150, Math.round(remaining * 340));
        ctrl.animateTo(target, duration, 'easeOut', () => {
          ctrl.destroy();
          stage.remove();
          onComplete?.();
        });
      },
      destroy: () => {
        finished = true;
        ctrl.destroy();
        stage.remove();
      },
    };
  }

  const captured = captureVisiblePageCanvas(mainEl, viewerEl, bgColor, `${theme}:${bgColor}`);
  if (!captured) {
    stage.remove();
    return null;
  }

  if (effect === 'flip') {
    const underShadow = document.createElement('div');
    underShadow.className = 'pointer-events-none absolute inset-0';
    underShadow.style.willChange = 'opacity';
    underShadow.style.opacity = '0';
    underShadow.style.background = spineLeft
      ? 'linear-gradient(to right, rgba(0,0,0,0.26), rgba(0,0,0,0.06) 55%, transparent)'
      : 'linear-gradient(to left, rgba(0,0,0,0.26), rgba(0,0,0,0.06) 55%, transparent)';
    stage.appendChild(underShadow);

    const leaf = document.createElement('div');
    leaf.style.position = 'absolute';
    leaf.style.inset = '0';
    leaf.style.backgroundColor = bgColor;
    leaf.style.transformOrigin = spineLeft ? 'left center' : 'right center';
    leaf.style.willChange = 'transform';
    leaf.style.boxShadow = spineLeft
      ? '14px 0 38px rgba(0,0,0,0.28), -2px 0 6px rgba(0,0,0,0.1)'
      : '-14px 0 38px rgba(0,0,0,0.28), 2px 0 6px rgba(0,0,0,0.1)';
    leaf.appendChild(captured.canvas);

    const frontShade = document.createElement('div');
    frontShade.className = 'pointer-events-none absolute inset-0';
    frontShade.style.willChange = 'opacity';
    frontShade.style.background = spineLeft
      ? 'linear-gradient(to left, rgba(0,0,0,0.28), rgba(0,0,0,0.06) 38%, transparent)'
      : 'linear-gradient(to right, rgba(0,0,0,0.28), rgba(0,0,0,0.06) 38%, transparent)';
    leaf.appendChild(frontShade);

    const sheen = createPaperSpecular(dark, spineLeft, '');
    sheen.style.willChange = 'opacity';
    leaf.appendChild(sheen);

    stage.appendChild(leaf);

    let finished = false;
    let currentP = 0;

    const applyDx = (dx: number) => {
      const clamped = spineLeft
        ? Math.max(0, Math.min(width, dx))
        : Math.min(0, Math.max(-width, dx));
      const p = Math.min(1, Math.abs(clamped) / width);
      currentP = p;
      const angle = spineLeft ? -88 * (1 - p) : 88 * (1 - p);
      leaf.style.transform = `rotateY(${angle.toFixed(2)}deg)`;
      frontShade.style.opacity = (0.85 * (1 - p)).toFixed(3);
      underShadow.style.opacity = (Math.sin(Math.PI * p) * 0.85).toFixed(3);
      sheen.style.opacity = (Math.sin(Math.PI * p) * 0.75).toFixed(3);
    };
    applyDx(initialDx);

    return {
      width,
      towardLeft: !spineLeft,
      update: (dx: number) => {
        if (finished || !stage.isConnected) return;
        applyDx(dx);
      },
      finish: (commit: boolean, onComplete?: () => void) => {
        if (finished) return;
        finished = true;
        if (!stage.isConnected) {
          onComplete?.();
          return;
        }
        const remaining = commit ? 1 - currentP : currentP;
        const durationMs = Math.max(160, Math.round(remaining * 300));
        leaf.style.transition = `transform ${durationMs}ms cubic-bezier(0.22, 1, 0.36, 1)`;
        frontShade.style.transition = `opacity ${durationMs}ms ease-out`;
        underShadow.style.transition = `opacity ${durationMs}ms ease-out`;
        sheen.style.transition = `opacity ${durationMs}ms ease-out`;

        const targetAngle = commit ? 0 : spineLeft ? -88 : 88;
        leaf.style.transform = `rotateY(${targetAngle}deg)`;
        frontShade.style.opacity = commit ? '0' : '0.85';
        underShadow.style.opacity = '0';
        sheen.style.opacity = '0';

        let cleaned = false;
        const done = () => {
          if (cleaned) return;
          cleaned = true;
          stage.remove();
          onComplete?.();
        };
        leaf.addEventListener('transitionend', done, { once: true });
        window.setTimeout(done, durationMs + 90);
      },
      destroy: () => {
        finished = true;
        stage.remove();
      },
    };
  }

  const underDim = document.createElement('div');
  underDim.className = 'pointer-events-none absolute inset-0';
  underDim.style.backgroundColor = dark ? 'rgba(0,0,0,0.45)' : 'rgba(0,0,0,0.16)';
  underDim.style.opacity = '0';
  underDim.style.willChange = 'opacity';
  stage.appendChild(underDim);

  const leaf = document.createElement('div');
  leaf.style.position = 'absolute';
  leaf.style.inset = '0';
  leaf.style.backgroundColor = bgColor;
  leaf.style.willChange = 'transform';
  leaf.style.boxShadow = spineLeft
    ? '14px 0 36px rgba(0,0,0,0.28), 2px 0 6px rgba(0,0,0,0.1)'
    : '-14px 0 36px rgba(0,0,0,0.28), -2px 0 6px rgba(0,0,0,0.1)';
  leaf.appendChild(captured.canvas);
  stage.appendChild(leaf);

  let finished = false;

  const applyDx = (dx: number) => {
    const clamped = spineLeft
      ? Math.max(0, Math.min(width, dx))
      : Math.min(0, Math.max(-width, dx));
    const progress = Math.min(1, Math.abs(clamped) / width);
    const offset = spineLeft ? -width + clamped : width + clamped;
    leaf.style.transform = `translate3d(${offset}px, 0, 0)`;
    underDim.style.opacity = `${Math.min(1, progress * 1.1).toFixed(3)}`;
  };
  applyDx(initialDx);

  return {
    width,
    towardLeft: !spineLeft,
    update: (dx: number) => {
      if (finished || !stage.isConnected) return;
      applyDx(dx);
    },
    finish: (commit: boolean, onComplete?: () => void) => {
      if (finished) return;
      finished = true;
      if (!stage.isConnected) {
        onComplete?.();
        return;
      }
      const durationMs = commit ? 230 : 210;
      leaf.style.transition = `transform ${durationMs}ms cubic-bezier(0.22, 1, 0.36, 1)`;
      underDim.style.transition = `opacity ${durationMs}ms ease-out`;
      const targetX = commit ? 0 : spineLeft ? -width * 1.04 : width * 1.04;
      leaf.style.transform = `translate3d(${targetX}px, 0, 0)`;
      underDim.style.opacity = commit ? '1' : '0';

      let cleaned = false;
      const done = () => {
        if (cleaned) return;
        cleaned = true;
        stage.remove();
        onComplete?.();
      };
      leaf.addEventListener('transitionend', done, { once: true });
      window.setTimeout(done, durationMs + 90);
    },
    destroy: () => {
      finished = true;
      stage.remove();
    },
  };
}
