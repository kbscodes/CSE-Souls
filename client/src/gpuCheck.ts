/**
 * Whether this browser draws WebGL without the graphics card (SPEC2.md section 10). Run once per page load and
 * cached. Never throws: anything odd reads as "fine", so the notice only shows when we are sure.
 */

export type SoftwareReason = 'no-webgl' | 'caveat' | 'renderer' | null;

export interface SoftwareRendering {
  software: boolean;
  reason: SoftwareReason;
  /** The graphics driver's own name, when the browser shares it. */
  renderer: string | null;
}

export type BrowserFamily = 'chrome' | 'edge' | 'firefox' | 'safari' | 'other';

const SOFTWARE_NAMES = /swiftshader|llvmpipe|software|basic render|softpipe/i;

let cached: SoftwareRendering | null = null;

type GL = WebGLRenderingContext | WebGL2RenderingContext;

function context(canvas: HTMLCanvasElement, options: WebGLContextAttributes): GL | null {
  try {
    const gl2 = canvas.getContext('webgl2', options) as WebGL2RenderingContext | null;
    if (gl2) return gl2;
  } catch {
    // Fall through to WebGL 1.
  }
  try {
    return canvas.getContext('webgl', options) as WebGLRenderingContext | null;
  } catch {
    return null;
  }
}

/** Gives a throwaway context back at once, so it doesn't count against the browser's limit. */
function lose(gl: GL | null): void {
  try {
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
  } catch {
    // Nothing to give back.
  }
}

function rendererName(gl: GL): string | null {
  try {
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    if (!info) return null;
    const name: unknown = gl.getParameter(info.UNMASKED_RENDERER_WEBGL);
    return typeof name === 'string' && name ? name : null;
  } catch {
    return null;
  }
}

function detect(): SoftwareRendering {
  if (typeof document === 'undefined') return { software: false, reason: null, renderer: null };
  try {
    // A canvas for each attempt: a canvas keeps the first context it hands out.
    const strict = context(document.createElement('canvas'), { failIfMajorPerformanceCaveat: true });
    if (!strict) {
      const loose = context(document.createElement('canvas'), {});
      const renderer = loose ? rendererName(loose) : null;
      lose(loose);
      return loose ? { software: true, reason: 'caveat', renderer } : { software: true, reason: 'no-webgl', renderer: null };
    }
    const renderer = rendererName(strict);
    lose(strict);
    if (renderer && SOFTWARE_NAMES.test(renderer)) return { software: true, reason: 'renderer', renderer };
    return { software: false, reason: null, renderer };
  } catch {
    return { software: false, reason: null, renderer: null };
  }
}

/** The answer for this page load. The first call makes and drops two small contexts at most. */
export function detectSoftwareRendering(): SoftwareRendering {
  if (!cached) cached = detect();
  return cached;
}

/** Which browser, roughly, from its user agent. Edge says "Chrome" too, so it is checked first. */
export function detectBrowser(): BrowserFamily {
  try {
    const agent = typeof navigator === 'undefined' ? '' : navigator.userAgent;
    if (/Edg\//.test(agent)) return 'edge';
    if (/Firefox\/|FxiOS\//.test(agent)) return 'firefox';
    if (/Chrome\/|CriOS\/|Chromium\//.test(agent)) return 'chrome';
    if (/Safari\//.test(agent)) return 'safari';
    return 'other';
  } catch {
    return 'other';
  }
}
