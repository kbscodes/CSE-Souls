/**
 * The player's settings (SPEC2.md section 9): one object, saved in this browser's localStorage under SETTINGS_KEY,
 * applied live. Every storage read and write is in try/catch, so private browsing just means "for this page only".
 *
 * Who applies what:
 * - This module pushes the site-wide ones as they change, and once on load: the volumes (sound.ts) and the VHS
 *   look (game/fx/vhsSetting.ts). main.tsx imports it first thing, so they apply before any sound starts.
 * - GameClient subscribes (subscribeSettings) and applies the rest to the running game: renderScale and the
 *   preset's outputScale (PsxRenderer.setRenderScale / setOutputScale), fov, showFps, screenShake (CameraFx),
 *   impactFrames (impactFrames.ts setImpactFramesEnabled), mouse and controller sensitivity, invertY, vibration.
 * The Settings screen (components/SettingsPanel.tsx) only calls updateSettings, applyQualityPreset and
 * resetSettings. Nothing here imports three.js or game code, so the site's own pages can use it.
 */
import { useSyncExternalStore } from 'react';
import { setVhsEnabled, vhsEnabled } from './game/fx/vhsSetting';
import { sound } from './sound';

export type QualityPreset = 'low' | 'medium' | 'high';
export type ShakeSetting = 'on' | 'low' | 'off';

export interface Settings {
  /* Graphics */
  /** Picks renderScale (and turns the VHS look off for low) when chosen, and sets the canvas's own resolution. */
  quality: QualityPreset;
  /** The low-res picture's size: 0.5 (blockiest, fastest) to 1.5 (sharpest). 1 is the game's own look. */
  renderScale: number;
  /** The retro VHS tape filter. */
  vhs: boolean;
  /** Vertical field of view in degrees. */
  fov: number;
  /** A small frames-per-second counter in the corner of the game. */
  showFps: boolean;
  /* Effects */
  /** Camera shake from hits and the boss: full, about a third, or none. */
  screenShake: ShakeSetting;
  /** The black and white dithered frames on the biggest hits. Off for anyone sensitive to flashing. */
  impactFrames: boolean;
  /* Audio, each 0 to 1 */
  masterVolume: number;
  musicVolume: number;
  sfxVolume: number;
  /* Controls */
  /** Multiplies how far the camera turns per pixel of mouse movement. */
  mouseSensitivity: number;
  /** Multiplies how fast the right stick turns the camera. */
  padSensitivity: number;
  /** Pushing the mouse or stick up looks down. */
  invertY: boolean;
  /** Controller rumble. */
  vibration: boolean;
}

export const SETTINGS_KEY = 'cse-souls.settings';
const SETTINGS_VERSION = 1;

export const DEFAULT_SETTINGS: Readonly<Settings> = {
  quality: 'high',
  renderScale: 1,
  vhs: true,
  fov: 58,
  showFps: false,
  screenShake: 'on',
  impactFrames: true,
  masterVolume: 1,
  musicVolume: 1,
  sfxVolume: 1,
  mouseSensitivity: 1,
  padSensitivity: 1,
  invertY: false,
  vibration: true,
};

/** The sliders' ranges and steps. Anything outside is clamped on the way in. */
export const SETTING_RANGES = {
  renderScale: { min: 0.5, max: 1.5, step: 0.05 },
  fov: { min: 50, max: 90, step: 1 },
  masterVolume: { min: 0, max: 1, step: 0.05 },
  musicVolume: { min: 0, max: 1, step: 0.05 },
  sfxVolume: { min: 0, max: 1, step: 0.05 },
  mouseSensitivity: { min: 0.25, max: 3, step: 0.05 },
  padSensitivity: { min: 0.25, max: 3, step: 0.05 },
} as const satisfies Partial<Record<keyof Settings, { min: number; max: number; step: number }>>;

/** What each quality preset sets. outputScale is the canvas's own resolution, derived from the preset alone. */
export const QUALITY_PRESETS: Readonly<Record<QualityPreset, { renderScale: number; outputScale: number; vhs?: boolean }>> = {
  low: { renderScale: 0.7, outputScale: 0.5, vhs: false },
  medium: { renderScale: 0.85, outputScale: 0.75 },
  high: { renderScale: 1, outputScale: 1 },
};

/** Camera shake multipliers for CameraFx, by setting. */
export const SHAKE_SCALE: Readonly<Record<ShakeSetting, number>> = { on: 1, low: 0.3, off: 0 };

export function outputScaleFor(quality: QualityPreset): number {
  return QUALITY_PRESETS[quality]?.outputScale ?? 1;
}

type Listener = (settings: Readonly<Settings>) => void;

const listeners = new Set<Listener>();
let current: Readonly<Settings> = load();
applySiteWide(current);

function clampNumber(value: unknown, key: keyof typeof SETTING_RANGES, fallback: number): number {
  const range = SETTING_RANGES[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(range.max, Math.max(range.min, value));
}

function oneOf<T extends string>(value: unknown, choices: readonly T[], fallback: T): T {
  return choices.includes(value as T) ? (value as T) : fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/** Any object (from storage, or a patch) made into valid settings, field by field, on top of base. */
function clean(raw: Record<string, unknown>, base: Readonly<Settings>): Settings {
  return {
    quality: oneOf(raw.quality, ['low', 'medium', 'high'] as const, base.quality),
    renderScale: clampNumber(raw.renderScale, 'renderScale', base.renderScale),
    vhs: bool(raw.vhs, base.vhs),
    fov: Math.round(clampNumber(raw.fov, 'fov', base.fov)),
    showFps: bool(raw.showFps, base.showFps),
    screenShake: oneOf(raw.screenShake, ['on', 'low', 'off'] as const, base.screenShake),
    impactFrames: bool(raw.impactFrames, base.impactFrames),
    masterVolume: clampNumber(raw.masterVolume, 'masterVolume', base.masterVolume),
    musicVolume: clampNumber(raw.musicVolume, 'musicVolume', base.musicVolume),
    sfxVolume: clampNumber(raw.sfxVolume, 'sfxVolume', base.sfxVolume),
    mouseSensitivity: clampNumber(raw.mouseSensitivity, 'mouseSensitivity', base.mouseSensitivity),
    padSensitivity: clampNumber(raw.padSensitivity, 'padSensitivity', base.padSensitivity),
    invertY: bool(raw.invertY, base.invertY),
    vibration: bool(raw.vibration, base.vibration),
  };
}

/** Settings saved before this module existed lived under their own keys: they become the starting point. */
function legacy(): Settings {
  let reduceShake = false;
  try {
    reduceShake = localStorage.getItem('cse-souls-reduce-shake') === '1';
  } catch {
    // Nothing saved, then.
  }
  return {
    ...DEFAULT_SETTINGS,
    vhs: vhsEnabled(),
    masterVolume: sound.volume,
    screenShake: reduceShake ? 'low' : 'on',
  };
}

function load(): Readonly<Settings> {
  const start = legacy();
  try {
    const text = localStorage.getItem(SETTINGS_KEY);
    if (!text) return start;
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return start;
    return clean(parsed as Record<string, unknown>, start);
  } catch {
    return start;
  }
}

function save(settings: Readonly<Settings>): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ version: SETTINGS_VERSION, ...settings }));
  } catch {
    // Private browsing can refuse storage. The settings still last for this page.
  }
}

/** The parts that aren't the game's: sound levels and the VHS look, which the site's pages use too. */
function applySiteWide(settings: Readonly<Settings>): void {
  if (sound.volume !== settings.masterVolume) sound.setVolume(settings.masterVolume);
  sound.setMusicVolume(settings.musicVolume);
  sound.setSfxVolume(settings.sfxVolume);
  if (vhsEnabled() !== settings.vhs) setVhsEnabled(settings.vhs);
}

function commit(next: Settings): void {
  current = Object.freeze(next);
  save(current);
  applySiteWide(current);
  for (const listener of [...listeners]) listener(current);
}

/** The settings now. Frozen: change them with updateSettings. */
export function getSettings(): Readonly<Settings> {
  return current;
}

/** Changes some settings: each value is checked and clamped, then they are saved, applied and announced. */
export function updateSettings(patch: Partial<Settings>): void {
  commit(clean(patch as Record<string, unknown>, current));
}

/** Picks a quality preset: its render scale, and for low the VHS look off. The other settings stay. */
export function applyQualityPreset(quality: QualityPreset): void {
  const preset = QUALITY_PRESETS[quality];
  if (!preset) return;
  const patch: Partial<Settings> = { quality, renderScale: preset.renderScale };
  if (preset.vhs !== undefined) patch.vhs = preset.vhs;
  updateSettings(patch);
}

/** Back to the defaults, everything at once. */
export function resetSettings(): void {
  commit({ ...DEFAULT_SETTINGS });
}

/** Calls listener with the new settings after every change (not now). Returns the function that stops it. */
export function subscribeSettings(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The settings, for React: re-renders whenever they change. */
export function useSettings(): Readonly<Settings> {
  return useSyncExternalStore(subscribeSettings, getSettings, getSettings);
}
