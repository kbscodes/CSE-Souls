import * as THREE from 'three';
import { charged, chargedCount, chargeShare, HeavyId, heavyById, type HeavyAttack } from '../../../../shared/combat';
import { segmentBlocked } from '../../../../shared/collision';
import type { GameEvent } from '../../../../shared/protocol';
import { HEAVY_NONE, heavyProgress, type Derived, type HeavyProgress, type HeavyStage } from '../../../../shared/sim';
import { sound, type GameSoundOptions, type LoopHandle } from '../../sound';
import { ATLAS, type AtlasSprite } from './atlas';
import type { LightAt } from './boss';
import {
  ArcBank, BEAM_BINARY, BEAM_COLUMN, BEAM_LANCE, BeamBank, DISC_CIRCLE, DISC_CRACKS, DISC_HALO, DISC_RUNES, DISC_SHOCK,
  GroundBank,
} from './heavyParts';
import { FACE_CAMERA, FACE_DIGIT_TINT, FACE_GROUND, FACE_VELOCITY, MOVE_ORBIT, type ParticlePool, type ParticleSpec } from './particles';

/*
 * Heavy attacks (SPEC2.md sections 3.7 and 3.7a): the windup glow on the weapon, the charge building round the
 * player, the flare at full charge, the release, the katana's flying crescent wave, the bow's piercing lance and the
 * heavy hit sparks. Bright, layered binary light: the katana and the bow are the most mystical, the hammer is
 * grounded magic (shockwaves, cracks, a ring of runes, a dimmer ember glow), the staffs cast big binary spells.
 *
 * Budget: all of it is three instanced draw calls (heavyParts.ts) plus the shared particle pool, at most about 200
 * particles per heavy, at most MAX_DRAWN heavies drawn at once (the oldest ends first), the fixed lights through
 * lightAt, and nothing allocated per frame.
 */

export interface HeavyView {
  /** HeavyId of the weapon this avatar holds (derived.heavy?.id), or -1 for none. */
  heavyId: number;
  /** The avatar's state: your predicted one, or another player's interpolated frame. */
  attackTime: number;
  heavy: number;
  charge: number;
  /** That avatar's own Derived (Speed changes its timings): feed it to heavyProgress(). */
  derived: Derived;
  x: number;
  z: number;
  yaw: number;
  /** The weapon's far and near ends this frame (CharacterModel.weaponTip), or null while the model loads. */
  tip: THREE.Vector3 | null;
  base: THREE.Vector3 | null;
  /** Your own avatar: its release plays from here (prediction); everyone else's from the 'heavy' event. */
  mine: boolean;
}

type HeavyEvent = Extract<GameEvent, { k: 'heavy' }>;
type ShotEvent = Extract<GameEvent, { k: 'shot' }>;
type HitEvent = Extract<GameEvent, { k: 'hit' }>;

function rgb(hex: string): readonly [number, number, number] {
  const color = new THREE.Color(hex);
  return [color.r, color.g, color.b];
}

/** Particle colors per HeavyId: hot (white-ish), mid (the heavy's own), deep (where it fades to). */
const HOT = [rgb('#ffe2a8'), rgb('#f2fdff'), rgb('#f0fffb'), rgb('#fff6dc'), rgb('#f6f0ff'), rgb('#fff3d0')] as const;
const MID = [rgb('#ff8a3a'), rgb('#9fe8ff'), rgb('#6fe8ff'), rgb('#ffcf6a'), rgb('#a98bff'), rgb('#6ab8ff')] as const;
const DEEP = [rgb('#6e2408'), rgb('#6a4dff'), rgb('#2a6bd8'), rgb('#3f6cff'), rgb('#d89a3a'), rgb('#9a5cff')] as const;
const LIGHTS = [
  new THREE.Color('#ff9a4a'), new THREE.Color('#a8ecff'), new THREE.Color('#8ff0ff'),
  new THREE.Color('#ffd27a'), new THREE.Color('#b9a0ff'), new THREE.Color('#7ec0ff'),
] as const;
const DUST = rgb('#6d5a44');
const DUST_DARK = rgb('#3a2f24');
const STONE = rgb('#2a2622');

const SPRITE = {
  glow: ATLAS.glow,
  streak: ATLAS['spark-streak'],
  embers: [ATLAS['ember-1'], ATLAS['ember-2'], ATLAS['ember-3']],
  dust: [ATLAS['dust-1'], ATLAS['dust-2']],
  grit: ATLAS['dust-3'],
  line: ATLAS['slash-line'],
};

/** Heavies drawn at once. A new one past this ends the oldest one's charge effects. */
const MAX_DRAWN = 8;
const MAX_RECORDS = 64;
const MAX_SHOTS = 8;
const FAR_DISTANCE = 42;
/** The katana wave's half arc in radians: its width tip to tip is 2 r sin(this). */
const WAVE_HALF_ARC = 0.95;
const WAVE_HEIGHT = 1.0;
const LANCE_HEIGHT = 1.3;
const TAU = Math.PI * 2;
/** The beam's local clip walks the facing in steps like the server does. */
const BEAM_STEP = 0.25;

function rand(low: number, high: number): number {
  return low + Math.random() * (high - low);
}

function pick<T>(list: readonly T[]): T {
  return list[(Math.random() * list.length) | 0];
}

function paint(s: ParticleSpec, from: readonly number[], to: readonly number[]): void {
  s.r = from[0]; s.g = from[1]; s.b = from[2];
  s.r2 = to[0]; s.g2 = to[1]; s.b2 = to[2];
}

/** One avatar's heavy: what stage it was in last frame and what it holds. Preallocated and reused. */
interface Rec {
  id: number;
  used: boolean;
  mine: boolean;
  running: boolean;
  /** Ended early to make room for newer heavies; stays quiet until this avatar starts a new one. */
  muted: boolean;
  heavyId: number;
  stage: HeavyStage | '';
  startedAt: number;
  seen: number;
  prevAttack: number;
  flared: boolean;
  share: number;
  x: number;
  z: number;
  yaw: number;
  tip: THREE.Vector3;
  base: THREE.Vector3;
  hasTip: boolean;
  loop: LoopHandle | null;
  /** Held disc slots in the ground bank, or -1. */
  disc0: number;
  disc1: number;
  disc2: number;
  emitA: number;
  emitB: number;
  emitC: number;
  emitD: number;
  /** Your Binary Lance's beam, so the server's length can correct it. */
  beamSlot: number;
  beamBirth: number;
}

interface Shot {
  active: boolean;
  id: number;
  /** HeavyId: CrescentBit draws a wave, PiercingBit a lance. */
  h: number;
  wave: boolean;
  x: number;
  z: number;
  yaw: number;
  dirX: number;
  dirZ: number;
  speed: number;
  left: number;
  travelled: number;
  width: number;
  full: boolean;
  age: number;
  ending: boolean;
  endAge: number;
  slotA: number;
  slotB: number;
  slotC: number;
  emit: number;
  glowEmit: number;
  lightEmit: number;
  phase: number;
}

export class HeavyFx {
  /** Ground height for rings and cracks. GameFx keeps it in step with its own. */
  groundY = 0;

  private readonly arcs: ArcBank;
  private readonly discs: GroundBank;
  private readonly beams: BeamBank;
  private readonly records: Rec[] = [];
  private readonly byId = new Map<number, Rec>();
  private readonly shots: Shot[] = [];
  private readonly progress: HeavyProgress = { stage: 'windup', t: 0 };
  private readonly eye = new THREE.Vector3();
  private readonly point = new THREE.Vector3();
  private readonly at: GameSoundOptions = { x: 0, z: 0 };
  private readonly mineAt: GameSoundOptions = {};
  /** Fewer particles on phones, whose pool is smaller and overwrites sooner. */
  private readonly spend: number;
  private clock = 0;
  /** Your last predicted release, so the server's 'heavy' for it doesn't play it twice. */
  private mineFiredAt = -10;
  private mineFiredHeavy = -1;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly camera: THREE.Camera,
    private readonly pool: ParticlePool,
    private readonly lightAt: LightAt,
    digits: THREE.Texture,
  ) {
    this.spend = pool.capacity < 2000 ? 0.45 : 1;
    this.arcs = new ArcBank(64, digits);
    this.discs = new GroundBank(72, digits);
    this.beams = new BeamBank(24, digits);
    scene.add(this.arcs.mesh, this.discs.mesh, this.beams.mesh);
    for (let i = 0; i < MAX_RECORDS; i += 1) {
      this.records.push({
        id: -1, used: false, mine: false, running: false, muted: false, heavyId: -1, stage: '', startedAt: 0, seen: 0, prevAttack: 0,
        flared: false, share: 0, x: 0, z: 0, yaw: 0, tip: new THREE.Vector3(), base: new THREE.Vector3(), hasTip: false, loop: null,
        disc0: -1, disc1: -1, disc2: -1, emitA: 0, emitB: 0, emitC: 0, emitD: 0, beamSlot: -1, beamBirth: -1,
      });
    }
    for (let i = 0; i < MAX_SHOTS; i += 1) {
      this.shots.push({
        active: false, id: -1, h: 0, wave: true, x: 0, z: 0, yaw: 0, dirX: 0, dirZ: 1, speed: 0, left: 0, travelled: 0, width: 1,
        full: false, age: 0, ending: false, endAge: 0, slotA: -1, slotB: -1, slotC: -1, emit: 0, glowEmit: 0, lightEmit: 0, phase: 0,
      });
    }
  }

  /* ---------- The API GameClient calls ---------- */

  /** Every frame, every avatar (also when it isn't doing a heavy, so its glows end). Plays windup, charge and, for
   *  mine, the release when attackTime crosses derived.heavyHitAt. Windup/charge/charged sounds come from here. */
  drive(id: number, view: HeavyView, seconds: number): void {
    const d = view.derived;
    const p = view.heavyId >= 0 && view.heavy !== HEAVY_NONE
      ? heavyProgress(view.attackTime, view.heavy, view.charge, d, this.progress)
      : null;
    let rec = this.byId.get(id);
    if (!rec) {
      if (!p) return;
      rec = this.takeRecord(id) ?? undefined;
      if (!rec) return;
      rec.prevAttack = view.attackTime;
    }
    rec.seen = this.clock;
    rec.mine = view.mine;
    rec.x = view.x;
    rec.z = view.z;
    rec.yaw = view.yaw;
    if (view.tip && view.base) {
      rec.tip.copy(view.tip);
      rec.base.copy(view.base);
      rec.hasTip = true;
    } else {
      rec.hasTip = false;
    }

    // Your own release, predicted: the frame attackTime crosses the hit moment (not a cancel to 0 from far above it).
    if (
      view.mine && rec.running && rec.heavyId === view.heavyId && rec.prevAttack > d.heavyHitAt &&
      view.attackTime <= d.heavyHitAt && (view.attackTime > 0 || rec.prevAttack - d.heavyHitAt < 0.12)
    ) {
      const heavy = heavyById(rec.heavyId);
      if (heavy) {
        this.mineFiredAt = this.clock;
        this.mineFiredHeavy = heavy.id;
        this.fire(rec, heavy, view.x, view.z, view.yaw, chargeShare(heavy, view.charge), -1, true);
      }
    }

    if (!p) {
      this.freeRecord(rec);
      return;
    }
    const fresh = (!rec.running && !rec.muted) || view.attackTime > rec.prevAttack + 0.02 || rec.heavyId !== view.heavyId;
    rec.prevAttack = view.attackTime;
    if (fresh) {
      if (rec.running) this.stopRunning(rec, 0.1);
      this.begin(rec, view.heavyId, p.stage);
    }
    if (!rec.running) return;

    const dt = Math.min(0.1, Math.max(0, seconds));
    const stage = p.stage;
    if (stage !== rec.stage) {
      if (rec.stage === 'hold') this.leaveHold(rec);
      if (stage === 'hold') this.enterHold(rec);
      if (stage === 'release' || stage === 'recover') this.releaseDiscs(rec, stage === 'release' ? 0.12 : 0.2);
      rec.stage = stage;
    }
    if (stage === 'windup') this.windupFrame(rec, p.t, dt);
    else if (stage === 'hold') this.holdFrame(rec, p.t, dt);
    else if (stage === 'release') this.swingFrame(rec, dt);
  }

  /** The server's 'heavy' event. mine: skip what drive() already played (it may still correct a beam's length). */
  release(event: HeavyEvent, mine: boolean): void {
    const heavy = heavyById(event.h);
    if (!heavy) return;
    const rec = this.byId.get(event.by) ?? null;
    if (mine) {
      if (heavy.kind === 'beam' && event.l !== undefined && rec && rec.beamSlot >= 0) {
        this.beams.setLength(rec.beamSlot, rec.beamBirth, Math.max(0.5, event.l - 0.7));
      }
      // Already drawn from prediction, unless the prediction never reached its hit moment.
      if (this.mineFiredHeavy === heavy.id && this.clock - this.mineFiredAt < 2) return;
    }
    this.fire(rec, heavy, event.x, event.z, event.yaw, event.c, event.l ?? -1, mine);
  }

  /** A 'shot' whose form is 'wave' or 'pierce': draws its flight on the server's path. */
  shot(event: ShotEvent): void {
    if (event.form !== 'wave' && event.form !== 'pierce') return;
    const wave = event.form === 'wave';
    const h = event.hv !== undefined && heavyById(event.hv) ? event.hv : wave ? HeavyId.CrescentBit : HeavyId.PiercingBit;
    let slot: Shot | null = null;
    let oldest: Shot | null = null;
    for (let i = 0; i < MAX_SHOTS; i += 1) {
      const s = this.shots[i];
      if (!s.active) {
        slot = s;
        break;
      }
      if (!oldest || s.age > oldest.age) oldest = s;
    }
    if (!slot) {
      if (!oldest) return;
      this.closeShot(oldest);
      slot = oldest;
    }
    const s = slot;
    s.active = true;
    s.id = event.id;
    s.h = h;
    s.wave = wave;
    s.x = event.x;
    s.z = event.z;
    s.yaw = event.yaw;
    s.dirX = Math.sin(event.yaw);
    s.dirZ = Math.cos(event.yaw);
    s.speed = event.speed;
    s.left = event.range;
    s.travelled = 0;
    s.width = event.width !== undefined && event.width > 0 ? event.width : wave ? 4.5 : 1;
    s.full = event.f === 1;
    s.age = 0;
    s.ending = false;
    s.endAge = 0;
    s.emit = 0;
    s.glowEmit = 0;
    s.lightEmit = 0;
    s.phase = rand(0, TAU);
    s.slotA = s.slotB = s.slotC = -1;
    const seed = rand(0, 100);
    if (wave) {
      const bright = s.full ? 1.55 : 1.25;
      s.slotA = this.arcs.add(true, 1, 1, 0.04, 0, s.x, WAVE_HEIGHT, s.z, s.yaw);
      this.arcs.shape(s.slotA, 1, WAVE_HALF_ARC, 1.5, 0.55);
      this.arcs.motion(s.slotA, rand(-0.08, 0.08), 0, 0.1, 0);
      this.arcs.look(s.slotA, h, bright, seed, 1);
      s.slotB = this.arcs.add(true, 1, 1, 0.06, 0, s.x, WAVE_HEIGHT, s.z, s.yaw);
      this.arcs.shape(s.slotB, 1, WAVE_HALF_ARC * 1.05, 2.3, 0.72);
      this.arcs.motion(s.slotB, 0.13, 0, -0.08, 0);
      this.arcs.look(s.slotB, h, bright * 0.42, seed + 13, 0.45);
      if (s.full) {
        s.slotC = this.arcs.add(true, 1, 1, 0.1, 0, s.x, WAVE_HEIGHT, s.z, s.yaw);
        this.arcs.shape(s.slotC, 1, WAVE_HALF_ARC, 1.2, 0.6);
        this.arcs.motion(s.slotC, -0.1, 0, 0.05, 0);
        this.arcs.look(s.slotC, h, 0, seed + 29, 0.7);
      }
    } else {
      const width = s.width * (s.full ? 0.62 : 0.55);
      s.slotA = this.beams.add(true, BEAM_LANCE, h, s.full ? 1.5 : 1.2, 1, 1, 1, 0.02, 0, s.x, LANCE_HEIGHT, s.z, s.dirX, 0, s.dirZ, 0.1, width, 0, 0);
    }
    this.placeShot(s);
  }

  /** True if id was one of this module's shots (then the caller skips its own shotEnd handling). */
  shotEnd(id: number, x: number, z: number, hit: boolean): boolean {
    for (let i = 0; i < MAX_SHOTS; i += 1) {
      const s = this.shots[i];
      if (!s.active || s.id !== id) continue;
      if (!s.ending && Number.isFinite(x) && Number.isFinite(z)) {
        s.x = x;
        s.z = z;
        this.placeShot(s);
      }
      this.endShot(s, hit);
      return true;
    }
    return false;
  }

  /** A 'hit' with hv: heavy hit sparks, glyph shards and the heavyImpact sound. y is the hit height. */
  hit(event: HitEvent, y: number, mine: boolean): void {
    const h = event.hv;
    if (h === undefined || !heavyById(h)) return;
    const full = event.fc === 1;
    const x = event.x;
    const z = event.z;
    const rec = this.byId.get(event.by);
    const dirYaw = rec ? Math.atan2(x - rec.x, z - rec.z) : rand(0, TAU);
    const dirX = Math.sin(dirYaw);
    const dirZ = Math.cos(dirYaw);
    const power = (full ? 1.4 : 1) * (mine ? 1.15 : 1) * (event.kill ? 1.25 : 1);
    const scale = this.scaleAt(x, y, z);
    this.at.x = x;
    this.at.z = z;
    sound.heavyImpact(h, this.at, full);

    // A white flash a couple of frames long, and a wider tinted bloom under it.
    this.glow(x, y, z, 0.55 * power, 0.95 * power, 0.07, 1, HOT[h], MID[h]);
    this.glow(x, y, z, 1.1 * power, 1.8 * power, 0.2, 0.32, MID[h], DEEP[h]);
    if (mine || full) this.lightAt(x, y, z, LIGHTS[h], 5 + 3 * power, 10);

    const s = this.pool.reset();
    s.face = FACE_VELOCITY;
    s.sprite = SPRITE.streak;
    s.additive = 1;
    s.ignoreFog = true;
    s.minPixels = 1;
    s.fadeOut = 0.4;
    s.gravity = 6;
    s.drag = 2.4;
    const sparks = this.count(16 * power, scale);
    for (let i = 0; i < sparks; i += 1) {
      const angle = dirYaw + rand(-1.1, 1.1);
      const speed = rand(4, 10) * power;
      s.x = x; s.y = y; s.z = z;
      s.vx = Math.sin(angle) * speed;
      s.vz = Math.cos(angle) * speed;
      s.vy = rand(-1, 4);
      s.size = rand(0.035, 0.06);
      s.endSize = s.size * 0.5;
      s.aspect = rand(6, 11);
      s.life = rand(0.22, 0.5);
      paint(s, HOT[h], MID[h]);
      this.pool.emit();
    }
    // Shards of 0s and 1s bursting off the blow.
    const shards = this.count(18 * power, scale);
    for (let i = 0; i < shards; i += 1) {
      const angle = rand(0, TAU);
      const up = rand(-0.3, 0.95);
      const flat = Math.sqrt(1 - up * up);
      const speed = rand(1.8, 5) * power;
      this.digit(x, y, z, Math.cos(angle) * flat * speed + dirX * 1.5, up * speed, Math.sin(angle) * flat * speed + dirZ * 1.5,
        rand(0.45, 0.9), rand(0.08, 0.12) * (full ? 1.2 : 1), h, 3, 2.2, i % 3 === 0);
    }
    if (h === HeavyId.CrescentBit || h === HeavyId.PiercingBit) {
      // A cut of light through the target, layered on the ordinary hit.
      const slash = this.arcs.add(false, 0.2, 0.06, 0, 0, x - dirX * 1.1, y, z - dirZ * 1.1, dirYaw + rand(-0.4, 0.4));
      this.arcs.shape(slash, 1.1, 0.85, 0.32, 0.4);
      this.arcs.motion(slash, rand(-1.1, 1.1), Math.random() < 0.5 ? 0.05 : -0.05, 0, 0);
      this.arcs.look(slash, h, 1.3 * power, rand(0, 100), 0.6);
    } else if (h === HeavyId.Bitquake) {
      this.discs.add(false, DISC_SHOCK, h, 0.8, 0.32, 0.1, 0, 0, x, this.groundY + 0.07, z, 0, 0, 0.2, 1.6 * power, 0, 0);
    } else {
      this.discs.add(false, DISC_SHOCK, h, 0.9, 0.28, 0.08, 0, 0, x, y, z, dirYaw, Math.PI / 2, 0.15, 1.1 * power, 0, 3);
    }
  }

  /** The avatar left: stop its glows and its charge loop. */
  end(id: number): void {
    const rec = this.byId.get(id);
    if (rec) this.freeRecord(rec);
  }

  update(seconds: number): void {
    this.clock += seconds;
    this.eye.setFromMatrixPosition(this.camera.matrixWorld);
    for (let i = 0; i < MAX_SHOTS; i += 1) {
      if (this.shots[i].active) this.stepShot(this.shots[i], seconds);
    }
    // An avatar nobody drives any more (removed without end()) lets go after a moment.
    for (let i = 0; i < MAX_RECORDS; i += 1) {
      const rec = this.records[i];
      if (rec.used && this.clock - rec.seen > 0.6) this.freeRecord(rec);
    }
    this.arcs.update(this.clock);
    this.discs.update(this.clock);
    this.beams.update(this.clock);
  }

  dispose(): void {
    for (const rec of this.records) {
      rec.loop?.stop(0.05);
      rec.loop = null;
    }
    this.scene.remove(this.arcs.mesh, this.discs.mesh, this.beams.mesh);
    this.arcs.dispose();
    this.discs.dispose();
    this.beams.dispose();
    this.byId.clear();
  }

  /* ---------- Records ---------- */

  private takeRecord(id: number): Rec | null {
    for (let i = 0; i < MAX_RECORDS; i += 1) {
      const rec = this.records[i];
      if (rec.used) continue;
      rec.used = true;
      rec.id = id;
      rec.running = false;
      rec.muted = false;
      rec.heavyId = -1;
      rec.stage = '';
      rec.seen = this.clock;
      rec.beamSlot = -1;
      rec.beamBirth = -1;
      this.byId.set(id, rec);
      return rec;
    }
    return null;
  }

  private freeRecord(rec: Rec): void {
    if (rec.running) this.stopRunning(rec, 0.2);
    rec.used = false;
    rec.muted = false;
    this.byId.delete(rec.id);
    rec.id = -1;
  }

  private begin(rec: Rec, h: number, stage: HeavyStage): void {
    // Room for it: the oldest heavy someone else is drawing ends first. Yours always draws.
    let running = 0;
    let oldest: Rec | null = null;
    for (let i = 0; i < MAX_RECORDS; i += 1) {
      const other = this.records[i];
      if (!other.used || !other.running || other === rec) continue;
      running += 1;
      if (!other.mine && (!oldest || other.startedAt < oldest.startedAt)) oldest = other;
    }
    if (running >= MAX_DRAWN) {
      if (!oldest) {
        rec.muted = true;
        rec.running = false;
        rec.heavyId = h;
        return;
      }
      this.stopRunning(oldest, 0.15);
      oldest.muted = true;
    }
    rec.running = true;
    rec.muted = false;
    rec.heavyId = h;
    rec.stage = '';
    rec.startedAt = this.clock;
    rec.flared = false;
    rec.share = 0;
    rec.emitA = rec.emitB = rec.emitC = rec.emitD = 0;
    this.allocDiscs(rec, h);
    if (stage === 'windup') sound.heavyWindup(h, this.soundAt(rec));
  }

  private stopRunning(rec: Rec, fade: number): void {
    rec.loop?.stop(0.08);
    rec.loop = null;
    this.releaseDiscs(rec, fade);
    rec.running = false;
    rec.stage = '';
  }

  private soundAt(rec: Rec): GameSoundOptions {
    if (rec.mine) return this.mineAt;
    this.at.x = rec.x;
    this.at.z = rec.z;
    return this.at;
  }

  /** The held discs each heavy keeps round the player while it builds, placed and sized every frame. */
  private allocDiscs(rec: Rec, h: number): void {
    this.releaseDiscs(rec, 0.1);
    const g = this.groundY + 0.06;
    const spin = (look: number, pal: number, speed: number, upright: boolean) =>
      this.discs.add(true, look, pal, 0, 1, 1, 0.05, 0, rec.x, g, rec.z, rec.yaw, upright ? Math.PI / 2 : 0, 0.01, 0.01, 0, speed);
    switch (h) {
      case HeavyId.Bitquake:
        rec.disc0 = spin(DISC_RUNES, h, 0.55, false);
        rec.disc1 = spin(DISC_CRACKS, h, 0, false);
        this.discs.runes(rec.disc0, 0, 12);
        break;
      case HeavyId.CrescentBit:
        rec.disc0 = spin(DISC_HALO, h, 0, false);
        rec.disc1 = spin(DISC_RUNES, h, -0.8, false);
        this.discs.runes(rec.disc1, 0, 24);
        break;
      case HeavyId.PiercingBit:
        rec.disc0 = spin(DISC_RUNES, h, 4.5, true);
        rec.disc1 = spin(DISC_HALO, h, 0, false);
        this.discs.runes(rec.disc0, 0, 10);
        break;
      case HeavyId.BinaryLance:
        rec.disc0 = spin(DISC_CIRCLE, h, 1.3, true);
        rec.disc1 = spin(DISC_CIRCLE, h, -0.95, true);
        rec.disc2 = spin(DISC_CIRCLE, h, 0.7, true);
        break;
      case HeavyId.BitSwarm:
        rec.disc0 = spin(DISC_HALO, h, 0, false);
        break;
      case HeavyId.CipherWhirl:
        rec.disc0 = spin(DISC_RUNES, h, 1.2, false);
        rec.disc1 = spin(DISC_HALO, h, 0, false);
        this.discs.runes(rec.disc0, 0, 28);
        break;
      default:
        break;
    }
  }

  private releaseDiscs(rec: Rec, fade: number): void {
    this.discs.release(rec.disc0, fade);
    this.discs.release(rec.disc1, fade);
    this.discs.release(rec.disc2, fade);
    rec.disc0 = rec.disc1 = rec.disc2 = -1;
  }

  private enterHold(rec: Rec): void {
    rec.loop?.stop(0.05);
    rec.loop = sound.startHeavyCharge(rec.mine ? {} : { x: rec.x, z: rec.z });
  }

  private leaveHold(rec: Rec): void {
    rec.loop?.stop(0.08);
    rec.loop = null;
  }

  /* ---------- Weapon points ---------- */

  /** Writes the weapon tip (or a guess in front of the chest while the model loads) into out. */
  private tipOf(rec: Rec, out: THREE.Vector3): THREE.Vector3 {
    if (rec.hasTip) return out.copy(rec.tip);
    return out.set(rec.x + Math.sin(rec.yaw) * 0.9, this.groundY + 1.3, rec.z + Math.cos(rec.yaw) * 0.9);
  }

  /** A point share u of the way from the weapon's near end to its tip. */
  private alongWeapon(rec: Rec, u: number, out: THREE.Vector3): THREE.Vector3 {
    if (!rec.hasTip) {
      const reach = 0.2 + 0.7 * u;
      return out.set(rec.x + Math.sin(rec.yaw) * reach, this.groundY + 1.1 + 0.2 * u, rec.z + Math.cos(rec.yaw) * reach);
    }
    return out.copy(rec.base).lerp(rec.tip, u);
  }

  /* ---------- Windup, hold, swing ---------- */

  private windupFrame(rec: Rec, t: number, dt: number): void {
    const h = rec.heavyId;
    const fx = Math.sin(rec.yaw);
    const fz = Math.cos(rec.yaw);
    const scale = this.scaleAt(rec.x, 1, rec.z);
    const p = this.point;
    switch (h) {
      case HeavyId.Bitquake: {
        // The head glows ember-gold and small rune sparks lift off it.
        if (this.tick(rec, 'A', 30, dt)) {
          this.tipOf(rec, p);
          this.glow(p.x, p.y, p.z, 0.26 + 0.14 * t, 0.32 + 0.14 * t, 0.08, 0.55, HOT[h], MID[h]);
        }
        if (this.tick(rec, 'B', 16 * scale, dt)) {
          this.tipOf(rec, p);
          this.digit(p.x + rand(-0.12, 0.12), p.y + rand(-0.1, 0.1), p.z + rand(-0.12, 0.12), rand(-0.3, 0.3), rand(0.7, 1.4), rand(-0.3, 0.3),
            rand(0.5, 0.8), 0.075, h, -0.4, 1.2, false);
        }
        if (this.tick(rec, 'C', 10 * scale, dt)) {
          this.tipOf(rec, p);
          this.ember(p.x, p.y, p.z, rand(-0.4, 0.4), rand(0.4, 1.2), rand(-0.4, 0.4), h);
        }
        break;
      }
      case HeavyId.CrescentBit: {
        // The edge lights pale cyan-white with a white-hot core, and glyphs drip off the blade.
        if (this.tick(rec, 'A', 36, dt)) {
          this.alongWeapon(rec, Math.sqrt(Math.random()), p);
          this.glow(p.x, p.y, p.z, 0.13, 0.16, 0.08, 0.8, HOT[h], MID[h]);
          this.tipOf(rec, p);
          this.glow(p.x, p.y, p.z, 0.16 + 0.08 * t, 0.2, 0.06, 1, HOT[h], HOT[h]);
        }
        if (this.tick(rec, 'B', 14 * scale, dt)) {
          this.alongWeapon(rec, rand(0.2, 1), p);
          this.digit(p.x, p.y, p.z, rand(-0.15, 0.15), rand(-0.3, 0), rand(-0.15, 0.15), rand(0.5, 0.85), 0.065, h, 1.3, 1.6, false);
        }
        break;
      }
      case HeavyId.PiercingBit: {
        // A string of glyph light along the bow; the arrow tip glows; the tip's glyph ring opens.
        this.arrowTip(rec, p);
        this.discs.place(rec.disc0, p.x, p.y, p.z, rec.yaw);
        this.discs.setRadius(rec.disc0, 0.12 + 0.18 * t);
        this.discs.setIntensity(rec.disc0, 0.5 * t);
        if (this.tick(rec, 'A', 30, dt)) this.glow(p.x, p.y, p.z, 0.12 + 0.06 * t, 0.16, 0.07, 0.9, HOT[h], MID[h]);
        if (this.tick(rec, 'B', 18 * scale, dt)) {
          this.alongWeapon(rec, Math.random(), p);
          this.digit(p.x, p.y, p.z, rand(-0.08, 0.08), rand(0, 0.15), rand(-0.08, 0.08), rand(0.3, 0.45), 0.05, h, 0, 3, false);
        }
        break;
      }
      case HeavyId.BinaryLance: {
        // Glyph circles open in front of the staff head.
        this.tipOf(rec, p);
        const ahead = 0.3;
        this.discs.place(rec.disc0, p.x + fx * ahead, p.y, p.z + fz * ahead, rec.yaw);
        this.discs.setRadius(rec.disc0, 0.12 + 0.45 * t);
        this.discs.setIntensity(rec.disc0, 0.5 + 0.5 * t);
        if (this.tick(rec, 'A', 30, dt)) this.glow(p.x, p.y, p.z, 0.2 + 0.1 * t, 0.26, 0.08, 0.75, HOT[h], MID[h]);
        if (this.tick(rec, 'B', 12 * scale, dt)) {
          this.digit(p.x + rand(-0.15, 0.15), p.y + rand(-0.1, 0.15), p.z + rand(-0.15, 0.15), rand(-0.2, 0.2), rand(0.3, 0.8), rand(-0.2, 0.2),
            rand(0.4, 0.7), 0.07, h, -0.3, 2, Math.random() < 0.5);
        }
        break;
      }
      case HeavyId.BitSwarm: {
        // The tome's pages glow and glyphs lift off them.
        this.tomeOf(rec, p);
        if (this.tick(rec, 'A', 24, dt)) this.glow(p.x, p.y, p.z, 0.22 + 0.08 * t, 0.3, 0.09, 0.55, HOT[h], MID[h]);
        if (this.tick(rec, 'B', 14 * scale, dt)) {
          this.digit(p.x + rand(-0.12, 0.12), p.y + rand(0, 0.1), p.z + rand(-0.12, 0.12), rand(-0.15, 0.15), rand(0.5, 1.0), rand(-0.15, 0.15),
            rand(0.5, 0.8), 0.07, h, -0.3, 1.5, Math.random() < 0.3);
        }
        if (this.tick(rec, 'C', 20, dt)) {
          this.tipOf(rec, p);
          this.glow(p.x, p.y, p.z, 0.12, 0.15, 0.07, 0.8, HOT[h], MID[h]);
        }
        break;
      }
      case HeavyId.CipherWhirl: {
        // Cipher glyphs run along the staff.
        if (this.tick(rec, 'A', 26 * scale, dt)) {
          const u = Math.random();
          this.alongWeapon(rec, u, p);
          let vx = 0;
          let vy = 0;
          let vz = 0;
          if (rec.hasTip) {
            vx = (rec.tip.x - rec.base.x) * 1.8;
            vy = (rec.tip.y - rec.base.y) * 1.8;
            vz = (rec.tip.z - rec.base.z) * 1.8;
          }
          this.digit(p.x, p.y, p.z, vx, vy, vz, rand(0.25, 0.4), 0.06, h, 0, 3, false);
        }
        if (this.tick(rec, 'B', 24, dt)) {
          this.tipOf(rec, p);
          this.glow(p.x, p.y, p.z, 0.16, 0.2, 0.07, 0.7, HOT[h], MID[h]);
        }
        break;
      }
      default:
        break;
    }
  }

  private holdFrame(rec: Rec, t: number, dt: number): void {
    const h = rec.heavyId;
    rec.share = t;
    const fx = Math.sin(rec.yaw);
    const fz = Math.cos(rec.yaw);
    const g = this.groundY + 0.06;
    const scale = this.scaleAt(rec.x, 1, rec.z);
    const p = this.point;
    if (rec.loop && !rec.mine) rec.loop.setPosition(rec.x, rec.z);
    rec.loop?.setVolume(0.7 + 0.3 * t);

    switch (h) {
      case HeavyId.Bitquake: {
        // A ring of rune glyphs rises round the feet and slowly orbits; cracks glow underneath; embers.
        this.discs.place(rec.disc0, rec.x, g, rec.z, 0);
        this.discs.setRadius(rec.disc0, 1.4 + 0.5 * t);
        this.discs.runes(rec.disc0, t, 12);
        this.discs.setIntensity(rec.disc0, 0.55 + 0.45 * t);
        this.discs.place(rec.disc1, rec.x, g - 0.01, rec.z, 0);
        this.discs.setRadius(rec.disc1, 1.1 + 0.9 * t);
        this.discs.setIntensity(rec.disc1, 0.25 + 0.75 * t);
        if (this.tick(rec, 'A', 22 * scale, dt)) this.orbitDigit(rec.x, g + 0.1, rec.z, 1.3 + 0.4 * t, rand(0.3, 0.7), rand(0.8, 1.3), 0.09, h);
        if (this.tick(rec, 'B', 14 * scale, dt)) {
          const a = rand(0, TAU);
          const r = rand(0.3, 1.5);
          this.ember(rec.x + Math.cos(a) * r, g + 0.05, rec.z + Math.sin(a) * r, rand(-0.2, 0.2), rand(0.6, 1.6), rand(-0.2, 0.2), h);
        }
        if (this.tick(rec, 'C', 30, dt)) {
          this.tipOf(rec, p);
          this.glow(p.x, p.y, p.z, 0.32 + 0.16 * t, 0.4, 0.08, 0.6, HOT[h], MID[h]);
        }
        break;
      }
      case HeavyId.CrescentBit: {
        // A cold halo at the feet, thin layered crescents flickering round the blade, a slow spiral of glyphs.
        this.discs.place(rec.disc0, rec.x, g, rec.z, 0);
        this.discs.setRadius(rec.disc0, 1.3 + 0.9 * t);
        this.discs.setIntensity(rec.disc0, 0.5 + 0.5 * t);
        this.discs.place(rec.disc1, rec.x, g + 0.01, rec.z, 0);
        this.discs.setRadius(rec.disc1, 1.05 + 0.55 * t);
        this.discs.runes(rec.disc1, t, 24);
        this.discs.setIntensity(rec.disc1, 0.4 + 0.45 * t);
        if (this.tick(rec, 'A', 6 + 5 * t, dt)) {
          const slot = this.arcs.add(false, 0.22, 0.09, 0.02, 0, rec.x, this.groundY + rand(0.8, 1.4), rec.z, rec.yaw + rand(-1.4, 1.4));
          this.arcs.shape(slot, rand(0.65, 1.0), rand(0.7, 1.1), rand(0.1, 0.18), 0.3);
          this.arcs.motion(slot, rand(-0.7, 0.7), Math.random() < 0.5 ? 0.08 : -0.08, rand(-0.2, 0.2), 0);
          this.arcs.look(slot, h, 0.6 + 0.6 * t, rand(0, 100), 0.35);
        }
        if (this.tick(rec, 'B', 22 * scale, dt)) this.orbitDigit(rec.x, g + 0.15, rec.z, 0.9, rand(0.6, 0.95), rand(2, 2.6), 0.075, h);
        if (this.tick(rec, 'C', 36, dt)) {
          this.alongWeapon(rec, Math.sqrt(Math.random()), p);
          this.glow(p.x, p.y, p.z, 0.14 + 0.06 * t, 0.17, 0.08, 0.85, HOT[h], MID[h]);
        }
        if (this.tick(rec, 'D', 10 * scale, dt)) {
          this.alongWeapon(rec, rand(0.3, 1), p);
          this.digit(p.x, p.y, p.z, rand(-0.15, 0.15), rand(-0.3, 0), rand(-0.15, 0.15), rand(0.5, 0.85), 0.065, h, 1.3, 1.6, false);
        }
        break;
      }
      case HeavyId.PiercingBit: {
        // Light gathers into the arrow; the ring of glyphs round its tip spins and grows.
        this.arrowTip(rec, p);
        this.discs.place(rec.disc0, p.x, p.y, p.z, rec.yaw);
        this.discs.setRadius(rec.disc0, 0.3 + 0.55 * t);
        this.discs.runes(rec.disc0, t, 10);
        this.discs.setIntensity(rec.disc0, 0.7 + 0.5 * t);
        this.discs.place(rec.disc1, rec.x, g, rec.z, 0);
        this.discs.setRadius(rec.disc1, 1.0 + 0.4 * t);
        this.discs.setIntensity(rec.disc1, 0.3 + 0.3 * t);
        if (this.tick(rec, 'A', 26 * scale, dt)) this.converge(p.x, p.y, p.z, 0.55 + 0.4 * t, h, false);
        if (this.tick(rec, 'B', 10 * scale, dt)) this.converge(p.x, p.y, p.z, 0.7 + 0.4 * t, h, true);
        if (this.tick(rec, 'C', 30, dt)) this.glow(p.x, p.y, p.z, 0.16 + 0.12 * t, 0.22, 0.07, 1, HOT[h], MID[h]);
        break;
      }
      case HeavyId.BinaryLance: {
        // Two to three concentric binary circles in front of the caster, turning and growing with the charge.
        const y = this.groundY + 1.35;
        const grow = 0.7 + 0.6 * t;
        this.discs.place(rec.disc0, rec.x + fx * 0.9, y, rec.z + fz * 0.9, rec.yaw);
        this.discs.setRadius(rec.disc0, 0.55 * grow);
        this.discs.setIntensity(rec.disc0, 0.65 + 0.5 * t);
        this.discs.place(rec.disc1, rec.x + fx * 1.35, y, rec.z + fz * 1.35, rec.yaw);
        this.discs.setRadius(rec.disc1, 0.85 * grow);
        this.discs.setIntensity(rec.disc1, 0.5 + 0.5 * t);
        this.discs.place(rec.disc2, rec.x + fx * 1.8, y, rec.z + fz * 1.8, rec.yaw);
        this.discs.setRadius(rec.disc2, 1.15 * grow * Math.min(1, t * 2));
        this.discs.setIntensity(rec.disc2, t > 0.3 ? 0.35 + 0.6 * t : 0);
        if (this.tick(rec, 'A', 20 * scale, dt)) this.converge(rec.x + fx * 1.35, y, rec.z + fz * 1.35, 1.0 * grow, h, true);
        if (this.tick(rec, 'B', 30, dt)) {
          this.tipOf(rec, p);
          this.glow(p.x, p.y, p.z, 0.28 + 0.14 * t, 0.34, 0.08, 0.8, HOT[h], MID[h]);
        }
        break;
      }
      case HeavyId.BitSwarm: {
        // One small glyph orb per bolt the charge will give, circling the wand.
        this.discs.place(rec.disc0, rec.x, g, rec.z, 0);
        this.discs.setRadius(rec.disc0, 0.9 + 0.5 * t);
        this.discs.setIntensity(rec.disc0, 0.35 + 0.4 * t);
        const heavy = heavyById(h);
        const n = heavy && heavy.kind === 'volley' ? chargedCount(heavy.bolts, heavy.chargedBolts, t) : 5;
        if (this.tick(rec, 'A', 20, dt)) {
          this.tipOf(rec, p);
          const turn = this.clock * 4.5;
          for (let i = 0; i < n; i += 1) {
            const a = turn + (i / n) * TAU;
            const ox = Math.cos(a) * 0.42;
            const oz = Math.sin(a) * 0.42;
            const oy = Math.sin(a * 2 + this.clock) * 0.08 + 0.06;
            this.glow(p.x + ox, p.y + oy, p.z + oz, 0.15, 0.13, 0.075, 0.9, HOT[h], MID[h]);
          }
        }
        if (this.tick(rec, 'B', 10 * scale, dt)) {
          this.tipOf(rec, p);
          const a = rand(0, TAU);
          this.digit(p.x + Math.cos(a) * 0.42, p.y + 0.05, p.z + Math.sin(a) * 0.42, 0, rand(0.1, 0.4), 0, rand(0.3, 0.5), 0.07, h, 0, 2, true);
        }
        if (this.tick(rec, 'C', 12 * scale, dt)) {
          this.tomeOf(rec, p);
          this.digit(p.x, p.y, p.z, rand(-0.15, 0.15), rand(0.5, 1), rand(-0.15, 0.15), rand(0.5, 0.8), 0.07, h, -0.3, 1.5, false);
        }
        break;
      }
      case HeavyId.CipherWhirl: {
        // A ring of glyph light at the feet growing out to the whirl's radius.
        const heavy = heavyById(h);
        const reach = heavy && heavy.kind === 'burst' ? charged(heavy.radius, heavy.chargedRadius, t) : 4;
        const ring = 1 + (reach - 1) * (0.25 + 0.75 * t);
        this.discs.place(rec.disc0, rec.x, g, rec.z, 0);
        this.discs.setRadius(rec.disc0, ring);
        this.discs.runes(rec.disc0, t, 28);
        this.discs.setIntensity(rec.disc0, 0.5 + 0.5 * t);
        this.discs.place(rec.disc1, rec.x, g - 0.01, rec.z, 0);
        this.discs.setRadius(rec.disc1, 1.2 + 0.4 * t);
        this.discs.setIntensity(rec.disc1, 0.4);
        if (this.tick(rec, 'A', 18 * scale, dt)) this.orbitDigit(rec.x, g + 0.2, rec.z, 1.0, rand(0.4, 0.8), rand(1.8, 2.4), 0.08, h);
        if (this.tick(rec, 'B', 22 * scale, dt)) {
          this.alongWeapon(rec, Math.random(), p);
          this.digit(p.x, p.y, p.z, rand(-0.2, 0.2), rand(0, 0.3), rand(-0.2, 0.2), rand(0.25, 0.4), 0.06, h, 0, 3, false);
        }
        break;
      }
      default:
        break;
    }

    if (t >= 0.999 && !rec.flared) {
      rec.flared = true;
      this.flare(rec);
    }
  }

  /** Between the hold and the hit: the weapon blazes as it moves. */
  private swingFrame(rec: Rec, dt: number): void {
    const h = rec.heavyId;
    if (!this.tick(rec, 'A', 40, dt)) return;
    const p = this.point;
    if (h === HeavyId.CrescentBit || h === HeavyId.CipherWhirl) {
      this.alongWeapon(rec, Math.sqrt(Math.random()), p);
      this.glow(p.x, p.y, p.z, 0.18, 0.2, 0.08, 0.9, HOT[h], MID[h]);
    }
    this.tipOf(rec, p);
    this.glow(p.x, p.y, p.z, h === HeavyId.Bitquake ? 0.45 : 0.24, 0.3, 0.07, 0.85, HOT[h], MID[h]);
  }

  /** Full charge: a bright flare on the weapon, a ring at the feet, a burst of glyphs and the ping. */
  private flare(rec: Rec): void {
    const h = rec.heavyId;
    const p = this.point;
    sound.heavyCharged(this.soundAt(rec));
    if (h === HeavyId.PiercingBit) this.arrowTip(rec, p);
    else this.tipOf(rec, p);
    this.glow(p.x, p.y, p.z, 0.4, 1.4, 0.18, 1, HOT[h], MID[h]);
    this.lightAt(p.x, p.y, p.z, LIGHTS[h], h === HeavyId.Bitquake ? 5 : 7, 9);
    this.discs.add(false, DISC_SHOCK, h, 0.9, 0.4, 0.12, 0, 0, rec.x, this.groundY + 0.07, rec.z, 0, 0, 0.5, 2.6, 0, 1);
    const scale = this.scaleAt(p.x, p.y, p.z);
    const n = this.count(16, scale);
    for (let i = 0; i < n; i += 1) {
      const a = (i / n) * TAU;
      this.digit(p.x, p.y, p.z, Math.cos(a) * rand(1.5, 2.6), rand(-0.4, 1.2), Math.sin(a) * rand(1.5, 2.6), rand(0.4, 0.7), 0.08, h, 0, 3, true);
    }
    if (h === HeavyId.Bitquake) {
      // A column of rune light at full charge.
      this.beams.add(false, BEAM_COLUMN, h, 0.8, 1, 0.6, 0.2, 0.05, 0, rec.x, this.groundY, rec.z, 0, 1, 0, 4.5, 1.1, 0.12, 2.5);
    }
  }

  /* ---------- Releases ---------- */

  /**
   * A heavy's release, from prediction (yours) or the server's event (everyone else's). length is the beam's from
   * the event, or -1 to clip it locally against walls.
   */
  private fire(rec: Rec | null, heavy: HeavyAttack, x: number, z: number, yaw: number, share: number, length: number, mine: boolean): void {
    const h = heavy.id;
    const c = Math.max(0, Math.min(1, Number.isFinite(share) ? share : 0));
    const full = c >= 0.999;
    if (mine) sound.heavyRelease(h, this.mineAt, c);
    else {
      this.at.x = x;
      this.at.z = z;
      sound.heavyRelease(h, this.at, c);
    }
    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    switch (heavy.kind) {
      case 'burst': {
        let cx = x + fx * heavy.ahead;
        let cz = z + fz * heavy.ahead;
        if (heavy.ahead > 0 && segmentBlocked(x, z, cx, cz)) {
          // Pulled back to the last open spot, like the server does.
          let reach = heavy.ahead;
          while (reach > 0 && segmentBlocked(x, z, x + fx * reach, z + fz * reach)) reach -= 0.25;
          cx = x + fx * Math.max(0, reach);
          cz = z + fz * Math.max(0, reach);
        }
        const radius = charged(heavy.radius, heavy.chargedRadius, c);
        if (h === HeavyId.CipherWhirl) this.whirlRelease(h, cx, cz, yaw, radius, full);
        else this.quakeRelease(h, cx, cz, yaw, radius, full);
        break;
      }
      case 'wave':
        this.crescentRelease(rec, h, x, z, yaw, full);
        break;
      case 'pierce':
        this.pierceRelease(rec, h, x, z, yaw, full);
        break;
      case 'beam': {
        const most = charged(heavy.length, heavy.chargedLength, c);
        const reach = length >= 0 ? Math.min(most, length) : this.clearLength(x, z, fx, fz, most);
        const width = charged(heavy.width, heavy.chargedWidth, c);
        this.lanceRelease(rec, h, x, z, yaw, reach, width, full, mine);
        break;
      }
      case 'volley':
        this.swarmRelease(rec, h, x, z, yaw, full);
        break;
      default:
        break;
    }
  }

  /** How far a beam reaches along the facing before a wall, walking it in steps the way the server does. */
  private clearLength(x: number, z: number, fx: number, fz: number, most: number): number {
    let reach = 0;
    while (reach < most) {
      const next = Math.min(most, reach + BEAM_STEP);
      if (segmentBlocked(x + fx * reach, z + fz * reach, x + fx * next, z + fz * next)) break;
      reach = next;
    }
    return reach;
  }

  /** Bitquake: shockwave rings racing out, glowing radial cracks, a dome flash, runes flung up and falling. */
  private quakeRelease(h: number, cx: number, cz: number, yaw: number, radius: number, full: boolean): void {
    const g = this.groundY;
    const scale = this.scaleAt(cx, 1, cz);
    const power = full ? 1.35 : 1;
    const rings = full ? 3 : 2;
    for (let i = 0; i < rings; i += 1) {
      const life = 0.55 + i * 0.1;
      this.discs.add(false, DISC_SHOCK, h, (0.95 - i * 0.22) * power, life, life * 0.35, 0, i * 0.07,
        cx, g + 0.07 + i * 0.01, cz, 0, 0, 0.3, radius * (1 + i * 0.16), 0.32 + i * 0.08, 0);
    }
    if (full) this.discs.add(false, DISC_SHOCK, h, 0.6, 0.8, 0.3, 0, 0.12, cx, g + 0.1, cz, 0, 0, 0.5, radius * 1.6, 0.5, 0);
    // The cracks stay for two seconds, glowing from inside.
    this.discs.add(false, DISC_CRACKS, h, 1.1 * power, 2.0, 0.7, 0.02, 0, cx, g + 0.05, cz, rand(0, TAU), 0, radius * 0.8, radius * 0.85, 0.15, 0);
    const runes = this.discs.add(false, DISC_RUNES, h, 0.85 * power, 0.8, 0.3, 0, 0, cx, g + 0.08, cz, 0, 0, radius * 0.6, radius, 0.3, 0.9);
    this.discs.runes(runes, 1, 20);
    // The dome flash and the light.
    this.glow(cx, g + 0.7, cz, radius * 1.1, radius * 1.6, 0.2, 0.4 * power, HOT[h], DEEP[h]);
    this.glow(cx, g + 0.35, cz, 0.9, 1.6, 0.08, 1, HOT[h], MID[h]);
    this.lightAt(cx, g + 1.2, cz, LIGHTS[h], full ? 16 : 10, 6);
    if (full) this.beams.add(false, BEAM_COLUMN, h, 1.1, 1, 0.75, 0.25, 0.02, 0, cx, g, cz, 0, 1, 0, 7, 1.6, 0.12, 3);

    const s = this.pool.reset();
    // Dust pushed out along the ground.
    s.fadeIn = 0.05;
    s.fadeOut = 0.25;
    s.drag = 4;
    s.gravity = -0.1;
    const puffs = this.count(14 * power, scale);
    for (let i = 0; i < puffs; i += 1) {
      const a = (i / puffs) * TAU + rand(-0.2, 0.2);
      const speed = rand(4, 7) * power;
      s.sprite = pick(SPRITE.dust);
      s.x = cx + Math.cos(a) * 0.4; s.y = g + rand(0.2, 0.4); s.z = cz + Math.sin(a) * 0.4;
      s.vx = Math.cos(a) * speed; s.vz = Math.sin(a) * speed; s.vy = rand(0.1, 0.6);
      s.size = rand(0.5, 0.85) * power;
      s.endSize = s.size * 2.2;
      s.rotation = rand(0, TAU);
      s.spin = rand(-0.8, 0.8);
      s.life = rand(0.6, 1.1);
      s.alpha = rand(0.18, 0.3);
      paint(s, DUST, DUST_DARK);
      this.pool.emit();
    }
    // Stone chunks thrown up.
    s.fadeIn = 0;
    s.fadeOut = 0.6;
    s.drag = 0.8;
    s.gravity = 14;
    s.spin = 0;
    s.minPixels = 1;
    const chunks = this.count((full ? 24 : 15), scale);
    for (let i = 0; i < chunks; i += 1) {
      const a = rand(0, TAU);
      const out = rand(1.5, 4.5);
      s.sprite = SPRITE.grit;
      s.x = cx + Math.cos(a) * rand(0.2, 1); s.y = g + 0.1; s.z = cz + Math.sin(a) * rand(0.2, 1);
      s.vx = Math.cos(a) * out; s.vz = Math.sin(a) * out; s.vy = rand(3, 6.5) * power;
      s.size = s.endSize = rand(0.08, 0.17);
      s.rotation = rand(0, TAU);
      s.spin = rand(-8, 8);
      s.life = rand(0.6, 1.0);
      s.alpha = 1;
      paint(s, STONE, STONE);
      this.pool.emit();
    }
    for (let i = 0; i < this.count(18, scale); i += 1) {
      const a = rand(0, TAU);
      const r = rand(0, radius * 0.7);
      this.ember(cx + Math.cos(a) * r, g + 0.1, cz + Math.sin(a) * r, Math.cos(a) * rand(0.5, 2), rand(1.5, 4), Math.sin(a) * rand(0.5, 2), h);
    }
    // Rune glyphs flung up from the ring, falling back.
    const glyphs = this.count(full ? 40 : 26, scale);
    for (let i = 0; i < glyphs; i += 1) {
      const a = rand(0, TAU);
      const r = radius * rand(0.2, 0.95);
      this.digit(cx + Math.cos(a) * r, g + 0.15, cz + Math.sin(a) * r, Math.cos(a) * rand(0.4, 1.8), rand(3.5, 6.5) * (full ? 1.15 : 1), Math.sin(a) * rand(0.4, 1.8),
        rand(0.9, 1.4), rand(0.1, 0.14), h, 7, 0.6, i % 4 === 0);
    }
    void yaw;
  }

  /** Cipher Whirl: a full turn of layered ribbon at the radius, glyphs flung outward, a ground ring. */
  private whirlRelease(h: number, cx: number, cz: number, yaw: number, radius: number, full: boolean): void {
    const g = this.groundY;
    const scale = this.scaleAt(cx, 1, cz);
    const power = full ? 1.3 : 1;
    const seed = rand(0, 100);
    const layers: readonly (readonly [number, number, number, number, number])[] = [
      // radius share, height, thickness, roll, brightness
      [0.9, 0.95, 0.65, 0, 1.25],
      [0.76, 1.25, 0.42, 0.09, 0.95],
      [0.6, 0.7, 0.32, -0.07, 0.8],
    ];
    for (let i = 0; i < layers.length; i += 1) {
      const [share, height, thick, roll, bright] = layers[i];
      const slot = this.arcs.add(false, 0.42 + i * 0.05, 0.2, 0, i * 0.02, cx, g + height, cz, yaw + Math.PI);
      this.arcs.shape(slot, radius * share, Math.PI, thick * power, 0.35);
      this.arcs.motion(slot, roll, 0.17, 0, 0);
      this.arcs.look(slot, h, bright * power, seed + i * 7, 0.8);
    }
    this.discs.add(false, DISC_SHOCK, h, 0.9 * power, 0.5, 0.2, 0, 0.05, cx, g + 0.07, cz, 0, 0, 0.5, radius * 1.05, 0.3, 0);
    const runes = this.discs.add(false, DISC_RUNES, h, 0.8 * power, 0.75, 0.25, 0, 0, cx, g + 0.08, cz, 0, 0, radius * 0.8, radius * 0.95, 0.25, -1.5);
    this.discs.runes(runes, 1, 30);
    this.glow(cx, g + 1, cz, 1.2, 2.4, 0.16, 0.5, HOT[h], MID[h]);
    this.lightAt(cx, g + 1.2, cz, LIGHTS[h], full ? 12 : 9, 8);
    const glyphs = this.count(full ? 50 : 36, scale);
    for (let i = 0; i < glyphs; i += 1) {
      const a = (i / glyphs) * TAU + rand(-0.1, 0.1);
      const r = radius * rand(0.4, 0.95);
      const out = rand(3, 6);
      this.digit(cx + Math.cos(a) * r, g + rand(0.5, 1.4), cz + Math.sin(a) * r, Math.cos(a) * out, rand(0.5, 2), Math.sin(a) * out,
        rand(0.6, 1.05), rand(0.08, 0.12), h, 3, 2.2, i % 3 === 0);
    }
  }

  /** Crescent Bit: three or four layered slash ribbons along the draw-cut. The wave itself is the 'shot'. */
  private crescentRelease(rec: Rec | null, h: number, x: number, z: number, yaw: number, full: boolean): void {
    const g = this.groundY;
    const scale = this.scaleAt(x, 1, z);
    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    const layers = full ? 4 : 3;
    const seed = rand(0, 100);
    for (let i = 0; i < layers; i += 1) {
      const slot = this.arcs.add(false, 0.34 + i * 0.05, 0.12, 0, i * 0.016, x, g + 1.05 + (i - 1) * 0.13, z, yaw);
      this.arcs.shape(slot, 1.7 + i * 0.25, 1.25, 0.55 - i * 0.08, 0.25);
      this.arcs.motion(slot, -0.06 + i * 0.075 * (i % 2 === 0 ? 1 : -1), 0.075 + i * 0.01, 0.05, 1.5);
      this.arcs.look(slot, h, 1.35 - i * 0.2, seed + i * 11, 0.85);
    }
    this.discs.add(false, DISC_SHOCK, h, 0.8, 0.35, 0.12, 0, 0, x, g + 0.07, z, 0, 0, 0.5, 2.6, 0.2, 0);
    const cx = x + fx * 1.4;
    const cz = z + fz * 1.4;
    this.glow(cx, g + 1.1, cz, 1.2, 2, 0.12, 0.6, HOT[h], MID[h]);
    this.lightAt(cx, g + 1.2, cz, LIGHTS[h], full ? 13 : 9, 9);
    // Glyphs thrown off along the cut.
    const glyphs = this.count(full ? 40 : 30, scale);
    for (let i = 0; i < glyphs; i += 1) {
      const a = rand(-1.25, 1.25) + yaw;
      const r = rand(1.5, 2.3);
      const out = rand(1.5, 3.5);
      this.digit(x + Math.sin(a) * r, g + 1.05 + rand(-0.25, 0.25), z + Math.cos(a) * r,
        Math.sin(a) * out + fx * 1.5, rand(-0.2, 0.6), Math.cos(a) * out + fz * 1.5, rand(0.6, 1.1), rand(0.08, 0.12), h, -0.3, 2.5, i % 3 === 0);
    }
    this.streaks(cx, g + 1.1, cz, yaw, 0.9, this.count(16, scale), 6, 13, h);
    void rec;
  }

  /** Piercing Bit: the muzzle flash ring, and a sonic ring at full charge. The lance itself is the 'shot'. */
  private pierceRelease(rec: Rec | null, h: number, x: number, z: number, yaw: number, full: boolean): void {
    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    const p = this.point;
    if (rec && rec.hasTip && rec.id >= 0) this.arrowTip(rec, p);
    else p.set(x + fx * 1.0, this.groundY + LANCE_HEIGHT, z + fz * 1.0);
    const scale = this.scaleAt(p.x, p.y, p.z);
    this.discs.add(false, DISC_SHOCK, h, 1.1, 0.3, 0.1, 0, 0, p.x, p.y, p.z, yaw, Math.PI / 2, 0.15, full ? 2.2 : 1.3, 0.12, 4);
    if (full) {
      this.discs.add(false, DISC_SHOCK, h, 0.8, 0.42, 0.15, 0, 0.05, p.x + fx * 0.6, p.y, p.z + fz * 0.6, yaw, Math.PI / 2, 0.4, 3.2, 0.18, -3);
      this.discs.add(false, DISC_SHOCK, h, 0.55, 0.5, 0.2, 0, 0.1, p.x + fx * 1.4, p.y, p.z + fz * 1.4, yaw, Math.PI / 2, 0.6, 3.8, 0.22, 2);
    }
    this.glow(p.x, p.y, p.z, 0.6, 1.4, 0.1, 1, HOT[h], MID[h]);
    this.lightAt(p.x, p.y, p.z, LIGHTS[h], full ? 12 : 8, 12);
    this.streaks(p.x, p.y, p.z, yaw, 0.35, this.count(12, scale), 8, 16, h);
    const n = this.count(14, scale);
    for (let i = 0; i < n; i += 1) {
      const a = rand(0, TAU);
      this.digit(p.x, p.y, p.z, fx * rand(1, 3) + Math.cos(a) * 1.2, Math.sin(a) * 1.2, fz * rand(1, 3) - Math.cos(a) * 0.4,
        rand(0.35, 0.6), 0.08, h, 0, 3, true);
    }
  }

  /** Binary Lance: the beam of scrolling 0/1 columns, glyphs left along it, a burst at its end. */
  private lanceRelease(rec: Rec | null, h: number, x: number, z: number, yaw: number, reach: number, width: number, full: boolean, mine: boolean): void {
    const g = this.groundY;
    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    const start = 0.7;
    const length = Math.max(0.5, reach - start);
    const y = g + 1.3;
    const sx = x + fx * start;
    const sz = z + fz * start;
    const slot = this.beams.add(false, BEAM_BINARY, h, full ? 1.5 : 1.2, 1, 0.75, 0.42, 0, 0, sx, y, sz, fx, 0, fz, length, width * 0.55, 0.07, 14);
    this.beams.add(false, BEAM_LANCE, h, 0.4, 0, 0.5, 0.2, 0, 0, sx, y, sz, fx, 0, fz, length, width * 1.05, 0.07, 0);
    if (mine && rec) {
      rec.beamSlot = slot;
      rec.beamBirth = this.beams.birth(slot);
    }
    // The muzzle: a binary circle flashing open.
    this.discs.add(false, DISC_CIRCLE, h, 1.2, 0.32, 0.1, 0, 0, sx, y, sz, yaw, Math.PI / 2, 0.5, 1.5, 0.12, 4);
    this.glow(sx, y, sz, 0.8, 1.8, 0.12, 1, HOT[h], MID[h]);
    this.lightAt(x + fx * reach * 0.5, y, z + fz * reach * 0.5, LIGHTS[h], full ? 15 : 11, 5);
    const scale = this.scaleAt(sx, y, sz);
    // Glyphs left hanging along its whole length as it fades.
    const glyphs = this.count(full ? 80 : 60, scale);
    for (let i = 0; i < glyphs; i += 1) {
      const along = start + Math.random() * length;
      const side = rand(-0.5, 0.5) * width * 0.6;
      const s = this.digitSpec(x + fx * along + fz * side, y + rand(-0.35, 0.35), z + fz * along - fx * side,
        rand(-0.3, 0.3), rand(0, 0.5), rand(-0.3, 0.3), rand(0.7, 1.3), rand(0.08, 0.12), h, -0.25, 1.5, i % 3 === 0);
      s.delay = rand(0.2, 0.42);
      this.pool.emit();
    }
    // The burst where it ends.
    const ex = x + fx * reach;
    const ez = z + fz * reach;
    this.glow(ex, y, ez, 1, 2.2, 0.18, 0.8, HOT[h], MID[h]);
    this.discs.add(false, DISC_SHOCK, h, 0.9, 0.4, 0.15, 0, 0.03, ex, y, ez, yaw, Math.PI / 2, 0.3, 2.4, 0.2, 3);
    this.discs.add(false, DISC_SHOCK, h, 0.7, 0.45, 0.15, 0, 0.03, ex, g + 0.07, ez, 0, 0, 0.3, 2.2, 0.25, 0);
    this.streaks(ex, y, ez, yaw + Math.PI, 2.6, this.count(14, scale), 4, 9, h);
    const burst = this.count(18, scale);
    for (let i = 0; i < burst; i += 1) {
      const a = rand(0, TAU);
      const up = rand(-0.5, 0.9);
      const flat = Math.sqrt(1 - up * up);
      this.digit(ex, y, ez, Math.cos(a) * flat * 3, up * 3, Math.sin(a) * flat * 3, rand(0.5, 0.9), 0.1, h, 2, 2, true);
    }
  }

  /** Bit Swarm: a fan burst at the wand. The bolts are the 'shot's, drawn by fx.arcane.bolt. */
  private swarmRelease(rec: Rec | null, h: number, x: number, z: number, yaw: number, full: boolean): void {
    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    const p = this.point;
    if (rec && rec.id >= 0) this.tipOf(rec, p);
    else p.set(x + fx * 0.8, this.groundY + 1.3, z + fz * 0.8);
    const scale = this.scaleAt(p.x, p.y, p.z);
    this.glow(p.x, p.y, p.z, 0.7, 1.6, 0.12, 1, HOT[h], MID[h]);
    this.lightAt(p.x, p.y, p.z, LIGHTS[h], full ? 10 : 7, 10);
    this.discs.add(false, DISC_SHOCK, h, 0.9, 0.28, 0.1, 0, 0, p.x, p.y, p.z, yaw, Math.PI / 2, 0.15, full ? 1.8 : 1.3, 0.12, 3);
    this.streaks(p.x, p.y, p.z, yaw, 0.55, this.count(18, scale), 6, 11, h);
    const n = this.count(full ? 26 : 20, scale);
    for (let i = 0; i < n; i += 1) {
      const a = yaw + rand(-0.6, 0.6);
      const speed = rand(2.5, 5);
      this.digit(p.x, p.y, p.z, Math.sin(a) * speed, rand(-0.3, 0.8), Math.cos(a) * speed, rand(0.4, 0.75), rand(0.07, 0.1), h, 0.5, 2.5, i % 3 === 0);
    }
  }

  /* ---------- Shots ---------- */

  private stepShot(s: Shot, seconds: number): void {
    s.age += seconds;
    if (s.ending) {
      s.endAge += seconds;
      if (s.endAge > 0.35) s.active = false;
      return;
    }
    const step = Math.min(s.left, s.speed * seconds);
    s.x += s.dirX * step;
    s.z += s.dirZ * step;
    s.left -= step;
    s.travelled += step;
    this.placeShot(s);
    if (s.wave) this.waveBits(s, seconds);
    else this.lanceBits(s, seconds);
    // Ran out before the server's end message: it stops here rather than overshoot.
    if (s.left <= 0) this.endShot(s, false);
  }

  /** Where the wave's arc centre goes so its leading edge is at the server's position. */
  private waveRadius(s: Shot): number {
    const open = 0.55 + 0.45 * (1 - Math.exp(-s.age * 14));
    return (s.width * open) / (2 * Math.sin(WAVE_HALF_ARC));
  }

  private placeShot(s: Shot): void {
    const y = this.groundY;
    if (s.wave) {
      const r = this.waveRadius(s);
      const thick = 1.5 * (s.full ? 1.2 : 1);
      this.arcs.place(s.slotA, s.x - s.dirX * r, y + WAVE_HEIGHT, s.z - s.dirZ * r, s.yaw);
      this.arcs.setRadius(s.slotA, r, thick);
      const r2 = r * 1.05;
      this.arcs.place(s.slotB, s.x - s.dirX * (r2 + 0.3), y + WAVE_HEIGHT + 0.05, s.z - s.dirZ * (r2 + 0.3), s.yaw);
      this.arcs.setRadius(s.slotB, r2, thick * 1.5);
      if (s.slotC >= 0) {
        // The echo, a few meters behind: only once the wave has left it room.
        const back = 3;
        const r3 = r * 0.9;
        this.arcs.place(s.slotC, s.x - s.dirX * (r3 + back), y + WAVE_HEIGHT - 0.05, s.z - s.dirZ * (r3 + back), s.yaw);
        this.arcs.setRadius(s.slotC, r3, thick * 0.8);
        this.arcs.setIntensity(s.slotC, Math.min(1, Math.max(0, (s.travelled - back) / 2)) * 0.75);
      }
    } else {
      const trail = Math.min(s.full ? 11 : 7, s.travelled + 0.6);
      this.beams.place(s.slotA, s.x - s.dirX * trail, y + LANCE_HEIGHT, s.z - s.dirZ * trail, trail);
    }
  }

  /** The wave's wake: glowing 0s and 1s shed along the whole arc that hang and fade, cut sparks off its tips. */
  private waveBits(s: Shot, seconds: number): void {
    const h = s.h;
    const g = this.groundY;
    const r = this.waveRadius(s);
    const cx = s.x - s.dirX * r;
    const cz = s.z - s.dirZ * r;
    const scale = this.scaleAt(s.x, 1, s.z);
    s.emit += seconds * 140 * (s.full ? 1.2 : 1) * scale * this.spend;
    let budget = 12;
    while (s.emit >= 1 && budget > 0) {
      s.emit -= 1;
      budget -= 1;
      const across = rand(-1, 1);
      const a = across * WAVE_HALF_ARC;
      const lx = Math.sin(a) * r;
      const lz = Math.cos(a) * r - rand(0, 0.5);
      // Local (lx, lz) turned to the wave's yaw.
      const wx = cx + lx * Math.cos(s.yaw) + lz * Math.sin(s.yaw);
      const wz = cz - lx * Math.sin(s.yaw) + lz * Math.cos(s.yaw);
      const taper = 1 - across * across;
      this.digit(wx, g + WAVE_HEIGHT + rand(-0.45, 0.45) * taper, wz,
        s.dirX * rand(0.4, 2.2) + rand(-0.4, 0.4), rand(-0.1, 0.45), s.dirZ * rand(0.4, 2.2) + rand(-0.4, 0.4),
        rand(0.8, 1.4), rand(0.08, 0.12), h, -0.15, 2.8, Math.random() < 0.35);
    }
    if (budget === 0) s.emit = 0;
    s.glowEmit += seconds;
    if (s.glowEmit >= 0.035) {
      s.glowEmit = 0;
      // A soft bloom inside the crescent and its light on the ground below.
      this.glow(s.x - s.dirX * 0.5, g + WAVE_HEIGHT, s.z - s.dirZ * 0.5, s.width * 0.45, s.width * 0.55, 0.08, 0.22, HOT[h], MID[h]);
      const p = this.pool.reset();
      p.face = FACE_GROUND;
      p.sprite = SPRITE.glow;
      p.additive = 1;
      p.ignoreFog = true;
      p.x = s.x - s.dirX * 0.6; p.y = g + 0.07; p.z = s.z - s.dirZ * 0.6;
      p.size = s.width * 0.9;
      p.endSize = s.width;
      p.aspect = 1.6;
      p.rotation = -s.yaw;
      p.life = 0.16;
      p.alpha = 0.22;
      p.fadeOut = 0.2;
      paint(p, MID[h], DEEP[h]);
      this.pool.emit();
      // Sparks shed off both tips.
      for (let side = -1; side <= 1; side += 2) {
        const a = side * WAVE_HALF_ARC;
        const lx = Math.sin(a) * r;
        const lz = Math.cos(a) * r;
        const wx = cx + lx * Math.cos(s.yaw) + lz * Math.sin(s.yaw);
        const wz = cz - lx * Math.sin(s.yaw) + lz * Math.cos(s.yaw);
        this.spark(wx, g + WAVE_HEIGHT, wz, s.dirX * 3 + rand(-1, 1), rand(-0.5, 1), s.dirZ * 3 + rand(-1, 1), h);
      }
    }
    s.lightEmit += seconds;
    if (s.lightEmit >= 0.12) {
      s.lightEmit = 0;
      this.lightAt(s.x, g + WAVE_HEIGHT, s.z, LIGHTS[h], s.full ? 6 : 4.5, 12);
    }
  }

  /** The lance's spiralling glyph trail. */
  private lanceBits(s: Shot, seconds: number): void {
    const h = s.h;
    const y = this.groundY + LANCE_HEIGHT;
    const scale = this.scaleAt(s.x, y, s.z);
    s.emit += seconds * 130 * (s.full ? 1.3 : 1) * scale * this.spend;
    const radius = 0.3 * s.width;
    let budget = 10;
    while (s.emit >= 1 && budget > 0) {
      s.emit -= 1;
      budget -= 1;
      s.phase += 2.4;
      const back = rand(0, Math.min(1.6, s.travelled));
      const sideX = s.dirZ * Math.cos(s.phase) * radius;
      const sideZ = -s.dirX * Math.cos(s.phase) * radius;
      const lift = Math.sin(s.phase) * radius;
      this.digit(s.x - s.dirX * back + sideX, y + lift, s.z - s.dirZ * back + sideZ, sideX * 2, lift * 2, sideZ * 2,
        rand(0.35, s.full ? 0.75 : 0.55), rand(0.07, 0.1), h, 0, 3, Math.random() < 0.4);
    }
    if (budget === 0) s.emit = 0;
    s.glowEmit += seconds;
    if (s.glowEmit >= 0.03) {
      s.glowEmit = 0;
      this.glow(s.x, y, s.z, 0.5 * s.width, 0.3, 0.06, 0.9, HOT[h], MID[h]);
    }
    s.lightEmit += seconds;
    if (s.lightEmit >= 0.15) {
      s.lightEmit = 0;
      this.lightAt(s.x, y, s.z, LIGHTS[h], 4, 14);
    }
  }

  private endShot(s: Shot, hit: boolean): void {
    if (s.ending) return;
    s.ending = true;
    s.endAge = 0;
    const h = s.h;
    const y = this.groundY + (s.wave ? WAVE_HEIGHT : LANCE_HEIGHT);
    if (s.wave) {
      this.arcs.release(s.slotA, 0.2);
      this.arcs.release(s.slotB, 0.16);
      this.arcs.release(s.slotC, 0.16);
    } else {
      this.beams.release(s.slotA, 0.14);
    }
    s.slotA = s.slotB = s.slotC = -1;
    const scale = this.scaleAt(s.x, y, s.z);
    this.glow(s.x, y, s.z, s.wave ? s.width * 0.4 : 0.5, s.wave ? s.width * 0.7 : 1.2, 0.14, hit ? 0.7 : 0.4, HOT[h], MID[h]);
    const n = this.count(hit ? 22 : 14, scale);
    for (let i = 0; i < n; i += 1) {
      const across = s.wave ? rand(-0.5, 0.5) * s.width : 0;
      const a = rand(0, TAU);
      this.digit(s.x + s.dirZ * across, y + rand(-0.3, 0.3), s.z - s.dirX * across,
        s.dirX * rand(0.5, 2) + Math.cos(a) * 0.8, rand(0, 0.8), s.dirZ * rand(0.5, 2) + Math.sin(a) * 0.8,
        rand(0.5, 0.9), rand(0.08, 0.11), h, -0.2, 2.5, i % 3 === 0);
    }
  }

  private closeShot(s: Shot): void {
    if (!s.ending) {
      if (s.wave) {
        this.arcs.release(s.slotA, 0.1);
        this.arcs.release(s.slotB, 0.1);
        this.arcs.release(s.slotC, 0.1);
      } else {
        this.beams.release(s.slotA, 0.1);
      }
    }
    s.slotA = s.slotB = s.slotC = -1;
    s.active = false;
  }

  /* ---------- Small helpers ---------- */

  /** Fires an emitter at rate per second from the record's own accumulator; true when it should emit now. */
  private tick(rec: Rec, which: 'A' | 'B' | 'C' | 'D', rate: number, dt: number): boolean {
    const add = dt * rate * this.spend;
    let value: number;
    if (which === 'A') value = rec.emitA += add;
    else if (which === 'B') value = rec.emitB += add;
    else if (which === 'C') value = rec.emitC += add;
    else value = rec.emitD += add;
    if (value < 1) return false;
    // At most one a frame: a long frame drops the rest instead of bunching them up.
    const left = Math.min(1, value - 1);
    if (which === 'A') rec.emitA = left;
    else if (which === 'B') rec.emitB = left;
    else if (which === 'C') rec.emitC = left;
    else rec.emitD = left;
    return true;
  }

  /** Spends fewer particles on things far from the camera. */
  private scaleAt(x: number, y: number, z: number): number {
    const dx = x - this.eye.x;
    const dy = y - this.eye.y;
    const dz = z - this.eye.z;
    return dx * dx + dy * dy + dz * dz > FAR_DISTANCE * FAR_DISTANCE ? 0.35 : 1;
  }

  private count(n: number, scale: number): number {
    return Math.max(1, Math.round(n * scale * this.spend));
  }

  private arrowTip(rec: Rec, out: THREE.Vector3): THREE.Vector3 {
    const fx = Math.sin(rec.yaw);
    const fz = Math.cos(rec.yaw);
    if (!rec.hasTip) return out.set(rec.x + fx * 0.9, this.groundY + LANCE_HEIGHT, rec.z + fz * 0.9);
    out.copy(rec.base).lerp(rec.tip, 0.5);
    out.x += fx * 0.45;
    out.z += fz * 0.45;
    return out;
  }

  /** The tome, held in the off hand: a little left of and in front of the chest. */
  private tomeOf(rec: Rec, out: THREE.Vector3): THREE.Vector3 {
    const fx = Math.sin(rec.yaw);
    const fz = Math.cos(rec.yaw);
    return out.set(rec.x + fz * 0.32 + fx * 0.3, this.groundY + 1.1, rec.z - fx * 0.32 + fz * 0.3);
  }

  private glow(x: number, y: number, z: number, size: number, endSize: number, life: number, alpha: number, from: readonly number[], to: readonly number[]): void {
    const s = this.pool.reset();
    s.sprite = SPRITE.glow;
    s.additive = 1;
    s.ignoreFog = true;
    s.x = x; s.y = y; s.z = z;
    s.size = size;
    s.endSize = endSize;
    s.life = life;
    s.alpha = alpha;
    s.fadeOut = 0.2;
    paint(s, from, to);
    this.pool.emit();
  }

  /** Fills the spec for one glowing 1 or 0 in heavy h's colors (hot when bright) and returns it, unemitted. */
  private digitSpec(
    x: number, y: number, z: number, vx: number, vy: number, vz: number,
    life: number, size: number, h: number, gravity: number, drag: number, bright: boolean,
  ): ParticleSpec {
    const s = this.pool.reset();
    s.face = FACE_DIGIT_TINT;
    s.ignoreFog = true;
    s.additive = 0.9;
    s.minPixels = 5;
    s.fadeIn = 0.04;
    s.fadeOut = 0.5;
    s.x = x; s.y = y; s.z = z;
    s.vx = vx; s.vy = vy; s.vz = vz;
    s.gravity = gravity;
    s.drag = drag;
    s.size = size;
    s.endSize = size * 0.8;
    s.life = life;
    paint(s, bright ? HOT[h] : MID[h], bright ? MID[h] : DEEP[h]);
    return s;
  }

  private digit(
    x: number, y: number, z: number, vx: number, vy: number, vz: number,
    life: number, size: number, h: number, gravity: number, drag: number, bright: boolean,
  ): void {
    this.digitSpec(x, y, z, vx, vy, vz, life, size, h, gravity, drag, bright);
    this.pool.emit();
  }

  /** A glyph circling round (x, z) at radius while it rises. */
  private orbitDigit(x: number, y: number, z: number, radius: number, rise: number, spin: number, size: number, h: number): void {
    const s = this.pool.reset();
    s.face = FACE_DIGIT_TINT;
    s.move = MOVE_ORBIT;
    s.ignoreFog = true;
    s.additive = 0.9;
    s.minPixels = 5;
    s.fadeIn = 0.15;
    s.fadeOut = 0.55;
    s.x = x; s.y = y; s.z = z;
    s.vy = rise;
    s.rotation = rand(0, TAU);
    s.spin = spin;
    s.extra = radius * rand(0.9, 1.1);
    s.size = size;
    s.endSize = size * 0.7;
    s.life = rand(0.9, 1.3);
    paint(s, Math.random() < 0.4 ? HOT[h] : MID[h], DEEP[h]);
    this.pool.emit();
  }

  /** Light drawn in from round a point, so it reads as power gathering there. */
  private converge(x: number, y: number, z: number, reach: number, h: number, digit: boolean): void {
    const a = rand(0, TAU);
    const up = rand(-0.7, 0.7);
    const flat = Math.sqrt(1 - up * up);
    const far = reach * rand(0.7, 1);
    const life = rand(0.22, 0.34);
    const sx = x + Math.cos(a) * flat * far;
    const sy = y + up * far;
    const sz = z + Math.sin(a) * flat * far;
    if (digit) {
      const s = this.digitSpec(sx, sy, sz, (x - sx) / life, (y - sy) / life, (z - sz) / life, life, 0.07, h, 0, 0, true);
      s.fadeOut = 0.7;
      s.endSize = 0.03;
      this.pool.emit();
      return;
    }
    const s = this.pool.reset();
    s.sprite = SPRITE.glow;
    s.additive = 1;
    s.ignoreFog = true;
    s.minPixels = 1;
    s.fadeIn = 0.25;
    s.fadeOut = 0.6;
    s.x = sx; s.y = sy; s.z = sz;
    s.vx = (x - sx) / life; s.vy = (y - sy) / life; s.vz = (z - sz) / life;
    s.size = rand(0.04, 0.08);
    s.endSize = 0.02;
    s.life = life;
    paint(s, HOT[h], MID[h]);
    this.pool.emit();
  }

  private ember(x: number, y: number, z: number, vx: number, vy: number, vz: number, h: number): void {
    const s = this.pool.reset();
    s.sprite = pick(SPRITE.embers as readonly AtlasSprite[]);
    s.face = FACE_CAMERA;
    s.additive = 1;
    s.minPixels = 1;
    s.fadeIn = 0.1;
    s.fadeOut = 0.5;
    s.x = x; s.y = y; s.z = z;
    s.vx = vx; s.vy = vy; s.vz = vz;
    s.gravity = -0.4;
    s.drag = 1.2;
    s.size = rand(0.03, 0.06);
    s.endSize = s.size * 0.5;
    s.rotation = rand(0, TAU);
    s.extra = rand(0.1, 0.4);
    s.life = rand(0.7, 1.4);
    paint(s, HOT[h], MID[h]);
    this.pool.emit();
  }

  private spark(x: number, y: number, z: number, vx: number, vy: number, vz: number, h: number): void {
    const s = this.pool.reset();
    s.face = FACE_VELOCITY;
    s.sprite = SPRITE.streak;
    s.additive = 1;
    s.ignoreFog = true;
    s.minPixels = 1;
    s.fadeOut = 0.4;
    s.x = x; s.y = y; s.z = z;
    s.vx = vx; s.vy = vy; s.vz = vz;
    s.gravity = 3;
    s.drag = 2.5;
    s.size = rand(0.03, 0.05);
    s.endSize = s.size * 0.5;
    s.aspect = rand(6, 10);
    s.life = rand(0.18, 0.35);
    paint(s, HOT[h], MID[h]);
    this.pool.emit();
  }

  /** Thin lines of light thrown along yaw within spread radians either side. */
  private streaks(x: number, y: number, z: number, yaw: number, spread: number, count: number, low: number, high: number, h: number): void {
    const s = this.pool.reset();
    s.face = FACE_VELOCITY;
    s.sprite = SPRITE.streak;
    s.additive = 1;
    s.ignoreFog = true;
    s.minPixels = 1;
    s.fadeOut = 0.35;
    s.gravity = 2;
    s.drag = 2.6;
    for (let i = 0; i < count; i += 1) {
      const a = yaw + rand(-spread, spread);
      const speed = rand(low, high);
      s.x = x; s.y = y; s.z = z;
      s.vx = Math.sin(a) * speed;
      s.vz = Math.cos(a) * speed;
      s.vy = rand(-1, 1.5);
      s.size = rand(0.03, 0.055);
      s.endSize = s.size * 0.4;
      s.aspect = rand(8, 14);
      s.life = rand(0.18, 0.38);
      paint(s, HOT[h], MID[h]);
      this.pool.emit();
    }
  }
}
