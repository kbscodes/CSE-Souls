import * as THREE from 'three';
import { snapUniform } from '../psxRenderer';

/*
 * The three instanced pieces every heavy attack is drawn with (SPEC2.md section 3.7), shared by all of them so
 * the whole system costs three draw calls however many heavies are on screen:
 *   ArcBank     crescent slash ribbons, the katana's wave, the quarterstaff's ring sweep.
 *   GroundBank  flat or upright discs: rune rings, glowing cracks, shockwaves, halos, binary magic circles.
 *   BeamBank    long camera-facing strips: the staff's beam of scrolling 0/1 columns, the bow's lance, light columns.
 *
 * Like the particle pool, every instance is written once with its birth time and life, and the shaders animate it
 * (growth, sweep, flicker, glyphs, fade, the blocky binary dissolve), so a fire-and-forget slash costs no CPU after
 * it is written. Instances that follow something (a charge ring at the feet, a flying wave) are "held": they are
 * moved each frame and faded out when let go. Slots are reused oldest first and never allocate.
 *
 * Palettes are by HeavyId: 0 Bitquake ember/gold (dim, grounded), 1 Crescent Bit white/cyan/violet, 2 Piercing Bit
 * white/cyan/blue, 3 Binary Lance white-hot/gold/blue, 4 Bit Swarm white/violet/gold, 5 Cipher Whirl gold/blue/violet.
 */

/** Core, body and fringe colors per heavy, linear and allowed above 1 so additive layers bloom. */
const PALETTE: readonly (readonly [number, number, number])[] = [
  [1.15, 0.95, 0.6], [1.0, 0.38, 0.08], [0.45, 0.1, 0.02],
  [1.35, 1.4, 1.45], [0.6, 0.95, 1.3], [0.55, 0.25, 1.15],
  [1.3, 1.4, 1.35], [0.35, 1.0, 1.15], [0.15, 0.45, 1.05],
  [1.45, 1.4, 1.25], [1.35, 0.85, 0.3], [0.2, 0.45, 1.3],
  [1.3, 1.25, 1.4], [0.55, 0.45, 1.35], [1.1, 0.7, 0.25],
  [1.3, 1.25, 1.0], [0.3, 0.75, 1.3], [0.75, 0.35, 1.25],
];

/** Ground and upright disc looks. */
export const DISC_RUNES = 0;
export const DISC_CRACKS = 1;
export const DISC_SHOCK = 2;
export const DISC_HALO = 3;
export const DISC_CIRCLE = 4;

/** Beam looks. */
export const BEAM_BINARY = 0;
export const BEAM_LANCE = 1;
export const BEAM_COLUMN = 2;

const STRIDE = 20;

const COMMON = /* glsl */ `
  attribute vec4 a0;
  attribute vec4 a1;
  attribute vec4 a2;
  attribute vec4 a3;
  attribute vec4 a4;
  uniform float uTime;
  uniform vec2 uSnap;
  uniform vec3 uPal[18];
  varying float vFade;
  varying float vDissolve;
  varying vec4 vLook;
  varying vec3 vCore;
  varying vec3 vBody;
  varying vec3 vFringe;

  void hide() {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vFade = 0.0;
  }

  void applyCommon(float age) {
    float fadeIn = a1.w > 0.0 ? smoothstep(0.0, a1.w, age) : 1.0;
    vDissolve = smoothstep(a1.z, a1.y, age);
    vFade = fadeIn * (1.0 - vDissolve * vDissolve) * a4.y;
    vLook = a4;
    int pal = int(clamp(a4.x, 0.0, 5.0) + 0.5) * 3;
    vCore = uPal[pal];
    vBody = uPal[pal + 1];
    vFringe = uPal[pal + 2];
  }

  void snapTo(vec3 world) {
    gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
    // The same coarse vertex snap as every other PSX material, so the light sits in the same world.
    if (gl_Position.w > 0.0) {
      vec3 ndc = gl_Position.xyz / gl_Position.w;
      ndc.xy = floor(ndc.xy * uSnap + 0.5) / uSnap;
      gl_Position.xyz = ndc * gl_Position.w;
    }
  }

  vec3 yawed(vec3 p, float yaw) {
    float c = cos(yaw);
    float s = sin(yaw);
    return vec3(p.x * c + p.z * s, p.y, -p.x * s + p.z * c);
  }
`;

const FRAGMENT_COMMON = /* glsl */ `
  uniform sampler2D tDigits;
  uniform float uTime;
  varying float vFade;
  varying float vDissolve;
  varying vec4 vLook;
  varying vec3 vCore;
  varying vec3 vBody;
  varying vec3 vFringe;

  float hash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
  }

  /** A pixel-font 1 or 0 from binary.png filling a cell, as its brightness. */
  float glyph(vec2 cell, vec2 local, float rate, float seed) {
    float digit = step(0.5, hash(cell + floor(uTime * rate + seed)));
    vec4 tex = texture2D(tDigits, vec2((clamp(local.x, 0.02, 0.98) + digit) * 0.5, clamp(local.y, 0.02, 0.98)));
    return max(tex.r, max(tex.g, tex.b)) * tex.a;
  }
`;

/* ---------- Arcs ---------- */

const ARC_VERTEX = /* glsl */ `
  ${COMMON}
  varying vec2 vUv;
  varying float vBehind;
  varying float vSweep;
  varying float vArcLen;

  void main() {
    float age = uTime - a1.x;
    if (age < 0.0 || age >= a1.y) { hide(); return; }
    // a2: radius, half arc (radians), thickness, stand (0 flat band, 1 standing band)
    // a3: roll, sweep seconds (signed, 0 for none), pitch, forward drift (m/s)
    float x = uv.x * 2.0 - 1.0;
    float ang = x * a2.y;
    float taper = pow(max(0.0, 1.0 - x * x), 0.55);
    float across = (uv.y - 0.5) * a2.z * taper;
    vec3 outward = vec3(sin(ang), 0.0, cos(ang));
    vec3 p = outward * a2.x + mix(outward * across, vec3(0.0, across, 0.0), a2.w);
    float cp = cos(a3.z);
    float sp = sin(a3.z);
    p = vec3(p.x, p.y * cp - p.z * sp, p.y * sp + p.z * cp);
    float cr = cos(a3.x);
    float sr = sin(a3.x);
    p = vec3(p.x * cr - p.y * sr, p.x * sr + p.y * cr, p.z);
    p.z += a3.w * age;
    snapTo(a0.xyz + yawed(p, a0.w));
    applyCommon(age);
    vUv = uv;
    vArcLen = a2.x * a2.y * 2.0;
    if (a3.y != 0.0) {
      // The head runs from one tip past the other, so its tail can fade out behind it.
      float head = -1.0 + 2.7 * clamp(age / abs(a3.y), 0.0, 1.0);
      vBehind = head - (a3.y > 0.0 ? x : -x);
      vSweep = 1.0;
    } else {
      vBehind = 0.0;
      vSweep = 0.0;
    }
  }
`;

const ARC_FRAGMENT = /* glsl */ `
  ${FRAGMENT_COMMON}
  varying vec2 vUv;
  varying float vBehind;
  varying float vSweep;
  varying float vArcLen;

  void main() {
    if (vFade < 0.003) discard;
    float x = vUv.x * 2.0 - 1.0;
    // 0 is the back of the band, 1 its leading edge.
    float lead = vUv.y;
    float seed = vLook.z;
    if (vSweep > 0.5 && vBehind < 0.0) discard;
    float cells = max(4.0, floor(vArcLen / 0.2));
    if (vDissolve > 0.0) {
      // Binary decay: the light breaks into blocks that drop out, like corrupted data.
      vec2 block = floor(vec2(vUv.x * cells * 1.4, lead * 5.0));
      if (hash(block + seed) < vDissolve * 1.08) discard;
    }
    float tips = pow(max(0.0, 1.0 - x * x), 0.7);
    // Layered light: a wide soft fringe, the colored body, and a thin white-hot core near the leading edge.
    float fringe = exp(-pow((lead - 0.5) * 2.3, 2.0));
    float body = exp(-pow((lead - 0.66) * 4.2, 2.0));
    float core = exp(-pow((lead - 0.79) * 12.0, 2.0));
    float flicker = 0.84 + 0.16 * sin(x * 31.0 - uTime * 37.0 + seed * 7.0);
    vec3 color = vFringe * fringe * 0.45 + vBody * body * 0.85 * flicker + vCore * core * 1.7;
    if (vLook.w > 0.0) {
      // Two rows of glyphs riding inside the band, each cell flipping between 0 and 1.
      float gy = (lead - 0.36) / 0.46 * 2.0;
      if (gy > 0.0 && gy < 2.0) {
        float gx = vUv.x * cells;
        vec2 cell = vec2(floor(gx), floor(gy));
        float shown = step(0.42, hash(cell * 1.7 + seed));
        color += mix(vBody, vCore, 0.55) * glyph(cell, vec2(fract(gx), fract(gy)), 9.0, seed) * shown * vLook.w * 1.25;
      }
    }
    if (vSweep > 0.5) {
      float trail = 1.0 - smoothstep(0.0, 1.7, vBehind);
      color = color * trail + vCore * exp(-vBehind * 9.0) * (core + body * 0.4) * 1.3;
    }
    gl_FragColor = vec4(color * tips * vFade, 1.0);
  }
`;

/* ---------- Discs ---------- */

const DISC_VERTEX = /* glsl */ `
  ${COMMON}
  varying vec2 vP;
  varying float vRot;
  varying vec4 vShape;

  void main() {
    float age = uTime - a1.x;
    if (age < 0.0 || age >= a1.y) { hide(); return; }
    // a2: radius at birth, radius at full growth, tilt (0 flat on the ground, pi/2 upright facing yaw), spin (rad/s)
    // a3: fill (0 to 1), glyph count, unused, growth seconds (0: over the whole life)
    float growFor = a3.w > 0.0 ? a3.w : a1.y;
    float g = 1.0 - pow(1.0 - clamp(age / max(1e-4, growFor), 0.0, 1.0), 2.4);
    float radius = mix(a2.x, a2.y, g);
    vec2 q = position.xy * radius;
    vec3 p = vec3(q.x, sin(a2.z) * q.y, cos(a2.z) * q.y);
    snapTo(a0.xyz + yawed(p, a0.w));
    applyCommon(age);
    vP = position.xy;
    vRot = a2.w * age + a4.z;
    vShape = a3;
  }
`;

const DISC_FRAGMENT = /* glsl */ `
  ${FRAGMENT_COMMON}
  varying vec2 vP;
  varying float vRot;
  varying vec4 vShape;

  float ring(float r, float at, float sharp) {
    return exp(-pow((r - at) * sharp, 2.0));
  }

  void main() {
    if (vFade < 0.003) discard;
    float r = length(vP);
    if (r > 1.0) discard;
    float a = atan(vP.y, vP.x);
    float seed = vLook.z;
    int kind = int(vLook.w + 0.5);
    if (vDissolve > 0.0 && hash(floor(vec2((a + 3.1416) * 5.0, r * 9.0)) + seed) < vDissolve * 1.05) discard;
    vec3 color = vec3(0.0);
    if (kind == 0) {
      // A ring of binary runes. The share given by fill burns bright: the charge filling up.
      float count = vShape.y > 0.0 ? vShape.y : 16.0;
      float turn = fract((a + vRot) / 6.28318);
      float s = turn * count;
      float index = floor(s);
      float lit = index < vShape.x * count - 0.001 ? 1.0 : 0.0;
      float band = (r - 0.7) / 0.24;
      float rune = 0.0;
      if (band > 0.0 && band < 1.0) rune = glyph(vec2(index, seed), vec2(fract(s), band), 3.0, seed);
      float rims = ring(r, 0.965, 60.0) + ring(r, 0.68, 70.0) * 0.7;
      float ticks = step(0.86, fract(s)) * step(0.64, r) * step(r, 0.7);
      float inner = exp(-r * r * 4.0) * 0.12;
      color = vBody * (rims * 0.8 + inner + ticks * 0.5) * (0.5 + 0.5 * lit) + mix(vBody, vCore, lit * 0.65) * rune * (0.4 + 0.95 * lit);
    } else if (kind == 1) {
      // Radial cracks glowing from inside, jagged and of uneven reach.
      float n = 9.0;
      float sCrack = (a + 3.14159) / 6.28318 * n + 0.35 * sin(r * 10.0 + seed * 3.0) + 0.12 * sin(r * 29.0 + seed);
      float ray = floor(sCrack);
      float reach = 0.45 + 0.55 * hash(vec2(ray, seed));
      float d = abs(fract(sCrack) - 0.5) / n * 6.28318 * r;
      float w = 0.01 + 0.026 * (1.0 - r);
      float crack = exp(-pow(d / w, 2.0)) * (1.0 - smoothstep(reach - 0.18, reach, r));
      float heat = exp(-r * r * 6.0);
      float pulse = 0.75 + 0.25 * sin(uTime * 9.0 + r * 12.0 - seed);
      color = mix(vBody, vCore, heat) * crack * 1.4 * pulse + vFringe * heat * 0.3;
    } else if (kind == 2) {
      // A shockwave: a hot thin edge with a faint wash inside and binary dust riding it.
      float edge = ring(r, 0.9, 16.0);
      float wash = smoothstep(0.3, 0.9, r) * (1.0 - smoothstep(0.9, 1.0, r)) * 0.3;
      float count = 28.0;
      float s = fract((a + vRot) / 6.28318) * count;
      float band = (r - 0.76) / 0.12;
      float dust = band > 0.0 && band < 1.0 ? glyph(vec2(floor(s), seed), vec2(fract(s), band), 6.0, seed) * step(0.5, hash(vec2(floor(s), seed + 3.0))) : 0.0;
      color = vCore * edge * 1.1 + vBody * (wash + edge * 0.4) + vBody * dust * 0.7;
    } else if (kind == 3) {
      // A soft halo with one faint ring.
      color = vBody * exp(-r * r * 3.5) * (1.0 - r) * 0.6 + vCore * ring(r, 0.76, 14.0) * 0.3;
    } else {
      // A binary magic circle: rims, a band of runes, a counter-turning inner band, ticks and a bright eye.
      float turn = (a + vRot) / 6.28318;
      float rims = ring(r, 0.965, 55.0) + ring(r, 0.745, 60.0) * 0.8 + ring(r, 0.44, 50.0) * 0.6;
      float s1 = fract(turn) * 20.0;
      float b1 = (r - 0.765) / 0.17;
      float runes = b1 > 0.0 && b1 < 1.0 ? glyph(vec2(floor(s1), seed), vec2(fract(s1), b1), 5.0, seed) : 0.0;
      float s2 = fract(-turn * 1.7) * 12.0;
      float b2 = (r - 0.47) / 0.24;
      float inner = b2 > 0.0 && b2 < 1.0 ? glyph(vec2(floor(s2), seed + 9.0), vec2(fract(s2), b2), 7.0, seed) : 0.0;
      float ticks = step(0.82, fract(turn * 60.0)) * step(0.93, r) * step(r, 0.95);
      float spokes = step(0.97, fract(turn * 6.0)) * smoothstep(0.42, 0.2, r);
      float eye = exp(-r * r * 30.0);
      color = vBody * rims + mix(vCore, vBody, 0.35) * runes + vFringe * inner * 0.9 + vCore * (ticks * 0.6 + spokes * 0.4 + eye * 0.7);
    }
    gl_FragColor = vec4(color * vFade, 1.0);
  }
`;

/* ---------- Beams ---------- */

const BEAM_VERTEX = /* glsl */ `
  ${COMMON}
  varying float vAlong;
  varying float vAcross;
  varying float vLen;
  varying vec4 vShape;

  void main() {
    float age = uTime - a1.x;
    if (age < 0.0 || age >= a1.y) { hide(); return; }
    // a0: start xyz. a2: unit axis xyz, length. a3: width, growth seconds, scroll (m/s), look.
    float grow = a3.y > 0.0 ? clamp(age / a3.y, 0.0, 1.0) : 1.0;
    float len = a2.w * (1.0 - pow(1.0 - grow, 3.0));
    vec3 axis = a2.xyz;
    vec3 p = a0.xyz + axis * position.x * len;
    vec3 side = cross(axis, cameraPosition - p);
    float sideLength = length(side);
    side = sideLength > 1e-4 ? side / sideLength : vec3(1.0, 0.0, 0.0);
    snapTo(p + side * position.y * a3.x * 0.5);
    applyCommon(age);
    vAlong = position.x * len;
    vAcross = position.y;
    vLen = len;
    vShape = a3;
  }
`;

const BEAM_FRAGMENT = /* glsl */ `
  ${FRAGMENT_COMMON}
  varying float vAlong;
  varying float vAcross;
  varying float vLen;
  varying vec4 vShape;

  void main() {
    if (vFade < 0.003) discard;
    float a = abs(vAcross);
    float seed = vLook.z;
    int kind = int(vShape.w + 0.5);
    if (vDissolve > 0.0 && hash(floor(vec2(vAlong / 0.3, vAcross * 3.0)) + seed) < vDissolve * 1.05) discard;
    float ends = smoothstep(0.0, 0.5, vAlong) * (1.0 - smoothstep(vLen - 0.9, vLen, vAlong));
    vec3 color;
    if (kind == 0) {
      // White-hot core, gold rim, a blue haze, and columns of 0s and 1s scrolling down its length.
      float core = exp(-a * a * 40.0);
      float rim = exp(-pow((a - 0.42) * 9.0, 2.0));
      float haze = exp(-a * a * 4.0) * (1.0 - a);
      float gy = (vAcross * 0.5 + 0.5) * 4.0;
      float gx = (vAlong - uTime * vShape.z) / 0.34;
      float g = a < 0.78 ? glyph(vec2(floor(gx), floor(gy)), vec2(fract(gx), fract(gy)), 0.0, seed) : 0.0;
      color = vCore * core * 1.9 + vBody * rim * 0.95 + vFringe * haze * 0.5 + mix(vCore, vBody, 0.35) * g * 0.9 * vLook.w;
    } else if (kind == 1) {
      // A lance of light, brightest at its head, a spiral shimmer running back down it.
      float head = clamp(vAlong / max(0.01, vLen), 0.0, 1.0);
      float core = exp(-a * a * 60.0);
      float body = exp(-a * a * 8.0) * (1.0 - a);
      float twist = 0.5 + 0.5 * sin(vAlong * 5.0 - uTime * 50.0 + vAcross * 3.0 + seed);
      color = (vCore * core * 1.9 + vBody * body * (0.55 + 0.45 * twist) + vFringe * body * 0.3) * pow(head, 1.3);
      ends = 1.0 - smoothstep(vLen - 0.15, vLen, vAlong);
    } else {
      // A column of rune light standing up, glyphs climbing it.
      float core = exp(-a * a * 25.0);
      float body = exp(-a * a * 3.0) * (1.0 - a);
      float gy = (vAcross * 0.5 + 0.5) * 3.0;
      float gx = (vAlong - uTime * vShape.z) / 0.3;
      float g = glyph(vec2(floor(gx), floor(gy)), vec2(fract(gx), fract(gy)), 0.0, seed) * step(0.5, hash(vec2(floor(gx), floor(gy)) + seed));
      float top = 1.0 - smoothstep(vLen * 0.35, vLen, vAlong);
      color = (vCore * core * 1.3 + vBody * body * 0.7 + mix(vBody, vCore, 0.5) * g * vLook.w * 0.8) * top;
    }
    gl_FragColor = vec4(color * ends * vFade, 1.0);
  }
`;

function paletteUniform(): THREE.Vector3[] {
  return PALETTE.map((c) => new THREE.Vector3(c[0], c[1], c[2]));
}

/**
 * A fixed number of instances of one shape in one draw call. Rows are 5 vec4s: a0 position and yaw, a1 timing
 * (birth, life, the age its fade-out starts, fade-in seconds), a2 and a3 the shape, a4 palette, intensity, seed, look.
 */
class InstanceBank {
  readonly mesh: THREE.Mesh;
  private readonly data: Float32Array;
  private readonly held: Uint8Array;
  private readonly buffer: THREE.InstancedInterleavedBuffer;
  private readonly geometry: THREE.InstancedBufferGeometry;
  private readonly material: THREE.ShaderMaterial;
  private readonly time: THREE.IUniform<number>;
  private cursor = 0;
  private dirty = false;
  now = 0;

  constructor(base: THREE.BufferGeometry, readonly capacity: number, vertex: string, fragment: string, digits: THREE.Texture, order: number) {
    this.data = new Float32Array(capacity * STRIDE);
    this.held = new Uint8Array(capacity);
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.setIndex(base.getIndex());
    for (const name of Object.keys(base.attributes)) geometry.setAttribute(name, base.getAttribute(name));
    this.buffer = new THREE.InstancedInterleavedBuffer(this.data, STRIDE, 1);
    this.buffer.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < 5; i += 1) geometry.setAttribute(`a${i}`, new THREE.InterleavedBufferAttribute(this.buffer, 4, i * 4));
    geometry.instanceCount = capacity;
    this.geometry = geometry;
    this.time = { value: 0 };
    this.material = new THREE.ShaderMaterial({
      vertexShader: vertex,
      fragmentShader: fragment,
      uniforms: { uTime: this.time, uSnap: snapUniform, uPal: { value: paletteUniform() }, tDigits: { value: digits } },
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.mesh = new THREE.Mesh(geometry, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = order;
  }

  /**
   * A slot for a new instance, oldest first among those not held, or -1 when every one is held (every setter takes
   * -1 and does nothing). It starts at the current time with the given life, fade-out start and fade-in.
   */
  alloc(held: boolean, life: number, fadeStart: number, fadeIn: number, delay = 0): number {
    for (let n = 0; n < this.capacity; n += 1) {
      const i = (this.cursor + n) % this.capacity;
      if (this.held[i]) continue;
      this.cursor = (i + 1) % this.capacity;
      this.held[i] = held ? 1 : 0;
      const o = i * STRIDE;
      this.data.fill(0, o, o + STRIDE);
      this.data[o + 4] = this.now + delay;
      this.data[o + 5] = held ? 1e6 : life;
      this.data[o + 6] = held ? 1e6 : fadeStart;
      this.data[o + 7] = fadeIn;
      this.dirty = true;
      return i;
    }
    return -1;
  }

  /** Writes one vec4 row (0 to 4) of a slot. */
  set(slot: number, row: number, a: number, b: number, c: number, d: number): void {
    if (slot < 0) return;
    const o = slot * STRIDE + row * 4;
    this.data[o] = a;
    this.data[o + 1] = b;
    this.data[o + 2] = c;
    this.data[o + 3] = d;
    this.dirty = true;
  }

  /** Writes one float of a slot: row 0 to 4, index 0 to 3. */
  setOne(slot: number, row: number, index: number, value: number): void {
    if (slot < 0) return;
    this.data[slot * STRIDE + row * 4 + index] = value;
    this.dirty = true;
  }

  /** The birth time a slot was given, to tell whether it still belongs to whoever allocated it. */
  birth(slot: number): number {
    return slot < 0 ? -1 : this.data[slot * STRIDE + 4];
  }

  /** Lets go of a held slot: it fades out over the given seconds (dissolving into blocks) and frees itself. */
  release(slot: number, fade: number): void {
    if (slot < 0) return;
    const o = slot * STRIDE;
    const age = Math.max(0, this.now - this.data[o + 4]);
    const end = age + Math.max(0.01, fade);
    if (this.data[o + 5] > end) {
      this.data[o + 5] = end;
      this.data[o + 6] = age;
    }
    this.held[slot] = 0;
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
    this.material.dispose();
  }
}

function arcGeometry(): THREE.BufferGeometry {
  const columns = 48;
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (let c = 0; c <= columns; c += 1) {
    const u = c / columns;
    for (let r = 0; r <= 1; r += 1) {
      positions.push(u, r, 0);
      uvs.push(u, r);
    }
  }
  for (let c = 0; c < columns; c += 1) {
    const a = c * 2;
    indices.push(a, a + 2, a + 1, a + 2, a + 3, a + 1);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  return geometry;
}

function beamGeometry(): THREE.BufferGeometry {
  const segments = 8;
  const positions: number[] = [];
  const indices: number[] = [];
  for (let s = 0; s <= segments; s += 1) {
    positions.push(s / segments, -1, 0, s / segments, 1, 0);
  }
  for (let s = 0; s < segments; s += 1) {
    const a = s * 2;
    indices.push(a, a + 2, a + 1, a + 2, a + 3, a + 1);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  return geometry;
}

/** Crescent slash ribbons: one draw call for every slash, wave and ring sweep. */
export class ArcBank {
  private readonly bank: InstanceBank;
  private readonly base = arcGeometry();

  constructor(capacity: number, digits: THREE.Texture) {
    this.bank = new InstanceBank(this.base, capacity, ARC_VERTEX, ARC_FRAGMENT, digits, 21);
  }

  get mesh(): THREE.Mesh {
    return this.bank.mesh;
  }

  /**
   * An arc whose centre is (x, y, z) and whose middle faces yaw, radius r out, spanning halfArc either side.
   * Returns its slot (or -1). Shape it further with shape() and look().
   */
  add(held: boolean, life: number, fadeStart: number, fadeIn: number, delay: number, x: number, y: number, z: number, yaw: number): number {
    const slot = this.bank.alloc(held, life, fadeStart, fadeIn, delay);
    this.bank.set(slot, 0, x, y, z, yaw);
    return slot;
  }

  /** radius, half arc in radians, thickness in meters, stand (0 flat, 1 standing band). */
  shape(slot: number, radius: number, halfArc: number, thickness: number, stand: number): void {
    this.bank.set(slot, 2, radius, halfArc, thickness, stand);
  }

  /** roll and pitch in radians; sweep seconds (positive right to left as the attacker sees it, 0 all at once); drift m/s forward. */
  motion(slot: number, roll: number, sweep: number, pitch: number, drift: number): void {
    this.bank.set(slot, 3, roll, sweep, pitch, drift);
  }

  /** Palette (HeavyId), brightness, seed, glyph amount 0 to 1. */
  look(slot: number, palette: number, intensity: number, seed: number, glyphs: number): void {
    this.bank.set(slot, 4, palette, intensity, seed, glyphs);
  }

  place(slot: number, x: number, y: number, z: number, yaw: number): void {
    this.bank.set(slot, 0, x, y, z, yaw);
  }

  setRadius(slot: number, radius: number, thickness: number): void {
    this.bank.setOne(slot, 2, 0, radius);
    this.bank.setOne(slot, 2, 2, thickness);
  }

  setIntensity(slot: number, intensity: number): void {
    this.bank.setOne(slot, 4, 1, intensity);
  }

  release(slot: number, fade: number): void {
    this.bank.release(slot, fade);
  }

  update(time: number): void {
    this.bank.update(time);
  }

  dispose(): void {
    this.bank.dispose();
    this.base.dispose();
  }
}

/** Flat or upright discs: rune rings, cracks, shockwaves, halos and magic circles in one draw call. */
export class GroundBank {
  private readonly bank: InstanceBank;
  private readonly base = new THREE.PlaneGeometry(2, 2);

  constructor(capacity: number, digits: THREE.Texture) {
    this.bank = new InstanceBank(this.base, capacity, DISC_VERTEX, DISC_FRAGMENT, digits, 16);
  }

  get mesh(): THREE.Mesh {
    return this.bank.mesh;
  }

  /**
   * A disc of a DISC_* look at (x, y, z), turned to yaw and tilted (0 flat, pi/2 upright facing yaw), growing from
   * radius r0 to r1 over grow seconds (0: its whole life), spinning at spin rad/s.
   */
  add(
    held: boolean, look: number, palette: number, intensity: number,
    life: number, fadeStart: number, fadeIn: number, delay: number,
    x: number, y: number, z: number, yaw: number, tilt: number,
    r0: number, r1: number, grow: number, spin: number,
  ): number {
    const slot = this.bank.alloc(held, life, fadeStart, fadeIn, delay);
    this.bank.set(slot, 0, x, y, z, yaw);
    this.bank.set(slot, 2, r0, r1, tilt, spin);
    this.bank.set(slot, 3, 1, 0, 0, grow);
    this.bank.set(slot, 4, palette, intensity, Math.random() * 100, look);
    return slot;
  }

  /** fill (0 to 1, the bright share of a rune ring) and glyph count (0 for the look's own). */
  runes(slot: number, fill: number, count: number): void {
    this.bank.setOne(slot, 3, 0, fill);
    this.bank.setOne(slot, 3, 1, count);
  }

  place(slot: number, x: number, y: number, z: number, yaw: number): void {
    this.bank.set(slot, 0, x, y, z, yaw);
  }

  /** A held disc's size now (it no longer grows on its own). */
  setRadius(slot: number, radius: number): void {
    this.bank.setOne(slot, 2, 0, radius);
    this.bank.setOne(slot, 2, 1, radius);
  }

  setIntensity(slot: number, intensity: number): void {
    this.bank.setOne(slot, 4, 1, intensity);
  }

  release(slot: number, fade: number): void {
    this.bank.release(slot, fade);
  }

  update(time: number): void {
    this.bank.update(time);
  }

  dispose(): void {
    this.bank.dispose();
    this.base.dispose();
  }
}

/** Long strips of light facing the camera round their own axis: beams, lances and columns in one draw call. */
export class BeamBank {
  private readonly bank: InstanceBank;
  private readonly base = beamGeometry();

  constructor(capacity: number, digits: THREE.Texture) {
    this.bank = new InstanceBank(this.base, capacity, BEAM_VERTEX, BEAM_FRAGMENT, digits, 22);
  }

  get mesh(): THREE.Mesh {
    return this.bank.mesh;
  }

  /**
   * A BEAM_* look from (x, y, z) along the unit axis (dx, dy, dz) for length meters, width wide, reaching its
   * length over grow seconds, its glyphs scrolling at scroll m/s.
   */
  add(
    held: boolean, look: number, palette: number, intensity: number, glyphs: number,
    life: number, fadeStart: number, fadeIn: number, delay: number,
    x: number, y: number, z: number, dx: number, dy: number, dz: number,
    length: number, width: number, grow: number, scroll: number,
  ): number {
    const slot = this.bank.alloc(held, life, fadeStart, fadeIn, delay);
    this.bank.set(slot, 0, x, y, z, 0);
    this.bank.set(slot, 2, dx, dy, dz, length);
    this.bank.set(slot, 3, width, grow, scroll, look);
    this.bank.set(slot, 4, palette, intensity, Math.random() * 100, glyphs);
    return slot;
  }

  /** Moves a held beam: its start and length (the axis stays). */
  place(slot: number, x: number, y: number, z: number, length: number): void {
    this.bank.set(slot, 0, x, y, z, 0);
    this.bank.setOne(slot, 2, 3, length);
  }

  /** Changes a beam's length, if the slot still holds the beam born at birth. */
  setLength(slot: number, birth: number, length: number): void {
    if (slot < 0 || this.bank.birth(slot) !== birth) return;
    this.bank.setOne(slot, 2, 3, length);
  }

  birth(slot: number): number {
    return this.bank.birth(slot);
  }

  setIntensity(slot: number, intensity: number): void {
    this.bank.setOne(slot, 4, 1, intensity);
  }

  release(slot: number, fade: number): void {
    this.bank.release(slot, fade);
  }

  update(time: number): void {
    this.bank.update(time);
  }

  dispose(): void {
    this.bank.dispose();
    this.base.dispose();
  }
}
