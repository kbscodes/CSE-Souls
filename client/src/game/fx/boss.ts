import * as THREE from 'three';
import { BOSS_MOVES, BOSS_RADIUS, BossShotForm, fireballCount, type BossMoveName } from '../../../../shared/boss';
import { steerToward } from '../../../../shared/combat';
import { ARENA } from '../../../../shared/layout';
import { sound, type LoopHandle } from '../../sound';
import { ATLAS } from './atlas';
import { AwakenFx } from './bossAwaken';
import { GravityWellFx, WELL_Y } from './bossGravity';
import { BossMarks } from './bossMarks';
import { BossOrbs, MAX_ORBS, ORB_BOLT, ORB_FORK } from './bossOrbs';
import { FACE_CAMERA, FACE_DIGIT_TINT, FACE_GROUND, FACE_VELOCITY, type ParticlePool, type ParticleSpec } from './particles';

/*
 * Hartlof The Bull's warnings and effects. A warning is a flat glowing shape on the ground that fills in from the
 * professor outward, and the move lands as the fill reaches its edge. Every shape has a thick soft border and a
 * soft fill, because thin lines vanish into the dither at the game's low resolution. Every warning is sized from
 * BOSS_MOVES in shared/boss.ts, the same numbers the server hits with, so a warning always matches its hit.
 * The palette is the professor's: gold and white-hot, violet for its gravity and second phase, cyan for its
 * circuitry, with 0s and 1s mixed in among the embers.
 * Everything comes from fixed pools. Nothing allocates per frame.
 */

function rgb(hex: string): readonly [number, number, number] {
  const color = new THREE.Color(hex);
  return [color.r, color.g, color.b];
}

const WHITE_HOT = rgb('#fff4d8');
const GOLD_HOT = rgb('#ffd77a');
const GOLD = rgb('#eaa63a');
const GOLD_DEEP = rgb('#6a3a08');
const VIOLET_HOT = rgb('#d9b8ff');
const VIOLET = rgb('#9a5cff');
const VIOLET_DEEP = rgb('#2c0c5a');
const CYAN_HOT = rgb('#c8f6ff');
const CYAN = rgb('#5fd8ff');
const CYAN_DEEP = rgb('#0c3a52');
const COAL = rgb('#6e2a0c');
const SMOKE = rgb('#2a2428');
const SMOKE_LIGHT = rgb('#574e58');
const DUST = rgb('#7a6850');
const DUST_DARK = rgb('#4a3e30');
const LIGHT_GOLD = new THREE.Color('#ffbf62');
const LIGHT_VIOLET = new THREE.Color('#a070ff');
const LIGHT_WHITE = new THREE.Color('#fff0d0');
const LIGHT_CYAN = new THREE.Color('#7fdcff');
/** The awakening's own colours: the red-gold of SPEC2 (#ff5a1e to #ffd27a), and its embers. */
const RED_HOT = rgb('#ff5a1e');
const RED_GOLD = rgb('#ffd27a');
const RED_DEEP = rgb('#5a0e04');
const FIRE_WHITE = rgb('#fff1c8');
const LIGHT_RED = new THREE.Color('#ff6a2a');
const AWAKEN_RING_A = new THREE.Vector3(1.8, 0.36, 0.06);
const AWAKEN_RING_B = new THREE.Vector3(2.0, 1.35, 0.52);

/** Warning colours as linear rgb, before and at the end of the fill. HDR on purpose: they're additive. */
const WARN_GOLD_A = new THREE.Vector3(1.0, 0.42, 0.08);
const WARN_GOLD_B = new THREE.Vector3(1.6, 1.05, 0.42);
const WARN_VIOLET_A = new THREE.Vector3(0.62, 0.24, 1.1);
const WARN_VIOLET_B = new THREE.Vector3(1.5, 1.2, 1.75);

const SPRITE = {
  glow: ATLAS.glow,
  embers: [ATLAS['ember-1'], ATLAS['ember-2'], ATLAS['ember-3']],
  smoke: [ATLAS['smoke-1'], ATLAS['smoke-2'], ATLAS['smoke-3'], ATLAS['smoke-4']],
  dust: [ATLAS['dust-1'], ATLAS['dust-2']],
  grit: ATLAS['dust-3'],
  streak: ATLAS['spark-streak'],
  line: ATLAS['slash-line'],
  wind: ATLAS['wind-streak'],
  shock: ATLAS.shockwave,
  ring: ATLAS.ring,
  smokeRing: ATLAS['smoke-ring'],
  crack: ATLAS.crack,
  impact: ATLAS['impact-1'],
  lightning: ATLAS.lightning,
  ray: ATLAS.ray,
};

const MAX_DECALS = 10;
const MAX_SHOTS = MAX_ORBS;
/** Warnings sit just above the ground, drawn over grass and props, since they are the warning. */
const DECAL_Y = 0.07;
const DECAL_FADE_SECONDS = 0.28;
/** A warning whose hit never arrives, as when the event is lost, gives up after this. */
const DECAL_PATIENCE = 2.5;
const FIREBALL_LOW = 1.3;
const FIREBALL_DROP = 1.8;
/** A projectile past its range with no end event from the server bursts on its own after this. */
const FIREBALL_PATIENCE = 0.4;
/** Fork shards set off low: as if they had already flown this far, so they start near body height. */
const SHARD_START_TRAVEL = 10;
/** Roughly where its horns are, from its feet: ahead of its centre and up. */
const HEAD_FORWARD = BOSS_RADIUS * 0.85;
const HEAD_Y = 3.4;
const HORN_SPREAD = 1.1;
/** How high the Stack Overflow's falling streak starts, and how long before the impact it appears. */
const STREAK_HEIGHT = 70;
const STREAK_SECONDS = 1.2;
/** Most homing orbs keep their in-flight hiss; past this many, new ones fly quietly. */
const MAX_SHOT_LOOPS = 6;

const SHAPE_STRIP = 0;
const SHAPE_DISC = 1;
const SHAPE_LANES = 2;
const SHAPE_RING = 3;
const SHAPE_SECTOR = 4;
const SHAPE_WELL = 5;
const SHAPE_SIGIL = 6;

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

const DECAL_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

// p is in meters with +y pointing the way the boss faces. e is how far inside the shape a point is, and along
// how far out from the boss it is, 0 to 1, which the fill compares with the progress of the windup.
const DECAL_FRAGMENT = /* glsl */ `
  uniform float uShape;
  uniform vec2 uSize;
  uniform vec4 uExtra;
  uniform float uProgress;
  uniform float uFade;
  uniform float uTime;
  uniform vec3 uColorA;
  uniform vec3 uColorB;
  uniform float uLock;
  uniform sampler2D tDigits;
  varying vec2 vUv;
  const float BORDER = 0.55;
  float hash(float n) { return fract(sin(n) * 43758.5453); }
  void main() {
    vec2 p = (vUv * 2.0 - 1.0) * uSize;
    float e = -1.0;
    float along = 0.0;
    if (uShape < 0.5) {
      vec2 d = uSize - abs(p);
      e = min(d.x, d.y);
      along = (p.y + uSize.y) / (2.0 * uSize.y);
    } else if (uShape < 1.5) {
      float r = length(p);
      e = uSize.x - r;
      along = r / uSize.x;
    } else if (uShape < 2.5) {
      // One lane per orb, fanned evenly round the facing, as the server fires them.
      float count = uExtra.z;
      for (int k = 0; k < 7; k++) {
        if (float(k) >= count) break;
        float a = (float(k) - (count - 1.0) * 0.5) * uExtra.x;
        vec2 dir = vec2(sin(a), cos(a));
        float forward = dot(p, dir);
        float side = abs(p.x * dir.y - p.y * dir.x);
        float inside = min(uExtra.y - side, min(forward, uSize.x - forward));
        if (inside > e) {
          e = inside;
          along = forward / uSize.x;
        }
      }
    } else if (uShape < 3.5) {
      float r = length(p);
      e = uSize.x - r;
      along = r / uSize.x;
      if (uExtra.z > 0.5) {
        // Racing outward: only the dangerous band, bright, over a faint memory of the edge.
        if (e < 0.0) discard;
        float band = 1.0 - smoothstep(uExtra.y * 0.55, uExtra.y, abs(r - uExtra.x));
        float trail = (1.0 - smoothstep(0.0, uExtra.y * 3.0, uExtra.x - r)) * step(r, uExtra.x) * 0.22;
        float rim = 1.0 - smoothstep(BORDER * 0.4, BORDER, e);
        vec3 hot = uColorB * 1.05;
        gl_FragColor = vec4(hot * (band * 1.25 + trail + rim * 0.18) * uFade, 1.0);
        return;
      }
    } else if (uShape < 4.5) {
      float r = length(p);
      float angle = abs(atan(p.x, p.y));
      e = min(uSize.x - r, (uExtra.x - angle) * max(r, 0.5));
      along = r / uSize.x;
    } else if (uShape < 5.5) {
      // Gravity Well: the pull's edge, thin and violet, with rings crawling inward, round the blast disc.
      float r = length(p);
      float pullR = uSize.x;
      float blast = uExtra.x;
      float stage = uExtra.y;
      float share = uExtra.z;
      if (r > pullR) discard;
      vec3 violet = vec3(0.55, 0.22, 1.05);
      float boundary = 1.0 - smoothstep(0.0, 0.32, abs(r - (pullR - 0.32)));
      float w = fract((r + uTime * 2.4) / 3.0);
      float crawl = pow(1.0 - abs(w * 2.0 - 1.0), 9.0) * step(blast, r);
      vec3 color = violet * (boundary * (1.0 - stage * 0.45) + crawl * (0.17 + stage * 0.12) + 0.035);
      // While it pulls, a countdown ring closes from the edge onto the blast as the collapse nears.
      float countdownR = mix(pullR, blast, share);
      color += mix(violet * 1.4, uColorB, share) * (1.0 - smoothstep(0.0, 0.4, abs(r - countdownR))) * stage;
      if (r < blast) {
        float be = blast - r;
        float edge = 1.0 - smoothstep(BORDER * 0.45, BORDER, be);
        float fill = stage > 0.5 ? 1.0 : uProgress;
        float filled = 1.0 - smoothstep(fill - 0.015, fill, r / blast);
        float beat = 0.78 + 0.22 * sin(uTime * (7.0 + share * 26.0 + uProgress * 8.0));
        vec3 hot = mix(uColorA, uColorB, max(uProgress, stage));
        color += hot * (edge * 1.05 + 0.05 + filled * (0.13 + share * 0.22)) * beat;
      }
      gl_FragColor = vec4(color * uFade, 1.0);
      return;
    } else {
      // A summoning sigil: a rim, a turning ring of glyphs and a faint heart, all brightening with progress.
      float r = length(p) / uSize.x;
      if (r > 1.0) discard;
      float rim = 1.0 - smoothstep(0.0, 0.06, abs(r - 0.93));
      float inner = 1.0 - smoothstep(0.0, 0.03, abs(r - 0.58));
      float cellF = (atan(p.y, p.x) / 6.28318 + 0.5) * 22.0 + uTime * 0.8;
      float lv = (r - 0.66) / 0.2;
      float glyph = 0.0;
      if (lv > 0.0 && lv < 1.0) {
        float digit = step(0.5, hash(floor(cellF) + floor(uTime * 4.0)));
        glyph = texture2D(tDigits, vec2((fract(cellF) * 0.8 + 0.1 + digit) * 0.5, lv)).a;
      }
      float heart = (1.0 - smoothstep(0.0, 0.45, r)) * 0.35;
      float rise = 0.25 + 0.75 * uProgress;
      vec3 color = uColorB * (rim * 1.1 + inner * 0.5 + heart) + uColorA * glyph;
      gl_FragColor = vec4(color * rise * uFade, 1.0);
      return;
    }
    if (e < 0.0) discard;
    float edge = 1.0 - smoothstep(BORDER * 0.45, BORDER, e);
    float filled = 1.0 - smoothstep(uProgress - 0.015, uProgress, along);
    float front = 1.0 - smoothstep(0.0, 0.05, abs(along - uProgress));
    float beat = 0.8 + 0.2 * sin(uTime * (6.0 + uProgress * 18.0));
    vec3 color = mix(uColorA, uColorB, uProgress);
    if (uLock > 0.0) {
      // Locked on: it pulses red-gold, fast, the last call to move.
      float pulse = 0.5 + 0.5 * sin(uTime * 20.0);
      color = mix(color, mix(vec3(1.7, 0.28, 0.08), vec3(1.9, 1.35, 0.5), pulse), uLock);
      beat = 1.0;
    }
    float light = edge * 0.95 + 0.07 + filled * 0.2 + front * 0.55 * step(uProgress, 0.995);
    gl_FragColor = vec4(color * light * beat * uFade, 1.0);
  }
`;

interface DecalUniforms {
  uShape: { value: number };
  uSize: { value: THREE.Vector2 };
  uExtra: { value: THREE.Vector4 };
  uProgress: { value: number };
  uFade: { value: number };
  uTime: { value: number };
  uColorA: { value: THREE.Vector3 };
  uColorB: { value: THREE.Vector3 };
  uLock: { value: number };
  tDigits: { value: THREE.Texture };
}

type Follow = () => { x: number; z: number } | null;

interface Decal {
  active: boolean;
  owner: number;
  move: BossMoveName;
  age: number;
  windup: number;
  /** Seconds since the move's hit, or negative before it. */
  sinceHit: number;
  /** How long it stays once the move has hit. */
  holdSeconds: number;
  closing: number;
  /** Where the boss stood at the tell; swipe, charge and fireball warnings turn around this as it tracks. */
  originX: number;
  originZ: number;
  /** A racing ring's top speed and size, once it races. */
  ringSpeed: number;
  ringMax: number;
  /** Stack Overflow: where its circle is now, whom it follows, and the server's last word on where it lands. */
  x: number;
  z: number;
  follow: Follow | null;
  lockAt: number;
  aimX: number;
  aimZ: number;
  hasAim: boolean;
  /** Seconds the server's aim wins over the drawn player after a 'bossAim'. */
  aimHold: number;
  lifted: boolean;
  mesh: THREE.Mesh;
  uniforms: DecalUniforms;
}

interface Shot {
  active: boolean;
  id: number;
  form: number;
  x: number; z: number;
  dirX: number; dirZ: number;
  speed: number;
  left: number;
  traveled: number;
  radius: number;
  age: number;
  trail: number;
  overdue: number;
  follow: Follow | null;
  turn: number;
  seed: number;
  /** Its hiss in flight, which follows it until it bursts. */
  loop: LoopHandle | null;
}

export type LightAt = (x: number, y: number, z: number, color: THREE.Color, intensity: number, decay: number) => void;

export class BossFx {
  private readonly geometry = new THREE.PlaneGeometry(2, 2);
  private readonly materials: THREE.ShaderMaterial[] = [];
  private readonly decals: Decal[] = [];
  private readonly shots: Shot[] = [];
  private readonly marksFx: BossMarks;
  private readonly gravity: GravityWellFx;
  private readonly orbs: BossOrbs;
  private readonly awaken: AwakenFx;
  private readonly meteorAt = { x: 0, y: 0, z: 0, left: 0 };
  private meteorLight = 0;
  private readonly phases = new Map<number, number>();
  private readonly lastBurst = new Map<number, number>();
  private readonly steer = { x: 0, z: 0 };
  private clock = 0;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly pool: ParticlePool,
    private readonly lightAt: LightAt,
    digits: THREE.Texture,
  ) {
    for (let i = 0; i < MAX_DECALS; i += 1) {
      const uniforms: DecalUniforms = {
        uShape: { value: 0 },
        uSize: { value: new THREE.Vector2(1, 1) },
        uExtra: { value: new THREE.Vector4() },
        uProgress: { value: 0 },
        uFade: { value: 0 },
        uTime: { value: 0 },
        uColorA: { value: new THREE.Vector3().copy(WARN_GOLD_A) },
        uColorB: { value: new THREE.Vector3().copy(WARN_GOLD_B) },
        uLock: { value: 0 },
        tDigits: { value: digits },
      };
      const material = new THREE.ShaderMaterial({
        vertexShader: DECAL_VERTEX,
        fragmentShader: DECAL_FRAGMENT,
        uniforms: uniforms as unknown as Record<string, THREE.IUniform>,
        transparent: true,
        depthWrite: false,
        depthTest: false,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
      });
      const mesh = new THREE.Mesh(this.geometry, material);
      // Flattened first, then turned to the boss's facing, so the shader's +y is the way it looks.
      mesh.rotation.order = 'YXZ';
      mesh.visible = false;
      mesh.frustumCulled = false;
      mesh.renderOrder = 17;
      scene.add(mesh);
      this.materials.push(material);
      this.decals.push({
        active: false, owner: 0, move: 'swipe', age: 0, windup: 1, sinceHit: -1, holdSeconds: 0, closing: -1, originX: 0, originZ: 0,
        ringSpeed: 0, ringMax: 0, x: 0, z: 0, follow: null, lockAt: Infinity, aimX: 0, aimZ: 0, hasAim: false, aimHold: 0, lifted: false,
        mesh, uniforms,
      });
    }
    for (let i = 0; i < MAX_SHOTS; i += 1) {
      this.shots.push({
        active: false, id: -1, form: 0, x: 0, z: 0, dirX: 0, dirZ: 1, speed: 0, left: 0, traveled: 0, radius: 1, age: 0, trail: 0,
        overdue: 0, follow: null, turn: 0, seed: Math.random(), loop: null,
      });
    }
    this.marksFx = new BossMarks(scene, digits, (x, z, radius, index) => this.markLanded(x, z, radius, index));
    this.gravity = new GravityWellFx(scene, digits);
    this.orbs = new BossOrbs(scene, digits);
    this.awaken = new AwakenFx(scene, digits);
  }

  /* ---------- Phase ---------- */

  /** The boss's phase, 1 or 2, from 'b'. Bit Bolts lanes and warning colours follow it. */
  setPhase(owner: number, phase: number): void {
    const next = phase >= 2 ? 2 : 1;
    const before = this.phases.get(owner) ?? 1;
    this.phases.set(owner, next);
    if (next === 2) {
      // Awakened, from the crash or (a late joiner) from the bar: the dust column round its body.
      this.awaken.setAwake(owner, true);
    } else if (before === 2) {
      // Back to phase 1 means the fight was reset: the awakening and its crater are over. A crater made a moment
      // ago stays, in case an older bar arrived after the crash.
      this.awaken.setAwake(owner, false);
      const age = this.awaken.craterSeconds();
      if (age < 0 || age > 1.5) this.awaken.removeCrater(owner);
    }
  }

  private phaseOf(owner: number): number {
    return this.phases.get(owner) ?? 1;
  }

  /* ---------- Warnings ---------- */

  /**
   * A windup began: lays down the warning for this move. tx, tz is the leap's landing point and every other
   * move's aim point. follow, for Stack Overflow, gives the drawn position of the player it hunts (or null).
   */
  tell(owner: number, move: BossMoveName, x: number, z: number, yaw: number, tx: number, tz: number, windup: number, follow?: Follow): void {
    this.closeWarnings(owner);
    const forwardX = Math.sin(yaw);
    const forwardZ = Math.cos(yaw);
    // Warnings with no ground decal: their tell is in the air.
    if (move === 'binaryRain') {
      this.rainCast(x, z, forwardX, forwardZ, windup);
      return;
    }
    if (move === 'forkBomb') {
      this.forkGather(x, z, forwardX, forwardZ, windup);
      return;
    }
    if (move === 'ascend') {
      // The awakening's gather: no warning on the ground yet. The warning comes with the launch (launch()).
      this.awakenGather(owner, x, z, Math.min(windup, BOSS_MOVES.ascend.gatherSeconds));
      return;
    }
    const decal = this.freeDecal();
    if (!decal) return;
    this.startDecal(decal, owner, move, x, z, windup);
    const { mesh, uniforms } = decal;
    const phase2 = this.phaseOf(owner) >= 2;
    uniforms.uColorA.value.copy(phase2 ? WARN_VIOLET_A : WARN_GOLD_A);
    uniforms.uColorB.value.copy(phase2 ? WARN_VIOLET_B : WARN_GOLD_B);
    mesh.rotation.set(-Math.PI / 2, yaw + Math.PI, 0);
    let cx = x;
    let cz = z;
    let halfX = 1;
    let halfY = 1;
    if (move === 'charge') {
      const { length, width, speed } = BOSS_MOVES.charge;
      uniforms.uShape.value = SHAPE_STRIP;
      halfX = width / 2;
      halfY = length / 2;
      cx = x + forwardX * halfY;
      cz = z + forwardZ * halfY;
      decal.holdSeconds = length / speed;
    } else if (move === 'leap') {
      uniforms.uShape.value = SHAPE_DISC;
      halfX = halfY = BOSS_MOVES.leap.landingRadius;
      cx = tx;
      cz = tz;
      decal.holdSeconds = 0;
    } else if (move === 'fireballs') {
      const { range, spreadDegrees, radius } = BOSS_MOVES.fireballs;
      uniforms.uShape.value = SHAPE_LANES;
      halfX = halfY = range;
      uniforms.uExtra.value.set(THREE.MathUtils.degToRad(spreadDegrees), radius, fireballCount(this.phaseOf(owner)), 0);
      // The server fires them from its mouth, 0.8 of its radius ahead, so the lanes fan out from there too.
      cx = x + forwardX * BOSS_RADIUS * 0.8;
      cz = z + forwardZ * BOSS_RADIUS * 0.8;
      decal.holdSeconds = 0.15;
    } else if (move === 'stomp') {
      const { ringMaxRadius, ringThickness, ringSpeed } = BOSS_MOVES.stomp;
      uniforms.uShape.value = SHAPE_RING;
      halfX = halfY = ringMaxRadius + ringThickness;
      uniforms.uExtra.value.set(0, ringThickness / 2, 0, 0);
      decal.ringSpeed = ringSpeed;
      decal.ringMax = ringMaxRadius;
      decal.holdSeconds = ringMaxRadius / ringSpeed;
    } else if (move === 'gravityWell') {
      const { pullRadius, blastRadius, pullSeconds } = BOSS_MOVES.gravityWell;
      uniforms.uShape.value = SHAPE_WELL;
      halfX = halfY = pullRadius;
      uniforms.uExtra.value.set(blastRadius, 0, 0, 0);
      uniforms.uColorA.value.set(1.0, 0.55, 0.12);
      uniforms.uColorB.value.set(1.75, 1.5, 1.05);
      // It stays through the pull as the countdown to the collapse; the pulse closes it.
      decal.holdSeconds = pullSeconds + 0.8;
      this.wellGather(x, z, windup);
    } else if (move === 'meteorDive') {
      uniforms.uShape.value = SHAPE_DISC;
      halfX = halfY = BOSS_MOVES.meteorDive.impactRadius;
      // Starts on the player it hunts, from the server's aim point.
      cx = Number.isFinite(tx) ? tx : x;
      cz = Number.isFinite(tz) ? tz : z;
      decal.x = cx;
      decal.z = cz;
      decal.aimX = cx;
      decal.aimZ = cz;
      decal.hasAim = true;
      decal.follow = follow ?? null;
      decal.lockAt = Math.max(0, decal.windup - BOSS_MOVES.meteorDive.lockSeconds);
      decal.holdSeconds = 0;
      uniforms.uColorA.value.copy(WARN_GOLD_A);
      uniforms.uColorB.value.copy(WARN_GOLD_B);
      this.diveCrouch(x, z);
    } else {
      const { reach, arcDegrees } = BOSS_MOVES.swipe;
      uniforms.uShape.value = SHAPE_SECTOR;
      halfX = halfY = reach;
      uniforms.uExtra.value.set(THREE.MathUtils.degToRad(arcDegrees / 2), 0, 0, 0);
      decal.holdSeconds = 0;
    }
    uniforms.uSize.value.set(halfX, halfY);
    mesh.scale.set(halfX, halfY, 1);
    mesh.position.set(cx, DECAL_Y, cz);
    mesh.visible = true;
  }

  /**
   * Turns this boss's aimed warning (swipe, charge, fireballs) to its current yaw. The server tracks the target
   * during a windup and stops just before the hit, so following the drawn body keeps the warning honest.
   */
  aim(owner: number, yaw: number): void {
    for (const decal of this.decals) {
      if (!decal.active || decal.owner !== owner || decal.sinceHit >= 0 || decal.closing >= 0) continue;
      if (decal.move !== 'swipe' && decal.move !== 'charge' && decal.move !== 'fireballs') continue;
      const forwardX = Math.sin(yaw);
      const forwardZ = Math.cos(yaw);
      const ahead = decal.move === 'charge' ? BOSS_MOVES.charge.length / 2 : decal.move === 'fireballs' ? BOSS_RADIUS * 0.8 : 0;
      decal.mesh.rotation.set(-Math.PI / 2, yaw + Math.PI, 0);
      decal.mesh.position.set(decal.originX + forwardX * ahead, DECAL_Y, decal.originZ + forwardZ * ahead);
    }
  }

  /**
   * The server moved a move's aim point ('bossAim'): Stack Overflow's landing circle goes there. The last one
   * comes as it locks, lockSeconds before the impact.
   */
  aimAt(owner: number, move: BossMoveName, tx: number, tz: number): void {
    if (!Number.isFinite(tx) || !Number.isFinite(tz)) return;
    for (const decal of this.decals) {
      if (!decal.active || decal.owner !== owner || decal.move !== move || decal.sinceHit >= 0 || decal.closing >= 0) continue;
      decal.aimX = tx;
      decal.aimZ = tz;
      decal.hasAim = true;
      decal.aimHold = 0.2;
    }
  }

  /** Fades out every warning of this boss still waiting for its hit, as when its stance breaks. */
  clear(owner: number): void {
    this.closeWarnings(owner);
    // The awakening's warning goes too; its crater and the awakened column stay until reset().
    this.awaken.clear(owner);
  }

  /**
   * Everything of this boss goes: warnings, racing rings, falling marks and an open well. For its death, a fight
   * that ended with nobody left, or the boss leaving view. Phase goes back to 1.
   */
  reset(owner: number): void {
    for (const decal of this.decals) {
      if (decal.active && decal.owner === owner && decal.closing < 0) decal.closing = 0;
    }
    this.marksFx.cancel(owner);
    this.gravity.close(owner);
    this.phases.delete(owner);
    this.awaken.reset(owner);
  }

  private closeWarnings(owner: number): void {
    for (const decal of this.decals) {
      if (decal.active && decal.owner === owner && decal.closing < 0 && decal.sinceHit < 0) decal.closing = 0;
    }
  }

  /* ---------- Moves landing ---------- */

  /** A move's hit moment. Closes its warning and plays the burst of particles that goes with it. */
  hit(owner: number, move: BossMoveName, x: number, z: number, yaw: number, size: number): void {
    for (const decal of this.decals) {
      if (decal.active && decal.owner === owner && decal.move === move && decal.sinceHit < 0 && decal.closing < 0) {
        decal.sinceHit = 0;
        decal.uniforms.uProgress.value = 1;
        if (move === 'stomp') decal.uniforms.uExtra.value.z = 1;
        if (move === 'gravityWell') {
          decal.uniforms.uExtra.value.y = 1;
          decal.mesh.position.set(x, DECAL_Y, z);
        }
      }
    }
    if (move === 'swipe') this.swipe(x, z, yaw, size);
    else if (move === 'charge') this.chargeStart(x, z, yaw, size);
    else if (move === 'leap') this.landing(x, z, size);
    else if (move === 'stomp') this.stomp(x, z, size);
    else if (move === 'fireballs') this.boltCast(x, z, yaw);
    else if (move === 'gravityWell') this.wellOpen(owner, x, z, size);
    else if (move === 'binaryRain') this.rainRelease(x, z, yaw);
    else if (move === 'ascend') this.awakenCrash(owner, x, z, size);
    else if (move === 'meteorDive') this.diveImpact(owner, x, z, size);
    else if (move === 'forkBomb') this.forkRelease(x, z, yaw);
  }

  /** A wide burning arc in front of it, swept across, with gold 0s and 1s flung off the horns. */
  private swipe(x: number, z: number, yaw: number, size: number): void {
    const { reach, arcDegrees } = BOSS_MOVES.swipe;
    const half = THREE.MathUtils.degToRad(arcDegrees / 2);
    const s = this.pool.reset();
    s.face = FACE_VELOCITY;
    s.sprite = SPRITE.line;
    s.additive = 1;
    s.ignoreFog = true;
    s.fadeOut = 0.3;
    const count = 18;
    for (let i = 0; i < count; i += 1) {
      const t = i / (count - 1);
      // Right to left across its face, in order, so it reads as one sweep.
      const angle = yaw + half - t * half * 2;
      const radius = reach * rand(0.62, 0.82);
      s.x = x + Math.sin(angle) * radius;
      s.z = z + Math.cos(angle) * radius;
      s.y = size * rand(0.32, 0.5);
      // Along the arc, the way the horns travel.
      s.vx = -Math.cos(angle) * 9;
      s.vz = Math.sin(angle) * 9;
      s.vy = 0;
      s.drag = 6;
      s.delay = t * 0.12;
      s.size = 0.5;
      s.endSize = 0.25;
      s.aspect = 7;
      s.life = 0.26;
      s.alpha = 0.95;
      paint(s, WHITE_HOT, GOLD_DEEP);
      this.pool.emit();
      s.size = 0.9;
      s.endSize = 0.5;
      s.aspect = 4;
      s.life = 0.42;
      s.alpha = 0.4;
      paint(s, GOLD, VIOLET_DEEP);
      this.pool.emit();
    }
    for (let i = 0; i < 10; i += 1) {
      const t = i / 9;
      const angle = yaw + half - t * half * 2;
      const radius = reach * rand(0.55, 0.95);
      this.digit(
        x + Math.sin(angle) * radius, size * rand(0.25, 0.5), z + Math.cos(angle) * radius,
        -Math.cos(angle) * rand(2, 5), rand(0.5, 2.5), Math.sin(angle) * rand(2, 5), rand(0.5, 0.9), 0.16, i % 3 === 0 ? CYAN_HOT : GOLD_HOT, GOLD_DEEP, t * 0.12,
      );
    }
    this.embers(x + Math.sin(yaw) * reach * 0.6, z + Math.cos(yaw) * reach * 0.6, reach * 0.6, size * 0.4, 14);
    this.dustRing(x + Math.sin(yaw) * reach * 0.55, z + Math.cos(yaw) * reach * 0.55, reach * 0.5, 10, 1.6, 2.2);
    this.lightAt(x + Math.sin(yaw) * reach * 0.6, size * 0.45, z + Math.cos(yaw) * reach * 0.6, LIGHT_GOLD, 9, 9);
  }

  /** It breaks into a run: a cloud thrown back from its hooves. */
  private chargeStart(x: number, z: number, yaw: number, size: number): void {
    this.dustRing(x - Math.sin(yaw) * size * 0.4, z - Math.cos(yaw) * size * 0.4, size * 0.5, 14, 2.8, 2.6);
    this.shockRing(x, z, size * 0.5, size * 2.2, 0.35, 0.5);
  }

  /** Call every frame while it charges: a dust wake, wind past its flanks, sparks and shed glyphs. */
  chargeTrail(x: number, z: number, yaw: number, size: number, everyHalf: boolean): void {
    const forwardX = Math.sin(yaw);
    const forwardZ = Math.cos(yaw);
    const sideX = forwardZ;
    const sideZ = -forwardX;
    const s = this.pool.reset();
    s.fadeIn = 0.08;
    s.fadeOut = 0.3;
    s.drag = 2.6;
    s.gravity = -0.2;
    for (let i = 0; i < 2; i += 1) {
      const side = rand(-0.45, 0.45) * size;
      s.sprite = pick(SPRITE.dust);
      s.x = x - forwardX * size * 0.45 + sideX * side;
      s.z = z - forwardZ * size * 0.45 + sideZ * side;
      s.y = rand(0.3, 0.8);
      s.vx = -forwardX * rand(1, 3) + sideX * side * 0.4;
      s.vz = -forwardZ * rand(1, 3) + sideZ * side * 0.4;
      s.vy = rand(0.3, 1);
      s.size = rand(1.2, 1.9);
      s.endSize = s.size * 2.6;
      s.rotation = rand(0, 6.28);
      s.life = rand(0.9, 1.5);
      s.alpha = rand(0.28, 0.42);
      paint(s, DUST, DUST_DARK);
      this.pool.emit();
    }
    if (!everyHalf) return;
    // Streaks of air sliding back along both flanks.
    s.face = FACE_VELOCITY;
    s.sprite = SPRITE.wind;
    s.additive = 1;
    s.gravity = 0;
    s.drag = 1;
    s.fadeIn = 0.1;
    s.fadeOut = 0.4;
    for (let i = 0; i < 2; i += 1) {
      const side = (i === 0 ? 1 : -1) * size * rand(0.35, 0.6);
      s.x = x + forwardX * size * 0.3 + sideX * side;
      s.z = z + forwardZ * size * 0.3 + sideZ * side;
      s.y = size * rand(0.2, 0.55);
      s.vx = -forwardX * 14;
      s.vz = -forwardZ * 14;
      s.vy = 0;
      s.size = 0.16;
      s.endSize = 0.1;
      s.aspect = 14;
      s.life = 0.28;
      s.alpha = 0.35;
      paint(s, SMOKE_LIGHT, SMOKE);
      this.pool.emit();
    }
    // Sparks where the hooves strike.
    s.sprite = SPRITE.streak;
    s.ignoreFog = true;
    s.gravity = 9;
    s.drag = 2.4;
    s.fadeIn = 0;
    s.fadeOut = 0.45;
    s.minPixels = 1;
    for (let i = 0; i < 3; i += 1) {
      const side = rand(-0.35, 0.35) * size;
      s.x = x + forwardX * size * rand(-0.3, 0.3) + sideX * side;
      s.z = z + forwardZ * size * rand(-0.3, 0.3) + sideZ * side;
      s.y = 0.15;
      s.vx = -forwardX * rand(2, 5) + rand(-1.5, 1.5);
      s.vz = -forwardZ * rand(2, 5) + rand(-1.5, 1.5);
      s.vy = rand(1.5, 4);
      s.size = 0.06;
      s.endSize = 0.03;
      s.aspect = 7;
      s.life = rand(0.25, 0.5);
      s.alpha = 1;
      paint(s, GOLD_HOT, COAL);
      this.pool.emit();
    }
    // A glyph or two shed off its back, hanging in its wake.
    const side = rand(-0.4, 0.4) * size;
    this.digit(
      x - forwardX * size * 0.3 + sideX * side, size * rand(0.4, 0.7), z - forwardZ * size * 0.3 + sideZ * side,
      -forwardX * rand(0.5, 1.5), rand(0.3, 1), -forwardZ * rand(0.5, 1.5), rand(0.6, 1), 0.15, Math.random() < 0.5 ? CYAN_HOT : GOLD_HOT, VIOLET_DEEP,
    );
  }

  /** The charge ran into something solid. */
  wallBurst(x: number, z: number, yaw: number, size: number): void {
    const fx = x + Math.sin(yaw) * size * 0.5;
    const fz = z + Math.cos(yaw) * size * 0.5;
    this.dustRing(fx, fz, size * 0.4, 16, 4, 3);
    this.debris(fx, fz, size * 0.3, 18, 6);
    this.sparkBurst(fx, size * 0.35, fz, 22, 9);
    this.digitBurst(fx, size * 0.4, fz, 10, 5, GOLD_HOT, GOLD_DEEP);
    this.flash(fx, size * 0.35, fz, size * 0.6, 0.12);
    this.lightAt(fx, size * 0.4, fz, LIGHT_GOLD, 12, 6);
  }

  /** It leaves the ground for a leap. */
  takeOff(x: number, z: number, size: number): void {
    this.dustRing(x, z, size * 0.5, 16, 3.4, 2.8);
    this.debris(x, z, size * 0.4, 8, 4);
  }

  /** It comes down from a leap: one of the biggest things it does. */
  private landing(x: number, z: number, size: number): void {
    const radius = BOSS_MOVES.leap.landingRadius;
    this.flash(x, 1.2, z, radius * 1.2, 0.16);
    this.shockRing(x, z, radius * 0.3, radius * 2.6, 0.45, 1);
    this.shockRing(x, z, radius * 0.2, radius * 3.4, 0.6, 0.55, VIOLET, VIOLET_DEEP);
    this.scorch(x, z, radius * 1.5, 3.4);
    this.dustRing(x, z, radius * 0.7, 26, 6.5, 3.4);
    this.debris(x, z, radius * 0.6, 34, 9);
    this.embers(x, z, radius, 0.2, 36);
    this.digitBurst(x, 0.6, z, 16, 7, GOLD_HOT, GOLD_DEEP);
    this.sparkBurst(x, 0.4, z, 26, 10);
    this.lightAt(x, size * 0.5, z, LIGHT_GOLD, 22, 3);
  }

  /** The stomp's ring, as fire and dust running outward at exactly the speed of the dangerous band. */
  private stomp(x: number, z: number, size: number): void {
    const { ringMaxRadius, ringSpeed } = BOSS_MOVES.stomp;
    this.flash(x, 1, z, size * 0.8, 0.14);
    this.scorch(x, z, size * 1.1, 2.6);
    this.shockRing(x, z, size * 0.3, size * 1.6, 0.4, 0.8);
    this.ringParticles(x, z, ringMaxRadius, ringSpeed, 44, GOLD_HOT, GOLD_DEEP);
    this.lightAt(x, size * 0.4, z, LIGHT_GOLD, 16, 3);
  }

  /** Light and dust riding a ring's dangerous band out to its edge. */
  private ringParticles(x: number, z: number, maxRadius: number, speed: number, count: number, hot: readonly number[], deep: readonly number[]): void {
    const life = maxRadius / speed;
    const s = this.pool.reset();
    s.fadeIn = 0.05;
    s.fadeOut = 0.6;
    for (let i = 0; i < count; i += 1) {
      const angle = (i / count) * 6.283 + rand(-0.05, 0.05);
      const dirX = Math.cos(angle);
      const dirZ = Math.sin(angle);
      s.face = i % 4 === 0 ? FACE_DIGIT_TINT : FACE_CAMERA;
      s.sprite = i % 3 === 0 ? SPRITE.glow : pick(SPRITE.embers);
      s.additive = 1;
      s.ignoreFog = true;
      s.minPixels = s.face === FACE_DIGIT_TINT ? 4 : 0;
      s.x = x + dirX * 0.8;
      s.z = z + dirZ * 0.8;
      s.y = rand(0.25, 0.7);
      s.vx = dirX * speed;
      s.vz = dirZ * speed;
      s.vy = rand(0, 0.3);
      s.drag = 0;
      s.gravity = 0;
      s.size = s.face === FACE_DIGIT_TINT ? 0.3 : rand(0.7, 1.1);
      s.endSize = s.face === FACE_DIGIT_TINT ? 0.22 : 0.35;
      s.rotation = s.face === FACE_DIGIT_TINT ? 0 : rand(0, 6.28);
      s.life = life;
      s.alpha = 0.9;
      paint(s, hot, deep);
      this.pool.emit();
      // Dust thrown up behind it, which covers rather than glows.
      if (i % 2 === 0) {
        s.face = FACE_CAMERA;
        s.minPixels = 0;
        s.sprite = pick(SPRITE.dust);
        s.additive = 0;
        s.ignoreFog = false;
        s.y = rand(0.4, 1);
        s.vx = dirX * speed * 0.94;
        s.vz = dirZ * speed * 0.94;
        s.vy = rand(0.2, 0.8);
        s.size = rand(1.1, 1.6);
        s.endSize = s.size * 1.8;
        s.alpha = 0.34;
        paint(s, DUST, DUST_DARK);
        this.pool.emit();
      }
    }
  }

  /** The snort before the bolts fly: a puff of gold sparks and smoke from the nose. */
  snort(x: number, y: number, z: number, dirX: number, dirZ: number): void {
    this.flash(x, y, z, 1.6, 0.1);
    const s = this.pool.reset();
    s.fadeIn = 0.04;
    s.fadeOut = 0.4;
    s.drag = 2.4;
    for (let i = 0; i < 10; i += 1) {
      s.sprite = i < 5 ? pick(SPRITE.embers) : pick(SPRITE.smoke);
      s.additive = i < 5 ? 1 : 0;
      s.ignoreFog = i < 5;
      s.x = x; s.y = y; s.z = z;
      s.vx = dirX * rand(3, 7) + rand(-1, 1);
      s.vz = dirZ * rand(3, 7) + rand(-1, 1);
      s.vy = rand(0.2, 1.4);
      s.gravity = i < 5 ? 1.5 : -0.4;
      s.size = i < 5 ? rand(0.2, 0.35) : rand(0.8, 1.2);
      s.endSize = i < 5 ? 0.05 : s.size * 2.4;
      s.rotation = rand(0, 6.28);
      s.life = i < 5 ? rand(0.4, 0.8) : rand(0.9, 1.5);
      s.alpha = i < 5 ? 1 : 0.4;
      if (i < 5) paint(s, GOLD_HOT, VIOLET_DEEP);
      else paint(s, SMOKE_LIGHT, SMOKE);
      this.pool.emit();
    }
    this.lightAt(x, y, z, LIGHT_GOLD, 8, 8);
  }

  /** Bit Bolts leave its mouth: a ring of light and a spray of digits. */
  private boltCast(x: number, z: number, yaw: number): void {
    const hx = x + Math.sin(yaw) * HEAD_FORWARD;
    const hz = z + Math.cos(yaw) * HEAD_FORWARD;
    this.flash(hx, HEAD_Y * 0.8, hz, 2.6, 0.12, WHITE_HOT, VIOLET);
    this.digitBurst(hx, HEAD_Y * 0.8, hz, 10, 4, VIOLET_HOT, GOLD_DEEP);
    this.lightAt(hx, HEAD_Y, hz, LIGHT_VIOLET, 10, 7);
  }

  /* ---------- Gravity Well ---------- */

  /** The windup: dark violet motes drift in from the whole pull area and gather under it. */
  private wellGather(x: number, z: number, windup: number): void {
    const { pullRadius } = BOSS_MOVES.gravityWell;
    const s = this.pool.reset();
    s.additive = 1;
    s.ignoreFog = true;
    s.fadeIn = 0.2;
    s.fadeOut = 0.6;
    s.minPixels = 2;
    for (let i = 0; i < 46; i += 1) {
      const angle = rand(0, 6.283);
      const far = pullRadius * rand(0.45, 1);
      const life = rand(0.7, 1.1);
      s.face = i % 3 === 0 ? FACE_DIGIT_TINT : FACE_CAMERA;
      s.sprite = SPRITE.glow;
      s.x = x + Math.cos(angle) * far;
      s.z = z + Math.sin(angle) * far;
      s.y = rand(0.3, 2.4);
      // Moves most of the way in over its life.
      s.vx = -Math.cos(angle) * far * 0.75 / life;
      s.vz = -Math.sin(angle) * far * 0.75 / life;
      s.vy = rand(0, 0.6);
      s.drag = 0;
      s.size = s.face === FACE_DIGIT_TINT ? 0.3 : rand(0.25, 0.45);
      s.endSize = s.size * 0.6;
      s.life = life;
      s.delay = rand(0, Math.max(0, windup - life * 0.7));
      s.alpha = 0.9;
      paint(s, s.face === FACE_DIGIT_TINT ? VIOLET_HOT : VIOLET, VIOLET_DEEP);
      this.pool.emit();
    }
  }

  /** The well opens: it slams down, and the singularity and its vortex appear over the spot. */
  private wellOpen(owner: number, x: number, z: number, size: number): void {
    const { pullRadius, pullSeconds } = BOSS_MOVES.gravityWell;
    this.gravity.open(owner, x, z, pullSeconds, pullRadius);
    this.flash(x, WELL_Y, z, 6, 0.2, VIOLET_HOT, VIOLET_DEEP);
    this.shockRing(x, z, size * 0.4, size * 2.4, 0.45, 0.9, VIOLET, VIOLET_DEEP);
    this.dustRing(x, z, size * 0.5, 18, 3.6, 3);
    this.debris(x, z, size * 0.4, 14, 5);
    this.lightAt(x, 5, z, LIGHT_VIOLET, 18, 1.2);
  }

  /**
   * A move's later blow ('bossPulse'): the Gravity Well collapsing on x, z with this blast radius. Radius 0 is
   * a cancelled well fizzling out, which hurts no one.
   */
  pulse(owner: number, move: BossMoveName, x: number, z: number, radius: number): void {
    for (const decal of this.decals) {
      if (decal.active && decal.owner === owner && decal.move === move && decal.closing < 0) decal.closing = 0;
    }
    this.gravity.close(owner);
    if (!(radius > 0)) {
      // A fizzle: the dark core sputters out in a small puff of violet digits.
      this.flash(x, WELL_Y, z, 2.2, 0.14, VIOLET_HOT, VIOLET_DEEP);
      this.digitBurst(x, WELL_Y, z, 14, 3, VIOLET_HOT, VIOLET_DEEP);
      this.smokePuff(x, 1.8, z, 6, 1.4);
      this.lightAt(x, WELL_Y, z, LIGHT_VIOLET, 6, 6);
      return;
    }
    // Implosion: light rushes into the core, then the blast throws a gold ring out to its edge.
    const s = this.pool.reset();
    s.additive = 1;
    s.ignoreFog = true;
    s.face = FACE_VELOCITY;
    s.sprite = SPRITE.streak;
    s.fadeOut = 0.5;
    for (let i = 0; i < 24; i += 1) {
      const angle = (i / 24) * 6.283;
      s.x = x + Math.cos(angle) * radius * 0.9;
      s.z = z + Math.sin(angle) * radius * 0.9;
      s.y = rand(0.6, 3);
      s.vx = -Math.cos(angle) * radius * 0.9 / 0.14;
      s.vz = -Math.sin(angle) * radius * 0.9 / 0.14;
      s.vy = (WELL_Y - s.y) / 0.14;
      s.size = 0.12;
      s.endSize = 0.08;
      s.aspect = 9;
      s.life = 0.14;
      s.alpha = 1;
      paint(s, VIOLET_HOT, VIOLET);
      this.pool.emit();
    }
    this.flash(x, WELL_Y, z, radius * 1.4, 0.2, WHITE_HOT, VIOLET);
    this.raceRing(owner, move, x, z, radius, radius / 0.22, 1.2, WARN_GOLD_A, WARN_GOLD_B);
    this.shockRing(x, z, radius * 0.3, radius * 2.3, 0.4, 1);
    this.shockRing(x, z, radius * 0.2, radius * 3, 0.55, 0.6, VIOLET, VIOLET_DEEP);
    this.scorch(x, z, radius * 1.3, 3.2);
    this.debris(x, z, radius * 0.4, 26, 8);
    this.dustRing(x, z, radius * 0.6, 22, 6, 3.2);
    this.digitBurst(x, 1.5, z, 26, 9, GOLD_HOT, VIOLET_DEEP);
    this.sparkBurst(x, 1, z, 24, 11);
    this.lightAt(x, 2, z, LIGHT_GOLD, 24, 2.6);
  }

  /** Call per frame for each player being pulled: a cheap streak of light sliding toward the well. */
  dragged(x: number, z: number, toX: number, toZ: number): void {
    if (Math.random() > 0.55) return;
    let dx = toX - x;
    let dz = toZ - z;
    const length = Math.hypot(dx, dz);
    if (length < 0.5) return;
    dx /= length;
    dz /= length;
    const s = this.pool.reset();
    s.face = FACE_VELOCITY;
    s.sprite = SPRITE.wind;
    s.additive = 1;
    s.ignoreFog = true;
    s.minPixels = 1;
    s.x = x + rand(-0.6, 0.6);
    s.y = rand(0.3, 1.7);
    s.z = z + rand(-0.6, 0.6);
    s.vx = dx * 7;
    s.vz = dz * 7;
    s.drag = 1.5;
    s.size = 0.1;
    s.endSize = 0.06;
    s.aspect = 10;
    s.life = 0.25;
    s.fadeIn = 0.15;
    s.fadeOut = 0.4;
    s.alpha = 0.8;
    paint(s, Math.random() < 0.6 ? VIOLET_HOT : GOLD_HOT, VIOLET_DEEP);
    this.pool.emit();
    if (Math.random() < 0.15) this.digit(x, rand(0.5, 1.6), z, dx * 4, 0.2, dz * 4, 0.35, 0.14, VIOLET_HOT, VIOLET_DEEP);
  }

  /* ---------- Binary Rain ---------- */

  /** The windup: a column of glyphs streams up from its horns into the sky. */
  private rainCast(x: number, z: number, forwardX: number, forwardZ: number, windup: number): void {
    const hx = x + forwardX * HEAD_FORWARD * 0.8;
    const hz = z + forwardZ * HEAD_FORWARD * 0.8;
    const s = this.pool.reset();
    s.face = FACE_DIGIT_TINT;
    s.additive = 0.95;
    s.ignoreFog = true;
    s.minPixels = 4;
    s.fadeIn = 0.1;
    s.fadeOut = 0.55;
    for (let i = 0; i < 64; i += 1) {
      const t = i / 63;
      s.x = hx + rand(-0.6, 0.6);
      s.y = HEAD_Y + rand(0, 0.6);
      s.z = hz + rand(-0.6, 0.6);
      s.vx = rand(-0.8, 0.8);
      s.vy = rand(15, 22);
      s.vz = rand(-0.8, 0.8);
      s.drag = 0.2;
      s.size = rand(0.28, 0.42);
      s.endSize = s.size * 0.7;
      s.life = rand(1, 1.4);
      s.delay = t * windup * 0.92;
      s.alpha = 1;
      paint(s, i % 3 === 0 ? CYAN_HOT : i % 3 === 1 ? GOLD_HOT : WHITE_HOT, i % 2 === 0 ? VIOLET : GOLD_DEEP);
      this.pool.emit();
    }
    // A glow building at the horns over the windup.
    s.face = FACE_CAMERA;
    s.sprite = SPRITE.glow;
    s.additive = 1;
    s.minPixels = 0;
    for (let i = 0; i < 5; i += 1) {
      s.x = hx; s.y = HEAD_Y + 0.3; s.z = hz;
      s.vx = s.vy = s.vz = 0;
      s.drag = 0;
      s.size = 1.2 + i * 0.5;
      s.endSize = s.size * 1.1;
      s.life = windup * 0.28;
      s.delay = (i / 5) * windup;
      s.fadeIn = 0.3;
      s.alpha = 0.55;
      paint(s, GOLD_HOT, CYAN);
      this.pool.emit();
    }
    this.lightAt(hx, HEAD_Y + 1, hz, LIGHT_CYAN, 10, 0.8);
  }

  /** The hit: a last burst of glyphs leaves its horns. The marks follow in 'bossMarks'. */
  private rainRelease(x: number, z: number, yaw: number): void {
    const hx = x + Math.sin(yaw) * HEAD_FORWARD * 0.8;
    const hz = z + Math.cos(yaw) * HEAD_FORWARD * 0.8;
    this.flash(hx, HEAD_Y + 0.5, hz, 4, 0.16, WHITE_HOT, CYAN);
    const s = this.pool.reset();
    s.face = FACE_DIGIT_TINT;
    s.additive = 0.95;
    s.ignoreFog = true;
    s.minPixels = 4;
    s.fadeOut = 0.5;
    for (let i = 0; i < 24; i += 1) {
      s.x = hx; s.y = HEAD_Y + 0.5; s.z = hz;
      s.vx = rand(-4, 4);
      s.vy = rand(20, 30);
      s.vz = rand(-4, 4);
      s.drag = 0.3;
      s.size = 0.4;
      s.endSize = 0.3;
      s.life = rand(0.8, 1.2);
      s.alpha = 1;
      paint(s, WHITE_HOT, CYAN);
      this.pool.emit();
    }
    this.lightAt(hx, HEAD_Y + 1, hz, LIGHT_WHITE, 14, 4);
  }

  /**
   * Glyphs falling on marked spots ('bossMarks'): points are x, z pairs; mark i lands delay + i * stagger
   * seconds after this call. Each gets a binary circle that fills over its own delay and a column of light that
   * slams down as it lands. onLand runs as each lands, for its sound.
   */
  marks(owner: number, points: readonly number[], delay: number, stagger: number, radius: number, onLand?: (x: number, z: number) => void): void {
    this.marksFx.add(owner, points, delay, stagger, radius, onLand);
  }

  private markLanded(x: number, z: number, radius: number, index: number): void {
    this.flash(x, 1, z, radius * 1.4, 0.1, WHITE_HOT, GOLD);
    this.digitBurst(x, 0.5, z, 7, 4.5, index % 2 === 0 ? GOLD_HOT : CYAN_HOT, GOLD_DEEP);
    this.sparkBurst(x, 0.3, z, 6, 7);
    const s = this.pool.reset();
    s.face = FACE_GROUND;
    s.sprite = SPRITE.crack;
    s.additive = 1;
    s.x = x; s.y = 0.06; s.z = z;
    s.size = s.endSize = radius * 1.5;
    s.rotation = rand(0, 6.283);
    s.life = 2.2;
    s.fadeOut = 0.3;
    s.alpha = 0.7;
    paint(s, GOLD_HOT, GOLD_DEEP);
    this.pool.emit();
    // Lights are few and shared: every third mark, so a big rain doesn't take them all.
    if (index % 3 === 0) this.lightAt(x, 1.5, z, LIGHT_GOLD, 9, 6);
  }

  /* ---------- The awakening (Root Access, the change to phase 2) ---------- */

  /**
   * The gather (tell 'ascend', seconds on the ground before the launch): cracks spreading under its hooves, glyph
   * dust spiralling in from far round it (bossAwaken.ts), embers and digits rising off it like heat, and a glow
   * building round its body.
   */
  private awakenGather(owner: number, x: number, z: number, seconds: number): void {
    this.awaken.gather(owner, x, z, seconds);
    const s = this.pool.reset();
    s.face = FACE_DIGIT_TINT;
    s.additive = 0.95;
    s.ignoreFog = true;
    s.minPixels = 4;
    s.fadeIn = 0.15;
    s.fadeOut = 0.5;
    for (let i = 0; i < 56; i += 1) {
      const t = i / 55;
      const angle = rand(0, 6.283);
      const far = rand(1.5, 5);
      s.x = x + Math.cos(angle) * far;
      s.y = rand(0.1, 1.5);
      s.z = z + Math.sin(angle) * far;
      s.vx = -Math.cos(angle) * 0.4;
      s.vy = rand(2.5, 5) * (0.6 + t);
      s.vz = -Math.sin(angle) * 0.4;
      s.drag = 0.3;
      s.size = rand(0.25, 0.42);
      s.endSize = s.size * 0.6;
      s.life = rand(0.9, 1.4);
      s.delay = t * t * seconds * 0.95;
      s.alpha = 1;
      paint(s, t < 0.5 ? GOLD_HOT : RED_GOLD, t < 0.5 ? GOLD_DEEP : RED_DEEP);
      this.pool.emit();
    }
    // Dust and embers dragged in across the ground toward it.
    s.face = FACE_CAMERA;
    s.minPixels = 0;
    for (let i = 0; i < 36; i += 1) {
      const angle = rand(0, 6.283);
      const far = rand(8, 14);
      const life = rand(0.8, 1.2);
      const ember = i % 3 === 0;
      s.sprite = ember ? pick(SPRITE.embers) : pick(SPRITE.dust);
      s.additive = ember ? 1 : 0;
      s.ignoreFog = ember;
      s.x = x + Math.cos(angle) * far;
      s.y = rand(0.2, 0.9);
      s.z = z + Math.sin(angle) * far;
      s.vx = -Math.cos(angle) * far * 0.8 / life;
      s.vz = -Math.sin(angle) * far * 0.8 / life;
      s.vy = ember ? rand(0.5, 2) : rand(0, 0.4);
      s.drag = 0;
      s.gravity = 0;
      s.size = ember ? rand(0.12, 0.22) : rand(0.9, 1.5);
      s.endSize = ember ? 0.05 : s.size * 1.6;
      s.rotation = rand(0, 6.28);
      s.life = life;
      s.delay = rand(0, Math.max(0, seconds - life * 0.8));
      s.fadeIn = 0.25;
      s.fadeOut = 0.5;
      s.alpha = ember ? 1 : 0.3;
      if (ember) paint(s, RED_GOLD, RED_DEEP);
      else paint(s, DUST, DUST_DARK);
      this.pool.emit();
    }
    // A glow swelling round its body as the power builds.
    s.face = FACE_CAMERA;
    s.sprite = SPRITE.glow;
    s.additive = 1;
    s.ignoreFog = true;
    s.gravity = 0;
    s.drag = 0;
    for (let i = 0; i < 6; i += 1) {
      s.x = x; s.y = 3.6; s.z = z;
      s.vx = s.vy = s.vz = 0;
      s.size = 6 + i * 1.4;
      s.endSize = s.size * 1.15;
      s.life = seconds * 0.3;
      s.delay = (i / 6) * seconds;
      s.fadeIn = 0.35;
      s.fadeOut = 0.6;
      s.alpha = 0.22 + i * 0.04;
      paint(s, RED_GOLD, RED_HOT);
      this.pool.emit();
    }
    this.dustRing(x, z, 3, 18, 3.4, 2.6);
    this.lightAt(x, 4, z, LIGHT_RED, 10, 0.7);
  }

  /**
   * 'bossLaunch': it leapt straight up from x, z. A pillar of white-gold light bursts up there and fades over
   * 1.2 s, with a shock ring and dust; and at tx, tz the red-gold warning grows over seconds (the blast's radius
   * and its outer ring), with a fiery streak falling onto it in the last moments. The crash is hit('ascend').
   */
  launch(owner: number, x: number, z: number, tx: number, tz: number, seconds: number, radius: number, outer: number): void {
    if (![x, z, tx, tz].every(Number.isFinite)) return;
    const { impactRadius, outerRadius } = BOSS_MOVES.ascend;
    const r = Number.isFinite(radius) && radius > 0 ? radius : impactRadius;
    const r2 = Number.isFinite(outer) && outer > r ? outer : outerRadius;
    this.closeWarnings(owner);
    this.awaken.launch(owner, x, z, tx, tz, Number.isFinite(seconds) ? seconds : BOSS_MOVES.ascend.windupSeconds - BOSS_MOVES.ascend.gatherSeconds, r, r2);
    this.flash(x, 3, z, 14, 0.25, WHITE_HOT, GOLD);
    this.shockRing(x, z, 2, 30, 0.45, 1, GOLD_HOT, RED_DEEP);
    this.shockRing(x, z, 1, 22, 0.7, 0.6, RED_GOLD, RED_DEEP);
    this.dustRing(x, z, 4, 32, 9, 4.2);
    this.debris(x, z, 3, 26, 9);
    this.sparkBurst(x, 0.5, z, 24, 12);
    const s = this.pool.reset();
    s.face = FACE_DIGIT_TINT;
    s.additive = 0.95;
    s.ignoreFog = true;
    s.minPixels = 4;
    s.fadeOut = 0.5;
    for (let i = 0; i < 56; i += 1) {
      const angle = rand(0, 6.283);
      const far = rand(0, 2.2);
      s.x = x + Math.cos(angle) * far;
      s.y = rand(0.5, 5);
      s.z = z + Math.sin(angle) * far;
      s.vx = Math.cos(angle) * rand(0, 1);
      s.vy = rand(45, 100);
      s.vz = Math.sin(angle) * rand(0, 1);
      s.drag = 1.4;
      s.size = rand(0.4, 0.6);
      s.endSize = 0.3;
      s.life = rand(0.8, 1.5);
      s.delay = rand(0, 0.45);
      s.alpha = 1;
      paint(s, i % 3 === 0 ? WHITE_HOT : i % 3 === 1 ? GOLD_HOT : RED_GOLD, RED_DEEP);
      this.pool.emit();
    }
    this.lightAt(x, 4, z, LIGHT_WHITE, 26, 1.6);
  }

  /** The awakening's crater at x, z. Idempotent: the same spot again does nothing. reset() removes it. */
  crater(owner: number, x: number, z: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return;
    this.awaken.crater(owner, x, z, BOSS_MOVES.ascend.impactRadius);
  }

  /** Where the boss's body is drawn, every frame, so its awakened dust column follows it. creatures.ts calls this. */
  bossAt(owner: number, x: number, z: number, visible: boolean): void {
    this.awaken.follow(owner, x, z, visible);
  }

  /**
   * The crash ('bossHit' ascend) at x, z: a fire and binary light burst, two shock rings racing to the outer
   * radius in 0.4 s, debris, a flash, dust, and the crater left behind. Phase 2 from now on. Safe to call twice.
   */
  private awakenCrash(owner: number, x: number, z: number, size: number): void {
    const last = this.lastBurst.get(owner);
    if (last !== undefined && this.clock - last < 0.6) return;
    this.lastBurst.set(owner, this.clock);
    this.phases.set(owner, 2);
    for (const decal of this.decals) {
      if (decal.active && decal.owner === owner && decal.move === 'ascend' && decal.closing < 0) decal.closing = 0;
    }
    const { impactRadius, outerRadius } = BOSS_MOVES.ascend;
    this.awaken.crash(owner, x, z, impactRadius);
    this.awaken.setAwake(owner, true);
    // The blast's edge racing out to the outer ring in 0.4 s, and two rings of light and dust with it.
    this.raceRing(owner, 'ascend', x, z, outerRadius, outerRadius / 0.4, 2.2, AWAKEN_RING_A, AWAKEN_RING_B);
    this.shockRing(x, z, 3, outerRadius * 2.3, 0.4, 1, WHITE_HOT, RED_HOT);
    this.shockRing(x, z, 2, outerRadius * 2.6, 0.75, 0.75, RED_GOLD, RED_DEEP);
    this.ringParticles(x, z, outerRadius, outerRadius / 0.4, 48, RED_GOLD, RED_DEEP);
    this.flash(x, 2.5, z, impactRadius * 2.6, 0.22, FIRE_WHITE, RED_GOLD);
    this.flash(x, 4, z, outerRadius * 1.6, 0.5, RED_GOLD, RED_DEEP);
    this.fireBurst(x, z, impactRadius);
    this.binaryBurst(x, z);
    this.chunks(x, z, impactRadius * 0.5, 22);
    this.debris(x, z, impactRadius * 0.5, 48, 15);
    this.dustRing(x, z, impactRadius * 0.6, 36, 13, 5);
    this.smokePuff(x, 2.5, z, 10, 3.2);
    this.sparkBurst(x, 0.6, z, 40, 16);
    this.embers(x, z, impactRadius, 0.2, 50);
    this.lightAt(x, 5, z, LIGHT_RED, 42, 1.1);
    this.lightAt(x, 2, z, LIGHT_WHITE, 34, 2.4);
    void size;
  }

  /** Root Access's crash at x, z, kept for older callers: the same as hit('ascend'). */
  phaseBurst(owner: number, x: number, z: number): void {
    this.awakenCrash(owner, x, z, 5.5);
  }

  /** A ball of fire thrown up and out from the impact, in ember tones, and a mushroom of glow over it. */
  private fireBurst(x: number, z: number, radius: number): void {
    const s = this.pool.reset();
    s.additive = 1;
    s.ignoreFog = true;
    s.face = FACE_CAMERA;
    s.fadeIn = 0.02;
    s.fadeOut = 0.4;
    for (let i = 0; i < 46; i += 1) {
      const angle = rand(0, 6.283);
      const out = rand(0.3, 1);
      s.sprite = i % 3 === 0 ? SPRITE.glow : pick(SPRITE.embers);
      s.x = x + Math.cos(angle) * radius * 0.25 * out;
      s.y = rand(0.4, 2);
      s.z = z + Math.sin(angle) * radius * 0.25 * out;
      s.vx = Math.cos(angle) * radius * rand(0.8, 2.2) * out;
      s.vz = Math.sin(angle) * radius * rand(0.8, 2.2) * out;
      s.vy = rand(3, 13);
      s.drag = 2.2;
      s.gravity = -1.2;
      s.size = rand(1.4, 3.2);
      s.endSize = s.size * rand(1.4, 2.2);
      s.rotation = rand(0, 6.28);
      s.life = rand(0.6, 1.4);
      s.alpha = 0.9;
      paint(s, i % 4 === 0 ? FIRE_WHITE : RED_GOLD, i % 2 === 0 ? RED_HOT : RED_DEEP);
      this.pool.emit();
    }
    // The column of fire and its cap, rising and spreading.
    for (let i = 0; i < 10; i += 1) {
      s.sprite = SPRITE.glow;
      s.x = x + rand(-1, 1);
      s.y = 2 + i * 1.3;
      s.z = z + rand(-1, 1);
      s.vx = rand(-0.5, 0.5);
      s.vy = 4 + i * 0.6;
      s.vz = rand(-0.5, 0.5);
      s.drag = 1.6;
      s.gravity = 0;
      s.size = 5 + i * 0.6;
      s.endSize = s.size * 1.8;
      s.life = rand(0.8, 1.3);
      s.delay = i * 0.02;
      s.alpha = 0.55;
      paint(s, RED_GOLD, RED_DEEP);
      this.pool.emit();
    }
    // Black smoke over the fire, which covers rather than glows.
    s.additive = 0;
    s.ignoreFog = false;
    for (let i = 0; i < 12; i += 1) {
      s.sprite = pick(SPRITE.smoke);
      s.x = x + rand(-2, 2);
      s.y = rand(2, 6);
      s.z = z + rand(-2, 2);
      s.vx = rand(-1.5, 1.5);
      s.vy = rand(2, 5);
      s.vz = rand(-1.5, 1.5);
      s.drag = 1.2;
      s.gravity = -0.3;
      s.size = rand(3, 5);
      s.endSize = s.size * 2.2;
      s.rotation = rand(0, 6.28);
      s.life = rand(1.8, 3);
      s.delay = rand(0.1, 0.35);
      s.fadeIn = 0.1;
      s.alpha = 0.42;
      paint(s, SMOKE_LIGHT, SMOKE);
      this.pool.emit();
    }
  }

  /** 0s and 1s thrown out in a ring and up in a fountain of light. */
  private binaryBurst(x: number, z: number): void {
    this.digitBurst(x, 1.5, z, 46, 16, RED_GOLD, RED_DEEP);
    this.digitBurst(x, 2.5, z, 24, 9, WHITE_HOT, GOLD_DEEP);
    const s = this.pool.reset();
    s.face = FACE_DIGIT_TINT;
    s.additive = 0.95;
    s.ignoreFog = true;
    s.minPixels = 4;
    s.fadeOut = 0.5;
    for (let i = 0; i < 40; i += 1) {
      const angle = rand(0, 6.283);
      const far = rand(0, 3);
      s.x = x + Math.cos(angle) * far;
      s.y = rand(0.5, 2);
      s.z = z + Math.sin(angle) * far;
      s.vx = Math.cos(angle) * rand(0.5, 3);
      s.vy = rand(14, 32);
      s.vz = Math.sin(angle) * rand(0.5, 3);
      s.drag = 1.6;
      s.gravity = 3;
      s.size = rand(0.4, 0.65);
      s.endSize = s.size * 0.7;
      s.life = rand(1, 1.8);
      s.alpha = 1;
      paint(s, i % 2 === 0 ? FIRE_WHITE : RED_GOLD, i % 3 === 0 ? VIOLET : RED_DEEP);
      this.pool.emit();
    }
  }

  /** Big clods of earth and rock, spinning, thrown high and falling back. */
  private chunks(x: number, z: number, radius: number, count: number): void {
    const s = this.pool.reset();
    s.sprite = SPRITE.grit;
    s.gravity = 20;
    s.drag = 0.3;
    s.fadeOut = 0.8;
    s.minPixels = 2;
    for (let i = 0; i < count; i += 1) {
      const angle = rand(0, 6.283);
      const pace = rand(5, 14);
      s.x = x + Math.cos(angle) * radius * rand(0.2, 1);
      s.y = rand(0.4, 1.2);
      s.z = z + Math.sin(angle) * radius * rand(0.2, 1);
      s.vx = Math.cos(angle) * pace;
      s.vz = Math.sin(angle) * pace;
      s.vy = rand(8, 16);
      s.size = rand(0.6, 1.2);
      s.endSize = s.size * 0.9;
      s.rotation = rand(0, 6.28);
      s.spin = rand(-8, 8);
      s.life = rand(1.1, 1.6);
      s.alpha = 1;
      paint(s, i % 4 === 0 ? COAL : DUST_DARK, SMOKE);
      this.pool.emit();
    }
  }

  /** The falling streak over the landing in its last moments: a white-hot head in fire, shedding embers and glyphs. */
  private meteorStreak(x: number, y: number, z: number, left: number, seconds: number): void {
    const near = 1 - Math.max(0, left) / 1.2;
    const s = this.pool.reset();
    s.additive = 1;
    s.ignoreFog = true;
    s.minPixels = 6;
    s.sprite = SPRITE.glow;
    s.x = x; s.y = y; s.z = z;
    s.size = 3.4 + near * 1.6;
    s.endSize = s.size;
    s.life = 0.05;
    s.alpha = 1;
    paint(s, FIRE_WHITE, RED_GOLD);
    this.pool.emit();
    s.minPixels = 10;
    s.size = 8 + near * 4;
    s.endSize = s.size;
    s.alpha = 0.55;
    paint(s, RED_GOLD, RED_HOT);
    this.pool.emit();
    // A stretched streak above it, along its fall.
    s.face = FACE_VELOCITY;
    s.sprite = SPRITE.streak;
    s.minPixels = 3;
    s.vx = 0;
    s.vy = -30;
    s.vz = 0;
    s.x = x; s.y = y + 3; s.z = z;
    s.size = 2.2;
    s.endSize = 2;
    s.aspect = 10;
    s.life = 0.05;
    s.alpha = 0.9;
    paint(s, FIRE_WHITE, RED_GOLD);
    this.pool.emit();
    // Embers and glyphs shed into its wake, a few each frame.
    const shed = Math.max(1, Math.round(seconds * 90));
    s.face = FACE_CAMERA;
    s.minPixels = 1;
    s.sprite = pick(SPRITE.embers);
    for (let i = 0; i < shed; i += 1) {
      s.x = x + rand(-1.2, 1.2);
      s.y = y + rand(0, 4);
      s.z = z + rand(-1.2, 1.2);
      s.vx = rand(-1.5, 1.5);
      s.vy = rand(-2, 3);
      s.vz = rand(-1.5, 1.5);
      s.drag = 1.5;
      s.gravity = -0.5;
      s.size = rand(0.25, 0.5);
      s.endSize = 0.05;
      s.life = rand(0.5, 0.9);
      s.fadeOut = 0.5;
      s.alpha = 1;
      paint(s, RED_GOLD, RED_DEEP);
      this.pool.emit();
    }
    if (Math.random() < seconds * 40) this.digit(x + rand(-1.5, 1.5), y + rand(1, 6), z + rand(-1.5, 1.5), 0, rand(1, 3), 0, 0.7, 0.5, RED_GOLD, RED_DEEP);
    this.meteorLight -= seconds;
    if (this.meteorLight <= 0) {
      this.meteorLight = 0.2;
      this.lightAt(x, Math.max(2, y - 2), z, LIGHT_RED, 8 + near * 10, 5);
    }
  }

  /* ---------- Stack Overflow ---------- */

  /** The crouch before the launch. */
  private diveCrouch(x: number, z: number): void {
    this.dustRing(x, z, 2, 10, 1.4, 2.2);
  }

  /** It leaves the ground: a dust ring and a trail of glyphs straight up after it. */
  private diveLaunch(x: number, z: number): void {
    this.dustRing(x, z, 3, 24, 6, 3.4);
    this.shockRing(x, z, 2, 14, 0.4, 0.8, GOLD_HOT, VIOLET_DEEP);
    this.debris(x, z, 2.5, 16, 6);
    const s = this.pool.reset();
    s.face = FACE_DIGIT_TINT;
    s.additive = 0.95;
    s.ignoreFog = true;
    s.minPixels = 4;
    s.fadeOut = 0.5;
    for (let i = 0; i < 40; i += 1) {
      s.x = x + rand(-1.2, 1.2);
      s.y = rand(1, 4);
      s.z = z + rand(-1.2, 1.2);
      s.vx = rand(-0.5, 0.5);
      s.vy = rand(40, 90);
      s.vz = rand(-0.5, 0.5);
      s.drag = 1.5;
      s.size = 0.4;
      s.endSize = 0.25;
      s.life = rand(0.8, 1.4);
      s.delay = rand(0, 0.35);
      s.alpha = 1;
      paint(s, i % 2 === 0 ? GOLD_HOT : VIOLET_HOT, VIOLET_DEEP);
      this.pool.emit();
    }
    this.flash(x, 2, z, 6, 0.14, WHITE_HOT, GOLD);
    this.lightAt(x, 3, z, LIGHT_GOLD, 14, 4);
  }

  /** The comet falling on the marker, drawn fresh every frame for its last STREAK_SECONDS. */
  private diveStreak(x: number, z: number, left: number): void {
    const y = 3 + (STREAK_HEIGHT - 3) * Math.max(0, left / STREAK_SECONDS);
    const s = this.pool.reset();
    s.additive = 1;
    s.ignoreFog = true;
    s.minPixels = 6;
    s.sprite = SPRITE.glow;
    s.x = x; s.y = y; s.z = z;
    s.size = 3.2;
    s.endSize = 3;
    s.life = 0.05;
    s.alpha = 1;
    paint(s, WHITE_HOT, GOLD);
    this.pool.emit();
    // Its tail, hanging above it as it falls.
    s.face = FACE_VELOCITY;
    s.sprite = SPRITE.streak;
    s.minPixels = 2;
    s.vx = 0;
    s.vy = -2;
    s.vz = 0;
    s.x = x + rand(-0.4, 0.4); s.y = y + rand(1, 5); s.z = z + rand(-0.4, 0.4);
    s.size = 0.8;
    s.endSize = 0.4;
    s.aspect = 12;
    s.life = 0.35;
    s.fadeOut = 0.3;
    s.alpha = 0.9;
    paint(s, GOLD_HOT, VIOLET);
    this.pool.emit();
    if (Math.random() < 0.5) this.digit(x + rand(-1, 1), y + rand(0, 4), z + rand(-1, 1), 0, rand(1, 3), 0, 0.6, 0.45, VIOLET_HOT, VIOLET_DEEP);
  }

  /** The crash: flash, crater, debris, and a shock ring racing out like the stomp's. */
  private diveImpact(owner: number, x: number, z: number, size: number): void {
    const { impactRadius, ringMaxRadius, ringSpeed, ringThickness } = BOSS_MOVES.meteorDive;
    this.raceRing(owner, 'meteorDive', x, z, ringMaxRadius, ringSpeed, ringThickness, WARN_GOLD_A, WARN_GOLD_B);
    this.flash(x, 2, z, impactRadius * 2.2, 0.22, WHITE_HOT, GOLD);
    this.shockRing(x, z, impactRadius * 0.4, impactRadius * 3, 0.45, 1);
    this.shockRing(x, z, impactRadius * 0.3, impactRadius * 4, 0.7, 0.6, VIOLET, VIOLET_DEEP);
    this.ringParticles(x, z, ringMaxRadius, ringSpeed, 40, GOLD_HOT, GOLD_DEEP);
    this.scorch(x, z, impactRadius * 1.8, 4.5);
    this.scorch(x, z, impactRadius * 1.1, 4.5);
    this.dustRing(x, z, impactRadius * 0.7, 30, 8, 4);
    this.debris(x, z, impactRadius * 0.6, 44, 12);
    this.embers(x, z, impactRadius, 0.2, 40);
    this.digitBurst(x, 1, z, 30, 10, GOLD_HOT, VIOLET_DEEP);
    this.sparkBurst(x, 0.5, z, 30, 13);
    this.lightAt(x, size * 0.5, z, LIGHT_WHITE, 30, 2);
  }

  /* ---------- Fork Bomb ---------- */

  private hornTip(x: number, z: number, forwardX: number, forwardZ: number, side: number, out: { x: number; z: number }): void {
    out.x = x + forwardX * HEAD_FORWARD + forwardZ * HORN_SPREAD * side;
    out.z = z + forwardZ * HEAD_FORWARD - forwardX * HORN_SPREAD * side;
  }

  /** The windup: light condenses at both horn tips into the orbs. */
  private forkGather(x: number, z: number, forwardX: number, forwardZ: number, windup: number): void {
    const tip = this.steer;
    const s = this.pool.reset();
    s.additive = 1;
    s.ignoreFog = true;
    s.minPixels = 2;
    for (let side = -1; side <= 1; side += 2) {
      this.hornTip(x, z, forwardX, forwardZ, side, tip);
      for (let i = 0; i < 16; i += 1) {
        const life = rand(0.3, 0.45);
        const ax = rand(-1, 1);
        const ay = rand(-1, 1);
        const az = rand(-1, 1);
        const length = Math.max(0.2, Math.hypot(ax, ay, az));
        const far = rand(1.2, 2);
        s.face = i % 4 === 0 ? FACE_DIGIT_TINT : FACE_CAMERA;
        s.sprite = SPRITE.glow;
        s.x = tip.x + (ax / length) * far;
        s.y = HEAD_Y + (ay / length) * far;
        s.z = tip.z + (az / length) * far;
        s.vx = -(ax / length) * far / life;
        s.vy = -(ay / length) * far / life;
        s.vz = -(az / length) * far / life;
        s.drag = 0;
        s.size = s.face === FACE_DIGIT_TINT ? 0.22 : 0.18;
        s.endSize = 0.06;
        s.life = life;
        s.delay = rand(0, windup - life);
        s.fadeIn = 0.3;
        s.fadeOut = 0.7;
        s.alpha = 1;
        paint(s, i % 2 === 0 ? VIOLET_HOT : GOLD_HOT, VIOLET);
        this.pool.emit();
      }
      // The orb itself swelling at the tip.
      s.face = FACE_CAMERA;
      for (let i = 0; i < 4; i += 1) {
        s.x = tip.x; s.y = HEAD_Y; s.z = tip.z;
        s.vx = s.vy = s.vz = 0;
        s.size = 0.4 + i * 0.35;
        s.endSize = s.size * 1.15;
        s.life = windup * 0.3;
        s.delay = (i / 4) * windup;
        s.fadeIn = 0.3;
        s.fadeOut = 0.6;
        s.alpha = 0.8;
        paint(s, VIOLET_HOT, VIOLET);
        this.pool.emit();
      }
    }
  }

  /** The orbs leave the horns with a crackle of light. */
  private forkRelease(x: number, z: number, yaw: number): void {
    const forwardX = Math.sin(yaw);
    const forwardZ = Math.cos(yaw);
    for (let side = -1; side <= 1; side += 2) {
      this.hornTip(x, z, forwardX, forwardZ, side, this.steer);
      this.flash(this.steer.x, HEAD_Y, this.steer.z, 2.4, 0.12, WHITE_HOT, VIOLET);
      this.crackle(this.steer.x, HEAD_Y, this.steer.z, 8);
    }
    this.lightAt(x + forwardX * HEAD_FORWARD, HEAD_Y, z + forwardZ * HEAD_FORWARD, LIGHT_VIOLET, 12, 6);
  }

  /* ---------- Projectiles ---------- */

  /**
   * A boss projectile set off ('bossShot'). form is its BossShotForm. With follow and turn, it curves toward
   * follow()'s position by at most turn radians a second, as the server steers it.
   */
  shot(id: number, x: number, z: number, yaw: number, speed: number, range: number, radius: number, form = 0, follow?: Follow | null, turn = 0): void {
    let slot: Shot | null = null;
    for (const shot of this.shots) {
      if (!shot.active) {
        slot = shot;
        break;
      }
    }
    if (!slot) return;
    slot.active = true;
    slot.id = id;
    slot.form = form === BossShotForm.ForkOrb || form === BossShotForm.ForkShard ? form : BossShotForm.Fire;
    slot.x = x;
    slot.z = z;
    slot.dirX = Math.sin(yaw);
    slot.dirZ = Math.cos(yaw);
    slot.speed = speed;
    slot.left = range;
    slot.traveled = slot.form === BossShotForm.ForkShard ? SHARD_START_TRAVEL : 0;
    slot.radius = radius;
    slot.age = 0;
    slot.trail = 0;
    slot.overdue = 0;
    slot.follow = follow ?? null;
    slot.turn = Math.max(0, turn);
    slot.seed = Math.random();
    slot.loop?.stop(0.05);
    slot.loop = null;
    if (slot.form !== BossShotForm.ForkShard && this.countLoops() < MAX_SHOT_LOOPS) slot.loop = sound.startLoop('boss-fireball-fly', { x, z });
    if (slot.form === BossShotForm.ForkShard) this.crackle(x, this.shotHeight(slot), z, 4);
  }

  private countLoops(): number {
    let count = 0;
    for (const shot of this.shots) if (shot.active && shot.loop) count += 1;
    return count;
  }

  /** Puts a projectile out: its hiss fades quickly, under the burst. */
  private endShot(shot: Shot): void {
    shot.active = false;
    shot.loop?.stop(0.12);
    shot.loop = null;
    shot.follow = null;
    this.orbs.hide(this.shots.indexOf(shot));
  }

  /**
   * The server says where it ended, which wins over where it was drawn. split is a fork orb splitting in two
   * ('bossShotEnd' fk): a crackle instead of a burst, and its shards come in their own 'bossShot' events.
   */
  shotEnd(id: number, x: number, z: number, split = false): void {
    for (const shot of this.shots) {
      if (shot.active && shot.id === id) {
        const y = this.shotHeight(shot);
        const form = shot.form;
        const radius = shot.radius;
        this.endShot(shot);
        if (split) this.forkSplit(x, y, z, radius);
        else this.burst(x, y, z, radius, form);
        return;
      }
    }
    if (split) this.forkSplit(x, FIREBALL_LOW, z, 1);
    else this.burst(x, FIREBALL_LOW, z, 1, BossShotForm.Fire);
  }

  private shotHeight(shot: Shot): number {
    // Leaves the horns high and sinks to body height, where it can hit someone.
    return FIREBALL_LOW + FIREBALL_DROP * Math.exp(-shot.traveled / 3);
  }

  private stepShot(shot: Shot, index: number, seconds: number): void {
    shot.age += seconds;
    if (shot.left > 0) {
      if (shot.follow && shot.turn > 0) {
        const target = shot.follow();
        if (target) {
          steerToward(shot.dirX, shot.dirZ, target.x - shot.x, target.z - shot.z, shot.turn * seconds, this.steer);
          const length = Math.hypot(this.steer.x, this.steer.z);
          if (length > 1e-6) {
            shot.dirX = this.steer.x / length;
            shot.dirZ = this.steer.z / length;
          }
        }
      }
      const step = Math.min(shot.left, shot.speed * seconds);
      shot.x += shot.dirX * step;
      shot.z += shot.dirZ * step;
      shot.left -= step;
      shot.traveled += step;
    } else {
      shot.overdue += seconds;
      if (shot.overdue > FIREBALL_PATIENCE) {
        const y = this.shotHeight(shot);
        const form = shot.form;
        this.endShot(shot);
        this.burst(shot.x, y, shot.z, shot.radius, form);
        return;
      }
    }
    shot.loop?.setPosition(shot.x, shot.z);
    const y = this.shotHeight(shot);
    if (shot.form === BossShotForm.ForkShard) {
      this.orbs.hide(index);
      this.shardTrail(shot, y, seconds);
      return;
    }
    if (shot.form === BossShotForm.ForkOrb) {
      const { forkAfterSeconds } = BOSS_MOVES.forkBomb;
      const urgency = Math.max(0, Math.min(1, (shot.age - (forkAfterSeconds - 0.5)) / 0.5));
      const spin = shot.age * (1.4 + urgency * 5);
      this.orbs.set(index, shot.x, y, shot.z, shot.radius * 1.7 * (1 + urgency * 0.12), ORB_FORK, spin, urgency, shot.seed);
    } else {
      this.orbs.set(index, shot.x, y, shot.z, shot.radius * 1.9, ORB_BOLT, shot.age * 1.8, 0, shot.seed);
    }
    shot.trail -= seconds;
    if (shot.trail > 0) return;
    shot.trail = 0.04;
    const size = shot.radius;
    const s = this.pool.reset();
    s.additive = 1;
    s.ignoreFog = true;
    s.minPixels = 1;
    s.sprite = pick(SPRITE.embers);
    s.x = shot.x + rand(-0.3, 0.3) * size; s.y = y + rand(-0.3, 0.3) * size; s.z = shot.z + rand(-0.3, 0.3) * size;
    s.vx = -shot.dirX * rand(0.5, 2) + rand(-0.6, 0.6);
    s.vz = -shot.dirZ * rand(0.5, 2) + rand(-0.6, 0.6);
    s.vy = rand(0.2, 1.2);
    s.gravity = -0.4;
    s.drag = 1.5;
    s.size = rand(0.12, 0.24);
    s.endSize = 0.03;
    s.rotation = rand(0, 6.28);
    s.life = rand(0.5, 0.9);
    s.fadeOut = 0.5;
    s.alpha = 1;
    if (shot.form === BossShotForm.ForkOrb) paint(s, VIOLET_HOT, VIOLET_DEEP);
    else paint(s, GOLD_HOT, VIOLET_DEEP);
    this.pool.emit();
    // A trail of falling digits instead of smoke.
    this.digit(
      shot.x - shot.dirX * size * 0.5 + rand(-0.3, 0.3), y + rand(-0.2, 0.3), shot.z - shot.dirZ * size * 0.5 + rand(-0.3, 0.3),
      rand(-0.3, 0.3), rand(-0.3, 0.2), rand(-0.3, 0.3), rand(0.5, 0.8), 0.2,
      shot.form === BossShotForm.ForkOrb ? GOLD_HOT : Math.random() < 0.5 ? VIOLET_HOT : GOLD_HOT, VIOLET_DEEP, 0, 1.6,
    );
  }

  /** A fork shard: a thin white-cyan needle with a short trail, drawn fresh each frame. */
  private shardTrail(shot: Shot, y: number, seconds: number): void {
    const s = this.pool.reset();
    s.face = FACE_VELOCITY;
    s.sprite = SPRITE.streak;
    s.additive = 1;
    s.ignoreFog = true;
    s.minPixels = 3;
    s.x = shot.x; s.y = y; s.z = shot.z;
    s.vx = shot.dirX * shot.speed;
    s.vz = shot.dirZ * shot.speed;
    s.size = 0.22;
    s.endSize = 0.2;
    s.aspect = 9;
    s.life = 0.05;
    s.fadeOut = 0.8;
    s.alpha = 1;
    paint(s, CYAN_HOT, WHITE_HOT);
    this.pool.emit();
    s.sprite = SPRITE.glow;
    s.face = FACE_CAMERA;
    s.vx = s.vz = 0;
    s.size = shot.radius * 1.4;
    s.endSize = shot.radius * 1.2;
    s.alpha = 0.6;
    paint(s, CYAN, CYAN_DEEP);
    this.pool.emit();
    shot.trail -= seconds;
    if (shot.trail > 0) return;
    shot.trail = 0.03;
    s.face = FACE_VELOCITY;
    s.sprite = SPRITE.streak;
    s.minPixels = 1;
    s.x = shot.x - shot.dirX * 0.6; s.z = shot.z - shot.dirZ * 0.6;
    s.vx = shot.dirX * 2;
    s.vz = shot.dirZ * 2;
    s.size = 0.12;
    s.endSize = 0.04;
    s.aspect = 8;
    s.life = 0.18;
    s.fadeOut = 0.3;
    s.alpha = 0.8;
    paint(s, CYAN_HOT, CYAN_DEEP);
    this.pool.emit();
  }

  /** An orb bursting, with a scorch left glowing on the ground under it. */
  private burst(x: number, y: number, z: number, radius: number, form: number): void {
    if (form === BossShotForm.ForkShard) {
      this.flash(x, y, z, radius * 2, 0.08, CYAN_HOT, CYAN);
      this.crackle(x, y, z, 6);
      this.lightAt(x, y, z, LIGHT_CYAN, 6, 9);
      return;
    }
    const fork = form === BossShotForm.ForkOrb;
    this.flash(x, y, z, radius * 2.4, 0.12, WHITE_HOT, fork ? VIOLET : GOLD);
    const s = this.pool.reset();
    s.x = x; s.y = y; s.z = z;
    s.sprite = SPRITE.impact;
    s.additive = 1;
    s.ignoreFog = true;
    s.size = radius * 1.2;
    s.endSize = radius * 3;
    s.rotation = rand(0, 6.28);
    s.life = 0.16;
    s.alpha = 0.8;
    paint(s, fork ? VIOLET_HOT : GOLD_HOT, VIOLET_DEEP);
    this.pool.emit();
    this.sparkBurst(x, y, z, 14, 8);
    this.digitBurst(x, y, z, 10, 5, fork ? VIOLET_HOT : GOLD_HOT, VIOLET_DEEP);
    this.scorch(x, z, radius * 1.6, 2.2);
    this.smokePuff(x, y, z, 4, radius);
    this.lightAt(x, y, z, fork ? LIGHT_VIOLET : LIGHT_GOLD, 10, 7);
  }

  /** A fork orb splitting: a crackling double flash. */
  private forkSplit(x: number, y: number, z: number, radius: number): void {
    this.flash(x, y, z, radius * 3, 0.1, WHITE_HOT, VIOLET);
    this.crackle(x, y, z, 14);
    this.digitBurst(x, y, z, 12, 6, CYAN_HOT, VIOLET_DEEP);
    this.lightAt(x, y, z, LIGHT_CYAN, 10, 8);
  }

  /* ---------- Coming back ---------- */

  /**
   * The boss returns at x, z ('bossSpawn'): a column of falling glyphs over it for about 2.5 s and a sigil on
   * the ground under it. It comes back in phase 1.
   */
  spawn(owner: number, x: number, z: number): void {
    this.reset(owner);
    const seconds = 2.5;
    const decal = this.freeDecal();
    if (decal) {
      this.startDecal(decal, owner, 'ascend', x, z, seconds);
      // Not a hit warning: a sigil, so a later tell can't mistake it for its own.
      decal.sinceHit = -1;
      decal.holdSeconds = 0.6;
      decal.uniforms.uShape.value = SHAPE_SIGIL;
      decal.uniforms.uColorA.value.set(0.5, 1.2, 1.5);
      decal.uniforms.uColorB.value.set(1.6, 1.1, 0.45);
      decal.uniforms.uSize.value.set(8, 8);
      decal.mesh.scale.set(8, 8, 1);
      decal.mesh.rotation.set(-Math.PI / 2, 0, 0);
      decal.mesh.position.set(x, DECAL_Y, z);
      decal.mesh.visible = true;
      decal.lockAt = -1;
    }
    const s = this.pool.reset();
    s.face = FACE_DIGIT_TINT;
    s.additive = 0.95;
    s.ignoreFog = true;
    s.minPixels = 4;
    s.fadeIn = 0.1;
    s.fadeOut = 0.6;
    for (let i = 0; i < 110; i += 1) {
      const t = i / 109;
      const angle = rand(0, 6.283);
      const far = Math.sqrt(Math.random()) * 3.2;
      s.x = x + Math.cos(angle) * far;
      s.y = rand(9, 18);
      s.z = z + Math.sin(angle) * far;
      s.vx = 0;
      s.vy = -rand(7, 11);
      s.vz = 0;
      s.drag = 0;
      s.size = rand(0.3, 0.45);
      s.endSize = s.size;
      s.life = rand(1, 1.5);
      s.delay = t * seconds * 0.9;
      s.alpha = 1;
      paint(s, i % 3 === 0 ? CYAN_HOT : GOLD_HOT, i % 2 === 0 ? VIOLET : GOLD_DEEP);
      this.pool.emit();
    }
    // Light gathering in the column, then a ring out as it stands complete.
    s.face = FACE_CAMERA;
    s.sprite = SPRITE.glow;
    s.additive = 1;
    s.minPixels = 0;
    for (let i = 0; i < 6; i += 1) {
      s.x = x; s.y = 2 + i * 0.8; s.z = z;
      s.vx = s.vy = s.vz = 0;
      s.size = 3 + i * 0.6;
      s.endSize = s.size * 1.2;
      s.life = 0.9;
      s.delay = (i / 6) * seconds;
      s.fadeIn = 0.3;
      s.fadeOut = 0.5;
      s.alpha = 0.45;
      paint(s, GOLD_HOT, CYAN);
      this.pool.emit();
    }
    s.face = FACE_GROUND;
    s.sprite = SPRITE.shock;
    s.x = x; s.y = 0.12; s.z = z;
    s.size = 3;
    s.endSize = 22;
    s.life = 0.6;
    s.delay = seconds;
    s.fadeIn = 0;
    s.fadeOut = 0.2;
    s.alpha = 1;
    paint(s, GOLD_HOT, VIOLET_DEEP);
    this.pool.emit();
    this.lightAt(x, 4, z, LIGHT_GOLD, 16, 0.6);
  }

  /** The opening roar ('bossRoar'): a blast of breath and glyphs from its head and a ring of dust. Optional. */
  roar(x: number, z: number, yaw: number): void {
    const forwardX = Math.sin(yaw);
    const forwardZ = Math.cos(yaw);
    const hx = x + forwardX * HEAD_FORWARD;
    const hz = z + forwardZ * HEAD_FORWARD;
    this.dustRing(x, z, 3, 22, 5, 3);
    this.shockRing(hx, hz, 1, 12, 0.5, 0.5, GOLD_HOT, VIOLET_DEEP);
    this.digitBurst(hx, HEAD_Y, hz, 18, 6, GOLD_HOT, VIOLET_DEEP);
    this.smokePuff(hx, HEAD_Y, hz, 6, 1.4);
    this.lightAt(hx, HEAD_Y, hz, LIGHT_GOLD, 10, 3);
  }

  /* ---------- While it lives and dies ---------- */

  /** Smoke and a spark or two from the nostrils. */
  breath(x: number, y: number, z: number, dirX: number, dirZ: number): void {
    const s = this.pool.reset();
    s.fadeIn = 0.1;
    s.fadeOut = 0.35;
    s.drag = 2;
    s.gravity = -0.35;
    for (let i = 0; i < 2; i += 1) {
      s.sprite = pick(SPRITE.smoke);
      s.x = x + rand(-0.15, 0.15); s.y = y; s.z = z + rand(-0.15, 0.15);
      s.vx = dirX * rand(0.8, 1.6);
      s.vz = dirZ * rand(0.8, 1.6);
      s.vy = rand(-0.2, 0.2);
      s.size = rand(0.35, 0.55);
      s.endSize = s.size * 3;
      s.rotation = rand(0, 6.28);
      s.life = rand(0.9, 1.4);
      s.alpha = 0.26;
      paint(s, SMOKE_LIGHT, SMOKE);
      this.pool.emit();
    }
    s.sprite = pick(SPRITE.embers);
    s.additive = 1;
    s.ignoreFog = true;
    s.minPixels = 1;
    s.vx = dirX * rand(1, 2);
    s.vz = dirZ * rand(1, 2);
    s.vy = rand(0.2, 0.8);
    s.size = rand(0.07, 0.12);
    s.endSize = 0.02;
    s.life = rand(0.6, 1.1);
    s.alpha = 1;
    paint(s, Math.random() < 0.3 ? CYAN_HOT : GOLD_HOT, COAL);
    this.pool.emit();
  }

  /** One heavy hoof coming down. */
  hoof(x: number, z: number, size: number): void {
    const s = this.pool.reset();
    s.fadeIn = 0.08;
    s.fadeOut = 0.25;
    s.drag = 3;
    s.gravity = -0.12;
    for (let i = 0; i < 3; i += 1) {
      const angle = rand(0, 6.283);
      s.sprite = pick(SPRITE.dust);
      s.x = x + Math.sin(angle) * 0.2; s.y = rand(0.15, 0.35); s.z = z + Math.cos(angle) * 0.2;
      s.vx = Math.sin(angle) * rand(0.6, 1.4);
      s.vz = Math.cos(angle) * rand(0.6, 1.4);
      s.vy = rand(0.1, 0.4);
      s.size = rand(0.5, 0.8) * size * 0.3;
      s.endSize = s.size * 2.4;
      s.rotation = rand(0, 6.28);
      s.life = rand(0.8, 1.3);
      s.alpha = 0.3;
      paint(s, DUST, DUST_DARK);
      this.pool.emit();
    }
  }

  /** Embers and glyphs lifting off the body as it goes down. Called a few times over the collapse. */
  dying(x: number, z: number, size: number): void {
    this.embers(x, z, size * 0.7, size * 0.25, 10);
  }

  /** As the body burns away. */
  deathBurst(x: number, z: number, size: number): void {
    this.dustRing(x, z, size * 0.6, 18, 2.4, 3.2);
    this.embers(x, z, size, 0.3, 40);
    this.digitBurst(x, size * 0.4, z, 30, 4, GOLD_HOT, VIOLET_DEEP);
  }

  /* ---------- Pieces ---------- */

  private flash(x: number, y: number, z: number, size: number, life: number, from: readonly number[] = WHITE_HOT, to: readonly number[] = GOLD): void {
    const s = this.pool.reset();
    s.x = x; s.y = y; s.z = z;
    s.sprite = SPRITE.glow;
    s.additive = 1;
    s.ignoreFog = true;
    s.size = size * 0.5;
    s.endSize = size;
    s.life = life;
    s.fadeOut = 0.2;
    s.alpha = 1;
    paint(s, from, to);
    this.pool.emit();
  }

  /** Flat rings racing out along the ground. */
  private shockRing(
    x: number, z: number, from: number, to: number, life: number, alpha: number,
    hot: readonly number[] = GOLD_HOT, deep: readonly number[] = GOLD_DEEP,
  ): void {
    const s = this.pool.reset();
    s.face = FACE_GROUND;
    s.sprite = SPRITE.shock;
    s.additive = 1;
    s.ignoreFog = true;
    s.x = x; s.y = 0.12; s.z = z;
    s.size = from;
    s.endSize = to;
    s.life = life;
    s.fadeOut = 0.2;
    s.alpha = alpha;
    paint(s, hot, deep);
    this.pool.emit();
    // A darker bank of dust under the light, or the light has nothing to stand out against.
    s.sprite = SPRITE.smokeRing;
    s.additive = 0;
    s.ignoreFog = false;
    s.y = 0.3;
    s.size = from * 1.2;
    s.endSize = to * 1.1;
    s.life = life * 3;
    s.fadeIn = 0.04;
    s.fadeOut = 0.3;
    s.alpha = alpha * 0.45;
    paint(s, DUST, DUST_DARK);
    this.pool.emit();
  }

  private scorch(x: number, z: number, size: number, life: number): void {
    const s = this.pool.reset();
    s.face = FACE_GROUND;
    s.sprite = SPRITE.crack;
    s.additive = 1;
    s.x = x; s.y = 0.06; s.z = z;
    s.size = s.endSize = size;
    s.rotation = rand(0, 6.283);
    s.life = life;
    s.fadeOut = 0.3;
    s.alpha = 0.8;
    paint(s, GOLD_HOT, GOLD_DEEP);
    this.pool.emit();
    s.sprite = SPRITE.glow;
    s.size = size * 1.3;
    s.endSize = size * 0.8;
    s.alpha = 0.35;
    paint(s, GOLD, COAL);
    this.pool.emit();
  }

  private dustRing(x: number, z: number, radius: number, count: number, speed: number, scale: number): void {
    const s = this.pool.reset();
    s.fadeIn = 0.06;
    s.fadeOut = 0.3;
    s.drag = 2.2;
    s.gravity = -0.15;
    for (let i = 0; i < count; i += 1) {
      const angle = (i / count) * 6.283 + rand(-0.2, 0.2);
      s.sprite = pick(SPRITE.dust);
      s.x = x + Math.cos(angle) * radius * 0.4;
      s.y = rand(0.3, 0.9);
      s.z = z + Math.sin(angle) * radius * 0.4;
      s.vx = Math.cos(angle) * speed * rand(0.6, 1.1);
      s.vz = Math.sin(angle) * speed * rand(0.6, 1.1);
      s.vy = rand(0.2, 1);
      s.size = rand(0.6, 0.9) * scale * 0.5;
      s.endSize = s.size * rand(2, 2.8);
      s.rotation = rand(0, 6.28);
      s.life = rand(1.1, 1.9);
      s.alpha = rand(0.28, 0.4);
      paint(s, DUST, DUST_DARK);
      this.pool.emit();
    }
  }

  private smokePuff(x: number, y: number, z: number, count: number, radius: number): void {
    const s = this.pool.reset();
    s.fadeIn = 0.06;
    s.fadeOut = 0.4;
    s.gravity = -0.4;
    s.drag = 1.4;
    for (let i = 0; i < count; i += 1) {
      s.sprite = pick(SPRITE.smoke);
      s.x = x + rand(-0.5, 0.5); s.y = y + rand(-0.2, 0.4); s.z = z + rand(-0.5, 0.5);
      s.vx = rand(-0.8, 0.8);
      s.vz = rand(-0.8, 0.8);
      s.vy = rand(0.4, 1.2);
      s.size = radius * rand(0.9, 1.3);
      s.endSize = s.size * 2.2;
      s.rotation = rand(0, 6.28);
      s.life = rand(1, 1.7);
      s.alpha = 0.32;
      paint(s, SMOKE_LIGHT, SMOKE);
      this.pool.emit();
    }
  }

  /** Clods of earth thrown up and falling back. */
  private debris(x: number, z: number, radius: number, count: number, speed: number): void {
    const s = this.pool.reset();
    s.sprite = SPRITE.grit;
    s.gravity = 16;
    s.drag = 0.6;
    s.fadeOut = 0.7;
    s.minPixels = 1;
    for (let i = 0; i < count; i += 1) {
      const angle = rand(0, 6.283);
      s.x = x + Math.cos(angle) * radius * rand(0, 1);
      s.y = rand(0.2, 0.6);
      s.z = z + Math.sin(angle) * radius * rand(0, 1);
      s.vx = Math.cos(angle) * speed * rand(0.3, 1);
      s.vz = Math.sin(angle) * speed * rand(0.3, 1);
      s.vy = rand(4, 9);
      s.size = rand(0.18, 0.4);
      s.endSize = s.size * 0.8;
      s.rotation = rand(0, 6.28);
      s.spin = rand(-6, 6);
      s.life = rand(0.8, 1.3);
      s.alpha = 1;
      paint(s, DUST_DARK, SMOKE);
      this.pool.emit();
    }
  }

  private sparkBurst(x: number, y: number, z: number, count: number, speed: number): void {
    const s = this.pool.reset();
    s.face = FACE_VELOCITY;
    s.sprite = SPRITE.streak;
    s.additive = 1;
    s.ignoreFog = true;
    s.minPixels = 1;
    s.gravity = 9;
    s.drag = 2.4;
    s.fadeOut = 0.45;
    for (let i = 0; i < count; i += 1) {
      const angle = rand(0, 6.283);
      const pace = rand(0.4, 1) * speed;
      s.x = x; s.y = y; s.z = z;
      s.vx = Math.cos(angle) * pace;
      s.vz = Math.sin(angle) * pace;
      s.vy = rand(1, 5);
      s.size = rand(0.05, 0.09);
      s.endSize = s.size * 0.5;
      s.aspect = rand(5, 9);
      s.life = rand(0.3, 0.7);
      s.alpha = 1;
      paint(s, GOLD_HOT, COAL);
      this.pool.emit();
    }
  }

  /** Jagged little arcs of light, violet and cyan. */
  private crackle(x: number, y: number, z: number, count: number): void {
    const s = this.pool.reset();
    s.face = FACE_VELOCITY;
    s.sprite = SPRITE.lightning;
    s.additive = 1;
    s.ignoreFog = true;
    s.minPixels = 1;
    s.drag = 6;
    s.fadeOut = 0.3;
    for (let i = 0; i < count; i += 1) {
      const angle = rand(0, 6.283);
      const pace = rand(3, 8);
      s.x = x; s.y = y; s.z = z;
      s.vx = Math.cos(angle) * pace;
      s.vz = Math.sin(angle) * pace;
      s.vy = rand(-3, 3);
      s.size = rand(0.15, 0.3);
      s.endSize = s.size * 0.6;
      s.aspect = rand(3, 5);
      s.life = rand(0.1, 0.2);
      s.alpha = 1;
      paint(s, i % 2 === 0 ? CYAN_HOT : VIOLET_HOT, VIOLET);
      this.pool.emit();
    }
  }

  /** One 0 or 1, tinted, for trails and sprays. */
  private digit(
    x: number, y: number, z: number, vx: number, vy: number, vz: number, life: number, size: number,
    from: readonly number[], to: readonly number[], delay = 0, gravity = -0.3,
  ): void {
    const s = this.pool.reset();
    s.face = FACE_DIGIT_TINT;
    s.ignoreFog = true;
    s.additive = 0.9;
    s.minPixels = 4;
    s.fadeOut = 0.45;
    s.x = x; s.y = y; s.z = z;
    s.vx = vx; s.vy = vy; s.vz = vz;
    s.drag = 2;
    s.gravity = gravity;
    s.size = size;
    s.endSize = size * 0.8;
    s.life = life;
    s.delay = delay;
    s.alpha = 1;
    paint(s, from, to);
    this.pool.emit();
  }

  /** A burst of 0s and 1s thrown out in every direction. */
  private digitBurst(x: number, y: number, z: number, count: number, speed: number, from: readonly number[], to: readonly number[]): void {
    const s = this.pool.reset();
    s.face = FACE_DIGIT_TINT;
    s.ignoreFog = true;
    s.additive = 0.9;
    s.minPixels = 4;
    s.fadeOut = 0.5;
    s.drag = 2.6;
    s.gravity = 2.5;
    for (let i = 0; i < count; i += 1) {
      const angle = rand(0, 6.283);
      const pace = rand(0.4, 1) * speed;
      s.x = x; s.y = y; s.z = z;
      s.vx = Math.cos(angle) * pace;
      s.vz = Math.sin(angle) * pace;
      s.vy = rand(1.5, 5);
      s.size = rand(0.16, 0.26);
      s.endSize = s.size * 0.8;
      s.life = rand(0.6, 1.2);
      s.alpha = 1;
      paint(s, from, to);
      this.pool.emit();
    }
  }

  /** Slow rising sparks over an area, which outlast everything else, with a few glyphs among them. */
  private embers(x: number, z: number, radius: number, ground: number, count: number): void {
    const s = this.pool.reset();
    s.face = FACE_CAMERA;
    s.additive = 1;
    s.ignoreFog = true;
    s.minPixels = 1;
    s.fadeIn = 0.06;
    s.fadeOut = 0.55;
    s.gravity = -0.4;
    s.drag = 1.1;
    for (let i = 0; i < count; i += 1) {
      const angle = rand(0, 6.283);
      const far = Math.sqrt(Math.random()) * radius;
      const glyph = i % 5 === 0;
      s.face = glyph ? FACE_DIGIT_TINT : FACE_CAMERA;
      s.minPixels = glyph ? 3 : 1;
      s.sprite = pick(SPRITE.embers);
      s.x = x + Math.cos(angle) * far;
      s.y = ground + rand(0.1, 1.2);
      s.z = z + Math.sin(angle) * far;
      s.vx = Math.cos(angle) * rand(0, 1.6);
      s.vy = rand(0.4, 2.2);
      s.vz = Math.sin(angle) * rand(0, 1.6);
      s.size = glyph ? 0.16 : rand(0.07, 0.14);
      s.endSize = glyph ? 0.12 : 0.02;
      s.extra = rand(0.2, 0.6);
      s.rotation = glyph ? 0 : rand(0, 6.283);
      s.life = rand(1.4, 3.2);
      s.alpha = 1;
      paint(s, glyph ? (Math.random() < 0.5 ? CYAN_HOT : GOLD_HOT) : Math.random() < 0.35 ? GOLD_HOT : GOLD, glyph ? VIOLET_DEEP : COAL);
      this.pool.emit();
    }
  }

  /* ---------- Decals ---------- */

  private freeDecal(): Decal | null {
    for (const decal of this.decals) if (!decal.active) return decal;
    // All busy: take the one closest to done, so a new warning always shows.
    let oldest: Decal | null = null;
    for (const decal of this.decals) if (decal.closing >= 0 && (!oldest || decal.closing > oldest.closing)) oldest = decal;
    if (oldest) this.closeDecal(oldest);
    return oldest;
  }

  private startDecal(decal: Decal, owner: number, move: BossMoveName, x: number, z: number, windup: number): void {
    decal.active = true;
    decal.owner = owner;
    decal.move = move;
    decal.age = 0;
    decal.windup = Math.max(0.1, windup);
    decal.sinceHit = -1;
    decal.closing = -1;
    decal.originX = x;
    decal.originZ = z;
    decal.ringSpeed = 0;
    decal.ringMax = 0;
    decal.x = x;
    decal.z = z;
    decal.follow = null;
    decal.lockAt = Infinity;
    decal.hasAim = false;
    decal.aimHold = 0;
    decal.lifted = false;
    const { uniforms } = decal;
    uniforms.uProgress.value = 0;
    uniforms.uFade.value = 1;
    uniforms.uLock.value = 0;
    uniforms.uExtra.value.set(0, 0, 0, 0);
  }

  /** A ring already racing out from x, z, with no warning before it (a nova, a dive's shock, a collapse). */
  private raceRing(
    owner: number, move: BossMoveName, x: number, z: number, maxRadius: number, speed: number, thickness: number,
    colorA: THREE.Vector3, colorB: THREE.Vector3,
  ): void {
    const decal = this.freeDecal();
    if (!decal) return;
    this.startDecal(decal, owner, move, x, z, 0.1);
    decal.sinceHit = 0;
    decal.ringSpeed = speed;
    decal.ringMax = maxRadius;
    decal.holdSeconds = maxRadius / speed;
    const { uniforms, mesh } = decal;
    uniforms.uShape.value = SHAPE_RING;
    uniforms.uProgress.value = 1;
    uniforms.uExtra.value.set(0, thickness / 2, 1, 0);
    uniforms.uColorA.value.copy(colorA);
    uniforms.uColorB.value.copy(colorB);
    const half = maxRadius + thickness;
    uniforms.uSize.value.set(half, half);
    mesh.scale.set(half, half, 1);
    mesh.rotation.set(-Math.PI / 2, 0, 0);
    mesh.position.set(x, DECAL_Y, z);
    mesh.visible = true;
  }

  private closeDecal(decal: Decal): void {
    decal.active = false;
    decal.follow = null;
    decal.mesh.visible = false;
    decal.uniforms.uFade.value = 0;
  }

  /** Stack Overflow's circle: follows its player, snaps to the server's aims, then locks and pulses. */
  private stepDive(decal: Decal, seconds: number): void {
    const { crouchSeconds } = BOSS_MOVES.meteorDive;
    if (!decal.lifted && decal.age >= crouchSeconds) {
      decal.lifted = true;
      this.diveLaunch(decal.originX, decal.originZ);
    }
    let tx = decal.x;
    let tz = decal.z;
    let rate = 6;
    decal.aimHold -= seconds;
    if (decal.age >= decal.lockAt) {
      // Locked: only the server's final word moves it now, quickly.
      decal.follow = null;
      if (decal.hasAim) {
        tx = decal.aimX;
        tz = decal.aimZ;
      }
      rate = 22;
      decal.uniforms.uLock.value = Math.min(1, decal.uniforms.uLock.value + seconds * 6);
    } else if (decal.aimHold > 0 && decal.hasAim) {
      tx = decal.aimX;
      tz = decal.aimZ;
      rate = 18;
    } else {
      const target = decal.follow?.();
      if (target && Number.isFinite(target.x) && Number.isFinite(target.z)) {
        tx = target.x;
        tz = target.z;
      } else if (decal.hasAim) {
        tx = decal.aimX;
        tz = decal.aimZ;
      }
      // The server keeps the landing inside the leash; so does the warning.
      const dx = tx - ARENA.x;
      const dz = tz - ARENA.z;
      const far = Math.hypot(dx, dz);
      if (far > ARENA.leash) {
        tx = ARENA.x + (dx / far) * ARENA.leash;
        tz = ARENA.z + (dz / far) * ARENA.leash;
      }
    }
    const k = 1 - Math.exp(-rate * seconds);
    decal.x += (tx - decal.x) * k;
    decal.z += (tz - decal.z) * k;
    decal.mesh.position.set(decal.x, DECAL_Y, decal.z);
    const left = decal.windup - decal.age;
    if (left > 0 && left <= STREAK_SECONDS) this.diveStreak(decal.x, decal.z, left);
  }

  private stepDecal(decal: Decal, seconds: number): void {
    const { uniforms } = decal;
    decal.age += seconds;
    uniforms.uTime.value = this.clock;
    if (decal.closing >= 0) {
      decal.closing += seconds;
      uniforms.uFade.value = Math.max(0, 1 - decal.closing / DECAL_FADE_SECONDS);
      if (decal.closing >= DECAL_FADE_SECONDS) this.closeDecal(decal);
      return;
    }
    if (decal.sinceHit < 0) {
      uniforms.uProgress.value = Math.min(1, decal.age / decal.windup);
      if (decal.move === 'meteorDive') this.stepDive(decal, seconds);
      // The spawn sigil holds a moment once full, then fades on its own.
      if (decal.lockAt < 0 && decal.age >= decal.windup + decal.holdSeconds) decal.closing = 0;
      if (decal.age > decal.windup + DECAL_PATIENCE) decal.closing = 0;
      return;
    }
    decal.sinceHit += seconds;
    if (decal.ringSpeed > 0) uniforms.uExtra.value.x = Math.min(decal.ringMax, decal.ringSpeed * decal.sinceHit);
    if (decal.move === 'gravityWell' && uniforms.uShape.value === SHAPE_WELL) {
      uniforms.uExtra.value.z = Math.min(1, decal.sinceHit / BOSS_MOVES.gravityWell.pullSeconds);
    }
    if (decal.sinceHit >= decal.holdSeconds) decal.closing = 0;
  }

  update(seconds: number): void {
    this.clock += seconds;
    for (const decal of this.decals) if (decal.active) this.stepDecal(decal, seconds);
    for (let i = 0; i < MAX_SHOTS; i += 1) {
      const shot = this.shots[i];
      if (shot.active) this.stepShot(shot, i, seconds);
    }
    this.orbs.update(seconds);
    this.marksFx.update(seconds);
    this.gravity.update(seconds);
    this.awaken.update(seconds);
    const m = this.meteorAt;
    if (this.awaken.meteor(m) && m.left > 0) this.meteorStreak(m.x, m.y, m.z, m.left, seconds);
  }

  /** How many rain marks are falling or fading now, for the effects lab. */
  get markCount(): number {
    return this.marksFx.count;
  }

  dispose(): void {
    for (const shot of this.shots) if (shot.active) this.endShot(shot);
    for (const decal of this.decals) this.scene.remove(decal.mesh);
    for (const material of this.materials) material.dispose();
    this.geometry.dispose();
    this.marksFx.dispose();
    this.gravity.dispose();
    this.orbs.dispose();
    this.awaken.dispose();
  }
}
