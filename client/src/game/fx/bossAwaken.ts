import * as THREE from 'three';
import { IMPACT_FRAME, type ImpactFrame } from '../impactFrames';

/*
 * Hartlof The Bull's awakening, the meshes of it (BossFx in boss.ts adds the particle bursts and calls these):
 *
 *  - gather: glowing cracks spreading under its hooves, and a spiral of 0/1 glyph dust drawn in from about 14 m that
 *    climbs into a column round it;
 *  - launch: a pillar of white-gold light where it leaves the ground, and at the landing a big red-gold warning, a
 *    disc that fills from the centre and a thin outer ring with ripples crawling inward, pulsing faster at the end;
 *  - the fall: a fiery trail of glyphs above the falling streak, in its last moments;
 *  - the crater it leaves: scorched, cracked ground with red-gold cracks pulsing slowly, glyphs drifting up out of it;
 *  - the awakened form's swirling column of binary dust, following its body for the rest of the fight.
 *
 * Draw calls: the crater (which is also the gather's cracks), the warning, the pillar (which is also the fall's
 * trail) and one instanced batch for every glyph. At most four, two for the rest of the fight. No lights: flashes go
 * through BossFx's lightAt, and the body's own glow is the boss look's job. Everything moves in its shaders; the CPU
 * writes a few uniforms a frame and allocates nothing. One boss at a time: a new owner simply takes over.
 */

/** The red-gold of the awakening, #ff5a1e to #ffd27a. The accent is what burns through the impact frames. */
export const AWAKEN_RED = 0xff5a1e;
export const AWAKEN_GOLD = 0xffd27a;

const F = IMPACT_FRAME;

/**
 * The crash, played for everyone in the fight (SPEC2 6.4): a flash, inverted with radial lines from the crater, a
 * thick outline, then the red-gold burning through as it eases back. About 0.45 s. Brightness flips twice in all
 * (into the flash at 0, back to dark at 0.13 s), both inside the first 0.3 s; the rest is a dark frame easing out.
 */
export const AWAKEN_IMPACT_FRAMES: { frames: readonly ImpactFrame[]; accent: number } = {
  accent: AWAKEN_RED,
  frames: [
    { look: 'flash', seconds: 2 * F, shake: 3 },
    { look: 'inverted', seconds: 3 * F, lines: 1, clear: 0.12, shake: 3 },
    { look: 'edge', seconds: 3 * F, invert: true, lines: 0.6, clear: 0.12, shake: 3 },
    { look: 'accent', seconds: 4 * F, accent: true, lines: 0.8, clear: 0.12, shake: 2 },
    { look: 'accent', seconds: 0.25, accent: true, lines: 0.3, fade: true, shake: 1 },
  ],
};

/** Gather cracks, warning disc, crater: all sized from the server's numbers (BOSS_MOVES.ascend) by the caller. */
const CRACKS_RADIUS = 6.5;
/** The crater's drawing reaches past its radius by this share, for the thrown-out earth. */
const CRATER_REACH = 1.45;
const COLUMN_GLYPHS = 120;
const CRATER_GLYPHS = 24;
const PILLAR_SECONDS = 1.2;
const PILLAR_HEIGHT = 70;
/** The falling streak shows for the last this-many seconds, from this high. */
export const METEOR_SECONDS = 1.2;
export const METEOR_HEIGHT = 60;
const GROUND_Y = 0.05;
const WARN_Y = 0.08;
const FADE_SECONDS = 0.3;

function linear(hex: number, scale: number): THREE.Vector3 {
  const c = new THREE.Color(hex);
  return new THREE.Vector3(c.r * scale, c.g * scale, c.b * scale);
}

const GROUND_VERTEX = /* glsl */ `
  varying vec2 vLocal;
  varying float vFar;
  void main() {
    vec4 world = modelMatrix * vec4(position, 1.0);
    vLocal = world.xz - (modelMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xz;
    vec4 view = viewMatrix * world;
    vFar = -view.z;
    gl_Position = projectionMatrix * view;
  }
`;

/*
 * Cracks are cell edges in polar space: N cells round, rows outward, so they run out from the middle like a real
 * impact and wrap round with no seam. Two scales: long main cracks and fine ones between.
 */
const CRACK_LIB = /* glsl */ `
  vec2 hash2(vec2 p) {
    p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));
    return fract(sin(p) * 43758.5453);
  }
  float edgeAt(vec2 p, float wrap) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    float d1 = 8.0;
    float d2 = 8.0;
    for (int y = -1; y <= 1; y++) {
      for (int x = -1; x <= 1; x++) {
        vec2 g = vec2(float(x), float(y));
        vec2 cell = i + g;
        cell.x = mod(cell.x, wrap);
        vec2 o = 0.15 + 0.7 * hash2(cell);
        vec2 r = g + o - f;
        float d = dot(r, r);
        if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) { d2 = d; }
      }
    }
    return sqrt(d2) - sqrt(d1);
  }
  /** 1 on a crack, 0 off it. */
  float crackAt(vec2 p, float radius) {
    float r = length(p);
    float a = atan(p.y, p.x) / 6.28318 + 0.5;
    float big = edgeAt(vec2(a * 13.0, sqrt(r / radius) * 4.2), 13.0);
    float fine = edgeAt(vec2(a * 29.0 + 0.37, (r / radius) * 7.5 + 3.1), 29.0);
    return max(1.0 - smoothstep(0.02, 0.09, big), (1.0 - smoothstep(0.015, 0.05, fine)) * 0.55);
  }
`;

const GROUND_FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform float uRadius;
  uniform float uMode;
  uniform float uGrow;
  uniform float uFade;
  uniform float uHot;
  uniform vec3 uRed;
  uniform vec3 uGold;
  varying vec2 vLocal;
  varying float vFar;
  ${CRACK_LIB}
  void main() {
    vec2 p = vLocal;
    float r = length(p);
    float q = r / uRadius;
    float far = 1.0 - smoothstep(70.0, 120.0, vFar);
    if (uMode < 0.5) {
      // The gather: glowing cracks running out from under its hooves as the power builds, a hot front at their ends.
      if (q > 1.0) discard;
      float crack = crackAt(p * 1.4, uRadius);
      float reach = 1.0 - smoothstep(uGrow - 0.06, uGrow, q);
      float front = 1.0 - smoothstep(0.0, 0.08, abs(q - uGrow));
      float pulse = 0.75 + 0.25 * sin(uTime * 9.0 - r * 2.0);
      vec3 light = mix(uGold, vec3(1.8, 1.6, 1.25), 0.35) * crack * reach * pulse * (1.2 - 0.6 * q) + uRed * crack * front * 1.5;
      float dark = reach * (0.22 + 0.25 * crack) * (1.0 - q);
      gl_FragColor = vec4((light + vec3(0.02, 0.01, 0.0) * dark) * uFade * far, dark * uFade * far);
      return;
    }
    // The crater: a dark bowl, a raised lip, earth thrown out in rays, and red-gold cracks that breathe slowly.
    if (q > ${CRATER_REACH.toFixed(2)}) discard;
    float angle = atan(p.y, p.x);
    float rays = 0.5 + 0.5 * sin(angle * 23.0 + sin(angle * 7.0) * 2.0);
    float bowl = 1.0 - smoothstep(0.84, 1.02, q);
    float thrown = (1.0 - smoothstep(1.0, ${CRATER_REACH.toFixed(2)}, q)) * step(0.97, q) * (0.25 + 0.75 * rays);
    float lip = 1.0 - smoothstep(0.0, 0.08, abs(q - 0.96));
    float dark = bowl * (0.82 - 0.22 * q) + thrown * 0.5 + lip * 0.15;
    float crack = crackAt(p, uRadius) * (1.0 - smoothstep(0.85, 1.0, q));
    // A slow breath travelling out from the middle, so the cracks read as still burning.
    float breathe = 0.6 + 0.4 * sin(uTime * 1.5 - r * 0.45);
    float heat = (1.0 - smoothstep(0.0, 1.0, q)) * 0.7 + 0.3;
    vec3 glow = mix(uRed, uGold, heat * breathe * 0.8) * crack * (0.55 + 0.75 * breathe) * heat;
    // The molten heart, and the whole bowl white-hot for the first seconds, cooling.
    float core = 1.0 - smoothstep(0.0, 0.3, q);
    glow += mix(uRed, uGold, 0.6) * core * (0.35 + 0.2 * breathe);
    glow += mix(uGold, vec3(1.9, 1.7, 1.4), uHot) * uHot * bowl * (0.4 + 1.2 * crack);
    vec3 lipDust = vec3(0.05, 0.035, 0.025) * lip;
    gl_FragColor = vec4((glow + lipDust) * uFade * far, clamp(dark, 0.0, 0.92) * uFade * far);
  }
`;

const WARN_FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform float uProgress;
  uniform float uRadius;
  uniform float uOuter;
  uniform float uFade;
  uniform vec3 uRed;
  uniform vec3 uGold;
  uniform sampler2D tDigits;
  varying vec2 vLocal;
  varying float vFar;
  float hash(float n) { return fract(sin(n) * 43758.5453); }
  void main() {
    vec2 p = vLocal;
    float r = length(p);
    if (r > uOuter + 1.0) discard;
    float urgency = smoothstep(0.5, 1.0, uProgress);
    float beat = 0.72 + 0.28 * sin(uTime * (4.5 + 26.0 * urgency * urgency));
    vec3 hot = mix(uRed, uGold, uProgress * 0.85);
    vec3 color = vec3(0.0);
    // The outer ring, where the blast still throws you: thin, with ripples crawling in from it.
    float ring = 1.0 - smoothstep(0.0, 0.42, abs(r - (uOuter - 0.4)));
    float wave = fract((r + uTime * (3.0 + 5.0 * urgency)) / 3.2);
    float ripple = pow(1.0 - abs(wave * 2.0 - 1.0), 10.0) * smoothstep(uRadius, uRadius + 1.5, r) * step(r, uOuter);
    color += uRed * (ring * (0.85 + 0.7 * urgency) + ripple * (0.12 + 0.22 * urgency) + 0.025 * step(r, uOuter));
    if (r < uRadius) {
      // The heart of the impact: a thick rim, a turning ring of 0s and 1s, filling from the middle.
      float q = r / uRadius;
      float rim = 1.0 - smoothstep(0.0, 0.07, abs(q - 0.965));
      float filled = 1.0 - smoothstep(uProgress - 0.02, uProgress, q);
      float front = 1.0 - smoothstep(0.0, 0.05, abs(q - uProgress));
      float cellF = (atan(p.y, p.x) / 6.28318 + 0.5) * 26.0 - uTime * (0.6 + urgency * 1.5);
      float lv = (q - 0.78) / 0.13;
      float glyph = 0.0;
      if (lv > 0.0 && lv < 1.0) {
        float digit = step(0.5, hash(floor(cellF) + floor(uTime * 6.0)));
        glyph = texture2D(tDigits, vec2((fract(cellF) * 0.8 + 0.1 + digit) * 0.5, lv)).a;
      }
      color += hot * (rim * 1.25 + filled * (0.14 + 0.3 * urgency) + 0.05) + uGold * glyph * 0.8 + uGold * front * 0.8 * step(uProgress, 0.995);
    }
    float far = 1.0 - smoothstep(90.0, 140.0, vFar);
    gl_FragColor = vec4(color * beat * uFade * far, 1.0);
  }
`;

const PILLAR_VERTEX = /* glsl */ `
  varying vec3 vLocal;
  varying float vFacing;
  void main() {
    vLocal = position;
    vec4 view = modelViewMatrix * vec4(position, 1.0);
    vec3 normalView = normalize(normalMatrix * vec3(position.x, 0.0, position.z));
    vFacing = abs(dot(normalView, normalize(-view.xyz)));
    gl_Position = projectionMatrix * view;
  }
`;

const PILLAR_FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform float uMode;
  uniform float uFade;
  uniform float uHeight;
  uniform vec3 uRed;
  uniform vec3 uGold;
  uniform sampler2D tDigits;
  varying vec3 vLocal;
  varying float vFacing;
  float hash(float n) { return fract(sin(n) * 43758.5453); }
  void main() {
    float y = vLocal.y;
    float angle = atan(vLocal.z, vLocal.x) / 6.28318 + 0.5;
    // Rows of 0s and 1s racing along it: up for the launch, up (away from the falling head) for the trail.
    float rows = y * uHeight / 1.1 - uTime * (uMode < 0.5 ? 26.0 : 14.0);
    float cols = angle * 9.0;
    float digit = step(0.5, hash(floor(rows) * 7.0 + floor(cols) * 31.0));
    float lit = step(0.35, hash(floor(rows) * 13.0 + floor(cols) * 3.0));
    float glyph = texture2D(tDigits, vec2((fract(cols) * 0.8 + 0.1 + digit) * 0.5, fract(rows))).a * lit;
    float core = pow(vFacing, 1.6);
    vec3 color;
    float along;
    if (uMode < 0.5) {
      // The launch: white-gold, brightest at the foot, thinning to nothing high up.
      along = (1.0 - y) * (1.0 - y) * smoothstep(0.0, 0.02, y);
      color = mix(uGold, vec3(2.0, 1.85, 1.6), core) * (0.5 + core * 1.2) + uGold * glyph * 0.9;
    } else {
      // The falling trail: fire at the head (y = 0), fading upward into embers and glyphs.
      along = pow(1.0 - y, 2.2);
      color = mix(uRed, uGold, core * (1.0 - y)) * (0.45 + core * 1.1) + mix(uGold, uRed, y) * glyph * 0.9;
    }
    gl_FragColor = vec4(color * along * uFade, 1.0);
  }
`;

const GLYPH_VERTEX = /* glsl */ `
  attribute vec4 iSeed;   // angle, phase, speed, size (0..1 each)
  attribute float iKind;  // 0 the gather and the awakened column, 1 the crater
  uniform float uTime;
  uniform vec3 uBoss;     // x, z, visible
  uniform float uColumn;
  uniform float uGather;
  uniform vec3 uGatherAt; // x, z, unused
  uniform vec4 uCrater;   // x, z, fade, radius
  varying vec2 vUv;
  varying vec4 vColor;
  float hash(float n) { return fract(sin(n) * 43758.5453); }
  void main() {
    float a0 = iSeed.x * 6.28318;
    float ph = iSeed.y;
    float sp = iSeed.z;
    float sz = iSeed.w;
    vec3 c = vec3(0.0);
    float alpha = 0.0;
    float size = 0.4;
    vec3 col = vec3(1.0);
    if (iKind < 0.5) {
      if (uGather > uColumn) {
        // Drawn in from far round it, spiralling tighter and climbing into a column.
        float u = fract(ph + uTime * (0.32 + 0.3 * sp));
        float r = mix(14.0, 2.4, pow(u, 0.7));
        float ang = a0 + u * 7.5 + uTime * 0.5;
        c = vec3(uGatherAt.x + cos(ang) * r, 0.25 + u * u * 11.0, uGatherAt.y + sin(ang) * r);
        alpha = uGather * smoothstep(0.0, 0.15, u) * (1.0 - smoothstep(0.82, 1.0, u));
        size = mix(0.36, 0.62, sz);
        col = mix(vec3(1.45, 0.75, 0.25), vec3(1.8, 1.6, 1.2), u);
      } else {
        // Awakened: a swirling column round the body, rising and narrowing a little as it goes.
        float u = fract(ph + uTime * (0.07 + 0.08 * sp));
        float r = (3.8 + 2.8 * fract(sp * 7.13)) * (1.0 - 0.32 * u) + 0.45 * sin(uTime * 1.7 + a0 * 3.0);
        float ang = a0 + uTime * (0.8 + 0.7 * sp) + u * 2.6;
        c = vec3(uBoss.x + cos(ang) * r, 0.3 + u * 12.5, uBoss.y + sin(ang) * r);
        alpha = uColumn * uBoss.z * smoothstep(0.0, 0.1, u) * (1.0 - smoothstep(0.66, 1.0, u));
        size = mix(0.34, 0.66, sz);
        col = mix(vec3(1.9, 1.45, 0.75), vec3(1.5, 0.3, 0.55), u * 0.95);
      }
    } else {
      // Out of the crater's cracks: slow, drifting, flickering.
      float u = fract(ph + uTime * (0.1 + 0.1 * sp));
      float rr = (0.12 + 0.75 * fract(sp * 13.7)) * uCrater.w;
      c = vec3(uCrater.x + cos(a0) * rr + sin(uTime * 0.7 + a0) * 0.35, 0.2 + u * 3.6, uCrater.y + sin(a0) * rr);
      alpha = uCrater.z * smoothstep(0.0, 0.15, u) * (1.0 - smoothstep(0.55, 1.0, u)) * 0.9;
      size = mix(0.3, 0.48, sz);
      col = mix(vec3(1.7, 0.4, 0.1), vec3(1.7, 1.15, 0.5), fract(sp * 3.1));
    }
    if (alpha <= 0.003) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
    float digit = step(0.5, hash(iSeed.x * 91.0 + floor(uTime * (2.5 + 4.0 * sp) + ph * 10.0)));
    vUv = vec2((uv.x * 0.8 + 0.1 + digit) * 0.5, uv.y);
    vColor = vec4(col, alpha);
    vec4 mv = viewMatrix * vec4(c, 1.0);
    mv.xy += position.xy * size;
    gl_Position = projectionMatrix * mv;
  }
`;

const GLYPH_FRAGMENT = /* glsl */ `
  uniform sampler2D tDigits;
  varying vec2 vUv;
  varying vec4 vColor;
  void main() {
    float a = texture2D(tDigits, vUv).a * vColor.a;
    if (a < 0.004) discard;
    gl_FragColor = vec4(vColor.rgb * a, 1.0);
  }
`;

type Stage = 'off' | 'gather' | 'cracksFade';

export class AwakenFx {
  private readonly red = linear(AWAKEN_RED, 1.7);
  private readonly gold = linear(AWAKEN_GOLD, 1.6);
  private readonly plane = new THREE.PlaneGeometry(2, 2).rotateX(-Math.PI / 2);
  private readonly ground: THREE.Mesh;
  private readonly groundMaterial: THREE.ShaderMaterial;
  private readonly warn: THREE.Mesh;
  private readonly warnMaterial: THREE.ShaderMaterial;
  private readonly pillarGeometry = new THREE.CylinderGeometry(1, 1, 1, 20, 1, true).translate(0, 0.5, 0);
  private readonly pillar: THREE.Mesh;
  private readonly pillarMaterial: THREE.ShaderMaterial;
  private readonly glyphGeometry: THREE.InstancedBufferGeometry;
  private readonly glyphMaterial: THREE.ShaderMaterial;
  private readonly glyphs: THREE.Mesh;

  private clock = 0;
  private owner = 0;
  /** The gather's cracks, then the crater, share the ground mesh. */
  private stage: Stage = 'off';
  private stageAge = 0;
  private gatherSeconds = 2.4;
  private gatherAt = { x: 0, z: 0 };
  private hasCrater = false;
  private craterAt = { x: 0, z: 0 };
  private craterAge = 0;
  private craterFade = 0;
  private craterRadius = 9;
  /** The launch: when the warning began and how long until the crash, both on this clock. */
  private warnFrom = -1;
  private warnSeconds = 3.6;
  private warnClosing = -1;
  private readonly landing = { x: 0, z: 0 };
  private pillarFrom = -1;
  private readonly launchAt = { x: 0, z: 0 };
  private awake = false;
  private column = 0;
  private gatherMix = 0;
  private readonly boss = { x: 0, z: 0, visible: false };

  constructor(scene: THREE.Scene, digits: THREE.Texture) {
    const shared = { uRed: { value: this.red }, uGold: { value: this.gold } };
    this.groundMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 }, uRadius: { value: CRACKS_RADIUS }, uMode: { value: 0 }, uGrow: { value: 0 }, uFade: { value: 0 }, uHot: { value: 0 },
        ...shared,
      },
      vertexShader: GROUND_VERTEX,
      fragmentShader: GROUND_FRAGMENT,
      transparent: true,
      depthWrite: false,
      // Premultiplied: the scorch darkens the ground under it, the cracks add light on top.
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -4,
    });
    this.ground = new THREE.Mesh(this.plane, this.groundMaterial);
    this.ground.visible = false;
    this.ground.frustumCulled = false;
    this.ground.renderOrder = 2;
    scene.add(this.ground);

    this.warnMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 }, uProgress: { value: 0 }, uRadius: { value: 9 }, uOuter: { value: 20 }, uFade: { value: 0 }, tDigits: { value: digits },
        ...shared,
      },
      vertexShader: GROUND_VERTEX,
      fragmentShader: WARN_FRAGMENT,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      blending: THREE.AdditiveBlending,
    });
    this.warn = new THREE.Mesh(this.plane, this.warnMaterial);
    this.warn.visible = false;
    this.warn.frustumCulled = false;
    // With the other boss warnings: over grass and props, since it is the warning.
    this.warn.renderOrder = 17;
    scene.add(this.warn);

    this.pillarMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 }, uMode: { value: 0 }, uFade: { value: 0 }, uHeight: { value: PILLAR_HEIGHT }, tDigits: { value: digits },
        ...shared,
      },
      vertexShader: PILLAR_VERTEX,
      fragmentShader: PILLAR_FRAGMENT,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.pillar = new THREE.Mesh(this.pillarGeometry, this.pillarMaterial);
    this.pillar.visible = false;
    this.pillar.frustumCulled = false;
    this.pillar.renderOrder = 5;
    scene.add(this.pillar);

    const quad = new THREE.PlaneGeometry(1, 1);
    this.glyphGeometry = new THREE.InstancedBufferGeometry();
    this.glyphGeometry.index = quad.index;
    this.glyphGeometry.setAttribute('position', quad.getAttribute('position'));
    this.glyphGeometry.setAttribute('uv', quad.getAttribute('uv'));
    const total = COLUMN_GLYPHS + CRATER_GLYPHS;
    const seeds = new Float32Array(total * 4);
    const kinds = new Float32Array(total);
    for (let i = 0; i < total; i += 1) {
      seeds[i * 4] = Math.random();
      seeds[i * 4 + 1] = Math.random();
      seeds[i * 4 + 2] = Math.random();
      seeds[i * 4 + 3] = Math.random();
      kinds[i] = i < COLUMN_GLYPHS ? 0 : 1;
    }
    this.glyphGeometry.setAttribute('iSeed', new THREE.InstancedBufferAttribute(seeds, 4));
    this.glyphGeometry.setAttribute('iKind', new THREE.InstancedBufferAttribute(kinds, 1));
    this.glyphGeometry.instanceCount = total;
    this.glyphMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uBoss: { value: new THREE.Vector3() },
        uColumn: { value: 0 },
        uGather: { value: 0 },
        uGatherAt: { value: new THREE.Vector3() },
        uCrater: { value: new THREE.Vector4(0, 0, 0, 9) },
        tDigits: { value: digits },
      },
      vertexShader: GLYPH_VERTEX,
      fragmentShader: GLYPH_FRAGMENT,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.glyphs = new THREE.Mesh(this.glyphGeometry, this.glyphMaterial);
    this.glyphs.visible = false;
    this.glyphs.frustumCulled = false;
    this.glyphs.renderOrder = 4;
    scene.add(this.glyphs);
    quad.dispose();
  }

  private take(owner: number): void {
    if (owner !== this.owner) {
      this.clearAll();
      this.owner = owner;
    }
  }

  /** The windup on the ground: cracks spreading under it and the glyph dust drawn in round it, for seconds. */
  gather(owner: number, x: number, z: number, seconds: number): void {
    this.take(owner);
    this.stage = 'gather';
    this.stageAge = 0;
    this.gatherSeconds = Math.max(0.3, seconds);
    this.gatherAt.x = x;
    this.gatherAt.z = z;
    // The cracks only show where there is no crater yet (the awakening comes once a fight).
    if (!this.hasCrater) {
      this.ground.position.set(x, GROUND_Y, z);
      this.ground.scale.set(CRACKS_RADIUS, 1, CRACKS_RADIUS);
    }
  }

  /** It left the ground at x, z: the pillar there, and the warning at tx, tz filling over seconds. */
  launch(owner: number, x: number, z: number, tx: number, tz: number, seconds: number, radius: number, outer: number): void {
    this.take(owner);
    if (this.stage === 'gather') {
      this.stage = 'cracksFade';
      this.stageAge = 0;
    }
    this.launchAt.x = x;
    this.launchAt.z = z;
    this.pillarFrom = this.clock;
    this.landing.x = tx;
    this.landing.z = tz;
    this.warnFrom = this.clock;
    this.warnSeconds = Math.max(0.2, seconds);
    this.warnClosing = -1;
    const u = this.warnMaterial.uniforms;
    u.uRadius.value = radius;
    u.uOuter.value = outer;
    u.uProgress.value = 0;
    u.uFade.value = 1;
    const half = outer + 1.2;
    this.warn.position.set(tx, WARN_Y, tz);
    this.warn.scale.set(half, 1, half);
    this.warn.visible = true;
  }

  /** It crashed down: the warning and the fall go, and the crater stays. */
  crash(owner: number, x: number, z: number, radius: number): void {
    this.take(owner);
    if (this.warnFrom >= 0 && this.warnClosing < 0) this.warnClosing = 0;
    this.pillarFrom = -1;
    this.stage = 'off';
    this.place(x, z, radius, true);
  }

  /** The crater at x, z. True if it is new (the same spot again does nothing). */
  crater(owner: number, x: number, z: number, radius: number): boolean {
    this.take(owner);
    if (this.hasCrater && Math.abs(this.craterAt.x - x) < 0.05 && Math.abs(this.craterAt.z - z) < 0.05) return false;
    this.place(x, z, radius, false);
    return true;
  }

  private place(x: number, z: number, radius: number, fresh: boolean): void {
    const same = this.hasCrater && Math.abs(this.craterAt.x - x) < 0.05 && Math.abs(this.craterAt.z - z) < 0.05;
    this.hasCrater = true;
    this.craterAt.x = x;
    this.craterAt.z = z;
    this.craterRadius = radius;
    if (fresh) {
      // Made just now: it starts white-hot and cools.
      this.craterAge = 0;
      this.craterFade = 1;
    } else if (!same) {
      // Seen late (a late joiner, or the boss coming back into view): already cool, fading in.
      this.craterAge = 99;
      this.craterFade = 0;
    }
    this.stage = 'off';
    this.ground.position.set(x, GROUND_Y, z);
    const half = radius * CRATER_REACH;
    this.ground.scale.set(half, 1, half);
  }

  /** Seconds since the crater was made, or -1 if there is none. */
  craterSeconds(): number {
    return this.hasCrater ? this.craterAge : -1;
  }

  removeCrater(owner: number): void {
    if (owner !== this.owner) return;
    this.hasCrater = false;
  }

  /** The awakened form's dust column on or off. */
  setAwake(owner: number, on: boolean): void {
    this.take(owner);
    this.awake = on;
  }

  /** Where its body is drawn, each frame, for the column to follow. */
  follow(owner: number, x: number, z: number, visible: boolean): void {
    if (owner !== this.owner) return;
    this.boss.x = x;
    this.boss.z = z;
    this.boss.visible = visible;
  }

  /**
   * Where the falling streak is now, in its last METEOR_SECONDS: x, z, height y and seconds left. False when
   * nothing is falling.
   */
  meteor(out: { x: number; y: number; z: number; left: number }): boolean {
    if (this.warnFrom < 0 || this.warnClosing >= 0) return false;
    const left = this.warnSeconds - (this.clock - this.warnFrom);
    if (left > METEOR_SECONDS || left < -0.4) return false;
    out.x = this.landing.x;
    out.z = this.landing.z;
    out.left = left;
    out.y = 1.5 + (METEOR_HEIGHT - 1.5) * Math.pow(Math.max(0, left) / METEOR_SECONDS, 0.75);
    return true;
  }

  /** Everything of this boss goes: the warning, the pillar, the crater, the column. */
  reset(owner: number): void {
    if (owner !== this.owner) return;
    this.clearAll();
  }

  /** The warning and the gather go; the crater and the awakened column stay (a stance break, say). */
  clear(owner: number): void {
    if (owner !== this.owner) return;
    if (this.warnFrom >= 0 && this.warnClosing < 0) this.warnClosing = 0;
    if (this.stage === 'gather') {
      this.stage = 'cracksFade';
      this.stageAge = 0;
    }
    this.pillarFrom = -1;
  }

  private clearAll(): void {
    this.stage = 'off';
    this.hasCrater = false;
    this.craterFade = 0;
    this.warnFrom = -1;
    this.warnClosing = -1;
    this.pillarFrom = -1;
    this.awake = false;
    this.column = 0;
    this.gatherMix = 0;
    this.ground.visible = false;
    this.warn.visible = false;
    this.pillar.visible = false;
    this.glyphs.visible = false;
  }

  update(seconds: number): void {
    this.clock += seconds;
    const t = this.clock;
    this.stageAge += seconds;

    // The ground: the gather's cracks, fading after the launch, or the crater.
    const g = this.groundMaterial.uniforms;
    g.uTime.value = t;
    if (this.hasCrater) {
      this.craterAge += seconds;
      this.craterFade = Math.min(1, this.craterFade + seconds / 0.6);
      g.uMode.value = 1;
      g.uRadius.value = this.craterRadius;
      g.uFade.value = this.craterFade;
      g.uHot.value = Math.max(0, 1 - this.craterAge / 3.5) ** 2;
      this.ground.visible = true;
    } else if (this.stage === 'gather' || this.stage === 'cracksFade') {
      g.uMode.value = 0;
      g.uRadius.value = CRACKS_RADIUS;
      g.uHot.value = 0;
      if (this.stage === 'gather') {
        g.uGrow.value = Math.min(1, 0.15 + (this.stageAge / this.gatherSeconds) * 0.95);
        g.uFade.value = Math.min(1, this.stageAge / 0.3);
      } else {
        g.uFade.value = Math.max(0, 1 - this.stageAge / 1.0);
        if (g.uFade.value <= 0) this.stage = 'off';
      }
      this.ground.visible = this.stage !== 'off';
    } else {
      this.ground.visible = false;
    }

    // The warning: fills over its seconds, then closes on the crash (or by itself if the crash never comes).
    const w = this.warnMaterial.uniforms;
    if (this.warnFrom >= 0) {
      w.uTime.value = t;
      const age = t - this.warnFrom;
      w.uProgress.value = Math.min(1, age / this.warnSeconds);
      if (this.warnClosing < 0 && age > this.warnSeconds + 2.5) this.warnClosing = 0;
      if (this.warnClosing >= 0) {
        this.warnClosing += seconds;
        w.uFade.value = Math.max(0, 1 - this.warnClosing / FADE_SECONDS);
        if (this.warnClosing >= FADE_SECONDS) {
          this.warnFrom = -1;
          this.warnClosing = -1;
        }
      } else {
        w.uFade.value = Math.min(1, age / 0.15);
      }
      this.warn.visible = this.warnFrom >= 0;
    } else {
      this.warn.visible = false;
    }

    // The pillar: the launch's column of light, then (reused) the falling streak's trail.
    const p = this.pillarMaterial.uniforms;
    p.uTime.value = t;
    let pillarOn = false;
    if (this.pillarFrom >= 0) {
      const age = t - this.pillarFrom;
      if (age < PILLAR_SECONDS) {
        pillarOn = true;
        const grow = Math.min(1, age / 0.12);
        const width = (1.2 + 2.6 * grow) * (1 - 0.55 * Math.max(0, (age - 0.3) / (PILLAR_SECONDS - 0.3)));
        this.pillar.position.set(this.launchAt.x, 0, this.launchAt.z);
        this.pillar.scale.set(width, PILLAR_HEIGHT, width);
        p.uMode.value = 0;
        p.uHeight.value = PILLAR_HEIGHT;
        p.uFade.value = Math.min(1, age / 0.06) * (1 - Math.max(0, (age - 0.25) / (PILLAR_SECONDS - 0.25)) ** 1.5);
      } else {
        this.pillarFrom = -1;
      }
    }
    if (!pillarOn && this.meteor(meteorNow) && meteorNow.left > 0) {
      pillarOn = true;
      const trail = Math.min(36, 6 + (METEOR_HEIGHT - meteorNow.y) * 0.6 + 10);
      this.pillar.position.set(meteorNow.x, meteorNow.y, meteorNow.z);
      const width = 1.6 + 1.2 * (1 - meteorNow.left / METEOR_SECONDS);
      this.pillar.scale.set(width, trail, width);
      p.uMode.value = 1;
      p.uHeight.value = trail;
      p.uFade.value = Math.min(1, (METEOR_SECONDS - meteorNow.left) / 0.2);
    }
    this.pillar.visible = pillarOn;

    // The glyphs: the gather's spiral, then the awakened column; and the crater's drift.
    const gatherTarget = this.stage === 'gather' ? Math.min(1, this.stageAge / 0.4) : 0;
    this.gatherMix += (gatherTarget - this.gatherMix) * Math.min(1, seconds * (gatherTarget > this.gatherMix ? 6 : 3));
    this.column += ((this.awake ? 1 : 0) - this.column) * Math.min(1, seconds * 1.6);
    const u = this.glyphMaterial.uniforms;
    u.uTime.value = t;
    u.uGather.value = this.gatherMix;
    u.uColumn.value = this.column;
    (u.uGatherAt.value as THREE.Vector3).set(this.gatherAt.x, this.gatherAt.z, 0);
    (u.uBoss.value as THREE.Vector3).set(this.boss.x, this.boss.z, this.boss.visible ? 1 : 0);
    (u.uCrater.value as THREE.Vector4).set(this.craterAt.x, this.craterAt.z, this.hasCrater ? this.craterFade : 0, this.craterRadius);
    this.glyphs.visible = this.gatherMix > 0.01 || this.column > 0.01 || this.hasCrater;
  }

  dispose(): void {
    for (const mesh of [this.ground, this.warn, this.pillar, this.glyphs]) mesh.removeFromParent();
    this.plane.dispose();
    this.pillarGeometry.dispose();
    this.glyphGeometry.dispose();
    this.groundMaterial.dispose();
    this.warnMaterial.dispose();
    this.pillarMaterial.dispose();
    this.glyphMaterial.dispose();
  }
}

const meteorNow = { x: 0, y: 0, z: 0, left: 0 };
