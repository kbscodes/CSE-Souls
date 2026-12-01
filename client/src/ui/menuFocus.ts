import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { getInputDevice } from '../game/inputDevice';
import { padFocus } from './padNav';

/**
 * Puts the highlight on an element the right way for the device in use: the controller's gliding highlight, or
 * plain keyboard focus. Menus call it when a screen opens or a dialog closes.
 */
export function menuFocus(element: HTMLElement | null | undefined): void {
  if (!element || !element.isConnected) return;
  if (getInputDevice() === 'keyboard') element.focus({ preventScroll: false });
  else padFocus(element);
}

/** The element marked data-pad-default inside root, or its first button or item. */
export function menuDefault(root: Element | null | undefined): HTMLElement | null {
  if (!root) return null;
  return (
    root.querySelector<HTMLElement>('[data-pad-default]') ??
    root.querySelector<HTMLElement>('button:not(:disabled), [data-pad-item], a[href]')
  );
}

/** Keeps Tab and Shift+Tab inside a dialog. */
export function trapTab(event: KeyboardEvent | ReactKeyboardEvent, root: HTMLElement | null): void {
  if (event.key !== 'Tab' || !root) return;
  const all = [...root.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])')];
  if (all.length === 0) return;
  const first = all[0];
  const last = all[all.length - 1];
  const active = document.activeElement;
  if (event.shiftKey && (active === first || !root.contains(active))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (active === last || !root.contains(active))) {
    event.preventDefault();
    first.focus();
  }
}
