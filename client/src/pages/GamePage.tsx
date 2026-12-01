import { artUrl } from '../art';
import { useCallback, useEffect, useRef, useState, type MouseEvent, type RefObject } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { GameClient, type BossHud, type HudState, type TitleCard } from '../game/GameClient';
import { BOSS_NAME } from '../../../shared/boss';
import { findGrace, TRAVEL_BLOCK_TEXT, TRAVEL_COOLDOWN_SECONDS } from '../../../shared/graces';
import { MAP } from '../../../shared/mapData';
import type { PartyAction, PartyBattleStatus, PartyListing, PartyState } from '../../../shared/party';
import type { DuelAction, DuelStatus } from '../../../shared/protocol';
import type { ConnectionStatus } from '../game/net';
import { BinaryDust } from '../components/BinaryDust';
import { controlsFor } from '../components/Hud';
import { GpuNotice } from '../components/GpuNotice';
import { GraceMenu } from '../components/GraceMenu';
import { Icon } from '../components/Icon';
import { PartyHud, PartyMenu, partyBattleOpen } from '../components/PartyPanel';
import { ActionGlyph, PadGlyph, useInputDevice } from '../components/InputGlyph';
import { SettingsPanel } from '../components/SettingsPanel';
import { WorldMap, WorldMapLegend } from '../components/WorldMap';
import { getInputDevice } from '../game/inputDevice';
import { useSession } from '../session';
import { useSettings } from '../settings';
import { sound } from '../sound';
import { menuFocus } from '../ui/menuFocus';
import { PadHints, type PadHint } from '../ui/PadHints';
import '../styles/menus.css';
import '../styles/grace-pad.css';
import '../styles/game-pad.css';

const STATUS_MESSAGE: Partial<Record<ConnectionStatus, string>> = {
  connecting: 'Connecting to the server…',
  lost: 'Connection lost. Reconnecting…',
  replaced: 'You opened the game in another tab, so this one has stopped.',
  expired: 'Your login has run out. Taking you to log in…',
};

const BANNER_MS = 2600;

const DUEL_TEXT: Record<DuelStatus['phase'], (opponent: string) => string> = {
  incoming: (name) => `${name} challenged you. Pause to respond.`,
  outgoing: (name) => `Waiting for ${name} to respond.`,
  active: (name) => `Dueling ${name}`,
  declined: (name) => `Challenge with ${name} declined.`,
  cancelled: (name) => `Duel with ${name} cancelled.`,
  expired: (name) => `Challenge with ${name} expired.`,
  disconnected: (name) => `${name} disconnected.`,
  won: (name) => `You won the duel against ${name}.`,
  lost: (name) => `You lost the duel against ${name}.`,
};

/** A title card fades in for 0.5 s, holds, then fades out for 1 s. pages.css has the same timings. */
const TITLE_HOLD_MS: Record<TitleCard['kind'], number> = { boss: 2600, victory: 3500 };
const TITLE_FADE_MS = 1500;


/** Whole seconds as m:ss, so 42 is 0:42 and 75 is 1:15. */
function clockTime(seconds: number): string {
  const whole = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

/* The controller hint bars for each in-game screen. Nothing shows while playing. */
const PAUSE_HINTS: PadHint[] = [
  { button: 'dpad', label: 'Move' },
  { button: 'confirm', label: 'Select' },
  { button: 'back', label: 'Resume' },
  { button: 'select', label: 'Map' },
];
/** A fallback: the grace menu can show its own bar (at priority 0 or more), which then replaces this. */
const GRACE_HINTS: PadHint[] = [
  { button: 'dpad', label: 'Move' },
  { button: 'confirm', label: 'Select' },
  { button: 'back', label: 'Back' },
  { button: 'select', label: 'Map' },
];
const MAP_HINTS: PadHint[] = [
  { button: 'dpad', label: 'Move' },
  { button: 'confirm', label: 'Choose' },
  { button: 'back', label: 'Close map' },
];

/** How long "Travelling…" waits for the server before the bar lets you try again. */
const TRAVEL_WAIT_MS = 4000;
/** A refusal counts as the answer to a travel request only this soon after it. */
const TRAVEL_REPLY_MS = 5000;

/** What the map's travel bar shows for the chosen grace. */
interface TravelReply {
  grace: number;
  text: string;
  sending: boolean;
}
/** The map can open over the grace menu, so its bar sits above anything the grace menu shows. */
const MAP_HINTS_PRIORITY = 2;
const GRACE_HINTS_PRIORITY = -0.5;

/**
 * Circle/B on a controller (ui/padNav.ts) sends 'padback' to the open screen's scope. This runs onBack for it.
 * A component inside may mark its own nested scope, and then the event goes to that one and does not bubble:
 * the capture listener catches it on the way down and runs onBack after the nested scope's own listeners,
 * only if none of them handled it.
 */
function usePadBack(ref: RefObject<HTMLElement | null>, open: boolean, onBack: () => void): void {
  const latest = useRef(onBack);
  latest.current = onBack;
  useEffect(() => {
    const scope = ref.current;
    if (!open || !scope) return;
    const run = (event: Event) => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      latest.current();
    };
    const capture = (event: Event) => {
      if (event.target !== scope && event.target) event.target.addEventListener('padback', run, { once: true });
    };
    scope.addEventListener('padback', run);
    scope.addEventListener('padback', capture, { capture: true });
    return () => {
      scope.removeEventListener('padback', run);
      scope.removeEventListener('padback', capture, { capture: true });
    };
  }, [ref, open]);
}
const NOTICE_MS = 3600;

function share(value: number, max: number): number {
  return max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0;
}

/** Health has a pale chip behind its fill, which lags behind so you can see what a blow just cost. */
function Bar({ kind, title, percent, tall }: { kind: string; title: string; percent: number; tall?: boolean }) {
  return (
    <div className={`bar bar--${kind}${tall ? ' bar--tall' : ''} bar--game`} title={title}>
      {kind === 'health' && <span className="bar__chip" style={{ width: `${percent}%` }} />}
      <span className="bar__fill" style={{ width: `${percent}%` }} />
    </div>
  );
}

/**
 * The boss's name and health along the bottom of the screen, above your own bars. Under the health, a thin
 * stance bar fills as hits build up. When it breaks it flashes and then shows the stun running out, with the
 * critical hit prompt while you stand where an attack would land one.
 */
function BossBar({ boss }: { boss: BossHud }) {
  const percent = Math.max(0, Math.min(100, boss.share));
  const stance = Math.max(0, Math.min(100, boss.stunned ? boss.stun : boss.stance));
  const fighters = boss.fighters ?? 0;
  const phaseTwo = boss.phase === 2;
  const classes = `boss-hud${boss.fading ? ' boss-hud--fading' : ''}${phaseTwo ? ' boss-hud--phase2' : ''}`;
  return (
    <div className={classes} role="group" aria-label={`${boss.name}, ${Math.round(percent)} percent health`}>
      <p className="boss-hud__name">
        <span>{boss.name}</span>
        {fighters >= 2 && <small className="boss-hud__fighters">{fighters} fighters</small>}
      </p>
      <div className="boss-hud__track">
        <span className="boss-hud__chip" style={{ width: `${percent}%` }} />
        <span className="boss-hud__fill" style={{ width: `${percent}%` }} />
      </div>
      <div className={`boss-hud__stance${boss.stunned ? ' boss-hud__stance--broken' : ''}`} title="Stance">
        <span className="boss-hud__stance-fill" style={{ width: `${stance}%` }} />
        {boss.breaks > 0 && <span key={boss.breaks} className="boss-hud__stance-flash" />}
      </div>
      {boss.stunned && (
        <p className={`boss-hud__crit${boss.critReady ? ' boss-hud__crit--ready' : ''}`} role="status">
          {boss.critReady ? <><ActionGlyph action="attack" /> Critical hit</> : 'Stance broken. Get close to its head.'}
        </p>
      )}
    </div>
  );
}

/**
 * A big centred title over the game: the boss's name as its fight begins, or the line when it falls. The CSS
 * fades it in, holds and fades it out; the page removes it once that's done.
 */
function TitleOverlay({ card }: { card: TitleCard }) {
  return (
    <div className={`title-card title-card--${card.kind}`} role="status" aria-live="polite">
      <strong className="title-card__title">{card.title}</strong>
      <span className="title-card__rule" aria-hidden="true" />
      <small className="title-card__subtitle">{card.subtitle}</small>
    </div>
  );
}

/**
 * The strip under the map: the chosen grace and a Travel button, or in plain words why travel can't happen now,
 * or the server's answer to the last request.
 */
function TravelBar({
  chosen,
  reply,
  problem,
  onTravel,
}: {
  chosen: number | null;
  reply: TravelReply | null;
  problem: string | null;
  onTravel: (grace: number) => void;
}) {
  const grace = chosen === null ? undefined : findGrace(MAP.graces, chosen);
  if (!grace) {
    return (
      <div className="map-travel" role="status">
        <p className="map-travel__hint">Choose a Binary Grace on the map to travel there.</p>
      </div>
    );
  }
  // Right after a refusal, the refusal says it better than the short wait does.
  const shown = reply && !reply.sending && problem === 'Wait a moment and try again.' ? null : problem;
  return (
    <div className={`map-travel${grace.boss ? ' map-travel--boss' : ''}`} role="status">
      <div className="map-travel__place">
        <strong className="map-travel__name">
          {grace.name}
          {grace.boss && <span className="map-tag">Boss arena</span>}
        </strong>
        {grace.boss && <span className="map-travel__line">If the bull is awake, you join the fight.</span>}
        {reply && !reply.sending && <span className="map-travel__reply">{reply.text}</span>}
      </div>
      {reply?.sending ? (
        <p className="map-travel__state">Travelling…</p>
      ) : shown ? (
        <p className="map-travel__state map-travel__state--blocked">{shown}</p>
      ) : (
        <button type="button" className="btn btn--primary map-travel__go" onClick={() => onTravel(grace.id)}>
          <span className="grace-pad__only"><PadGlyph button="confirm" /></span>
          {grace.boss ? 'Travel into the arena' : 'Travel'}
        </button>
      )}
    </div>
  );
}

export function GamePage() {
  const { user, loading, refresh } = useSession();
  const navigate = useNavigate();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const plateRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const device = useInputDevice();
  const clientRef = useRef<GameClient | null>(null);
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [locked, setLocked] = useState(false);
  const [hud, setHud] = useState<HudState | null>(null);
  const [duel, setDuel] = useState<DuelStatus | null>(null);
  const [party, setParty] = useState<PartyState | null>(null);
  const [partyDirectory, setPartyDirectory] = useState<PartyListing[]>([]);
  const [partyBattle, setPartyBattle] = useState<PartyBattleStatus | null>(null);
  const partyBusy = partyBattleOpen(partyBattle);
  const soloBusy = duel?.phase === 'active' || duel?.phase === 'incoming' || duel?.phase === 'outgoing';
  const duelOptions = hud?.opponents.filter(({ id }) => !party?.party?.members.some((member) => member.id === id)) ?? [];
  const sendParty = (action: PartyAction) => clientRef.current?.partyAction(action);
  const [opponentId, setOpponentId] = useState(0);
  const sendDuel = (action: DuelAction) => clientRef.current?.duel(action);
  const [dust, setDust] = useState(0);
  const dustRef = useRef<HTMLElement>(null);
  const [banner, setBanner] = useState<{ key: number; title: string; detail: string } | null>(null);
  const [notice, setNotice] = useState<{ key: number; text: string } | null>(null);
  const [title, setTitle] = useState<(TitleCard & { key: number }) | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsOpenRef = useRef(false);
  const settingsElement = useRef<HTMLDivElement>(null);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const { showFps } = useSettings();
  /** The grace chosen on the map, and what the travel bar says about it. */
  const [chosen, setChosen] = useState<number | null>(null);
  const [travel, setTravel] = useState<TravelReply | null>(null);
  const travelAt = useRef(Number.NEGATIVE_INFINITY);
  const travelTimer = useRef(0);
  const [, setCooldownTick] = useState(0);
  /** The grace you're sitting at, by the server's word, or 0. */
  const [graceId, setGraceId] = useState(0);
  const [mapOpen, setMapOpen] = useState(false);
  // The game's callbacks live as long as the game does, so they read these and not the state above.
  const graceRef = useRef(0);
  const mapRef = useRef(false);
  const graceElement = useRef<HTMLDivElement>(null);
  const mapElement = useRef<HTMLDivElement>(null);
  const graceBack = useRef<(() => boolean) | null>(null);
  /** Whether the game was being played when the map opened, so closing it goes back to where you were. */
  const mapFromPlay = useRef(false);
  const lockedRef = useRef(false);

  const showMap = useCallback((open: boolean) => {
    mapRef.current = open;
    setMapOpen(open);
    // Each time the map opens it starts with nothing chosen and nothing said.
    if (open) {
      setChosen(null);
      setTravel(null);
    }
  }, []);

  const showSettings = useCallback((open: boolean) => {
    settingsOpenRef.current = open;
    setSettingsOpen(open);
  }, []);

  const showGrace = useCallback((grace: number) => {
    graceRef.current = grace;
    setGraceId(grace);
  }, []);

  /**
   * The map closes back to the grace menu if you're sitting, and otherwise back to the game. On a controller,
   * a map opened from the pause card closes back to the pause card.
   */
  const toggleMap = useCallback(() => {
    const client = clientRef.current;
    if (!client) return;
    if (mapRef.current) {
      showMap(false);
      // The keyboard keeps its old behaviour, where closing the map always goes back to playing.
      if (graceRef.current === 0) client.closeOverlay(mapFromPlay.current || getInputDevice() === 'keyboard');
    } else {
      mapFromPlay.current = lockedRef.current;
      showMap(true);
      client.openOverlay();
    }
  }, [showMap]);

  const standUp = useCallback(() => {
    const client = clientRef.current;
    if (!client) return;
    client.standUp();
    showGrace(0);
    client.closeOverlay(true);
  }, [showGrace]);

  /**
   * Backing out one step, from Circle/B (through padNav), Options/Menu (through the game's onMenu) and Esc:
   * the map first, then the grace menu's own submenus, then standing up, and from the pause card back to play.
   */
  const backOut = useCallback(() => {
    const client = clientRef.current;
    if (!client) return;
    if (mapRef.current) toggleMap();
    else if (graceRef.current > 0) {
      if (!graceBack.current?.()) standUp();
    } else if (settingsOpenRef.current) showSettings(false);
    else if (menuRef.current) client.playWithController();
  }, [showSettings, standUp, toggleMap]);

  const hasCharacter = !!user?.hasCharacter;

  useEffect(() => {
    if (!loading && user && !hasCharacter) navigate('/create', { replace: true });
  }, [loading, user, hasCharacter, navigate]);

  useEffect(() => {
    if (!hasCharacter || !canvasRef.current || !plateRef.current) return;
    let bannerTimer = 0;
    let noticeTimer = 0;
    let titleTimer = 0;
    const client = new GameClient(canvasRef.current, plateRef.current, {
      onStatus: (next) => {
        if (next === 'no_character') {
          navigate('/create', { replace: true });
          return;
        }
        setStatus(next);
        // Whatever these were showing is gone, and a reconnect starts standing in a new world state.
        if (next !== 'open') {
          setDuel(null);
          setParty(null);
          setPartyDirectory([]);
          setPartyBattle(null);
          setOpponentId(0);
          showGrace(0);
          showMap(false);
          clientRef.current?.closeOverlay(false);
        }
        // If the login has run out, this clears it and the page sends the player to log in.
        if (next === 'lost' || next === 'expired') void refresh();
      },
      onHud: setHud,
      onDuel: setDuel,
      onParty: (update) => {
        if (update.t === 'partyState') setParty(update);
        else if (update.t === 'partyDirectory') setPartyDirectory(update.parties);
        else setPartyBattle(update);
      },
      onPointerLock: (next) => {
        lockedRef.current = next;
        setLocked(next);
      },
      onBinaryDust: (amount, pulse) => {
        setDust(amount);
        if (pulse) dustRef.current?.animate(
          [{ transform: 'scale(1)' }, { transform: 'scale(1.45)', color: '#ff8a6a' }, { transform: 'scale(1)' }],
          { duration: 320, easing: 'ease-out' },
        );
      },
      onBanner: (title, detail) => {
        window.clearTimeout(bannerTimer);
        setBanner({ key: performance.now(), title, detail });
        bannerTimer = window.setTimeout(() => setBanner(null), BANNER_MS);
      },
      onTitle: (card) => {
        window.clearTimeout(titleTimer);
        setTitle({ ...card, key: performance.now() });
        titleTimer = window.setTimeout(() => setTitle(null), (TITLE_HOLD_MS[card.kind] ?? 2600) + TITLE_FADE_MS);
      },
      onNotice: (text) => {
        window.clearTimeout(noticeTimer);
        setNotice({ key: performance.now(), text });
        noticeTimer = window.setTimeout(() => setNotice(null), NOTICE_MS);
      },
      onRest: (grace) => {
        showGrace(grace);
        if (grace > 0) {
          // Travel worked (or you sat down): the map gives way to the grace menu.
          if (mapRef.current) showMap(false);
          showSettings(false);
          clientRef.current?.openOverlay();
        } else if (!mapRef.current) clientRef.current?.closeOverlay(true);
      },
      // A travel request the server turned down: the map's bar says why.
      onRefused: (_reason, text) => {
        if (!mapRef.current || performance.now() - travelAt.current > TRAVEL_REPLY_MS) return;
        window.clearTimeout(travelTimer.current);
        setTravel((current) => (current ? { ...current, text, sending: false } : current));
      },
      // Travel into a live boss fight puts you inside the gate standing up, so no onRest comes: close the map here.
      onArrived: () => {
        if (!mapRef.current || graceRef.current > 0 || performance.now() - travelAt.current > TRAVEL_REPLY_MS) return;
        window.clearTimeout(travelTimer.current);
        showMap(false);
        setTravel(null);
        clientRef.current?.closeOverlay(true);
      },
      onMapKey: toggleMap,
      // Only 'back' comes now: Options/Menu with a menu open, or Esc with an overlay open. Moving around
      // the menus, pressing and Circle/B all belong to the site's controller layer (ui/padNav.ts).
      onMenu: backOut,
    });
    clientRef.current = client;
    return () => {
      window.clearTimeout(bannerTimer);
      window.clearTimeout(noticeTimer);
      window.clearTimeout(titleTimer);
      clientRef.current = null;
      client.dispose();
    };
  }, [backOut, hasCharacter, navigate, refresh, showGrace, showMap, showSettings, standUp, toggleMap]);

  useEffect(() => () => window.clearTimeout(travelTimer.current), []);

  const message = STATUS_MESSAGE[status];
  const dead = !!hud && hud.deadSeconds > 0;
  const bossReturn = hud?.bossReturn;
  const returning = typeof bossReturn === 'number' && Number.isFinite(bossReturn) && bossReturn > 0 && !dead && status === 'open';
  const graceShown = graceId > 0 && !!hud?.me && status === 'open';
  const mapShown = mapOpen && status === 'open';
  const settingsShown = settingsOpen && !locked && status === 'open' && graceId === 0 && !mapOpen;
  const pauseShown = !locked && status === 'open' && graceId === 0 && !mapOpen && !settingsShown;
  usePadBack(graceElement, graceShown, backOut);
  usePadBack(mapElement, mapShown, backOut);
  usePadBack(menuRef, pauseShown, backOut);
  usePadBack(settingsElement, settingsShown, () => showSettings(false));

  // Esc on the Settings screen goes back to the pause card. (The game itself only hears Esc while playing.)
  useEffect(() => {
    if (!settingsShown) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      showSettings(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [settingsShown, showSettings]);

  // Back on the pause card, the highlight returns to the Settings button.
  const settingsWasShown = useRef(false);
  useEffect(() => {
    if (settingsWasShown.current && !settingsShown && pauseShown) menuFocus(settingsButton.current);
    settingsWasShown.current = settingsShown;
  }, [settingsShown, pauseShown]);

  /** Why the map can't travel to this grace right now, in plain words, or null when it can. */
  const travelProblem = (grace: number): string | null => {
    if (graceId > 0 && grace === graceId) return 'You are here.';
    if (partyBattle?.phase === 'countdown' || partyBattle?.phase === 'active') return 'Finish the party battle before travelling.';
    if (hud?.travelBlock) return TRAVEL_BLOCK_TEXT[hud.travelBlock];
    if (performance.now() - travelAt.current < TRAVEL_COOLDOWN_SECONDS * 1000) return 'Wait a moment and try again.';
    return null;
  };

  /** Asks the server to travel. It answers by sitting you at the grace (onRest) or with a refusal (onRefused). */
  const travelTo = (grace: number) => {
    const client = clientRef.current;
    if (!client) return;
    if (travelProblem(grace)) {
      sound.play('error');
      return;
    }
    travelAt.current = performance.now();
    setTravel({ grace, text: 'Travelling…', sending: true });
    sound.play('confirm');
    client.travelTo(grace);
    window.clearTimeout(travelTimer.current);
    travelTimer.current = window.setTimeout(() => {
      setTravel((current) => (current?.sending ? null : current));
      setCooldownTick((tick) => tick + 1);
    }, TRAVEL_WAIT_MS);
  };

  const chooseGrace = (grace: number) => {
    if (grace === chosen) return;
    setChosen(grace);
    setTravel(null);
    sound.play('hover');
  };

  /** A mouse click asks for pointer lock. A controller (or the keyboard, while a controller is in use) needs none. */
  const play = (event: MouseEvent) => {
    const client = clientRef.current;
    if (!client) return;
    if (event.detail === 0 && getInputDevice() !== 'keyboard') client.playWithController();
    else client.requestPointerLock();
  };
  const mapView = useCallback(() => clientRef.current?.mapView() ?? { me: null, others: [] }, []);

  return (
    <div className="game">
      <canvas ref={canvasRef} className="game__canvas" aria-label="Game world" />
      <div ref={plateRef} className="game__plates" />

      <div className="game__hud">
        <PartyHud state={party} battle={partyBattle} vitals={hud?.partyVitals ?? []} showActivity={!pauseShown} />
        <div className="game__vitals">
          <div className="game__flask">
            {artUrl('icon-flask') ? <img src={artUrl('icon-flask')} alt="" /> : <Icon name="health-potion" />}
            <span>{hud ? hud.potions : 3}</span>
          </div>
          <div className="game__bars">
            <Bar kind="health" title="Health" tall percent={hud ? share(hud.health, hud.maxHealth) : 100} />
            <Bar kind="magic" title="Magic" percent={hud ? share(hud.magic, hud.maxMagic) : 100} />
            <Bar kind="stamina" title="Stamina" percent={hud ? share(hud.stamina, hud.maxStamina) : 100} />
          </div>
        </div>

        {hud?.boss && <BossBar boss={hud.boss} />}

        {returning && (
          <p className="game__boss-return" role="timer" aria-live="off">
            {BOSS_NAME} returns in <span>{clockTime(bossReturn)}</span>
          </p>
        )}

        <div className="game__dust" title="Binary Dust. Spend it to raise your stats.">
          <BinaryDust />
          <strong ref={dustRef} data-testid="dust">{dust.toLocaleString()}</strong>
        </div>

        <div className="game__online">
          {locked && duel && <p role="status">{DUEL_TEXT[duel.phase](duel.opponent)}</p>}
          <p>
            {hud ? `${hud.online} ${hud.online === 1 ? 'player' : 'players'} online` : 'Connecting…'}
            {hud && hud.ping > 0 && <small> · {hud.ping} ms delay</small>}
          </p>
          {hud && (
            <ul>
              {hud.names.slice(0, 8).map((name) => (
                <li key={name}>{name}</li>
              ))}
              {hud.names.length > 8 && <li>and {hud.names.length - 8} more</li>}
            </ul>
          )}
        </div>
      </div>

      {message && (status === 'lost' || status === 'replaced') ? (
        // Nothing else on screen can be pressed while the game is stopped, so give a way out to the site.
        <div className="game__message game__message--stuck" role="status" data-pad-scope="stopped">
          <p>{message}</p>
          <Link to="/" className="btn btn--small" data-pad-default>Back to home</Link>
        </div>
      ) : (
        message && <p className="game__message" role="status">{message}</p>
      )}

      {hud?.prompt && locked && <p className="game__prompt">Press <ActionGlyph action="interact" /> {hud.prompt}</p>}
      {notice && <p key={notice.key} className="game__notice" role="status">{notice.text}</p>}
      {banner && !dead && (
        <div key={banner.key} className="game__banner" role="status">
          <strong>{banner.title}</strong>
          <small>{banner.detail}</small>
        </div>
      )}
      {title && !dead && <TitleOverlay key={title.key} card={title} />}
      {dead && (
        <div className="game__death" role="status">
          <strong>Fallen</strong>
          <small>Back at your Binary Grace in {Math.max(1, Math.ceil(hud.deadSeconds))}</small>
        </div>
      )}

      {showFps && typeof hud?.fps === 'number' && (
        <p className="game__fps" aria-hidden="true">{Math.round(hud.fps)} FPS</p>
      )}

      {graceShown && hud?.me && (
        <div ref={graceElement} className="grace-screen" data-pad-scope="grace">
          <PadHints hints={GRACE_HINTS} priority={GRACE_HINTS_PRIORITY} />
          <GraceMenu
            key={graceId}
            grace={graceId}
            me={hud.me}
            dust={hud.dust}
            backRef={graceBack}
            onUpgrade={(stat) => clientRef.current?.upgradeStat(stat)}
            onStand={standUp}
          />
        </div>
      )}

      {mapShown && (
        <div ref={mapElement} className="map-screen" data-pad-scope="map">
          <PadHints hints={MAP_HINTS} priority={MAP_HINTS_PRIORITY} />
          <div className="map-screen__card">
            <header className="map-screen__head">
              <h1 className="menu-title">Map</h1>
              <button type="button" className="btn btn--small" onClick={toggleMap}>Close</button>
            </header>
            <WorldMap
              view={mapView}
              lit={hud?.graces ?? []}
              here={graceId > 0 ? graceId : undefined}
              selected={chosen}
              onSelect={chooseGrace}
              onPick={travelTo}
            />
            <TravelBar
              chosen={chosen}
              reply={travel && travel.grace === chosen ? travel : null}
              problem={chosen === null ? null : travelProblem(chosen)}
              onTravel={travelTo}
            />
            <WorldMapLegend />
          </div>
        </div>
      )}

      {settingsShown && (
        <div className="game__menu game__menu--settings">
          <div ref={settingsElement} className="game__settings-card" data-pad-scope="settings">
            <SettingsPanel onBack={() => showSettings(false)} />
          </div>
        </div>
      )}

      {pauseShown && (
        <div className="game__menu">
          <PadHints hints={PAUSE_HINTS} />
          <div ref={menuRef} className="game__menu-card" data-pad-scope="pause">
            <h1 className="menu-title">Paused</h1>
            <GpuNotice className="gpu-notice--game" />
            <div className="game__menu-buttons">
              <button type="button" className="btn btn--primary btn--large game__play" data-pad-default onClick={play}>
                {device === 'keyboard' ? 'Click to Play' : <>Press <ActionGlyph action="confirm" /> to Play</>}
              </button>
              <button ref={settingsButton} type="button" className="btn game__open-settings" onClick={() => showSettings(true)}>
                Settings
              </button>
            </div>
            <section className="game__duel-menu" aria-label="Player duels">
              <h2>1v1 Duel</h2>
              {duel && <p role="status">{DUEL_TEXT[duel.phase](duel.opponent)}</p>}
              <div className="game__menu-buttons">
                {duel?.phase === 'incoming' ? (
                  <>
                    <button type="button" className="btn btn--small" onClick={() => sendDuel({ t: 'duelReply', id: duel.id, accept: true })}>Accept</button>
                    <button type="button" className="btn btn--small" onClick={() => sendDuel({ t: 'duelReply', id: duel.id, accept: false })}>Decline</button>
                  </>
                ) : duel?.phase === 'outgoing' || duel?.phase === 'active' ? (
                  <button type="button" className="btn btn--small" onClick={() => sendDuel({ t: 'duelCancel', id: duel.id })}>
                    {duel.phase === 'active' ? 'Forfeit Duel' : 'Cancel Challenge'}
                  </button>
                ) : !partyBusy && !!duelOptions.length && (
                  <>
                    <select className="btn btn--small" aria-label="Duel opponent" value={duelOptions.some(({ id }) => id === opponentId) ? opponentId : 0} onChange={(event) => setOpponentId(Number(event.target.value))}>
                      <option value={0}>Choose a player</option>
                      {duelOptions.map(({ id, username }) => <option key={id} value={id}>{username}</option>)}
                    </select>
                    <button type="button" className="btn btn--small" disabled={!duelOptions.some(({ id }) => id === opponentId)}
                      onClick={() => sendDuel({ t: 'challenge', player: opponentId })}>Challenge</button>
                  </>
                )}
              </div>
            </section>
            <PartyMenu state={party} battle={partyBattle} parties={partyDirectory} online={hud?.opponents ?? []}
              myId={hud?.me?.id} soloBusy={soloBusy} send={sendParty} />
            <dl className="game__keys">
              {controlsFor(device).map(({ action, label }) => (
                <div key={action}>
                  <dt><ActionGlyph action={action} /></dt>
                  <dd>{label}</dd>
                </div>
              ))}
            </dl>
            <div className="game__menu-links">
              <Link to="/create">Edit Character</Link>
              <Link to="/">Leave Game</Link>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default GamePage;
