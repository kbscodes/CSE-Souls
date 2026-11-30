import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { MAX_STAT, STAT_INFO, STAT_KEYS, type StatKey, type Stats } from '../../../shared/classes';
import { attackDamage, upgradeCost, weaponFor } from '../../../shared/combat';
import type { PlayerInfo } from '../../../shared/protocol';
import { deriveStats } from '../../../shared/sim';
import { sound } from '../sound';
import { menuDefault, menuFocus } from '../ui/menuFocus';
import { PadHints, type PadHint } from '../ui/PadHints';
import { BinaryDust } from './BinaryDust';
import { PadGlyph } from './InputGlyph';
import '../styles/menus.css';
import '../styles/grace-pad.css';

/** Points planned but not bought yet. */
type Plan = Partial<Record<StatKey, number>>;

/** How long to wait for the server to agree to one point before giving up on the rest. */
const APPLY_WAIT_MS = 5000;

function planTotal(plan: Plan): number {
  return STAT_KEYS.reduce((sum, stat) => sum + (plan[stat] ?? 0), 0);
}

/** The dust that this many points cost in a row, starting at this level. Each point raises the level. */
function costOf(level: number, points: number): number {
  let sum = 0;
  for (let index = 0; index < points; index += 1) sum += upgradeCost(level + index);
  return sum;
}

function withPlan(stats: Stats, plan: Plan): Stats {
  const next = { ...stats };
  for (const stat of STAT_KEYS) next[stat] += plan[stat] ?? 0;
  return next;
}

function count(value: number): string {
  return Math.round(value).toLocaleString();
}

/** One "before -> after" line of the summary card. */
function Change({ label, before, after }: { label: string; before: number; after: number }) {
  const up = Math.round(after) > Math.round(before);
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        {count(before)} <span className="menu-value__arrow" aria-hidden="true">→</span>{' '}
        <span className={up ? 'menu-value--up' : undefined}>{count(after)}</span>
      </dd>
    </div>
  );
}

/**
 * Level Up (SPEC2.md 7.2): the six stats on the left, planned with left and right, and what the plan costs and
 * does on the right. Confirm buys the planned points one at a time; the server checks each one.
 */
export function LevelUp({
  me,
  dust,
  onUpgrade,
  onBack,
}: {
  me: PlayerInfo;
  dust: number;
  onUpgrade: (stat: StatKey) => void;
  onBack: () => void;
}) {
  const [plan, setPlan] = useState<Plan>({});
  const [applying, setApplying] = useState(false);
  const [active, setActive] = useState<StatKey>(STAT_KEYS[0]);
  const [note, setNote] = useState<string | null>(null);
  const rootRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const queue = useRef<StatKey[]>([]);
  const applyTimer = useRef(0);

  // Everything the native listeners need, always current.
  const latest = useRef({ me, dust, plan, applying, onUpgrade });
  latest.current = { me, dust, plan, applying, onUpgrade };

  const weapon = weaponFor(me.classId, me.appearance.variant);
  const planned = planTotal(plan);
  const cost = costOf(me.level, planned);
  const after = withPlan(me.stats, plan);
  const nextCost = upgradeCost(me.level + planned);
  const before = deriveStats(me.stats, weapon);
  const then = deriveStats(after, weapon);

  /** Sends the next planned point. The server takes one at a time, so the next waits for this one's level. */
  const sendNext = useCallback(() => {
    window.clearTimeout(applyTimer.current);
    const { me: now, dust: dustNow, onUpgrade: upgrade } = latest.current;
    const next = queue.current.shift();
    if (!next || now.stats[next] >= MAX_STAT || dustNow < upgradeCost(now.level)) {
      queue.current = [];
      setApplying(false);
      return;
    }
    setApplying(true);
    upgrade(next);
    applyTimer.current = window.setTimeout(() => {
      queue.current = [];
      setApplying(false);
    }, APPLY_WAIT_MS);
  }, []);

  const confirm = useCallback(() => {
    const { plan: current, applying: busy } = latest.current;
    if (busy) return;
    const points: StatKey[] = [];
    for (const stat of STAT_KEYS) for (let index = 0; index < (current[stat] ?? 0); index += 1) points.push(stat);
    if (points.length === 0) {
      setNote('Plan some points first: press right on a stat.');
      sound.play('error');
      return;
    }
    sound.play('confirm');
    queue.current = points;
    setPlan({});
    setNote(null);
    sendNext();
  }, [sendNext]);

  const reset = useCallback(() => {
    if (planTotal(latest.current.plan) === 0) return;
    setPlan({});
    setNote(null);
    sound.play('hover');
  }, []);

  /** Plans one more point (step 1) or one fewer (-1), with a plain note when it can't. */
  const step = useCallback((stat: StatKey, by: -1 | 1) => {
    const { me: now, dust: dustNow, plan: current, applying: busy } = latest.current;
    if (busy) return;
    const have = current[stat] ?? 0;
    if (by < 0) {
      if (have === 0) return;
      setPlan({ ...current, [stat]: have - 1 });
      setNote(null);
      sound.play('hover');
      return;
    }
    if (now.stats[stat] + have >= MAX_STAT) {
      setNote(`${STAT_INFO[stat].label} is at its highest (${MAX_STAT}).`);
      sound.play('error');
      return;
    }
    const total = planTotal(current);
    if (costOf(now.level, total + 1) > dustNow) {
      setNote(`Not enough Binary Dust. The next point costs ${upgradeCost(now.level + total).toLocaleString()}.`);
      sound.play('error');
      return;
    }
    setPlan({ ...current, [stat]: have + 1 });
    setNote(null);
    sound.play('hover');
  }, []);

  // Each point the server agrees to raises the level, which is the cue to ask for the next one.
  const lastLevel = useRef(me.level);
  useEffect(() => {
    if (me.level === lastLevel.current) return;
    lastLevel.current = me.level;
    if (latest.current.applying) sendNext();
  }, [me.level, sendNext]);

  useEffect(() => () => window.clearTimeout(applyTimer.current), []);

  // The highlight starts on the first stat.
  useEffect(() => {
    menuFocus(menuDefault(listRef.current));
  }, []);

  // Left and right on a controller arrive as 'padadjust' on the highlighted row.
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const onAdjust = (event: Event) => {
      const row = (event.target as Element | null)?.closest<HTMLElement>('[data-stat]');
      if (!row) return;
      event.preventDefault();
      step(row.dataset.stat as StatKey, (event as CustomEvent<{ step: -1 | 1 }>).detail.step);
    };
    list.addEventListener('padadjust', onAdjust);
    return () => list.removeEventListener('padadjust', onAdjust);
  }, [step]);

  const onRowKey = (event: KeyboardEvent<HTMLElement>, stat: StatKey) => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      step(stat, event.key === 'ArrowRight' ? 1 : -1);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const rows = [...(listRef.current?.querySelectorAll<HTMLElement>('[data-stat]') ?? [])];
      const index = rows.indexOf(event.currentTarget);
      const next = rows[index + (event.key === 'ArrowDown' ? 1 : -1)];
      next?.focus();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      confirm();
    }
  };

  /** The controller's confirm on a row is a click with no mouse behind it: it buys the plan, or plans a point. */
  const onRowClick = (event: MouseEvent<HTMLElement>, stat: StatKey) => {
    if (event.detail !== 0) return;
    if (planTotal(latest.current.plan) > 0) confirm();
    else step(stat, 1);
  };

  const hints: PadHint[] = [
    { button: 'dpadUpDown', label: 'Choose a stat' },
    { button: 'adjust', label: 'Plan points' },
    { button: 'confirm', label: planned > 0 ? 'Level up' : 'Add a point' },
    ...(planned > 0 ? [{ button: 'x' as const, label: 'Reset' }] : []),
    { button: 'back', label: 'Back' },
  ];

  const left = dust - cost;
  const shortNext = dust - cost < nextCost;

  return (
    <section ref={rootRef} className="menu-panel levelup" aria-labelledby="levelup-title">
      <header className="menu-head">
        <h1 id="levelup-title" className="menu-title">Level Up</h1>
        <button type="button" className="btn btn--small" data-pad-back onClick={onBack}>
          Back
        </button>
      </header>

      <div className="levelup__body">
        <div className="menu-card levelup__stats">
          <h2 className="menu-heading">Stats</h2>
          <ul ref={listRef} className="menu-list" aria-label="Stats">
            {STAT_KEYS.map((stat, index) => {
              const value = me.stats[stat];
              const extra = plan[stat] ?? 0;
              const capped = value + extra >= MAX_STAT;
              return (
                <li key={stat}>
                  <div
                    className={`menu-row levelup__row${active === stat ? ' levelup__row--active' : ''}`}
                    role="group"
                    aria-label={`${STAT_INFO[stat].label}: ${value}${extra > 0 ? `, raised to ${value + extra}` : ''}. Left and right to plan points.`}
                    tabIndex={0}
                    data-stat={stat}
                    data-pad-item
                    data-pad-adjust
                    data-pad-noring
                    data-pad-noscale
                    data-pad-default={index === 0 || undefined}
                    onFocus={() => setActive(stat)}
                    onMouseEnter={() => setActive(stat)}
                    onKeyDown={(event) => onRowKey(event, stat)}
                    onClick={(event) => onRowClick(event, stat)}
                  >
                    <span className="levelup__name">{STAT_INFO[stat].label}</span>
                    <span className="menu-value">
                      <span className="levelup__before">{value}</span>
                      <button
                        type="button"
                        className="menu-step"
                        tabIndex={-1}
                        data-pad-skip
                        aria-label={`One point less ${STAT_INFO[stat].label}`}
                        disabled={extra === 0 || applying}
                        onClick={(event) => {
                          event.stopPropagation();
                          step(stat, -1);
                        }}
                      >
                        ‹
                      </button>
                      <span className={`levelup__after${extra > 0 ? ' menu-value--up' : ''}`}>{value + extra}</span>
                      <button
                        type="button"
                        className="menu-step"
                        tabIndex={-1}
                        data-pad-skip
                        aria-label={`One point more ${STAT_INFO[stat].label}`}
                        disabled={capped || applying}
                        onClick={(event) => {
                          event.stopPropagation();
                          step(stat, 1);
                        }}
                      >
                        ›
                      </button>
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
          <p className="levelup__effect">
            <strong>{STAT_INFO[active].label}:</strong> {STAT_INFO[active].effect}.
          </p>
        </div>

        <div className="menu-card levelup__summary" aria-live="polite">
          <h2 className="menu-heading">Summary</h2>
          <dl className="menu-facts">
            <Change label="Level" before={me.level} after={me.level + planned} />
            <div>
              <dt>Binary Dust held</dt>
              <dd className="levelup__dust">
                <BinaryDust /> {count(dust)}
              </dd>
            </div>
            <div>
              <dt>Cost</dt>
              <dd>{count(cost)}</dd>
            </div>
            <div>
              <dt>Left after</dt>
              <dd>{count(left)}</dd>
            </div>
          </dl>
          <hr className="menu-rule" />
          <dl className="menu-facts">
            <Change label="Health" before={before.maxHealth} after={then.maxHealth} />
            <Change label="Stamina" before={before.maxStamina} after={then.maxStamina} />
            <Change label="Magic" before={before.maxMagic} after={then.maxMagic} />
            <Change label="Weapon damage" before={attackDamage(weapon, me.stats)} after={attackDamage(weapon, after)} />
          </dl>
          <p className={`menu-note${note || (shortNext && !applying) ? ' menu-note--warn' : ''}`} role="status">
            {applying
              ? 'Raising your stats…'
              : note ??
                (shortNext
                  ? `The next point costs ${nextCost.toLocaleString()} Binary Dust. You need more to raise another stat.`
                  : planned > 0
                    ? `${planned} ${planned === 1 ? 'point' : 'points'} planned. Confirm to level up.`
                    : `Each point costs more than the last. No stat goes past ${MAX_STAT}.`)}
          </p>
          <div className="menu-actions levelup__actions">
            <button type="button" className="btn btn--primary" disabled={planned === 0 || applying} onClick={confirm}>
              <span className="grace-pad__only"><PadGlyph button="confirm" /></span>
              Confirm
            </button>
            <button type="button" className="btn" data-pad-x disabled={planned === 0 || applying} onClick={reset}>
              <span className="grace-pad__only"><PadGlyph button="x" /></span>
              Reset
            </button>
          </div>
        </div>
      </div>
      <PadHints hints={hints} />
    </section>
  );
}
