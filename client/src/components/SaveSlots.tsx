import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { findClass } from '../../../shared/classes';
import { SAVE_SLOTS } from '../../../shared/graces';
import { MAP } from '../../../shared/mapData';
import { api, ApiError, type SaveSlot } from '../api';
import { sound } from '../sound';
import { menuDefault, menuFocus, trapTab } from '../ui/menuFocus';
import { PadHints, type PadHint } from '../ui/PadHints';
import '../styles/menus.css';

type Ask = { kind: 'load' | 'new' | 'delete'; slot: number };

type Character = NonNullable<SaveSlot['character']>;

function who(character: Character): string {
  return `Level ${character.level} ${findClass(character.classId)?.name ?? 'character'}`;
}

function details(character: Character): string {
  return `${who(character)} · ${character.binaryDust.toLocaleString()} Binary Dust · ${character.graces} of ${MAP.graces.length} Binary Graces`;
}

/** The question each choice asks, word for word from SPEC2.md section 8. */
function question(ask: Ask, character: Character | null): { text: string; yes: string } {
  const name = character ? who(character) : 'this character';
  if (ask.kind === 'load') {
    return {
      text: `Load Save ${ask.slot}: ${name}? You leave the world and come back as this character. Your current character stays saved.`,
      yes: 'Load',
    };
  }
  if (ask.kind === 'new') {
    return {
      text: `Make a new character in Save ${ask.slot}? You leave the world. Your current character stays saved.`,
      yes: 'Make one',
    };
  }
  return { text: `Delete Save ${ask.slot}: ${name}? This cannot be undone.`, yes: 'Delete save' };
}

const LIST_HINTS: PadHint[] = [
  { button: 'dpad', label: 'Move' },
  { button: 'confirm', label: 'Select' },
  { button: 'scroll', label: 'Scroll' },
  { button: 'back', label: 'Back' },
];

const DIALOG_HINTS: PadHint[] = [
  { button: 'dpadLeftRight', label: 'Move' },
  { button: 'confirm', label: 'Select' },
  { button: 'back', label: 'Cancel' },
];

/** A modal question. The confirm button gets the highlight first; Cancel is what Back presses. */
function ConfirmDialog({
  text,
  yes,
  danger,
  busy,
  onYes,
  onCancel,
}: {
  text: string;
  yes: string;
  danger: boolean;
  busy: boolean;
  onYes: () => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const yesRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    // The dialog's own scope takes the controller as soon as it shows; this puts the highlight on the answer.
    const frame = requestAnimationFrame(() => menuFocus(yesRef.current));
    return () => cancelAnimationFrame(frame);
  }, []);

  return createPortal(
    <div className="menu-dialog-backdrop" data-pad-scope="save-dialog" onKeyDown={(event) => trapTab(event, ref.current)}>
      <div
        ref={ref}
        className={`menu-dialog${danger ? ' menu-dialog--danger' : ''}`}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="save-dialog-text"
      >
        <p id="save-dialog-text">{text}</p>
        <div className="menu-actions">
          <button
            ref={yesRef}
            type="button"
            className={`btn ${danger ? 'btn--danger' : 'btn--primary'}`}
            data-pad-default
            disabled={busy}
            onClick={onYes}
          >
            {busy ? 'Please wait…' : yes}
          </button>
          <button type="button" className="btn" data-pad-back disabled={busy} onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>
      <PadHints hints={DIALOG_HINTS} priority={4} />
    </div>,
    document.body,
  );
}

/**
 * Load Save (SPEC2.md section 8): the account's ten saves. Load and New character leave the world (the page
 * reloads or goes to character creation); Delete asks first and can't touch the save in play (the server refuses
 * it too). backRef lets Esc close an open question before it closes this screen.
 */
export function SaveSlots({
  onBack,
  backRef,
}: {
  onBack: () => void;
  backRef?: MutableRefObject<(() => boolean) | null>;
}) {
  const navigate = useNavigate();
  const [slots, setSlots] = useState<SaveSlot[] | null>(null);
  const [active, setActive] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [busy, setBusy] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);
  const askedFrom = useRef<string | null>(null);

  const load = useCallback(async (): Promise<boolean> => {
    try {
      const result = await api.saves();
      setSlots(result.slots);
      setActive(result.active);
      return true;
    } catch (problem) {
      setError(problem instanceof ApiError && problem.status !== 0 ? problem.message : 'Your saves could not be loaded. Please try again.');
      return false;
    }
  }, []);

  useEffect(() => {
    let current = true;
    void load().then((ok) => {
      if (!current || !ok) return;
      requestAnimationFrame(() => menuFocus(menuDefault(listRef.current)));
    });
    return () => {
      current = false;
    };
  }, [load]);

  // Esc closes the question before it leaves this screen.
  useEffect(() => {
    if (!backRef) return;
    backRef.current = ask
      ? () => {
          if (!busy) setAsk(null);
          return true;
        }
      : null;
    return () => {
      backRef.current = null;
    };
  }, [ask, backRef, busy]);

  // When the question closes, the highlight goes back to the button that asked it.
  useEffect(() => {
    if (ask) return;
    const from = askedFrom.current;
    askedFrom.current = null;
    if (!from) return;
    const button = listRef.current?.querySelector<HTMLElement>(`[data-save-action="${from}"]`);
    menuFocus(button ?? menuDefault(listRef.current));
  }, [ask]);

  const open = (next: Ask) => {
    askedFrom.current = `${next.kind}-${next.slot}`;
    setError(null);
    setAsk(next);
    sound.play('click');
  };

  const answer = async () => {
    if (!ask || busy) return;
    if (ask.kind === 'new') {
      navigate(`/create?slot=${ask.slot}`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (ask.kind === 'load') {
        await api.selectSave(ask.slot);
        // Starting over is the one way to be sure nothing from the old save stays on screen.
        window.location.reload();
        return;
      }
      await api.deleteSave(ask.slot);
      sound.play('confirm');
      await load();
    } catch (problem) {
      setError(
        problem instanceof ApiError
          ? problem.message
          : ask.kind === 'load'
            ? 'That save could not be loaded. Please try again.'
            : 'That save could not be deleted. Please try again.',
      );
      sound.play('error');
    }
    setBusy(false);
    setAsk(null);
  };

  const asked = ask ? slots?.find((each) => each.slot === ask.slot)?.character ?? null : null;
  const words = ask ? question(ask, asked) : null;
  let firstMarked = false;

  return (
    <section className="menu-panel saves" aria-labelledby="saves-title">
      <header className="menu-head">
        <div>
          <h1 id="saves-title" className="menu-title">Load Save</h1>
          <p className="menu-subtitle">Each save is its own character, with its own stats, Binary Dust and graces. You have {SAVE_SLOTS}.</p>
        </div>
        <button type="button" className="btn btn--small" data-pad-back onClick={onBack}>
          Back
        </button>
      </header>

      {error && <p className="menu-error" role="alert">{error}</p>}
      {!slots && !error && <p className="menu-note">Loading your saves…</p>}

      <ul ref={listRef} className="menu-list saves__list">
        {slots?.map(({ slot, character }) => {
          const playing = slot === active;
          const isDefault = !firstMarked && !playing;
          if (isDefault) firstMarked = true;
          return (
            <li key={slot} className={`saves__row${playing ? ' saves__row--playing' : ''}`}>
              <div className="saves__info">
                <strong className="saves__name">
                  Save {slot}
                  {playing && <span className="saves__tag">Playing now</span>}
                </strong>
                <span className="saves__detail">{character ? details(character) : 'Empty'}</span>
              </div>
              <div className="saves__actions">
                {character && !playing && (
                  <>
                    <button
                      type="button"
                      className="btn btn--small"
                      data-save-action={`load-${slot}`}
                      data-pad-default={isDefault || undefined}
                      onClick={() => open({ kind: 'load', slot })}
                    >
                      Load
                    </button>
                    <button
                      type="button"
                      className="btn btn--small btn--ghost saves__delete"
                      data-save-action={`delete-${slot}`}
                      onClick={() => open({ kind: 'delete', slot })}
                    >
                      Delete
                    </button>
                  </>
                )}
                {!character && (
                  <button
                    type="button"
                    className="btn btn--small"
                    data-save-action={`new-${slot}`}
                    data-pad-default={isDefault || undefined}
                    onClick={() => open({ kind: 'new', slot })}
                  >
                    New character
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>

      {!ask && <PadHints hints={LIST_HINTS} />}
      {ask && words && (
        <ConfirmDialog
          text={words.text}
          yes={words.yes}
          danger={ask.kind === 'delete'}
          busy={busy}
          onYes={() => void answer()}
          onCancel={() => setAsk(null)}
        />
      )}
    </section>
  );
}
