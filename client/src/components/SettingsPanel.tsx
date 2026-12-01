import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import {
  applyQualityPreset,
  resetSettings,
  SETTING_RANGES,
  updateSettings,
  useSettings,
  type QualityPreset,
  type Settings,
  type ShakeSetting,
} from '../settings';
import { sound } from '../sound';
import { menuDefault, menuFocus } from '../ui/menuFocus';
import { PadHints, type PadHint } from '../ui/PadHints';
import { PadGlyph } from './InputGlyph';
import '../styles/menus.css';

type Tab = 'graphics' | 'effects' | 'audio' | 'controls';

const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'graphics', label: 'Graphics' },
  { id: 'effects', label: 'Effects' },
  { id: 'audio', label: 'Audio' },
  { id: 'controls', label: 'Controls' },
];

type Choice = string | boolean;

interface ChoiceRow {
  kind: 'choice';
  id: string;
  label: string;
  help?: string;
  options: ReadonlyArray<{ value: Choice; label: string }>;
  get: (settings: Readonly<Settings>) => Choice;
  set: (value: Choice) => void;
}

type SliderKey = keyof typeof SETTING_RANGES;

interface SliderRow {
  kind: 'slider';
  id: SliderKey;
  label: string;
  help?: string;
  format: (value: number) => string;
}

type Row = ChoiceRow | SliderRow;

const ON_OFF = [
  { value: true, label: 'On' },
  { value: false, label: 'Off' },
] as const;

const percent = (value: number) => `${Math.round(value * 100)}%`;
const times = (value: number) => `${value.toFixed(2)}x`;

function toggle(key: 'vhs' | 'showFps' | 'impactFrames' | 'invertY' | 'vibration', label: string, help?: string): ChoiceRow {
  return {
    kind: 'choice',
    id: key,
    label,
    help,
    options: ON_OFF,
    get: (settings) => settings[key],
    set: (value) => updateSettings({ [key]: value === true }),
  };
}

const ROWS: Record<Tab, Row[]> = {
  graphics: [
    {
      kind: 'choice',
      id: 'quality',
      label: 'Quality',
      help: 'Low runs best on slow computers.',
      options: [
        { value: 'low', label: 'Low' },
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High' },
      ],
      get: (settings) => settings.quality,
      set: (value) => applyQualityPreset(value as QualityPreset),
    },
    { kind: 'slider', id: 'renderScale', label: 'Render scale', help: 'How sharp the picture is. Lower is faster.', format: percent },
    toggle('vhs', 'Retro VHS filter', 'An old video tape look over the game.'),
    { kind: 'slider', id: 'fov', label: 'Field of view', help: 'How wide the camera sees.', format: (value) => `${Math.round(value)}°` },
    toggle('showFps', 'Show FPS', 'A frames per second counter in the corner.'),
  ],
  effects: [
    {
      kind: 'choice',
      id: 'screenShake',
      label: 'Screen shake',
      help: 'The camera shakes on big hits.',
      options: [
        { value: 'on', label: 'On' },
        { value: 'low', label: 'Low' },
        { value: 'off', label: 'Off' },
      ],
      get: (settings) => settings.screenShake,
      set: (value) => updateSettings({ screenShake: value as ShakeSetting }),
    },
    toggle('impactFrames', 'Impact frames', 'Black and white flashes on the biggest hits. Turn off if flashing bothers you.'),
  ],
  audio: [
    { kind: 'slider', id: 'masterVolume', label: 'Master volume', format: percent },
    { kind: 'slider', id: 'musicVolume', label: 'Music volume', format: percent },
    { kind: 'slider', id: 'sfxVolume', label: 'Sound effects volume', format: percent },
  ],
  controls: [
    { kind: 'slider', id: 'mouseSensitivity', label: 'Mouse sensitivity', help: 'How fast the mouse turns the camera.', format: times },
    { kind: 'slider', id: 'padSensitivity', label: 'Controller sensitivity', help: 'How fast the right stick turns the camera.', format: times },
    toggle('invertY', 'Invert Y', 'Pushing up looks down.'),
    toggle('vibration', 'Controller vibration'),
  ],
};

/** A slider's value one step up or down, kept on the step grid and inside the range. */
function stepped(key: SliderKey, value: number, by: number): number {
  const { min, max, step } = SETTING_RANGES[key];
  const next = Math.round((value + by * step) / step) * step;
  return Math.min(max, Math.max(min, Number(next.toFixed(4))));
}

function ChoiceControl({ row, value }: { row: ChoiceRow; value: Choice }) {
  return (
    <span className="menu-segments" role="radiogroup" aria-label={row.label}>
      {row.options.map((option) => (
        <button
          key={String(option.value)}
          type="button"
          role="radio"
          aria-checked={option.value === value}
          className={`menu-segment${option.value === value ? ' menu-segment--on' : ''}`}
          tabIndex={-1}
          data-pad-skip
          onClick={(event) => {
            event.stopPropagation();
            if (option.value !== value) {
              row.set(option.value);
              sound.play('hover');
            }
          }}
        >
          {option.label}
        </button>
      ))}
    </span>
  );
}

function SliderControl({ row, value }: { row: SliderRow; value: number }) {
  const { min, max } = SETTING_RANGES[row.id];
  const share = ((value - min) / (max - min)) * 100;
  const fromPointer = (event: PointerEvent<HTMLSpanElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const raw = min + ((event.clientX - rect.left) / Math.max(1, rect.width)) * (max - min);
    updateSettings({ [row.id]: stepped(row.id, raw, 0) });
  };
  return (
    <span className="menu-slider">
      <button
        type="button"
        className="menu-step"
        tabIndex={-1}
        data-pad-skip
        aria-label={`Lower ${row.label}`}
        disabled={value <= min}
        onClick={(event) => {
          event.stopPropagation();
          updateSettings({ [row.id]: stepped(row.id, value, -1) });
          sound.play('hover');
        }}
      >
        ‹
      </button>
      <span
        className="menu-slider__track"
        aria-hidden="true"
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          fromPointer(event);
        }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) fromPointer(event);
        }}
      >
        <span className="menu-slider__fill" style={{ width: `${share}%` }} />
        <span className="menu-slider__knob" style={{ left: `${share}%` }} />
      </span>
      <button
        type="button"
        className="menu-step"
        tabIndex={-1}
        data-pad-skip
        aria-label={`Raise ${row.label}`}
        disabled={value >= max}
        onClick={(event) => {
          event.stopPropagation();
          updateSettings({ [row.id]: stepped(row.id, value, 1) });
          sound.play('hover');
        }}
      >
        ›
      </button>
      <span className="menu-slider__value">{row.format(value)}</span>
    </span>
  );
}

/** Left or right on a row: the next choice, or one slider step. Returns false when it can't go that way. */
function adjustRow(row: Row, settings: Readonly<Settings>, by: -1 | 1): boolean {
  if (row.kind === 'slider') {
    const value = settings[row.id];
    const next = stepped(row.id, value, by);
    if (next === value) return false;
    updateSettings({ [row.id]: next });
    return true;
  }
  const index = row.options.findIndex((option) => option.value === row.get(settings));
  const next = row.options[index + by];
  if (!next) return false;
  row.set(next.value);
  return true;
}

/** Confirm on a row: the next choice, round and round. Sliders use left and right instead. */
function cycleRow(row: Row, settings: Readonly<Settings>): boolean {
  if (row.kind === 'slider') return false;
  const index = row.options.findIndex((option) => option.value === row.get(settings));
  row.set(row.options[(index + 1) % row.options.length].value);
  return true;
}

/**
 * The Settings screen (SPEC2.md section 9): four tabs, one row per setting with its control on the right. Every
 * change applies at once and is remembered in this browser (settings.ts). Used in the game's pause menu and on
 * the site's /settings page.
 */
export function SettingsPanel({ onBack, backLabel = 'Back' }: { onBack?: () => void; backLabel?: string }) {
  const settings = useSettings();
  const [tab, setTab] = useState<Tab>('graphics');
  const [confirmReset, setConfirmReset] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);
  const firstFocus = useRef(true);
  const latest = useRef(settings);
  latest.current = settings;
  const rows = ROWS[tab];

  // The highlight starts on the first setting.
  useEffect(() => {
    if (!firstFocus.current) return;
    firstFocus.current = false;
    menuFocus(menuDefault(listRef.current));
  }, []);

  // Left and right on a controller arrive as 'padadjust' on the highlighted row.
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const onAdjust = (event: Event) => {
      const element = (event.target as Element | null)?.closest<HTMLElement>('[data-setting]');
      const row = ROWS[tab].find((each) => each.id === element?.dataset.setting);
      if (!row) return;
      event.preventDefault();
      if (adjustRow(row, latest.current, (event as CustomEvent<{ step: -1 | 1 }>).detail.step)) sound.play('hover');
    };
    list.addEventListener('padadjust', onAdjust);
    return () => list.removeEventListener('padadjust', onAdjust);
  }, [tab]);

  const onRowKey = (event: KeyboardEvent<HTMLElement>, row: Row) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      if (adjustRow(row, latest.current, event.key === 'ArrowRight' ? 1 : -1)) sound.play('hover');
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const all = [...(listRef.current?.querySelectorAll<HTMLElement>('[data-setting]') ?? [])];
      all[all.indexOf(event.currentTarget) + (event.key === 'ArrowDown' ? 1 : -1)]?.focus();
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (cycleRow(row, latest.current)) sound.play('hover');
    }
  };

  /** The controller's confirm is a click with no mouse behind it: it flips the row's choice. */
  const onRowClick = (event: MouseEvent<HTMLElement>, row: Row) => {
    if (event.detail !== 0) return;
    if (cycleRow(row, latest.current)) sound.play('hover');
  };

  const pickTab = (next: Tab) => {
    if (next === tab) return;
    setTab(next);
    setConfirmReset(false);
    sound.play('hover');
  };

  const hints: PadHint[] = [
    { button: 'dpadUpDown', label: 'Move' },
    { button: 'adjust', label: 'Change' },
    { button: 'tabs', label: 'Switch tab' },
    { button: 'back', label: backLabel },
  ];

  return (
    <section className="menu-panel settings" aria-labelledby="settings-title">
      <header className="menu-head">
        <h1 id="settings-title" className="menu-title">Settings</h1>
        {onBack && (
          <button type="button" className="btn btn--small" data-pad-back onClick={onBack}>
            {backLabel}
          </button>
        )}
      </header>

      <div className="settings__tabs">
        <span className="menu-tabs__pad" aria-hidden="true"><PadGlyph button="lb" /></span>
        <div className="menu-tabs" role="tablist" aria-label="Settings sections">
          {TABS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              role="tab"
              id={`settings-tab-${id}`}
              aria-selected={tab === id}
              aria-controls="settings-rows"
              className={`menu-tab${tab === id ? ' menu-tab--on' : ''}`}
              data-pad-tab
              data-pad-noring
              data-pad-noscale
              onClick={() => pickTab(id)}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="menu-tabs__pad" aria-hidden="true"><PadGlyph button="rb" /></span>
      </div>

      <ul ref={listRef} id="settings-rows" className="menu-list settings__rows" role="tabpanel" aria-labelledby={`settings-tab-${tab}`}>
        {rows.map((row, index) => (
          <li key={row.id}>
            <div
              className="menu-row settings__row"
              role="group"
              aria-label={`${row.label}. Left and right to change.`}
              tabIndex={0}
              data-setting={row.id}
              data-pad-item
              data-pad-adjust
              data-pad-noring
              data-pad-noscale
              data-pad-default={index === 0 || undefined}
              onKeyDown={(event) => onRowKey(event, row)}
              onClick={(event) => onRowClick(event, row)}
            >
              <span className="menu-row__label">
                <span>{row.label}</span>
                {row.help && <span className="menu-row__help">{row.help}</span>}
              </span>
              {row.kind === 'slider' ? (
                <SliderControl row={row} value={settings[row.id]} />
              ) : (
                <ChoiceControl row={row} value={row.get(settings)} />
              )}
            </div>
          </li>
        ))}
      </ul>

      <div className="menu-actions settings__foot">
        {confirmReset ? (
          <>
            <span className="menu-note">Put every setting back to how it started?</span>
            <button
              type="button"
              className="btn btn--small btn--primary"
              autoFocus
              onClick={() => {
                resetSettings();
                setConfirmReset(false);
                sound.play('confirm');
              }}
            >
              Reset
            </button>
            <button type="button" className="btn btn--small" onClick={() => setConfirmReset(false)}>
              Cancel
            </button>
          </>
        ) : (
          <button type="button" className="btn btn--small btn--ghost" onClick={() => setConfirmReset(true)}>
            Reset to defaults
          </button>
        )}
      </div>
      <p className="menu-note settings__saved">Changes apply at once and are saved in this browser.</p>
      <PadHints hints={hints} priority={1} />
    </section>
  );
}
