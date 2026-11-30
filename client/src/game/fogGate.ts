import * as THREE from 'three';
import { ARENA_FOG, FOG_REACH_SECONDS, FOG_WALK_SECONDS, canEnterFog, gateAcross, gateAlong } from '../../../shared/arena';
import { FOG_GATE } from '../../../shared/layout';
import { sound, type LoopHandle } from '../sound';

/*
 * The golden mist in the arena's gate. It stands while Hartlof The Bull lives and the sim treats it as a wall
 * (shared/arena.ts); this file is only how it looks and sounds.
 *
 * - The mist: two layered planes filling the archway, one mesh and one draw call, with a two-sided shader:
 *   a slow upward swirl of noise from warm gold to pale gold, a brighter core and soft edges tucked into the posts.
 *   Up to 8 ripples spread where someone touches it or walks through it.
 * - Motes: about 40 golden specks drifting in and around it (one draw call). They gather when it forms and
 *   float away when it clears.
 * - The veil: your own walk through washes the screen pale gold (one draw call, only while it shows).
 * No lights, nothing allocated per frame, and no draw calls at all while the mist is down.
 */

/** The opening the mist fills, in meters: half its width (edges hide inside the posts) and its height. */
const MIST_HALF_WIDTH = 3.7;
const MIST_HEIGHT = 7;
/** Where the side walls stop and the arch begins. */
const ARCH_SPRING = 4.9;
/** The two layers sit this far either side of the gate's centre line. */
const LAYER_OFFSET = 0.16;
const RIPPLES = 8;
const MOTES = 40;
const SEAL_SECONDS = 1.6;
/** The bright pulse lands with fog-seal's boom. */
const SEAL_PULSE_AT = 0.55;
const CLEAR_SECONDS = 2.5;
/** The hum starts within HUM_NEAR meters of the gate and stops past HUM_FAR. */
const HUM_NEAR = 25;
const HUM_FAR = 28;
const VEIL_PEAK = 0.85;
/** Height of a hand reaching into the mist, and of a walker's chest. */
const REACH_HEIGHT = 1.35;
const WALKER_HEIGHT = 1.15;

const enum Mode {
  Down,
  Sealing,
  Up,
  Clearing,
}

const enum Slot {
  Free = 0,
  Touch = 1,
  Walker = 2,
}

const NOISE_GLSL = /* glsl */ `
  float hash(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }
  float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
  }
  float fbm(vec2 p) {
    float sum = 0.0;
    float amp = 0.5;
    for (int i = 0; i < 4; i++) {
      sum += amp * vnoise(p);
      p = p * 2.03 + vec2(1.7, 9.2);
      amp *= 0.5;
    }
    return sum;
  }
`;

const RIPPLE_GLSL = /* glsl */ `
  uniform vec4 uRipples[${RIPPLES}];
  // x across, y height, z age in seconds, w strength: above 0 a single ring from a touch, below 0 a walker
  // pushing through, which sends out rings over and over.
  float ripples(vec2 p, out vec2 push) {
    float sum = 0.0;
    push = vec2(0.0);
    for (int i = 0; i < ${RIPPLES}; i++) {
      vec4 r = uRipples[i];
      float strength = abs(r.w);
      if (strength < 0.002) continue;
      vec2 d = (p - r.xy) * vec2(1.0, 0.8);
      float dist = length(d);
      float wave;
      if (r.w > 0.0) {
        float front = r.z * 2.6;
        wave = exp(-pow((dist - front) * 2.4, 2.0)) * exp(-r.z * 1.3) + 1.2 * exp(-dist * dist * 1.6) * exp(-r.z * 2.2);
      } else {
        float phase = fract(r.z * 1.15);
        float front = phase * 2.4;
        wave = exp(-pow((dist - front) * 2.6, 2.0)) * (1.0 - phase) + 0.9 * exp(-dist * dist * 1.3);
      }
      wave *= strength;
      sum += wave;
      push += d / (dist + 0.05) * wave;
    }
    return sum;
  }
`;

const MIST_VERTEX = /* glsl */ `
  uniform float uClear;
  attribute float aLayer;
  varying vec2 vP;
  varying float vLayer;
  varying float vDepth;
  ${RIPPLE_GLSL}
  void main() {
    vec3 p = position;
    vec2 push;
    float rip = ripples(p.xy, push);
    // Each layer bulges away from the centre line where it ripples, so a ring reads in depth from the side too.
    p.z += rip * 0.22 * (aLayer > 0.5 ? 1.0 : -1.0);
    p.xy += push * 0.05;
    // Clearing, what is left lifts away.
    p.y += uClear * uClear * 1.8;
    vP = position.xy;
    vLayer = aLayer;
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    vDepth = -mv.z;
    gl_Position = projectionMatrix * mv;
  }
`;

const MIST_FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform float uLevel;
  uniform float uClear;
  uniform float uPulse;
  uniform vec2 uFog;
  uniform vec3 uGold;
  uniform vec3 uPale;
  uniform vec3 uDeep;
  varying vec2 vP;
  varying float vLayer;
  varying float vDepth;
  ${NOISE_GLSL}
  ${RIPPLE_GLSL}
  void main() {
    vec2 p = vP;
    // The archway: straight sides up to the spring line, then an elliptical arch, every edge soft.
    float side = ${MIST_HALF_WIDTH.toFixed(2)} - abs(p.x);
    float archY = max(0.0, p.y - ${ARCH_SPRING.toFixed(2)});
    float arch = 1.0 - length(vec2(p.x / ${MIST_HALF_WIDTH.toFixed(2)}, archY / ${(MIST_HEIGHT - ARCH_SPRING).toFixed(2)}));
    float edge = smoothstep(0.0, 0.55, side) * smoothstep(0.0, 0.14, arch) * smoothstep(-0.05, 0.4, p.y);
    if (edge <= 0.0) discard;

    vec2 push;
    float rip = ripples(p, push);
    float t = uTime;
    float rise = 0.2 + uClear * 0.9;
    // Two layers, two drifts: the gap between them is what makes it read as a volume.
    vec2 q = p * vec2(0.62, 0.24) + vec2(vLayer * 3.7, -t * rise * (0.85 + vLayer * 0.3)) + push * 0.15;
    vec2 warp = vec2(fbm(q * 1.3 + vec2(0.0, t * 0.07)), fbm(q * 1.3 + vec2(5.2, -t * 0.05)));
    float n = fbm(q + (warp - 0.5) * 1.7 + vec2(sin(p.y * 0.6 + t * 0.4) * 0.25, 0.0));

    float core = exp(-pow(p.x / 2.2, 2.0)) * exp(-pow((p.y - 2.6) / 2.6, 2.0));
    float density = clamp(n * 1.7 - 0.5 + core * 0.3, 0.0, 1.0);

    // Forming: the densest wisps come first. Clearing: it thins from the bottom up along a ragged line.
    float present = clamp((uLevel * 1.35 - (1.0 - n)) * 3.0, 0.0, 1.0);
    float line = -2.5 + uClear * 11.0;
    float kept = smoothstep(line, line + 1.2, p.y + (n - 0.5) * 2.2);

    float alpha = edge * present * kept * (0.1 + 0.6 * density * density + 0.12 * core);
    alpha += edge * kept * present * min(rip, 1.5) * 0.3;
    alpha += edge * uPulse * 0.45;

    vec3 color = mix(uDeep, uGold, smoothstep(0.1, 0.55, density));
    color = mix(color, uPale, smoothstep(0.5, 0.95, density + core * 0.25));
    color += uPale * (smoothstep(0.62, 0.8, n) * 0.25 + min(rip, 1.5) * 0.45 + uPulse * 0.9);

    // The scene's fog hides it with distance, but a faint glow stays as a beacon down the road.
    float fogged = smoothstep(uFog.x, uFog.y, vDepth);
    alpha *= 1.0 - 0.85 * fogged;
    gl_FragColor = vec4(color * 1.15, clamp(alpha, 0.0, 0.9));
  }
`;

const MOTE_VERTEX = /* glsl */ `
  uniform float uTime;
  uniform float uGather;
  uniform float uClear;
  uniform float uScale;
  attribute vec4 aSeed;
  varying float vFlicker;
  void main() {
    float phase = aSeed.z * 6.2832;
    float speed = aSeed.w;
    vec3 p;
    p.x = aSeed.x + sin(uTime * 0.7 + phase) * 0.35;
    p.y = mod(aSeed.y + uTime * speed * 0.35, ${MIST_HEIGHT.toFixed(1)});
    p.z = sin(uTime * 0.45 + phase * 1.7) * 1.1;
    // Gathering in from all round as the mist forms...
    vec3 away = vec3(cos(phase), sin(phase * 1.3) * 0.6, sin(phase)) * 4.5;
    p += away * (1.0 - uGather);
    // ...and rising off it as it clears.
    p.y += uClear * uClear * (4.0 + speed * 6.0);
    p.x *= 1.0 + uClear * 0.4;
    vFlicker = 0.55 + 0.45 * sin(uTime * (2.0 + speed * 3.0) + phase * 3.0);
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_PointSize = clamp(uScale * 0.07 / max(0.5, -mv.z), 1.5, 6.0);
    gl_Position = projectionMatrix * mv;
  }
`;

const MOTE_FRAGMENT = /* glsl */ `
  uniform float uAlpha;
  uniform vec3 uColor;
  varying float vFlicker;
  void main() {
    vec2 c = gl_PointCoord - 0.5;
    float glow = smoothstep(0.5, 0.0, length(c));
    gl_FragColor = vec4(uColor * glow * vFlicker * uAlpha, 1.0);
  }
`;

const VEIL_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    // Straight to clip space: it covers the screen wherever the camera is.
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const VEIL_FRAGMENT = /* glsl */ `
  uniform float uOpacity;
  uniform float uTime;
  uniform vec3 uGold;
  uniform vec3 uPale;
  varying vec2 vUv;
  ${NOISE_GLSL}
  void main() {
    float n = fbm(vUv * vec2(3.0, 2.2) + vec2(0.0, -uTime * 0.55));
    vec2 c = vUv - 0.5;
    float rim = dot(c, c) * 1.6;
    vec3 color = mix(uGold, uPale, smoothstep(0.25, 0.75, n) * 0.8 + 0.2);
    float alpha = uOpacity * clamp(0.72 + 0.3 * n + rim, 0.0, 1.0);
    gl_FragColor = vec4(color, alpha);
  }
`;

function smooth01(value: number): number {
  const t = Math.min(1, Math.max(0, value));
  return t * t * (3 - 2 * t);
}

/** Builds both mist layers as one geometry: x across the gate, y up, z along its outward normal. */
function mistGeometry(): THREE.BufferGeometry {
  const columns = 30;
  const rows = 28;
  const perLayer = (columns + 1) * (rows + 1);
  const positions = new Float32Array(perLayer * 2 * 3);
  const layers = new Float32Array(perLayer * 2);
  const indices: number[] = [];
  for (let layer = 0; layer < 2; layer += 1) {
    const base = layer * perLayer;
    const z = layer === 0 ? -LAYER_OFFSET : LAYER_OFFSET;
    for (let row = 0; row <= rows; row += 1) {
      for (let column = 0; column <= columns; column += 1) {
        const i = base + row * (columns + 1) + column;
        positions[i * 3] = -MIST_HALF_WIDTH + (2 * MIST_HALF_WIDTH * column) / columns;
        positions[i * 3 + 1] = (MIST_HEIGHT * row) / rows;
        positions[i * 3 + 2] = z;
        layers[i] = layer;
      }
    }
    for (let row = 0; row < rows; row += 1) {
      for (let column = 0; column < columns; column += 1) {
        const a = base + row * (columns + 1) + column;
        const b = a + 1;
        const c = a + columns + 1;
        const d = c + 1;
        indices.push(a, b, d, a, d, c);
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('aLayer', new THREE.BufferAttribute(layers, 1));
  geometry.setIndex(indices);
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, MIST_HEIGHT / 2, 0), 6);
  return geometry;
}

function moteGeometry(): THREE.BufferGeometry {
  const positions = new Float32Array(MOTES * 3);
  const seeds = new Float32Array(MOTES * 4);
  // A fixed sequence, so every browser sees the same motes.
  let state = 0x2f6e2b1;
  const random = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
  for (let i = 0; i < MOTES; i += 1) {
    seeds[i * 4] = (random() * 2 - 1) * (MIST_HALF_WIDTH - 0.5);
    seeds[i * 4 + 1] = random() * MIST_HEIGHT;
    seeds[i * 4 + 2] = random();
    seeds[i * 4 + 3] = 0.3 + random() * 0.7;
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 4));
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, MIST_HEIGHT / 2, 0), 12);
  return geometry;
}

/**
 * The fog gate as seen and heard. GameClient owns one: setUp from the local player's ARENA_FOG bit, enter on
 * each 'fogEnter' event, walkerAt every frame for every player with fogTime > 0, and update every frame.
 */
export class FogGateView {
  private readonly group = new THREE.Group();
  private readonly mist: THREE.Mesh;
  private readonly motes: THREE.Points;
  private readonly veil: THREE.Mesh;
  private readonly mistUniforms: {
    uTime: { value: number };
    uLevel: { value: number };
    uClear: { value: number };
    uPulse: { value: number };
    uFog: { value: THREE.Vector2 };
    uGold: { value: THREE.Color };
    uPale: { value: THREE.Color };
    uDeep: { value: THREE.Color };
    uRipples: { value: THREE.Vector4[] };
  };
  private readonly moteUniforms: {
    uTime: { value: number };
    uGather: { value: number };
    uClear: { value: number };
    uScale: { value: number };
    uAlpha: { value: number };
    uColor: { value: THREE.Color };
  };
  private readonly veilUniforms: {
    uTime: { value: number };
    uOpacity: { value: number };
    uGold: { value: THREE.Color };
    uPale: { value: THREE.Color };
  };

  private mode = Mode.Down;
  /** Seconds into the current seal or clear. */
  private modeTime = 0;
  private time = 0;
  private pulse = 0;
  private hum: LoopHandle | null = null;
  private veilOpacity = 0;
  /** Seconds since your own walk ended; large when you haven't walked. */
  private sinceWalk = 1e6;
  private lastFogTime = 0;
  private disposed = false;

  // Ripple slots, in plain arrays so nothing is allocated per frame.
  private readonly slotKind = new Uint8Array(RIPPLES);
  private readonly slotId = new Float64Array(RIPPLES);
  private readonly slotAcross = new Float32Array(RIPPLES);
  private readonly slotHeight = new Float32Array(RIPPLES);
  private readonly slotAge = new Float32Array(RIPPLES);
  private readonly slotStrength = new Float32Array(RIPPLES);
  private readonly slotTarget = new Float32Array(RIPPLES);
  private readonly slotSeen = new Uint8Array(RIPPLES);

  constructor(
    private readonly scene: THREE.Scene,
    private readonly camera: THREE.Camera,
    groundY = 0,
  ) {
    const ripples: THREE.Vector4[] = [];
    for (let i = 0; i < RIPPLES; i += 1) ripples.push(new THREE.Vector4());
    this.mistUniforms = {
      uTime: { value: 0 },
      uLevel: { value: 0 },
      uClear: { value: 0 },
      uPulse: { value: 0 },
      uFog: { value: new THREE.Vector2(18, 150) },
      uGold: { value: new THREE.Color('#ffd27a') },
      uPale: { value: new THREE.Color('#fff1c4') },
      uDeep: { value: new THREE.Color('#c48a34') },
      uRipples: { value: ripples },
    };
    const mistMaterial = new THREE.ShaderMaterial({
      vertexShader: MIST_VERTEX,
      fragmentShader: MIST_FRAGMENT,
      uniforms: this.mistUniforms,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.mist = new THREE.Mesh(mistGeometry(), mistMaterial);
    this.mist.renderOrder = 5;

    this.moteUniforms = {
      uTime: this.mistUniforms.uTime,
      uGather: { value: 1 },
      uClear: this.mistUniforms.uClear,
      uScale: { value: 300 },
      uAlpha: { value: 0 },
      uColor: { value: new THREE.Color('#ffd98a') },
    };
    const moteMaterial = new THREE.ShaderMaterial({
      vertexShader: MOTE_VERTEX,
      fragmentShader: MOTE_FRAGMENT,
      uniforms: this.moteUniforms,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.motes = new THREE.Points(moteGeometry(), moteMaterial);
    this.motes.renderOrder = 6;

    // Local +x runs across the opening (the way gateAcross measures), local +z out toward the road.
    this.group.position.set(FOG_GATE.x, groundY, FOG_GATE.z);
    this.group.rotation.y = Math.atan2(FOG_GATE.nx, FOG_GATE.nz);
    this.group.add(this.mist, this.motes);
    this.group.visible = false;
    scene.add(this.group);

    this.veilUniforms = {
      uTime: this.mistUniforms.uTime,
      uOpacity: { value: 0 },
      uGold: { value: new THREE.Color('#f4c467') },
      uPale: { value: new THREE.Color('#fff4d6') },
    };
    const veilMaterial = new THREE.ShaderMaterial({
      vertexShader: VEIL_VERTEX,
      fragmentShader: VEIL_FRAGMENT,
      uniforms: this.veilUniforms,
      transparent: true,
      depthWrite: false,
      depthTest: false,
    });
    this.veil = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), veilMaterial);
    this.veil.frustumCulled = false;
    this.veil.renderOrder = 10000;
    this.veil.visible = false;
    scene.add(this.veil);
  }

  /**
   * up: the boss is alive, so the mist stands. animate false snaps straight there (the first snapshot); true seals it
   * over 1.6 s with a bright pulse and the fog-seal sound, or clears it over 2.5 s with fog-clear. Repeats are ignored.
   * Returns true when it played the fog-seal sound.
   */
  setUp(up: boolean, animate: boolean): boolean {
    if (this.disposed) return false;
    const standing = this.mode === Mode.Up || this.mode === Mode.Sealing;
    if (up === standing) return false;
    this.modeTime = 0;
    if (!animate) {
      this.mode = up ? Mode.Up : Mode.Down;
      this.mistUniforms.uLevel.value = up ? 1 : 0;
      this.mistUniforms.uClear.value = 0;
      this.moteUniforms.uGather.value = 1;
      this.moteUniforms.uAlpha.value = up ? 1 : 0;
      this.group.visible = up;
      if (!up) this.clearRipples();
      return false;
    }
    if (up) {
      this.mode = Mode.Sealing;
      this.mistUniforms.uLevel.value = 0;
      this.mistUniforms.uClear.value = 0;
      this.moteUniforms.uGather.value = 0;
      this.group.visible = true;
      sound.fogSeal({ x: FOG_GATE.x, z: FOG_GATE.z });
      return true;
    } else {
      this.mode = Mode.Clearing;
      sound.fogClear({ x: FOG_GATE.x, z: FOG_GATE.z });
      this.stopHum(2);
    }
    return false;
  }

  /** A 'fogEnter' event: a hand reaching into the mist at chest height, with the fog-enter sound (louder if mine). */
  enter(x: number, z: number, mine: boolean): void {
    if (this.disposed || !Number.isFinite(x) || !Number.isFinite(z)) return;
    sound.fogEnter({ x, z }, mine);
    const slot = this.freeSlot(true);
    if (slot < 0) return;
    this.slotKind[slot] = Slot.Touch;
    this.slotId[slot] = -1;
    this.slotAcross[slot] = clampAcross(gateAcross(x, z));
    this.slotHeight[slot] = REACH_HEIGHT;
    this.slotAge[slot] = 0;
    this.slotStrength[slot] = mine ? 1.1 : 0.9;
  }

  /** Every frame, for each player (you included) with fogTime > 0: a ripple follows them through the mist. */
  walkerAt(id: number, x: number, z: number, fogTime: number): void {
    if (this.disposed || this.mode === Mode.Down || !(fogTime > 0) || !Number.isFinite(x) || !Number.isFinite(z)) return;
    const along = gateAlong(x, z);
    // Strongest as their body passes the centre line; nothing until the reach is over.
    const walking = fogTime < FOG_WALK_SECONDS - FOG_REACH_SECONDS ? 1 : 0;
    const target = walking * Math.exp(-(along * along) / 1.4);
    let slot = -1;
    for (let i = 0; i < RIPPLES; i += 1) {
      if (this.slotKind[i] === Slot.Walker && this.slotId[i] === id) {
        slot = i;
        break;
      }
    }
    if (slot < 0) {
      if (target < 0.05) return;
      slot = this.freeSlot(false);
      if (slot < 0) return;
      this.slotKind[slot] = Slot.Walker;
      this.slotId[slot] = id;
      this.slotAge[slot] = 0;
      this.slotStrength[slot] = 0;
      this.slotAcross[slot] = clampAcross(gateAcross(x, z));
    }
    this.slotAcross[slot] = clampAcross(gateAcross(x, z));
    this.slotHeight[slot] = WALKER_HEIGHT;
    this.slotTarget[slot] = target;
    this.slotSeen[slot] = 1;
  }

  /** The bright pulse alone, for a fight starting for you. Visual only: the caller plays sound.fogSeal. */
  seal(): void {
    if (this.disposed || this.mode === Mode.Down) return;
    this.pulse = 1;
  }

  /**
   * Every frame. seconds is the frame's length. listenerX/Z place the hum (the camera or your player), and
   * myFogTime is your own fogTime, which drives the veil.
   */
  update(seconds: number, listenerX: number, listenerZ: number, myFogTime: number): void {
    if (this.disposed) return;
    const dt = Number.isFinite(seconds) ? Math.min(0.1, Math.max(0, seconds)) : 0;
    this.time += dt;
    this.mistUniforms.uTime.value = this.time % 1000;
    this.advanceMode(dt);
    this.advanceRipples(dt);
    this.updateHum(listenerX, listenerZ);
    this.updateVeil(dt, myFogTime);

    if (this.group.visible) {
      this.pulse = Math.max(0, this.pulse - dt * 1.6);
      this.mistUniforms.uPulse.value = this.pulse * this.pulse;
      const fog = this.scene.fog;
      if (fog instanceof THREE.Fog) this.mistUniforms.uFog.value.set(fog.near, fog.far);
      else this.mistUniforms.uFog.value.set(1e5, 1e5 + 1);
      const camera = this.camera as THREE.PerspectiveCamera;
      // Point size is in the render target's pixels; the PS1 target is about 300 pixels tall.
      if (camera.isPerspectiveCamera) this.moteUniforms.uScale.value = 300 / (2 * Math.tan((camera.fov * Math.PI) / 360));
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopHum(0.2);
    this.scene.remove(this.group, this.veil);
    this.mist.geometry.dispose();
    (this.mist.material as THREE.Material).dispose();
    this.motes.geometry.dispose();
    (this.motes.material as THREE.Material).dispose();
    this.veil.geometry.dispose();
    (this.veil.material as THREE.Material).dispose();
  }

  private advanceMode(dt: number): void {
    if (this.mode === Mode.Sealing) {
      const before = this.modeTime;
      this.modeTime += dt;
      const t = this.modeTime;
      this.mistUniforms.uLevel.value = smooth01((t - 0.15) / (SEAL_SECONDS - 0.15));
      this.moteUniforms.uGather.value = smooth01(t / (SEAL_SECONDS * 0.75));
      this.moteUniforms.uAlpha.value = Math.min(1, t / 0.3);
      if (before < SEAL_PULSE_AT && t >= SEAL_PULSE_AT) this.pulse = 1;
      if (t >= SEAL_SECONDS) {
        this.mode = Mode.Up;
        this.mistUniforms.uLevel.value = 1;
        this.moteUniforms.uGather.value = 1;
      }
    } else if (this.mode === Mode.Clearing) {
      this.modeTime += dt;
      const t = this.modeTime / CLEAR_SECONDS;
      this.mistUniforms.uClear.value = Math.min(1, t);
      this.moteUniforms.uAlpha.value = 1 - smooth01((t - 0.55) / 0.45);
      if (t >= 1) {
        this.mode = Mode.Down;
        this.group.visible = false;
        this.mistUniforms.uLevel.value = 0;
        this.mistUniforms.uClear.value = 0;
        this.moteUniforms.uAlpha.value = 0;
        this.clearRipples();
      }
    }
  }

  private advanceRipples(dt: number): void {
    const values = this.mistUniforms.uRipples.value;
    for (let i = 0; i < RIPPLES; i += 1) {
      const kind = this.slotKind[i];
      if (kind === Slot.Touch) {
        this.slotAge[i] += dt;
        if (this.slotAge[i] > 2.5) this.slotKind[i] = Slot.Free;
      } else if (kind === Slot.Walker) {
        this.slotAge[i] += dt;
        const target = this.slotSeen[i] ? this.slotTarget[i] : 0;
        this.slotSeen[i] = 0;
        const rate = target > this.slotStrength[i] ? 6 : 2.5;
        this.slotStrength[i] += (target - this.slotStrength[i]) * Math.min(1, rate * dt);
        if (target === 0 && this.slotStrength[i] < 0.01) this.slotKind[i] = Slot.Free;
      }
      const ripple = values[i];
      if (this.slotKind[i] === Slot.Free) {
        ripple.set(0, 0, 0, 0);
      } else {
        const strength = this.slotStrength[i];
        ripple.set(this.slotAcross[i], this.slotHeight[i], this.slotAge[i], this.slotKind[i] === Slot.Walker ? -strength : strength);
      }
    }
  }

  /** A free ripple slot, or (for a touch) the oldest touch's. -1 if none. */
  private freeSlot(mayReplaceTouch: boolean): number {
    let oldest = -1;
    for (let i = 0; i < RIPPLES; i += 1) {
      if (this.slotKind[i] === Slot.Free) return i;
      if (mayReplaceTouch && this.slotKind[i] === Slot.Touch && (oldest < 0 || this.slotAge[i] > this.slotAge[oldest])) oldest = i;
    }
    return oldest;
  }

  private clearRipples(): void {
    this.slotKind.fill(Slot.Free);
    const values = this.mistUniforms.uRipples.value;
    for (let i = 0; i < RIPPLES; i += 1) values[i].set(0, 0, 0, 0);
  }

  private updateHum(listenerX: number, listenerZ: number): void {
    const up = this.mode === Mode.Up || this.mode === Mode.Sealing;
    const dx = listenerX - FOG_GATE.x;
    const dz = listenerZ - FOG_GATE.z;
    const distanceSquared = Number.isFinite(dx) && Number.isFinite(dz) ? dx * dx + dz * dz : Infinity;
    if (up && !this.hum && distanceSquared < HUM_NEAR * HUM_NEAR) {
      this.hum = sound.startFogHum({ x: FOG_GATE.x, z: FOG_GATE.z, volume: this.mistUniforms.uLevel.value });
    } else if (this.hum && (!up || distanceSquared > HUM_FAR * HUM_FAR)) {
      this.stopHum(1);
    }
    // Swells in with the mist as it forms.
    if (this.hum && this.mode === Mode.Sealing) this.hum.setVolume(this.mistUniforms.uLevel.value);
    else if (this.hum && this.mode === Mode.Up) this.hum.setVolume(1);
  }

  private stopHum(fadeSeconds: number): void {
    this.hum?.stop(fadeSeconds);
    this.hum = null;
  }

  /**
   * The walk-through wash. It follows both your walk's clock and where the camera actually is, since a following
   * camera passes the mist a beat after your body does and may still be in it when fogTime reaches 0.
   */
  private updateVeil(dt: number, myFogTime: number): void {
    const walking = Number.isFinite(myFogTime) && myFogTime > 0;
    if (walking) {
      this.sinceWalk = 0;
      this.lastFogTime = myFogTime;
    } else {
      this.sinceWalk += dt;
      if (this.sinceWalk > 3) this.lastFogTime = 0;
    }
    let target = 0;
    if (walking || this.sinceWalk < 1.6) {
      // Seconds since the walk began, carried on past its end.
      const elapsed = walking ? FOG_WALK_SECONDS - myFogTime : FOG_WALK_SECONDS + this.sinceWalk;
      const byTime = smooth01((elapsed - 0.5) / 0.55) * (1 - smooth01((elapsed - 1.75) / 0.6));
      const camera = this.camera.position;
      const along = gateAlong(camera.x, camera.z);
      const across = gateAcross(camera.x, camera.z);
      const byCamera = Math.abs(across) < FOG_GATE.halfWidth + 1 ? Math.exp(-(along * along) / 3.2) : 0;
      target = VEIL_PEAK * Math.max(byTime, byCamera * (this.lastFogTime > 0 ? 1 : 0));
    }
    const rate = target > this.veilOpacity ? 7 : 3.5;
    this.veilOpacity += (target - this.veilOpacity) * Math.min(1, rate * dt);
    if (this.veilOpacity < 0.004 && target === 0) this.veilOpacity = 0;
    this.veilUniforms.uOpacity.value = this.veilOpacity;
    this.veil.visible = this.veilOpacity > 0;
  }
}

function clampAcross(across: number): number {
  const limit = MIST_HALF_WIDTH - 0.4;
  return Math.max(-limit, Math.min(limit, across));
}

/**
 * The interact prompt for the gate, matching the server's rule: 'to enter the mist' while the mist stands
 * (ARENA_FOG), you aren't already walking through, and you stand where canEnterFog says. Otherwise null.
 * GamePage shows it as "Press [interact] to enter the mist", ahead of chest and grace prompts.
 */
export function fogPrompt(x: number, z: number, arenaBits: number, fogTime: number): string | null {
  return (arenaBits & ARENA_FOG) !== 0 && fogTime <= 0 && canEnterFog(x, z) ? 'to enter the mist' : null;
}
