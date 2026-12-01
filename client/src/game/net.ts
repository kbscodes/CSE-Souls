import type { StatKey } from '../../../shared/classes';
import { weaponFor } from '../../../shared/combat';
import { MAP } from '../../../shared/mapData';
import type { PartyUpdate } from '../../../shared/party';
import type {
  BossSnapshot,
  ClientMessage,
  CreatureSnapshot,
  DuelStatus,
  GameEvent,
  PlayerInfo,
  PlayerSnapshot,
  RefusalReason,
  ServerMessage,
} from '../../../shared/protocol';
import {
  applySnapshot,
  FLAG_ATTACK,
  FLAG_DODGE,
  FLAG_HEAVY,
  FLAG_HEAVY_HOLD,
  FLAG_INTERACT,
  FLAG_JUMP,
  FLAG_POTION,
  FLAG_RUN,
  WS_CLOSE_EXPIRED,
  WS_CLOSE_REPLACED,
  WS_CLOSE_REVOKED,
} from '../../../shared/protocol';
import {
  createState,
  deriveStats,
  stepPlayer,
  TICK_DT,
  type Derived,
  type SimInput,
  type SimState,
} from '../../../shared/sim';
import { registerLiveSocket } from '../liveSockets';

/** Remote players are drawn slightly in the past, so there are always two snapshots to blend. */
const INTERPOLATION_DELAY_MS = 110;
const MAX_SNAPSHOTS_KEPT = 30;
const MAX_FRAME_CATCHUP_STEPS = 5;
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 15_000;
const MAP_RELOAD_KEY = 'cse-souls-map-reload';

export interface RemoteFrame {
  time: number;
  x: number;
  z: number;
  yaw: number;
  moving: number;
  dodgeTime: number;
  attackTime: number;
  attackCount: number;
  deadTime: number;
  staggerTime: number;
  drinkTime: number;
  jumpTime: number;
  resting: number;
  /** Above 0 through a critical hit, counting down. */
  criticalTime: number;
  /** Above 0 while walking in through the fog gate, counting down from FOG_WALK_SECONDS (shared/arena.ts). */
  fogTime: number;
  /** ARENA_FOG and ARENA_FIGHT bits (shared/arena.ts), by the server's word. */
  arena: number;
  /** Above 0 while a gravity well drags this player, counting down. */
  pullTime: number;
  /** HEAVY_NONE, HEAVY_CHARGING or HEAVY_RELEASED (shared/sim.ts): whether attackTime is a heavy's. */
  heavy: number;
  /** Seconds that heavy has charged. */
  charge: number;
}

export interface NetPlayer {
  info: PlayerInfo;
  frames: RemoteFrame[];
  health: number | null;
}

export type ConnectionStatus = 'connecting' | 'open' | 'lost' | 'replaced' | 'expired' | 'no_character';

export interface NetEvents {
  onStatus: (status: ConnectionStatus) => void;
  onJoin: (player: PlayerInfo) => void;
  onLeave: (id: number) => void;
  /** Called on every (re)connect, with the full player list. */
  onWelcome: (myId: number, players: PlayerInfo[], binaryDust: number, chests: number[], graces: number[]) => void;
  onCreatures: (creatures: CreatureSnapshot[]) => void;
  /** The boss health bar from each snapshot, or undefined when this snapshot left it out. */
  onBoss: (boss: BossSnapshot | undefined) => void;
  /** Seconds until a fallen boss comes back, from each snapshot, or undefined when it isn't down or you're far away. */
  onBossTimer?: (seconds: number | undefined) => void;
  /** Runs after onCreatures for the same snapshot, so a hit can always find its creature. */
  onGameEvents: (events: GameEvent[]) => void;
  onSelf: (dust: number, kills: number) => void;
  onChest: (id: number, dust: number, potion: boolean) => void;
  onUnlock: (achievement: string) => void;
  /** You lit a Binary Grace for the first time on this save. */
  onGrace: (id: number) => void;
  /** What the server says about where you're sitting: a grace id, or 0 once you're up. */
  onResting: (grace: number) => void;
  /** A player's public details changed. The connection has already updated its own copy. */
  onInfo: (player: PlayerInfo) => void;
  onUpgraded: (stat: StatKey) => void;
  onRefused: (reason: RefusalReason) => void;
  onDuel: (status: DuelStatus) => void;
  onParty: (update: PartyUpdate) => void;
}

/**
 * What one fixed step reads from the keyboard, mouse and controller. Interact only goes to the server. holdAttack
 * sends the attack without predicting a swing: next to a stunned boss the server may turn it into a critical
 * instead. holdHeavy does the same for the heavy button. heavy is the heavy button's press (one step), heavyHold
 * whether it is held down (every step it is): both are predicted and sent (FLAG_HEAVY, FLAG_HEAVY_HOLD).
 */
export type FrameInput = Omit<SimInput, 'seq'> & { interact: boolean; holdAttack?: boolean; holdHeavy?: boolean };

/**
 * The server's map is newer than this page's copy, so collisions would disagree. A reload picks up the
 * new one. It only tries once per version, so a stale cache can't trap the player in a reload loop.
 */
function reloadForNewMap(serverVersion: number): boolean {
  if (serverVersion === MAP.version) return false;
  try {
    if (sessionStorage.getItem(MAP_RELOAD_KEY) === String(serverVersion)) return false;
    sessionStorage.setItem(MAP_RELOAD_KEY, String(serverVersion));
  } catch {
    // Without storage it can't tell whether it already tried, so it stays and plays on.
    return false;
  }
  window.location.reload();
  return true;
}

function lerpAngle(a: number, b: number, t: number): number {
  const delta = Math.atan2(Math.sin(b - a), Math.cos(b - a));
  return a + delta * t;
}

/**
 * Owns the WebSocket and all three parts of the netcode:
 * - prediction: your own inputs apply instantly, using the same rules the server runs
 * - reconciliation: each snapshot rewinds you to the server's answer and replays unconfirmed inputs
 * - interpolation: other players are drawn by blending between their recent snapshots
 */
/** A timer only counts down. If it went up, a new jump started there, and blending toward it would show the top of one. */
function smoothedJump(from: number, to: number, t: number): number {
  return to > from ? to : from + (to - from) * t;
}

export class GameConnection {
  myId = -1;
  readonly players = new Map<number, NetPlayer>();
  state: SimState | null = null;
  previous: SimState | null = null;
  derived: Derived | null = null;
  /** How far the last correction moved you. It shrinks each frame to hide small snaps. */
  readonly correction = { x: 0, z: 0 };
  /** Round-trip estimate from confirmed inputs, shown in the HUD. */
  pingMs = 0;

  private socket: WebSocket | null = null;
  private pending: SimInput[] = [];
  private sentAt = new Map<number, number>();
  private seq = 0;
  private accumulator = 0;
  private disposed = false;
  private attempts = 0;
  private retryTimer = 0;
  /** Takes this connection off the page's list of live sockets (liveSockets.ts). */
  private unregister: () => void = () => undefined;
  /**
   * The last answer from the server, kept apart from state.resting: prediction can stand you up a moment
   * before the server hears of it, and that must not look like sitting back down when a snapshot arrives.
   */
  private serverResting = 0;

  constructor(private readonly events: NetEvents) {
    // Logging out closes this for good before the server ends the session, so it can't reconnect on the old login.
    this.unregister = registerLiveSocket(() => this.dispose());
    this.connect();
  }

  private connect(): void {
    this.events.onStatus('connecting');
    // HTTPS pages must use wss://. Plain ws:// keeps working on http://localhost:8080.
    const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const socket = new WebSocket(`${scheme}://${window.location.host}/ws`);
    this.socket = socket;
    socket.onmessage = (event) => this.onMessage(JSON.parse(event.data as string) as ServerMessage);
    socket.onclose = (event) => {
      if (this.disposed) return;
      if (event.code === WS_CLOSE_REPLACED) {
        this.events.onStatus('replaced');
        return;
      }
      if (event.code === WS_CLOSE_EXPIRED || event.code === WS_CLOSE_REVOKED) {
        this.events.onStatus('expired');
        return;
      }
      this.events.onStatus('lost');
      this.attempts += 1;
      const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** this.attempts);
      this.retryTimer = window.setTimeout(() => this.connect(), delay);
    };
  }

  private onMessage(message: ServerMessage): void {
    switch (message.t) {
      case 'welcome':
        if (reloadForNewMap(message.mapVersion)) return;
        this.attempts = 0;
        this.onWelcome(message.you, message.players, message.snapshot, message.binaryDust, message.chests, message.graces);
        this.events.onStatus('open');
        break;
      case 'join':
        this.players.set(message.player.id, { info: message.player, frames: [], health: null });
        this.events.onJoin(message.player);
        break;
      case 'leave':
        this.players.delete(message.id);
        this.events.onLeave(message.id);
        break;
      case 's':
        this.onSnapshot(message.a, message.p);
        this.events.onCreatures(message.c);
        this.events.onBoss(message.b);
        this.events.onBossTimer?.(Number.isFinite(message.r) ? message.r : undefined);
        if (message.e) this.events.onGameEvents(message.e);
        break;
      case 'self':
        this.events.onSelf(message.dust, message.kills);
        break;
      case 'chest':
        this.events.onChest(message.id, message.dust, message.potion === 1);
        break;
      case 'unlock':
        this.events.onUnlock(message.achievement);
        break;
      case 'grace':
        this.events.onGrace(message.id);
        break;
      case 'info':
        this.onInfo(message.player);
        break;
      case 'upgraded':
        this.events.onUpgraded(message.stat);
        break;
      case 'partyState':
      case 'partyDirectory':
      case 'partyBattle':
        this.events.onParty(message);
        break;
      case 'duel':
        this.events.onDuel(message);
        break;
      case 'refused':
        this.events.onRefused(message.reason);
        break;
      case 'no_character':
        this.disposed = true;
        this.events.onStatus('no_character');
        break;
    }
  }

  private onInfo(info: PlayerInfo): void {
    const player = this.players.get(info.id);
    if (!player) return;
    player.info = info;
    // Your own raised stats have to reach prediction at once, or it would disagree with the server.
    if (info.id === this.myId) this.derived = deriveStats(info.stats, weaponFor(info.classId, info.appearance.variant));
    this.events.onInfo(info);
  }

  /** Asks the server for something. It decides, and the answer comes back in a later message. */
  send(message: Exclude<ClientMessage, { t: 'i' }>): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  private onWelcome(
    you: number,
    infos: PlayerInfo[],
    snapshot: PlayerSnapshot[],
    dust: number,
    chests: number[],
    graces: number[],
  ): void {
    this.myId = you;
    this.setServerResting(0);
    this.players.clear();
    this.pending = [];
    this.sentAt.clear();
    this.seq = 0;
    for (const info of infos) this.players.set(info.id, { info, frames: [], health: null });

    const mine = this.players.get(you)!;
    // The same weapon numbers the server uses, or predicted attacks would run the wrong length and cost.
    this.derived = deriveStats(mine.info.stats, weaponFor(mine.info.classId, mine.info.appearance.variant));
    this.state = createState(0, 0, this.derived);
    this.previous = { ...this.state };
    const entry = snapshot.find((item) => item[0] === you);
    if (entry) applySnapshot(entry, this.state);
    this.previous = { ...this.state };

    this.events.onWelcome(you, infos, dust, chests, graces);
    this.onSnapshot(0, snapshot);
  }

  private onSnapshot(ack: number, entries: PlayerSnapshot[]): void {
    const now = performance.now();
    for (const entry of entries) {
      const id = entry[0];
      const player = this.players.get(id);
      if (!player) continue;
      player.health = entry[12];
      if (id === this.myId) {
        this.reconcile(ack, entry);
        continue;
      }
      player.frames.push({
        time: now,
        x: entry[1],
        z: entry[2],
        yaw: entry[3],
        moving: entry[5],
        dodgeTime: entry[6],
        attackTime: entry[7],
        attackCount: entry[8],
        deadTime: entry[17],
        staggerTime: entry[14],
        drinkTime: entry[19],
        jumpTime: entry[20],
        resting: entry[21],
        criticalTime: Number.isFinite(entry[22]) ? entry[22] : 0,
        arena: Number.isFinite(entry[23]) ? entry[23] : 0,
        fogTime: Number.isFinite(entry[24]) ? entry[24] : 0,
        pullTime: Number.isFinite(entry[25]) ? entry[25] : 0,
        heavy: Number.isFinite(entry[28]) ? entry[28] : 0,
        charge: Number.isFinite(entry[29]) ? entry[29] : 0,
      });
      if (player.frames.length > MAX_SNAPSHOTS_KEPT) player.frames.shift();
    }
  }

  private reconcile(ack: number, entry: PlayerSnapshot): void {
    if (!this.state || !this.derived) return;
    const sent = this.sentAt.get(ack);
    if (sent !== undefined) {
      this.pingMs = this.pingMs === 0 ? performance.now() - sent : this.pingMs * 0.9 + (performance.now() - sent) * 0.1;
    }
    for (const seq of this.sentAt.keys()) {
      if (seq <= ack) this.sentAt.delete(seq);
    }
    this.pending = this.pending.filter((input) => input.seq > ack);
    this.setServerResting(entry[21]);

    const predictedX = this.state.x;
    const predictedZ = this.state.z;
    applySnapshot(entry, this.state);
    for (const input of this.pending) stepPlayer(this.state, input, this.derived);

    // Any small disagreement fades out, so it never shows as a visible jump.
    const errorX = predictedX - this.state.x;
    const errorZ = predictedZ - this.state.z;
    if (Math.hypot(errorX, errorZ) < 3) {
      this.correction.x += errorX;
      this.correction.z += errorZ;
    } else {
      this.correction.x = 0;
      this.correction.z = 0;
    }
  }

  private setServerResting(grace: number): void {
    if (grace === this.serverResting) return;
    this.serverResting = grace;
    this.events.onResting(grace);
  }

  /** Runs fixed simulation steps for the time that passed, then sends those inputs. */
  advance(
    frameSeconds: number,
    readInput: () => FrameInput,
  ): void {
    if (!this.state || !this.derived || this.socket?.readyState !== WebSocket.OPEN) return;
    this.accumulator = Math.min(this.accumulator + frameSeconds, TICK_DT * MAX_FRAME_CATCHUP_STEPS);
    while (this.accumulator >= TICK_DT) {
      this.accumulator -= TICK_DT;
      const read = readInput();
      const input: SimInput = {
        seq: ++this.seq,
        mx: read.mx,
        mz: read.mz,
        yaw: read.yaw,
        run: read.run,
        dodge: read.dodge,
        attack: read.attack && !read.holdAttack,
        potion: read.potion,
        jump: read.jump,
        heavy: read.heavy === true && !read.holdHeavy,
        heavyHold: read.heavyHold === true,
      };
      this.previous = { ...this.state };
      stepPlayer(this.state, input, this.derived);
      this.pending.push(input);
      this.sentAt.set(input.seq, performance.now());

      const flags =
        (input.run ? FLAG_RUN : 0) |
        (input.dodge ? FLAG_DODGE : 0) |
        (read.attack ? FLAG_ATTACK : 0) |
        (input.potion ? FLAG_POTION : 0) |
        (input.jump ? FLAG_JUMP : 0) |
        (read.interact ? FLAG_INTERACT : 0) |
        (read.heavy === true ? FLAG_HEAVY : 0) |
        (read.heavyHold === true ? FLAG_HEAVY_HOLD : 0);
      const message: ClientMessage = {
        t: 'i',
        d: [
          input.seq,
          Math.round(input.mx * 1000) / 1000,
          Math.round(input.mz * 1000) / 1000,
          Math.round(input.yaw * 1000) / 1000,
          flags,
        ],
      };
      this.socket.send(JSON.stringify(message));
    }
    const decay = Math.exp(-frameSeconds * 12);
    this.correction.x *= decay;
    this.correction.z *= decay;
  }

  /** Where to draw the local player this frame, smoothed between fixed steps. */
  localPosition(): { x: number; z: number; yaw: number } | null {
    if (!this.state || !this.previous) return null;
    const t = this.accumulator / TICK_DT;
    return {
      x: this.previous.x + (this.state.x - this.previous.x) * t + this.correction.x,
      z: this.previous.z + (this.state.z - this.previous.z) * t + this.correction.z,
      yaw: lerpAngle(this.previous.yaw, this.state.yaw, t),
    };
  }

  /** jumpTime smoothed between fixed steps, so the height doesn't move in visible jumps of its own. */
  localJumpTime(): number {
    if (!this.state || !this.previous) return 0;
    return smoothedJump(this.previous.jumpTime, this.state.jumpTime, this.accumulator / TICK_DT);
  }

  /** Where to draw another player right now. */
  remoteFrame(player: NetPlayer): RemoteFrame | null {
    const { frames } = player;
    if (frames.length === 0) return null;
    const renderTime = performance.now() - INTERPOLATION_DELAY_MS;
    for (let i = frames.length - 1; i > 0; i -= 1) {
      const a = frames[i - 1];
      const b = frames[i];
      if (a.time <= renderTime && renderTime <= b.time) {
        const t = (renderTime - a.time) / Math.max(1, b.time - a.time);
        return {
          ...b,
          x: a.x + (b.x - a.x) * t,
          z: a.z + (b.z - a.z) * t,
          yaw: lerpAngle(a.yaw, b.yaw, t),
          jumpTime: smoothedJump(a.jumpTime, b.jumpTime, t),
          // A critical's travel lands between these two frames, so it stays on until both say it's over.
          criticalTime: Math.max(a.criticalTime, b.criticalTime),
        };
      }
    }
    return frames[renderTime < frames[0].time ? 0 : frames.length - 1];
  }

  dispose(): void {
    this.disposed = true;
    this.unregister();
    window.clearTimeout(this.retryTimer);
    this.socket?.close();
  }
}
