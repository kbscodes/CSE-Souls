import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { StatKey } from '../../../shared/classes';
import { findGrace, restLine } from '../../../shared/graces';
import { MAP } from '../../../shared/mapData';
import type { PlayerInfo } from '../../../shared/protocol';
import { sound } from '../sound';
import { menuDefault, menuFocus } from '../ui/menuFocus';
import { PadHints, type PadHint } from '../ui/PadHints';
import { BinaryDust } from './BinaryDust';
import { LevelUp } from './LevelUp';
import { SaveSlots } from './SaveSlots';
import '../styles/menus.css';

type Screen = 'list' | 'level' | 'saves';

const LIST_HINTS: PadHint[] = [
  { button: 'dpadUpDown', label: 'Move' },
  { button: 'confirm', label: 'Select' },
  { button: 'back', label: 'Leave' },
];

/**
 * The menu while sitting at a Binary Grace (SPEC2.md 7.1), in the style of a console grace menu: a panel down the
 * left side with the grace's name, what resting did, your Binary Dust, and only three choices. Level Up and Load
 * Save open their own screens; Back from those returns here, and Back from here stands up. Every button only asks:
 * the server decides.
 */
export function GraceMenu({
  grace,
  me,
  dust,
  backRef,
  onUpgrade,
  onStand,
}: {
  grace: number;
  me: PlayerInfo;
  dust: number;
  /** Set while something inside the menu wants Esc or Options first. Returns true when it used it. */
  backRef: MutableRefObject<(() => boolean) | null>;
  onUpgrade: (stat: StatKey) => void;
  onStand: () => void;
}) {
  const [screen, setScreen] = useState<Screen>('list');
  const listRef = useRef<HTMLUListElement>(null);
  /** Which entry opened the screen now showing, so coming back puts the highlight there again. */
  const openedFrom = useRef<Screen>('level');
  const innerBack = useRef<(() => boolean) | null>(null);
  const screenRef = useRef(screen);
  screenRef.current = screen;

  // Esc and Options come through GamePage: a question first, then a sub-screen, and from the list GamePage stands up.
  useEffect(() => {
    backRef.current = () => {
      if (innerBack.current?.()) return true;
      if (screenRef.current !== 'list') {
        setScreen('list');
        sound.play('hover');
        return true;
      }
      return false;
    };
    return () => {
      backRef.current = null;
    };
  }, [backRef]);

  // The highlight starts on Level Up, and comes back to the entry that was opened.
  useEffect(() => {
    if (screen !== 'list') return;
    const list = listRef.current;
    const target = list?.querySelector<HTMLElement>(`[data-entry="${openedFrom.current}"]`) ?? menuDefault(list);
    menuFocus(target);
  }, [screen]);

  const open = (next: Screen) => {
    openedFrom.current = next;
    sound.play('click');
    setScreen(next);
  };

  if (screen === 'level') {
    return (
      <div className="grace-menu grace-menu--sub">
        <LevelUp me={me} dust={dust} onUpgrade={onUpgrade} onBack={() => setScreen('list')} />
      </div>
    );
  }

  if (screen === 'saves') {
    return (
      <div className="grace-menu grace-menu--sub">
        <SaveSlots onBack={() => setScreen('list')} backRef={innerBack} />
      </div>
    );
  }

  const here = findGrace(MAP.graces, grace);
  return (
    <aside className="grace-menu menu-panel" aria-label="Binary Grace">
      <header className="grace-menu__head">
        <h1 className="menu-title grace-menu__name">{here?.name ?? 'Binary Grace'}</h1>
        <p className="menu-subtitle">{restLine(here, MAP.graces)}</p>
        <p className="menu-dust grace-menu__dust">
          <BinaryDust /> <strong>{dust.toLocaleString()}</strong> Binary Dust
        </p>
      </header>
      <hr className="menu-rule" />
      <ul ref={listRef} className="menu-list grace-menu__list">
        <li>
          <button
            type="button"
            className="menu-row grace-menu__entry"
            data-entry="level"
            data-pad-default
            data-pad-noring
            data-pad-noscale
            onClick={() => open('level')}
          >
            Level Up
          </button>
        </li>
        <li>
          <button
            type="button"
            className="menu-row grace-menu__entry"
            data-entry="saves"
            data-pad-noring
            data-pad-noscale
            onClick={() => open('saves')}
          >
            Load Save
          </button>
        </li>
        <li>
          <button
            type="button"
            className="menu-row grace-menu__entry"
            data-pad-back
            data-pad-noring
            data-pad-noscale
            onClick={onStand}
          >
            Leave
          </button>
        </li>
      </ul>
      <PadHints hints={LIST_HINTS} />
    </aside>
  );
}
