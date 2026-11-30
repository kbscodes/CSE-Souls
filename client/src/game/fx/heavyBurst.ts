import * as THREE from 'three';
import { HeavyId } from '../../../../shared/combat';
import { getSettings, type QualityPreset } from '../../settings';
import { snapUniform } from '../psxRenderer';
import { ATLAS, type AtlasSprite } from './atlas';
import type { LightAt } from './boss';
import { DISC_CIRCLE, DISC_CRACKS, DISC_HALO, DISC_SHOCK, GroundBank } from './heavyParts';
import { FACE_CAMERA, FACE_DIGIT_TINT, FACE_VELOCITY, type ParticlePool, type ParticleSpec } from './particles';

/*
 * The magic burst where a heavy attack connects, seen by everyone near it (driven by the server's 'hit' events
 * that carry hv). Layers, all fire-and-forget:
 *   - a white-hot core flash that snaps up in a few frames and fades by about 0.25 s, with a four-point star;
 *   - a soft tinted bloom under it and a camera-facing shell ring with binary dust riding it (reads as a sphere);
 *   - a shockwave ring racing out over the ground and one or two upright rings round the hit point;
 *   - glyph sparks (glowing 0s and 1s) and light streaks sprayed outward, falling and fading;
 *   - a short point light, then a faint puff of embers or dust that lingers.
 *
 * Looks by weapon family: blades and the bow are cyan-white with gold, crisp and sharp; the hammer is warm ember,
 * chunkier, with ground debris, cracks and a bigger ground ring; the staffs are arcane violet and cyan with a
 * spinning sigil on the ground. Stronger hits (full charge, the katana's wave) get a bigger burst.
 *
 * Budget: one instanced draw call for the flashes (FlashBank), one GroundBank for the rings, the shared particle
 * pool for the rest. At most MAX_BURSTS run at once (others' bursts past that are skipped, yours never), the
 * particle count shrinks as more bursts overlap, on the Low quality preset, far away and on phones, and a rolling
 * budget caps the particles all bursts can spend. Nothing is allocated per hit.
 */

const MAX_BURSTS = 24;
/** Flash instances: a core, a bloom and a shell per burst, with room for overlap. */
const FLASH_CAPACITY = MAX_BURSTS * 3 + 8;
/** Ground rings, upright rings, cracks and sigils. */
const RING_CAPACITY = MAX_BURSTS * 4;
/** Seconds a burst counts as running, for the cap. */
const BURST_SECONDS = 0.6;
/** Rolling particle budget for all bursts together. */
const BUDGET_WINDOW = 0.25;
const BUDGET_DESKTOP = 900;
const BUDGET_PHONE = 360;
const FAR_DISTANCE = 42;
const TAU = Math.PI * 2;

const QUALITY_SHARE: Readonly<Record<QualityPreset, number>> = { low: 0.4, medium: 0.72, high: 1 };

type Rgb = readonly [number, number, number];

function rgb(hex: string, boost = 1): Rgb {
  const c = new THREE.Color(hex);
  return [c.r * boost, c.g * boost, c.b * boost];
}

/** Weapon families: blades and the bow, the hammer, the staffs. Index into LOOKS. */
const Family = { Blade: 0, Heavy: 1, Mage: 2 } as const;
type Family = (typeof Family)[keyof typeof Family];

interface Look {
  /** White-hot core, the family's own color, its accent, and the deep color things fade to. */
  hot: Rgb;
  mid: Rgb;
  accent: Rgb;
  deep: Rgb;
  light: THREE.Color;
  /** Core flash, bloom and shell sizes in meters at power 1. */
  core: number;
  bloom: number;
  shell: number;
  /** Ground ring radius at power 1. */
  ground: number;
  /** Upright ring radius at power 1. */
  upright: number;
  glyphs: number;
  streaks: number;
}

const LOOKS: readonly Look[] = [
  {
    hot: rgb('#ffffff', 1.5), mid: rgb('#9fefff', 1.15), accent: rgb('#ffd98a', 1.2), deep: rgb('#3f62ff'),
    light: new THREE.Color('#bff3ff'), core: 1.25, bloom: 2.6, shell: 2.4, ground: 2.2, upright: 1.35, glyphs: 26, streaks: 20,
  },
  {
    hot: rgb('#fff1cc', 1.5), mid: rgb('#ff9440', 1.15), accent: rgb('#ffd06a', 1.15), deep: rgb('#6e2408'),
    light: new THREE.Color('#ffa055'), core: 1.55, bloom: 3.1, shell: 2.9, ground: 3.6, upright: 1.6, glyphs: 20, streaks: 12,
  },
  {
    hot: rgb('#f7f0ff', 1.5), mid: rgb('#a98bff', 1.2), accent: rgb('#6fe8ff', 1.15), deep: rgb('#4a22c8'),
    light: new THREE.Color('#b9a0ff'), core: 1.35, bloom: 2.9, shell: 2.6, ground: 2.6, upright: 1.45, glyphs: 30, streaks: 10,
  },
];

/** GroundBank palettes (by HeavyId) for each family's two ring colors. */
const RING_MAIN = [HeavyId.CrescentBit, HeavyId.Bitquake, HeavyId.BitSwarm] as const;
const RING_ACCENT = [HeavyId.BinaryLance, HeavyId.Bitquake, HeavyId.PiercingBit] as const;

const DUST = rgb('#6d5a44');
const DUST_DARK = rgb('#3a2f24');
const STONE = rgb('#2a2622');

const SPRITE = {
  glow: ATLAS.glow,
  streak: ATLAS['spark-streak'],
  embers: [ATLAS['ember-1'], ATLAS['ember-2'], ATLAS['ember-3']] as readonly AtlasSprite[],
  dust: [ATLAS['dust-1'], ATLAS['dust-2']] as readonly AtlasSprite[],
  grit: ATLAS['dust-3'],
};

function familyOf(h: number): Family {
  if (h === HeavyId.Bitquake) return Family.Heavy;
  if (h === HeavyId.CrescentBit || h === HeavyId.PiercingBit) return Family.Blade;
  return Family.Mage;
}

function rand(low: number, high: number): number {
  return low + Math.random() * (high - low);
}

function pick<T>(list: readonly T[]): T {
  return list[(Math.random() * list.length) | 0];
}

function paint(s: ParticleSpec, from: Rgb, to: Rgb): void {
  s.r = from[0]; s.g = from[1]; s.b = from[2];
  s.r2 = to[0]; s.g2 = to[1]; s.b2 = to[2];
}

/* ---------- Flashes: camera-facing core, bloom and shell, one draw call ---------- */

const FLASH_CORE = 0;
const FLASH_SHELL = 1;
const FLASH_BLOOM = 2;
const STRIDE = 16;

const FLASH_VERTEX = /* glsl */ `
  // b0: position, birth. b1: life, size, kind, seconds to full size. b2: core rgb, intensity. b3: edge rgb, seed.
  attribute vec4 b0;
  attribute vec4 b1;
  attribute vec4 b2;
  attribute vec4 b3;
  uniform float uTime;
  uniform vec2 uSnap;
  varying vec2 vUv;
  varying float vFade;
  varying float vT;
  varying float vKind;
  varying float vSeed;
  varying vec3 vCore;
  varying vec3 vEdge;

  void main() {
    float age = uTime - b0.w;
    if (b1.x <= 0.0 || age < 0.0 || age > b1.x) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      vFade = 0.0;
      return;
    }
    float t = age / b1.x;
    float kind = b1.z;
    float scale;
    float fade;
    if (kind < 0.5) {
      // Snaps up to full size in b1.w seconds, keeps swelling a little while it fades.
      float up = clamp(age / max(b1.w, 0.001), 0.0, 1.0);
      scale = b1.y * (0.2 + 0.8 * (1.0 - pow(1.0 - up, 3.0))) * (1.0 + 0.3 * t);
      float after = clamp((age - b1.w) / max(b1.x - b1.w, 0.001), 0.0, 1.0);
      fade = (1.0 - after) * (1.0 - after);
    } else if (kind < 1.5) {
      // The shell races out and thins.
      scale = b1.y * (0.12 + 0.88 * (1.0 - pow(1.0 - t, 3.0)));
      fade = (1.0 - t) * smoothstep(0.0, 0.03, age);
    } else {
      scale = b1.y * (0.55 + 0.45 * (1.0 - (1.0 - t) * (1.0 - t)));
      fade = (1.0 - t) * (1.0 - t);
    }
    vec4 mv = viewMatrix * vec4(b0.xyz, 1.0);
    // Pulled toward the camera so the body it hit doesn't swallow it.
    mv.z = min(mv.z + 0.7, -0.25);
    float a = b3.w * 6.28318 + (kind < 0.5 ? age * 1.8 : 0.0);
    float c = cos(a);
    float s = sin(a);
    vec2 p = vec2(position.x * c - position.y * s, position.x * s + position.y * c);
    mv.xy += p * scale;
    gl_Position = projectionMatrix * mv;
    if (gl_Position.w > 0.0) {
      vec3 ndc = gl_Position.xyz / gl_Position.w;
      ndc.xy = floor(ndc.xy * uSnap + 0.5) / uSnap;
      gl_Position.xyz = ndc * gl_Position.w;
    }
    vUv = position.xy * 2.0;
    vFade = fade * b2.w;
    vT = t;
    vKind = kind;
    vSeed = b3.w * 97.0;
    vCore = b2.rgb;
    vEdge = b3.rgb;
  }
`;

const FLASH_FRAGMENT = /* glsl */ `
  uniform sampler2D tDigits;
  uniform float uTime;
  varying vec2 vUv;
  varying float vFade;
  varying float vT;
  varying float vKind;
  varying float vSeed;
  varying vec3 vCore;
  varying vec3 vEdge;

  float hash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
  }

  float glyph(vec2 cell, vec2 local, float rate, float seed) {
    float digit = step(0.5, hash(cell + floor(uTime * rate + seed)));
    vec4 tex = texture2D(tDigits, vec2((clamp(local.x, 0.02, 0.98) + digit) * 0.5, clamp(local.y, 0.02, 0.98)));
    return max(tex.r, max(tex.g, tex.b)) * tex.a;
  }

  void main() {
    if (vFade < 0.003) discard;
    float d = length(vUv);
    if (d > 1.0) discard;
    vec3 color;
    if (vKind < 0.5) {
      // White-hot centre, a tinted body and a four-point star with fainter diagonals.
      float core = exp(-d * d * 22.0);
      float body = exp(-d * d * 5.0);
      float falloff = 1.0 - d;
      float rays = (exp(-abs(vUv.x) * 34.0) + exp(-abs(vUv.y) * 34.0)) * falloff * falloff;
      vec2 q = vec2(vUv.x + vUv.y, vUv.x - vUv.y) * 0.7071;
      rays += (exp(-abs(q.x) * 60.0) + exp(-abs(q.y) * 60.0)) * falloff * falloff * 0.4;
      color = vCore * (core * 2.0 + rays * 0.85) + vEdge * body * 0.85;
    } else if (vKind < 1.5) {
      // A hot thin rim with binary dust riding just inside it.
      float sharp = 10.0 + 26.0 * vT;
      float edge = exp(-pow((d - 0.88) * sharp, 2.0));
      float wash = smoothstep(0.35, 0.88, d) * (1.0 - smoothstep(0.88, 1.0, d)) * 0.22;
      float a = atan(vUv.y, vUv.x);
      float s = fract(a / 6.28318 + vSeed) * 26.0;
      float band = (d - 0.7) / 0.13;
      float dust = band > 0.0 && band < 1.0
        ? glyph(vec2(floor(s), vSeed), vec2(fract(s), band), 8.0, vSeed) * step(0.45, hash(vec2(floor(s), vSeed + 3.0)))
        : 0.0;
      color = vCore * edge * 0.9 + vEdge * (wash + edge * 0.6) + vEdge * dust * 0.9;
    } else {
      color = vEdge * exp(-d * d * 3.2) * (1.0 - d) * 0.75;
    }
    gl_FragColor = vec4(color * vFade, 1.0);
  }
`;

class FlashBank {
  readonly mesh: THREE.Mesh;
  private readonly data: Float32Array;
  private readonly buffer: THREE.InstancedInterleavedBuffer;
  private readonly geometry: THREE.InstancedBufferGeometry;
  private readonly base = new THREE.PlaneGeometry(1, 1);
  private readonly material: THREE.ShaderMaterial;
  private readonly time: THREE.IUniform<number> = { value: 0 };
  private cursor = 0;
  private dirty = false;
  private now = 0;

  constructor(private readonly capacity: number, digits: THREE.Texture) {
    this.data = new Float32Array(capacity * STRIDE);
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.setIndex(this.base.getIndex());
    geometry.setAttribute('position', this.base.getAttribute('position'));
    this.buffer = new THREE.InstancedInterleavedBuffer(this.data, STRIDE, 1);
    this.buffer.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < 4; i += 1) geometry.setAttribute(`b${i}`, new THREE.InterleavedBufferAttribute(this.buffer, 4, i * 4));
    geometry.instanceCount = capacity;
    this.geometry = geometry;
    this.material = new THREE.ShaderMaterial({
      vertexShader: FLASH_VERTEX,
      fragmentShader: FLASH_FRAGMENT,
      uniforms: { uTime: this.time, uSnap: snapUniform, tDigits: { value: digits } },
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.mesh = new THREE.Mesh(geometry, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 22;
  }

  /** One flash, oldest slot first. */
  add(kind: number, x: number, y: number, z: number, life: number, size: number, rise: number, core: Rgb, edge: Rgb, intensity: number, delay = 0): void {
    const i = this.cursor;
    this.cursor = (i + 1) % this.capacity;
    const o = i * STRIDE;
    const d = this.data;
    d[o] = x; d[o + 1] = y; d[o + 2] = z; d[o + 3] = this.now + delay;
    d[o + 4] = life; d[o + 5] = size; d[o + 6] = kind; d[o + 7] = rise;
    d[o + 8] = core[0]; d[o + 9] = core[1]; d[o + 10] = core[2]; d[o + 11] = intensity;
    d[o + 12] = edge[0]; d[o + 13] = edge[1]; d[o + 14] = edge[2]; d[o + 15] = Math.random();
    this.dirty = true;
  }

  update(time: number): void {
    this.now = time;
    this.time.value = time;
    if (this.dirty) {
      this.buffer.needsUpdate = true;
      this.dirty = false;
    }
  }

  dispose(): void {
    this.geometry.dispose();
    this.base.dispose();
    this.material.dispose();
  }
}

/* ---------- The burst ---------- */

export interface BurstHit {
  /** HeavyId of the heavy that landed. */
  h: number;
  x: number;
  /** Hit height (chest of what was hit). */
  y: number;
  z: number;
  /** Direction the blow travelled, radians (0 is +z). */
  dirYaw: number;
  /** A full charge or the katana's wave: a bigger burst. */
  strong: boolean;
  /** Your own hit: a little bigger, always drawn. */
  mine: boolean;
  kill: boolean;
}

export class HeavyBurst {
  /** Ground height for the shockwave ring. HeavyFx keeps it in step. */
  groundY = 0;

  private readonly flashes: FlashBank;
  private readonly rings: GroundBank;
  /** When each running burst ends, for the cap. */
  private readonly ends = new Float64Array(MAX_BURSTS);
  private readonly eye = new THREE.Vector3();
  private readonly budget: number;
  private readonly spend: number;
  private clock = 0;
  private windowStart = 0;
  private spent = 0;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly camera: THREE.Camera,
    private readonly pool: ParticlePool,
    private readonly lightAt: LightAt,
    digits: THREE.Texture,
  ) {
    const phone = pool.capacity < 2000;
    this.spend = phone ? 0.5 : 1;
    this.budget = phone ? BUDGET_PHONE : BUDGET_DESKTOP;
    this.flashes = new FlashBank(FLASH_CAPACITY, digits);
    this.rings = new GroundBank(RING_CAPACITY, digits);
    scene.add(this.flashes.mesh, this.rings.mesh);
  }

  /** Plays one burst. Returns false when it was skipped for the cap. */
  play(hit: BurstHit): boolean {
    // The cap: a free burst slot, or (yours only) the one closest to ending.
    let slot = -1;
    let running = 0;
    let soonest = 0;
    for (let i = 0; i < MAX_BURSTS; i += 1) {
      if (this.ends[i] > this.clock) {
        running += 1;
        if (this.ends[i] < this.ends[soonest]) soonest = i;
      } else if (slot < 0) {
        slot = i;
      }
    }
    if (slot < 0) {
      if (!hit.mine) return false;
      slot = soonest;
    }
    this.ends[slot] = this.clock + BURST_SECONDS;

    const family = familyOf(hit.h);
    const look = LOOKS[family];
    const { x, y, z, dirYaw } = hit;
    const dirX = Math.sin(dirYaw);
    const dirZ = Math.cos(dirYaw);
    const power = (hit.strong ? 1.45 : 1) * (hit.mine ? 1.15 : 1) * (hit.kill ? 1.12 : 1);
    const quality = getSettings().quality;
    const low = quality === 'low';
    const far = this.isFar(x, y, z);

    // How many particles this burst may spend: quality, distance, phones, overlap, then the rolling budget.
    if (this.clock - this.windowStart > BUDGET_WINDOW) {
      this.windowStart = this.clock;
      this.spent = 0;
    }
    const crowd = 1 / (1 + Math.max(0, running - 3) * 0.14);
    let share = (QUALITY_SHARE[quality] ?? 1) * this.spend * crowd * (far ? 0.35 : 1);
    const wanted = (look.glyphs + look.streaks + 16) * power * share;
    const left = Math.max(0, this.budget - this.spent);
    if (wanted > left) share *= left / Math.max(1, wanted);
    const scale = power * share;

    /* The flash: core, bloom, shell. */
    this.flashes.add(FLASH_CORE, x, y, z, 0.26, look.core * power, 0.05, look.hot, look.mid, 1.15);
    this.flashes.add(FLASH_BLOOM, x, y, z, 0.38, look.bloom * power, 0, look.mid, family === Family.Blade ? look.accent : look.mid, 0.8);
    this.flashes.add(FLASH_SHELL, x, y, z, 0.42, look.shell * power, 0, look.hot, look.mid, hit.strong ? 1.1 : 0.85);

    /* Rings. */
    const g = this.groundY;
    const main = RING_MAIN[family];
    const accent = RING_ACCENT[family];
    const groundR = look.ground * power;
    this.rings.add(false, DISC_SHOCK, main, 1.1, 0.5, 0.15, 0, 0, x, g + 0.06, z, 0, 0, 0.25, groundR, 0.38, 0);
    const uprightR = look.upright * power;
    this.rings.add(false, DISC_SHOCK, main, 1.05, 0.34, 0.1, 0, 0, x, y, z, dirYaw, Math.PI / 2, 0.15, uprightR, 0.22, 0);
    if (!low && (hit.strong || family === Family.Blade)) {
      // A second upright ring across the first, so the blast reads round.
      this.rings.add(false, DISC_SHOCK, accent, 0.85, 0.4, 0.12, 0, 0.03, x, y, z, dirYaw + Math.PI / 2, Math.PI / 2, 0.15, uprightR * 1.15, 0.28, 0);
    }
    if (family === Family.Heavy) {
      // Chunkier: a second, slower ground wave and glowing cracks under the blow.
      if (!low) this.rings.add(false, DISC_SHOCK, accent, 0.75, 0.65, 0.25, 0, 0.07, x, g + 0.07, z, 0, 0, 0.4, groundR * 1.35, 0.5, 0);
      this.rings.add(false, DISC_CRACKS, main, 1.0 * power, 1.3, 0.5, 0.02, 0, x, g + 0.05, z, rand(0, TAU), 0, groundR * 0.45, groundR * 0.5, 0.12, 0);
    } else if (family === Family.Mage) {
      // An arcane sigil flashing open on the ground, turning as it fades.
      this.rings.add(false, DISC_CIRCLE, main, 0.95 * power, 0.7, 0.25, 0.04, 0, x, g + 0.08, z, rand(0, TAU), 0, groundR * 0.35, groundR * 0.7, 0.25, 2.4);
    } else if (!low) {
      this.rings.add(false, DISC_HALO, accent, 0.8, 0.35, 0.1, 0, 0, x, g + 0.07, z, 0, 0, 0.3, groundR * 0.6, 0.2, 0);
    }

    /* The light: yours and the strong ones always, others while few are running. */
    if (hit.mine || hit.strong || running < 6) this.lightAt(x, y + 0.3, z, look.light, (hit.mine ? 9 : 6) * power, 13);

    /* Particles. */
    let used = 0;

    // Glyph sparks: glowing 0s and 1s sprayed outward, biased along the blow, falling and fading.
    const glyphs = Math.round(look.glyphs * scale);
    for (let i = 0; i < glyphs; i += 1) {
      const a = rand(0, TAU);
      const up = rand(-0.25, 0.95);
      const flat = Math.sqrt(1 - up * up);
      const speed = rand(2.5, 6.5) * (family === Family.Heavy ? 0.85 : 1) * Math.sqrt(power);
      const s = this.pool.reset();
      s.face = FACE_DIGIT_TINT;
      s.ignoreFog = true;
      s.additive = 0.95;
      s.minPixels = 5;
      s.fadeIn = 0.02;
      s.fadeOut = 0.45;
      s.x = x; s.y = y; s.z = z;
      s.vx = Math.cos(a) * flat * speed + dirX * 2;
      s.vy = up * speed + 1;
      s.vz = Math.sin(a) * flat * speed + dirZ * 2;
      s.gravity = family === Family.Mage ? 3.5 : 7;
      s.drag = family === Family.Blade ? 1.6 : 1.2;
      s.size = rand(0.08, 0.13) * (family === Family.Heavy ? 1.25 : 1) * (hit.strong ? 1.15 : 1);
      s.endSize = s.size * 0.6;
      s.life = rand(0.45, 0.85);
      const bright = i % 3 === 0;
      if (family === Family.Blade && i % 4 === 1) paint(s, look.accent, look.mid);
      else if (family === Family.Mage && i % 2 === 1) paint(s, look.accent, look.deep);
      else paint(s, bright ? look.hot : look.mid, bright ? look.mid : look.deep);
      this.pool.emit();
    }
    used += glyphs;

    // Streaks: thin and fast for blades, fewer and fatter for the hammer, curling motes for the staffs.
    const streaks = Math.round(look.streaks * scale);
    const s = this.pool.reset();
    s.face = FACE_VELOCITY;
    s.sprite = SPRITE.streak;
    s.additive = 1;
    s.ignoreFog = true;
    s.minPixels = 1;
    s.fadeOut = 0.35;
    s.gravity = family === Family.Heavy ? 9 : 5;
    s.drag = 2.4;
    for (let i = 0; i < streaks; i += 1) {
      const a = rand(0, TAU);
      const up = rand(-0.4, 0.9);
      const flat = Math.sqrt(1 - up * up);
      const speed = rand(6, 13) * Math.sqrt(power);
      s.x = x; s.y = y; s.z = z;
      s.vx = Math.cos(a) * flat * speed + dirX * 3;
      s.vy = up * speed;
      s.vz = Math.sin(a) * flat * speed + dirZ * 3;
      s.size = family === Family.Heavy ? rand(0.06, 0.09) : rand(0.03, 0.055);
      s.endSize = s.size * 0.4;
      s.aspect = family === Family.Heavy ? rand(4, 7) : rand(8, 14);
      s.life = rand(0.18, 0.4);
      paint(s, look.hot, family === Family.Blade && i % 3 === 0 ? look.accent : look.mid);
      this.pool.emit();
    }
    used += streaks;

    if (family === Family.Heavy) used += this.debris(x, z, power, share, low);

    // The lingering puff: embers drifting up (and arcane motes for the staffs), then a faint dust cloud.
    const embers = Math.round((family === Family.Mage ? 10 : 7) * scale);
    const e = this.pool.reset();
    e.face = FACE_CAMERA;
    e.additive = 1;
    e.minPixels = 1;
    e.fadeIn = 0.15;
    e.fadeOut = 0.45;
    e.gravity = -0.5;
    e.drag = 1.4;
    for (let i = 0; i < embers; i += 1) {
      const a = rand(0, TAU);
      const r = rand(0.1, 0.5) * power;
      e.sprite = family === Family.Mage ? SPRITE.glow : pick(SPRITE.embers);
      e.x = x + Math.cos(a) * r; e.y = y + rand(-0.3, 0.3); e.z = z + Math.sin(a) * r;
      e.vx = Math.cos(a) * rand(0.3, 1.2); e.vy = rand(0.4, 1.4); e.vz = Math.sin(a) * rand(0.3, 1.2);
      e.size = rand(0.04, 0.08);
      e.endSize = e.size * 0.4;
      e.rotation = rand(0, TAU);
      e.extra = rand(0.1, 0.3);
      e.life = rand(0.8, 1.4);
      e.delay = rand(0.04, 0.14);
      paint(e, family === Family.Mage && i % 2 === 0 ? look.accent : look.hot, look.mid);
      this.pool.emit();
    }
    used += embers;
    if (!low && !far) {
      const puffs = Math.round((family === Family.Heavy ? 5 : 3) * scale);
      const p = this.pool.reset();
      p.fadeIn = 0.1;
      p.fadeOut = 0.3;
      p.drag = 2.5;
      p.gravity = -0.15;
      for (let i = 0; i < puffs; i += 1) {
        const a = rand(0, TAU);
        p.sprite = pick(SPRITE.dust);
        p.x = x + Math.cos(a) * 0.2; p.y = y + rand(-0.2, 0.2); p.z = z + Math.sin(a) * 0.2;
        p.vx = Math.cos(a) * rand(0.6, 1.6); p.vy = rand(0.2, 0.6); p.vz = Math.sin(a) * rand(0.6, 1.6);
        p.size = rand(0.5, 0.8) * power;
        p.endSize = p.size * 2;
        p.rotation = rand(0, TAU);
        p.spin = rand(-0.6, 0.6);
        p.life = rand(0.8, 1.2);
        p.delay = 0.05;
        p.alpha = family === Family.Heavy ? 0.22 : 0.12;
        paint(p, DUST, DUST_DARK);
        this.pool.emit();
      }
      used += puffs;
    }
    this.spent += used;
    return true;
  }

  update(seconds: number): void {
    this.clock += seconds;
    this.eye.setFromMatrixPosition(this.camera.matrixWorld);
    this.flashes.update(this.clock);
    this.rings.update(this.clock);
  }

  dispose(): void {
    this.scene.remove(this.flashes.mesh, this.rings.mesh);
    this.flashes.dispose();
    this.rings.dispose();
  }

  /** The hammer's ground debris: stone chunks thrown up and dust pushed out along the ground. */
  private debris(x: number, z: number, power: number, share: number, low: boolean): number {
    const g = this.groundY;
    const s = this.pool.reset();
    s.fadeOut = 0.6;
    s.drag = 0.8;
    s.gravity = 14;
    s.minPixels = 1;
    const chunks = Math.round(12 * power * share);
    for (let i = 0; i < chunks; i += 1) {
      const a = rand(0, TAU);
      const out = rand(1.5, 4.5);
      s.sprite = SPRITE.grit;
      s.x = x + Math.cos(a) * rand(0.1, 0.6); s.y = g + 0.1; s.z = z + Math.sin(a) * rand(0.1, 0.6);
      s.vx = Math.cos(a) * out; s.vz = Math.sin(a) * out; s.vy = rand(3, 6) * power;
      s.size = s.endSize = rand(0.08, 0.16);
      s.rotation = rand(0, TAU);
      s.spin = rand(-8, 8);
      s.life = rand(0.6, 1.0);
      paint(s, STONE, STONE);
      this.pool.emit();
    }
    if (low) return chunks;
    const d = this.pool.reset();
    d.fadeIn = 0.05;
    d.fadeOut = 0.25;
    d.drag = 4;
    d.gravity = -0.1;
    const puffs = Math.round(8 * power * share);
    for (let i = 0; i < puffs; i += 1) {
      const a = (i / Math.max(1, puffs)) * TAU + rand(-0.2, 0.2);
      const speed = rand(3.5, 6) * power;
      d.sprite = pick(SPRITE.dust);
      d.x = x + Math.cos(a) * 0.3; d.y = g + rand(0.15, 0.35); d.z = z + Math.sin(a) * 0.3;
      d.vx = Math.cos(a) * speed; d.vz = Math.sin(a) * speed; d.vy = rand(0.1, 0.5);
      d.size = rand(0.45, 0.75) * power;
      d.endSize = d.size * 2.1;
      d.rotation = rand(0, TAU);
      d.spin = rand(-0.8, 0.8);
      d.life = rand(0.55, 1.0);
      d.alpha = rand(0.18, 0.28);
      paint(d, DUST, DUST_DARK);
      this.pool.emit();
    }
    return chunks + puffs;
  }

  private isFar(x: number, y: number, z: number): boolean {
    const dx = x - this.eye.x;
    const dy = y - this.eye.y;
    const dz = z - this.eye.z;
    return dx * dx + dy * dy + dz * dz > FAR_DISTANCE * FAR_DISTANCE;
  }
}
