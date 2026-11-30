import { useState } from 'react';
import { detectBrowser, detectSoftwareRendering, type BrowserFamily } from '../gpuCheck';
import { applyQualityPreset } from '../settings';
import '../styles/menus.css';

const DISMISS_KEY = 'cse-souls.gpu-notice';

const STEPS: Record<BrowserFamily, string> = {
  chrome: '1. Open Settings, then System. 2. Turn on "Use graphics acceleration when available". 3. Press Relaunch.',
  edge: '1. Open Settings, then System and performance. 2. Turn on "Use graphics acceleration when available". 3. Press Restart.',
  firefox:
    '1. Open Settings, then General. 2. Under Performance, untick "Use recommended performance settings". 3. Tick "Use hardware acceleration when available", then restart Firefox.',
  safari: 'Safari uses your graphics card on its own. Turn off Low Power Mode and update macOS if the game still lags.',
  other: "Turn on hardware acceleration in your browser's settings, then restart the browser.",
};

function dismissed(): boolean {
  try {
    return localStorage.getItem(DISMISS_KEY) === 'dismissed';
  } catch {
    return false;
  }
}

function remember(): void {
  try {
    localStorage.setItem(DISMISS_KEY, 'dismissed');
  } catch {
    // Private browsing can refuse storage. It stays hidden for this page.
  }
}

/** Every notice on the page hides together once one is dismissed. */
let hiddenThisPage = false;

/**
 * Tells players whose browser draws without the graphics card why the game lags, and how to fix it
 * (SPEC2.md section 10). Shows nothing on a normal computer or once dismissed.
 */
export function GpuNotice({ className = '' }: { className?: string }) {
  const [state, setState] = useState<'open' | 'low' | 'closed'>(() =>
    hiddenThisPage || dismissed() || !detectSoftwareRendering().software ? 'closed' : 'open',
  );

  if (state === 'closed') return null;

  const close = () => {
    remember();
    hiddenThisPage = true;
    setState('closed');
  };

  return (
    <div className={`gpu-notice ${className}`} role="status" aria-labelledby="gpu-notice-title">
      <div className="gpu-notice__text">
        <strong id="gpu-notice-title" className="gpu-notice__title">Your graphics card is not being used</strong>
        <p>Your browser is drawing graphics without your graphics card, so the game will lag.</p>
        <p className="gpu-notice__steps">{STEPS[detectBrowser()]}</p>
        {state === 'low' && <p className="gpu-notice__done">Low graphics is on.</p>}
      </div>
      <div className="gpu-notice__buttons">
        {state === 'open' && (
          <button
            type="button"
            className="btn btn--small btn--primary"
            onClick={() => {
              applyQualityPreset('low');
              remember();
              hiddenThisPage = true;
              setState('low');
            }}
          >
            Use low graphics
          </button>
        )}
        <button type="button" className="btn btn--small" onClick={close}>
          Dismiss
        </button>
      </div>
    </div>
  );
}
