import * as THREE from 'three';

/*
 * Hartlof The Bull's living glow: everything on the professor bull that the model file can't do by itself.
 *
 *  - The hide's glow. hartloff.glb (tools/build-hartloff.py) carries a glow mask in its emissive slot: R the circuit
 *    veins, G the gold etching (horn bands, the stole's 0s and 1s, hoof rims), B the hot runes (eyes, spike tips, the
 *    tail glyph), A the veins' pulse phase. The body's material is patched here to turn those into light with our
 *    own colours and timing, and to build the body up from the ground when it returns.
 *  - A floating crown between the horns: a ring of rotating 0/1 glyphs round a hovering square sigil plate, which
 *    reads as a mortarboard from the side.
 *  - The eyes (white-hot gold, white-hot with a red halo once awakened, with a short trail when it moves fast), a
 *    few chalk formula sigils circling it, glyph streams for its spells, and the column of falling glyphs it
 *    returns in.
 *  - The awakened form (phase 2, after the awakening's crash): a pulsing aura of big soft glows round the body,
 *    gold-white at the core and red-violet at the edge, digits rising off its back and horns, a brighter crown, and
 *    embers trailing off the horns and hooves while it runs, charges, leaps or dives. (Its swirling column of
 *    binary dust is fx/bossAwaken.ts.)
 *
 * Cost: every glyph, eye and spark is one instanced, camera-facing quad in a single additive draw call; the plate is
 * one more. One PointLight, made once by the caller and never added or removed. Nothing allocates per frame.
 */

const TILE_ZERO = 0;
const TILE_ONE = 1;
const TILE_DOT = 2;
const TILE_SIGIL = 3;
const TILE_CHALK = [4, 5, 6, 7];

const MAX_GLYPHS = 330;
const PARTICLES = 220;

/** Model-space anchors on hartloff.glb in its rest pose (glTF axes: +y up, +z forward), measured from the build. */
const CROWN_AT = new THREE.Vector3(0, 6.0, 3.65);
const EYE_AT = new THREE.Vector3(0.66, 3.84, 4.36);
const HORN_TIP_AT = new THREE.Vector3(1.8, 5.52, 5.6);
const HORN_MID_AT = new THREE.Vector3(2.36, 4.96, 4.78);
/** Points along the spine (model space) the phase-2 aura rises from. */
const SPINE_AT = [-2.2, -1.2, -0.2, 0.8, 1.8, 2.6].map((z) => new THREE.Vector3(0, 5.2 - Math.abs(z - 1.6) * 0.12, z));

const CROWN_GLYPHS = 12;
/** In model units, so the crown grows with the body. */
const CROWN_RADIUS = 1.05;
const CROWN_GLYPH_SIZE = 0.42;
const EYE_SIZE = 0.36;
const TRAIL = 4;
const CHALK = 6;

const GOLD = new THREE.Color(1.0, 0.74, 0.32);
const CYAN = new THREE.Color(0.28, 0.95, 1.0);
const EYE_ONE = new THREE.Color(1.0, 0.86, 0.52);
const EYE_TWO = new THREE.Color(1.0, 0.96, 0.88);
/** The awakened form: a gold-white core, a red-violet edge, red-gold embers. */
const AURA_CORE = new THREE.Color(1.0, 0.84, 0.52);
const AURA_EDGE = new THREE.Color(0.95, 0.16, 0.4);
const RED_GOLD = new THREE.Color(1.0, 0.42, 0.12);
const EMBER = new THREE.Color(1.0, 0.55, 0.18);
const LIGHT_AWAKE = new THREE.Color(1.0, 0.5, 0.26);
/** The lower leg bones, for embers off the hooves. Names as three.js keeps them (dots dropped). */
const LEG_BONES = ['FrontLowerLegL', 'FrontLowerLegR', 'BackLowerLegL', 'BackLowerLegR'];
/** How many points round the body the aura glows from (spine, horns, legs, head). */
const AURA_POINTS = 15;
const VIOLET = new THREE.Color(0.62, 0.36, 1.0);
const CHALK_WHITE = new THREE.Color(0.86, 0.88, 0.84);

export interface HideUniforms {
  [name: string]: THREE.IUniform;
  uHartVein: { value: THREE.Color };
  uHartGold: { value: THREE.Color };
  uHartRune: { value: THREE.Color };
  uHartTime: { value: number };
  uHartRate: { value: number };
  /** World height above which the body isn't drawn yet, while it builds itself back up. */
  uHartReveal: { value: number };
  uHartSeam: { value: number };
}

const HIDE_VERTEX_HEAD = /* glsl */ `varying float vHartY;`;
const HIDE_FRAGMENT_HEAD = /* glsl */ `
  uniform vec3 uHartVein;
  uniform vec3 uHartGold;
  uniform vec3 uHartRune;
  uniform float uHartTime;
  uniform float uHartRate;
  uniform float uHartReveal;
  uniform float uHartSeam;
  varying float vHartY;
`;
const HIDE_FRAGMENT_GLOW = /* glsl */ `
  if (vHartY > uHartReveal) discard;
  vec4 hartMask = texture2D(emissiveMap, vEmissiveMapUv);
  float hartWave = 0.5 + 0.5 * sin(uHartTime * uHartRate - hartMask.a * 14.0);
  totalEmissiveRadiance += hartMask.r * uHartVein * (0.3 + 0.7 * hartWave * hartWave * hartWave)
    + hartMask.g * uHartGold + hartMask.b * uHartRune;
  totalEmissiveRadiance += vec3(1.0, 0.78, 0.36) * uHartSeam * (1.0 - smoothstep(0.0, 0.45, uHartReveal - vHartY));
`;

/**
 * Patches the boss body's material (already given its PS1 vertex snap) to read the glow mask. Keeps whatever
 * onBeforeCompile it had, as the corpse dissolver does, so both patches stack.
 */
export function patchHide(material: THREE.MeshLambertMaterial, uniforms: HideUniforms): void {
  const previous = material.onBeforeCompile;
  const key = material.customProgramCacheKey();
  material.onBeforeCompile = (shader, renderer) => {
    previous.call(material, shader, renderer);
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = `${HIDE_VERTEX_HEAD}\n${shader.vertexShader}`.replace(
      '#include <project_vertex>',
      '#include <project_vertex>\nvHartY = (modelMatrix * vec4(transformed, 1.0)).y;',
    );
    shader.fragmentShader = `${HIDE_FRAGMENT_HEAD}\n${shader.fragmentShader}`.replace('#include <emissivemap_fragment>', HIDE_FRAGMENT_GLOW);
  };
  material.customProgramCacheKey = () => `${key}-hartloff`;
}

const GLYPH_VERTEX = /* glsl */ `
  attribute vec3 iPos;
  attribute vec4 iColor;
  attribute vec3 iData;
  varying vec2 vUv;
  varying vec4 vColor;
  void main() {
    vec4 mv = modelViewMatrix * vec4(iPos, 1.0);
    float c = cos(iData.z);
    float s = sin(iData.z);
    mv.xy += mat2(c, s, -s, c) * position.xy * iData.x;
    gl_Position = projectionMatrix * mv;
    float col = mod(iData.y, 4.0);
    float row = floor(iData.y / 4.0);
    vUv = vec2((col + uv.x) / 4.0, 1.0 - (row + 1.0 - uv.y) / 2.0);
    vColor = iColor;
  }
`;
const GLYPH_FRAGMENT = /* glsl */ `
  uniform sampler2D map;
  varying vec2 vUv;
  varying vec4 vColor;
  void main() {
    float a = texture2D(map, vUv).a * vColor.a;
    if (a < 0.004) discard;
    gl_FragColor = vec4(vColor.rgb * a, a);
  }
`;

/** The glyph sheet: 0, 1, a soft dot, the square sigil, and four chalk formulas. Drawn once, shared. */
function glyphSheet(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 256;
  const g = canvas.getContext('2d');
  if (g) {
    g.clearRect(0, 0, 512, 256);
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const cell = (index: number) => [(index % 4) * 128 + 64, Math.floor(index / 4) * 128 + 64] as const;
    const glowText = (index: number, text: string, font: string) => {
      const [x, y] = cell(index);
      g.font = font;
      g.shadowColor = 'rgba(255,255,255,0.9)';
      g.shadowBlur = 14;
      g.fillStyle = '#fff';
      g.fillText(text, x, y + 4);
      g.shadowBlur = 0;
      g.fillText(text, x, y + 4);
    };
    glowText(TILE_ZERO, '0', 'bold 96px monospace');
    glowText(TILE_ONE, '1', 'bold 96px monospace');
    {
      const [x, y] = cell(TILE_DOT);
      const gradient = g.createRadialGradient(x, y, 0, x, y, 62);
      gradient.addColorStop(0, 'rgba(255,255,255,1)');
      gradient.addColorStop(0.22, 'rgba(255,255,255,0.85)');
      gradient.addColorStop(0.5, 'rgba(255,255,255,0.25)');
      gradient.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = gradient;
      g.fillRect(x - 64, y - 64, 128, 128);
    }
    {
      // The professor's sigil: a square within a square, a diamond, and a dot, with ticks at the corners.
      const [x, y] = cell(TILE_SIGIL);
      g.strokeStyle = '#fff';
      g.shadowColor = 'rgba(255,255,255,0.9)';
      g.shadowBlur = 10;
      g.lineWidth = 6;
      g.strokeRect(x - 50, y - 50, 100, 100);
      g.lineWidth = 3;
      g.strokeRect(x - 38, y - 38, 76, 76);
      g.beginPath();
      g.moveTo(x, y - 30);
      g.lineTo(x + 30, y);
      g.lineTo(x, y + 30);
      g.lineTo(x - 30, y);
      g.closePath();
      g.stroke();
      g.beginPath();
      g.arc(x, y, 7, 0, Math.PI * 2);
      g.fillStyle = '#fff';
      g.fill();
      g.shadowBlur = 0;
    }
    const chalk = ['Σ', 'λ', 'f(x)', 'O(n)'];
    chalk.forEach((text, i) => {
      const [x, y] = cell(TILE_CHALK[i]);
      g.font = text.length > 1 ? 'italic 52px serif' : 'italic 92px serif';
      g.fillStyle = 'rgba(255,255,255,0.95)';
      g.shadowColor = 'rgba(255,255,255,0.6)';
      g.shadowBlur = 6;
      g.fillText(text, x, y + 4);
      g.shadowBlur = 0;
    });
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.NoColorSpace;
  return texture;
}

/** The plate's face: a dark slate square with a gold sigil and border. */
function plateSheet(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const g = canvas.getContext('2d');
  if (g) {
    g.fillStyle = '#17121f';
    g.fillRect(0, 0, 64, 64);
    g.strokeStyle = '#e3b04c';
    g.lineWidth = 4;
    g.strokeRect(4, 4, 56, 56);
    g.lineWidth = 2;
    g.strokeRect(12, 12, 40, 40);
    g.beginPath();
    g.moveTo(32, 18);
    g.lineTo(46, 32);
    g.lineTo(32, 46);
    g.lineTo(18, 32);
    g.closePath();
    g.stroke();
    g.fillStyle = '#ffe3a0';
    g.fillRect(29, 29, 6, 6);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.magFilter = THREE.NearestFilter;
  texture.minFilter = THREE.NearestFilter;
  texture.generateMipmaps = false;
  return texture;
}

interface Particle {
  alive: boolean;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  age: number;
  life: number;
  size: number;
  tile: number;
  spin: number;
  r: number;
  g: number;
  b: number;
  alpha: number;
  /** Lands and dies at this height (the materialize column), or -Infinity. */
  floor: number;
}

/** A glyph stream running from the body, for a spell's windup. */
export type HartloffStream = 'rain' | 'fork' | 'ascend' | null;

function hash(n: number): number {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
}

function smooth01(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
}

const work = new THREE.Vector3();
const work2 = new THREE.Vector3();
const crownAnchor = new THREE.Vector3();

export class HartloffLook {
  readonly uniforms: HideUniforms = {
    uHartVein: { value: new THREE.Color() },
    uHartGold: { value: new THREE.Color() },
    uHartRune: { value: new THREE.Color() },
    uHartTime: { value: 0 },
    uHartRate: { value: 2.2 },
    uHartReveal: { value: 1e6 },
    uHartSeam: { value: 0 },
  };

  private readonly root = new THREE.Group();
  private readonly geometry: THREE.InstancedBufferGeometry;
  private readonly glyphMaterial: THREE.ShaderMaterial;
  private readonly glyphs: THREE.Mesh;
  private readonly pos: Float32Array;
  private readonly color: Float32Array;
  private readonly data: Float32Array;
  private readonly posAttr: THREE.InstancedBufferAttribute;
  private readonly colorAttr: THREE.InstancedBufferAttribute;
  private readonly dataAttr: THREE.InstancedBufferAttribute;
  private readonly plate: THREE.Mesh;
  private readonly plateTexture: THREE.CanvasTexture;
  private readonly sheet: THREE.CanvasTexture;
  private count = 0;

  private model: THREE.Object3D | null = null;
  private head: THREE.Object3D | null = null;
  /** Anchors in the Head bone's own space, worked out when the model is attached. */
  private readonly eyeLocal = [new THREE.Vector3(), new THREE.Vector3()];
  private readonly hornTipLocal = [new THREE.Vector3(), new THREE.Vector3()];
  private readonly hornMidLocal = [new THREE.Vector3(), new THREE.Vector3()];
  /** The crown's offset from the Head bone, in the model's own space: it follows the head but doesn't swing with it. */
  private readonly crownOffset = new THREE.Vector3();
  private readonly modelTurn = new THREE.Quaternion();
  /** World meters per model unit. */
  private unit = 1;

  private readonly crown = new THREE.Vector3();
  private crownReady = false;
  private readonly eyes = [new THREE.Vector3(), new THREE.Vector3()];
  private readonly trail: THREE.Vector3[] = [];
  private trailWait = 0;
  private trailHead = 0;
  private eyeSpeed = 0;
  private readonly lastEye = new THREE.Vector3();
  private readonly hornTips = [new THREE.Vector3(), new THREE.Vector3()];
  private readonly hornMids = [new THREE.Vector3(), new THREE.Vector3()];
  private legs: THREE.Object3D[] = [];
  private readonly legAt = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
  private readonly spineAt = SPINE_AT.map(() => new THREE.Vector3());
  /** Embers off the horns and hooves, 0 to 1, while it runs, charges, leaps or dives in its awakened form. */
  private trailAmount = 0;
  private trailWaitEmber = 0;
  /** The awakening's gather: eyes and crown flaring, the light swelling. */
  private gathering = false;
  private gatherMix = 0;

  private readonly particles: Particle[] = [];
  private nextParticle = 0;

  private time = 0;
  private spin = 0;
  private phase = 1;
  /** 0 phase one to 1 phase two, eased. */
  private phaseMix = 0;
  private stunned = false;
  private stunMix = 0;
  private hidden = false;
  private excitement = 0;
  private flare = 0;
  private stream: HartloffStream = null;
  private streamAge = 0;
  private streamWait = 0;
  private auraWait = 0;
  /** Seconds into a return, or negative when not returning. */
  private materializeAge = -1;
  private materializeSeconds = 2.5;
  private materializeX = 0;
  private materializeZ = 0;
  private fallWait = 0;
  /** Seconds since death, or negative while alive. */
  private deadAge = -1;
  private gone = false;
  private bodyX = 0;
  private bodyZ = 0;
  private bodyYaw = 0;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly light: THREE.PointLight | null,
  ) {
    const plane = new THREE.PlaneGeometry(1, 1);
    this.geometry = new THREE.InstancedBufferGeometry();
    this.geometry.index = plane.index;
    this.geometry.setAttribute('position', plane.getAttribute('position'));
    this.geometry.setAttribute('uv', plane.getAttribute('uv'));
    this.pos = new Float32Array(MAX_GLYPHS * 3);
    this.color = new Float32Array(MAX_GLYPHS * 4);
    this.data = new Float32Array(MAX_GLYPHS * 3);
    this.posAttr = new THREE.InstancedBufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage);
    this.colorAttr = new THREE.InstancedBufferAttribute(this.color, 4).setUsage(THREE.DynamicDrawUsage);
    this.dataAttr = new THREE.InstancedBufferAttribute(this.data, 3).setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('iPos', this.posAttr);
    this.geometry.setAttribute('iColor', this.colorAttr);
    this.geometry.setAttribute('iData', this.dataAttr);
    this.geometry.instanceCount = 0;
    this.sheet = glyphSheet();
    this.glyphMaterial = new THREE.ShaderMaterial({
      uniforms: { map: { value: this.sheet } },
      vertexShader: GLYPH_VERTEX,
      fragmentShader: GLYPH_FRAGMENT,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.glyphs = new THREE.Mesh(this.geometry, this.glyphMaterial);
    this.glyphs.frustumCulled = false;
    this.glyphs.renderOrder = 3;
    this.plateTexture = plateSheet();
    this.plate = new THREE.Mesh(
      new THREE.BoxGeometry(1, 0.07, 1),
      new THREE.MeshBasicMaterial({ map: this.plateTexture, color: 0xffffff, fog: true }),
    );
    this.plate.frustumCulled = false;
    this.root.add(this.glyphs, this.plate);
    this.root.visible = false;
    scene.add(this.root);
    for (let i = 0; i < TRAIL * 2; i += 1) this.trail.push(new THREE.Vector3());
    for (let i = 0; i < PARTICLES; i += 1) {
      this.particles.push({ alive: false, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, age: 0, life: 1, size: 1, tile: 0, spin: 0, r: 1, g: 1, b: 1, alpha: 1, floor: -Infinity });
    }
    this.writeColours();
  }

  /** The model has loaded: measure the anchors on its Head bone. The model must still be in its rest pose. */
  attach(model: THREE.Object3D, head: THREE.Object3D | null): void {
    this.model = model;
    this.head = head;
    model.updateWorldMatrix(true, true);
    work.set(0, 0, 0).applyMatrix4(model.matrixWorld);
    work2.set(1, 0, 0).applyMatrix4(model.matrixWorld);
    this.unit = work.distanceTo(work2);
    if (head) {
      const toHead = (at: THREE.Vector3, out: THREE.Vector3, side: number) => {
        out.set(at.x * side, at.y, at.z);
        model.localToWorld(out);
        head.worldToLocal(out);
      };
      toHead(EYE_AT, this.eyeLocal[0], 1);
      toHead(EYE_AT, this.eyeLocal[1], -1);
      toHead(HORN_TIP_AT, this.hornTipLocal[0], 1);
      toHead(HORN_TIP_AT, this.hornTipLocal[1], -1);
      toHead(HORN_MID_AT, this.hornMidLocal[0], 1);
      toHead(HORN_MID_AT, this.hornMidLocal[1], -1);
      head.getWorldPosition(work2);
      model.worldToLocal(work2);
      this.crownOffset.copy(CROWN_AT).sub(work2);
    }
    this.legs = [];
    for (const name of LEG_BONES) {
      const bone = model.getObjectByName(name);
      if (bone) this.legs.push(bone);
    }
    this.crownReady = false;
    this.root.visible = true;
  }

  /** Phase 1 or 2. Changing up flares the crown; dropping back (a reset) is instant. */
  setPhase(phase: number): void {
    const next = phase >= 2 ? 2 : 1;
    if (next === this.phase) return;
    this.phase = next;
    if (next === 2) {
      this.flare = 1;
    } else {
      this.phaseMix = 0;
      this.writeColours();
    }
  }

  setStunned(stunned: boolean): void {
    this.stunned = stunned;
  }

  /** Out of sight in the sky (Stack Overflow): nothing of it is drawn. */
  setHidden(hidden: boolean): void {
    this.hidden = hidden;
  }

  /** A big move: the veins, crown and chalk sigils blaze for a moment. */
  excite(amount = 1): void {
    this.excitement = Math.max(this.excitement, Math.min(1, amount));
  }

  /** Embers trailing off its horns and hooves, 0 to 1 (only drawn in the awakened form). */
  setTrail(amount: number): void {
    this.trailAmount = Math.max(0, Math.min(1, amount));
  }

  /** The awakening's gather on the ground: its eyes and crown flare and its light swells until it launches. */
  setGather(on: boolean): void {
    this.gathering = on;
  }

  /** A sudden flash of everything, as at the change of phase. */
  burst(): void {
    this.flare = 1;
    this.excitement = 1;
  }

  /** Glyphs streaming off it while it winds up a spell, until set back to null. */
  setStream(stream: HartloffStream): void {
    if (stream !== this.stream) this.streamAge = 0;
    this.stream = stream;
  }

  /** It comes back: a column of glyphs falls round x, z, and it builds up from the ground inside it. */
  materialize(x: number, z: number, seconds = 2.5): void {
    this.materializeAge = 0;
    this.materializeSeconds = Math.max(0.5, seconds);
    this.materializeX = x;
    this.materializeZ = z;
    this.fallWait = 0;
    this.deadAge = -1;
    this.gone = false;
    this.uniforms.uHartReveal.value = -1;
  }

  isMaterializing(): boolean {
    return this.materializeAge >= 0;
  }

  /** Killed: the crown's glyphs drop and fade, the eyes go out, the veins die down. */
  die(): void {
    if (this.deadAge >= 0) return;
    this.deadAge = 0;
    this.stream = null;
    this.materializeAge = -1;
    this.uniforms.uHartReveal.value = 1e6;
    this.uniforms.uHartSeam.value = 0;
    // The crown's glyphs fall as loose digits.
    for (let i = 0; i < CROWN_GLYPHS; i += 1) {
      const angle = (i / CROWN_GLYPHS) * Math.PI * 2 + this.spin;
      const r = CROWN_RADIUS * this.unit;
      const p = this.spawn();
      if (!p) break;
      p.x = this.crown.x + Math.cos(angle) * r;
      p.y = this.crown.y;
      p.z = this.crown.z + Math.sin(angle) * r;
      p.vx = Math.cos(angle) * 1.5;
      p.vz = Math.sin(angle) * 1.5;
      p.vy = 1.5;
      p.life = 1.8;
      p.size = CROWN_GLYPH_SIZE * this.unit;
      p.tile = hash(i) > 0.5 ? TILE_ONE : TILE_ZERO;
      this.tint(p, GOLD, 1);
      p.floor = 0.1;
    }
  }

  /** The corpse burned away: draw nothing more of it. */
  vanish(): void {
    this.gone = true;
  }

  /** Alive again at full strength, phase 1. */
  revive(): void {
    this.deadAge = -1;
    this.gone = false;
    this.phase = 1;
    this.phaseMix = 0;
    this.stunned = false;
    this.stunMix = 0;
    this.hidden = false;
    this.stream = null;
    this.gathering = false;
    this.gatherMix = 0;
    this.trailAmount = 0;
    this.crownReady = false;
    this.uniforms.uHartReveal.value = this.materializeAge >= 0 ? this.uniforms.uHartReveal.value : 1e6;
    for (const p of this.particles) p.alive = false;
  }

  /** Once a frame, after the body has been posed. x, z and yaw are where the body is drawn. */
  update(seconds: number, x: number, z: number, yaw: number): void {
    this.time += seconds;
    this.bodyX = x;
    this.bodyZ = z;
    this.bodyYaw = yaw;
    this.uniforms.uHartTime.value = this.time;
    const phaseTarget = this.phase === 2 ? 1 : 0;
    this.phaseMix += (phaseTarget - this.phaseMix) * Math.min(1, seconds * 1.5);
    this.stunMix += ((this.stunned ? 1 : 0) - this.stunMix) * Math.min(1, seconds * 4);
    this.gatherMix += ((this.gathering && !this.hidden ? 1 : 0) - this.gatherMix) * Math.min(1, seconds * 3);
    if (this.gathering) this.excitement = Math.max(this.excitement, 0.7 * this.gatherMix);
    this.excitement = Math.max(0, this.excitement - seconds * 0.8);
    this.flare = Math.max(0, this.flare - seconds * 0.9);
    if (this.deadAge >= 0) this.deadAge += seconds;
    this.spin += seconds * (0.7 + 1.3 * this.phaseMix + 2.2 * this.excitement);

    this.findAnchors(seconds);
    this.updateMaterialize(seconds);
    this.spawnAura(seconds);
    this.spawnTrail(seconds);
    this.spawnStream(seconds);
    this.writeColours();
    this.updateLight();

    this.count = 0;
    const visible = !this.hidden && !this.gone && this.model !== null;
    if (visible) {
      this.writeAwakened();
      this.writeCrown();
      this.writeEyes();
      this.writeChalk();
    }
    this.writeParticles(seconds);
    this.geometry.instanceCount = this.count;
    this.posAttr.needsUpdate = true;
    this.colorAttr.needsUpdate = true;
    this.dataAttr.needsUpdate = true;
    this.posAttr.clearUpdateRanges();
    this.posAttr.addUpdateRange(0, this.count * 3);
    this.colorAttr.clearUpdateRanges();
    this.colorAttr.addUpdateRange(0, this.count * 4);
    this.dataAttr.clearUpdateRanges();
    this.dataAttr.addUpdateRange(0, this.count * 3);
    this.glyphs.visible = this.count > 0;
  }

  dispose(): void {
    this.scene.remove(this.root);
    this.geometry.dispose();
    this.glyphMaterial.dispose();
    this.sheet.dispose();
    this.plate.geometry.dispose();
    (this.plate.material as THREE.Material).dispose();
    this.plateTexture.dispose();
    if (this.light) this.light.intensity = 0;
  }

  /* ------------------------------------------------------------------------------------------------------------ */

  private findAnchors(seconds: number): void {
    const head = this.head;
    if (!head) return;
    head.updateWorldMatrix(true, false);
    for (let i = 0; i < 2; i += 1) {
      this.eyes[i].copy(this.eyeLocal[i]).applyMatrix4(head.matrixWorld);
      this.hornTips[i].copy(this.hornTipLocal[i]).applyMatrix4(head.matrixWorld);
      this.hornMids[i].copy(this.hornMidLocal[i]).applyMatrix4(head.matrixWorld);
    }
    if (this.model) {
      this.model.getWorldQuaternion(this.modelTurn);
      if (this.phaseMix > 0.01) {
        for (let i = 0; i < SPINE_AT.length; i += 1) this.model.localToWorld(this.spineAt[i].copy(SPINE_AT[i]));
      }
    }
    for (let i = 0; i < this.legs.length; i += 1) this.legs[i].getWorldPosition(this.legAt[i]);
    head.getWorldPosition(crownAnchor);
    work.copy(this.crownOffset).multiplyScalar(this.unit).applyQuaternion(this.modelTurn);
    crownAnchor.add(work);
    // The crown floats: it trails the head a little, and never tips over with it.
    if (!this.crownReady || this.crown.distanceToSquared(crownAnchor) > 400) {
      this.crown.copy(crownAnchor);
      this.crownReady = true;
      this.lastEye.copy(this.eyes[0]);
    } else {
      this.crown.lerp(crownAnchor, Math.min(1, seconds * 7));
    }
    const moved = this.lastEye.distanceTo(this.eyes[0]) / Math.max(1e-3, seconds);
    this.eyeSpeed += (moved - this.eyeSpeed) * Math.min(1, seconds * 10);
    this.lastEye.copy(this.eyes[0]);
    this.trailWait -= seconds;
    if (this.trailWait <= 0) {
      this.trailWait = 0.035;
      this.trailHead = (this.trailHead + 1) % TRAIL;
      this.trail[this.trailHead].copy(this.eyes[0]);
      this.trail[TRAIL + this.trailHead].copy(this.eyes[1]);
    }
  }

  private writeColours(): void {
    const mix = this.phaseMix;
    const dim = 1 - 0.55 * this.stunMix;
    const dying = this.deadAge >= 0 ? Math.max(0, 1 - this.deadAge / 3) : 1;
    const lift = 1 + 1.2 * this.excitement + 1.5 * this.flare;
    const gather = 1 + 0.8 * this.gatherMix;
    const vein = (1.7 + 1.8 * mix) * dim * dying * lift * gather;
    // Awakened, the circuitry runs red-gold instead of cyan.
    this.uniforms.uHartVein.value.copy(CYAN).lerp(GOLD, 0.15 + 0.2 * mix).lerp(RED_GOLD, 0.55 * mix).multiplyScalar(vein);
    this.uniforms.uHartGold.value.copy(GOLD).multiplyScalar((0.75 + 1.5 * mix) * dim * dying * (1 + 0.6 * this.flare) * gather);
    const rune = (1.3 + 1.2 * mix) * dim * dying * lift * gather;
    this.uniforms.uHartRune.value.copy(EYE_ONE).lerp(EYE_TWO, mix).multiplyScalar(rune);
    this.uniforms.uHartRate.value = 2.2 + 2.8 * mix + 2 * this.excitement + 3 * this.gatherMix;
  }

  private updateLight(): void {
    const light = this.light;
    if (!light) return;
    if (this.hidden || this.gone || !this.model || (this.deadAge >= 0 && this.deadAge > 2.5)) {
      light.intensity = 0;
      return;
    }
    light.position.copy(this.crown);
    // Awakened, it burns: a warm red-gold light that throbs with the aura.
    light.color.copy(EYE_ONE).lerp(LIGHT_AWAKE, Math.max(this.phaseMix, this.gatherMix) * 0.85);
    if (this.phaseMix > 0.01) light.position.y -= 1.5 * this.unit * this.phaseMix;
    const fade = this.deadAge >= 0 ? 1 - this.deadAge / 2.5 : 1;
    const flicker = 0.92 + 0.08 * Math.sin(this.time * 7.3) * Math.sin(this.time * 3.1);
    const throb = 1 + 0.18 * this.phaseMix * Math.sin(this.time * 3.2);
    const building = this.materializeAge >= 0 ? smooth01(this.materializeAge / this.materializeSeconds) : 1;
    light.intensity = (2.6 + 3.6 * this.phaseMix + 4 * this.flare + 1.5 * this.excitement + 3 * this.gatherMix) * flicker * throb * fade * building * (1 - 0.5 * this.stunMix);
  }

  private push(x: number, y: number, z: number, size: number, tile: number, rot: number, r: number, g: number, b: number, a: number): void {
    if (this.count >= MAX_GLYPHS || a <= 0.003) return;
    const i = this.count;
    this.pos[i * 3] = x;
    this.pos[i * 3 + 1] = y;
    this.pos[i * 3 + 2] = z;
    this.color[i * 4] = r;
    this.color[i * 4 + 1] = g;
    this.color[i * 4 + 2] = b;
    this.color[i * 4 + 3] = a;
    this.data[i * 3] = size;
    this.data[i * 3 + 1] = tile;
    this.data[i * 3 + 2] = rot;
    this.count += 1;
  }

  private writeCrown(): void {
    const dying = this.deadAge >= 0;
    const building = this.materializeAge >= 0 ? smooth01((this.materializeAge - this.materializeSeconds * 0.7) / (this.materializeSeconds * 0.3)) : 1;
    const plate = this.plate;
    if (dying || building <= 0) {
      plate.visible = false;
      return;
    }
    const u = this.unit;
    const grow = (1 + 0.45 * this.phaseMix + 0.25 * this.flare + 0.2 * this.gatherMix) * building;
    const radius = CROWN_RADIUS * u * grow;
    const bob = Math.sin(this.time * 1.7) * 0.12 * u;
    const cx = this.crown.x;
    const cy = this.crown.y + bob;
    const cz = this.crown.z;
    const dim = 1 - 0.6 * this.stunMix;
    const bright = (0.75 + 0.9 * this.phaseMix + 0.8 * this.excitement + this.flare + 0.6 * this.gatherMix) * dim;
    const tilt = 0.18 * Math.sin(this.time * 0.9);
    for (let i = 0; i < CROWN_GLYPHS; i += 1) {
      const angle = (i / CROWN_GLYPHS) * Math.PI * 2 + this.spin;
      // A tilted ring, so it reads as a halo from the side as well as from above.
      const ring = Math.sin(angle);
      const x = cx + Math.cos(angle) * radius;
      const y = cy + ring * radius * tilt;
      const z = cz + Math.sin(angle) * radius;
      const flick = hash(i * 7.3 + Math.floor(this.time * 3 + i)) > 0.92 ? 1 - (i & 1) : i & 1;
      // Awakened, the halo burns white-gold with every third glyph red.
      const red = i % 3 === 0 ? this.phaseMix : 0;
      const r = 1 * (1 - this.phaseMix) + 1.15 * this.phaseMix;
      const g = 0.78 * (1 - this.phaseMix) + (0.95 - 0.6 * red) * this.phaseMix;
      const b = 0.36 * (1 - this.phaseMix) + (0.7 - 0.45 * red) * this.phaseMix;
      this.push(x, y, z, CROWN_GLYPH_SIZE * u * grow, flick ? TILE_ONE : TILE_ZERO, 0, r, g, b, 0.9 * bright);
    }
    // The sigil glowing over the plate, and a faint halo behind it.
    this.push(cx, cy + 0.15 * u, cz, 0.85 * u * grow, TILE_SIGIL, this.spin * 0.25, 1, 0.8, 0.42, 0.4 * bright);
    this.push(cx, cy, cz, 3.4 * u * grow, TILE_DOT, 0, 0.9 * (1 - this.phaseMix) + 1.0 * this.phaseMix, 0.6 - 0.15 * this.phaseMix, 0.35, 0.16 * bright);
    if (this.phaseMix > 0.01) {
      // A second, wider halo ring of light behind the crown.
      this.push(cx, cy, cz, 5.6 * u * grow, TILE_DOT, 0, AURA_EDGE.r, AURA_EDGE.g, AURA_EDGE.b, 0.1 * this.phaseMix * (0.8 + 0.2 * Math.sin(this.time * 3.2)));
    }
    // A tassel of three small digits swinging from a corner of the plate.
    const swing = Math.sin(this.time * 2.3) * 0.25;
    const cornerX = cx + Math.sin(this.bodyYaw + 0.785) * 0.62 * u * grow;
    const cornerZ = cz + Math.cos(this.bodyYaw + 0.785) * 0.62 * u * grow;
    for (let k = 1; k <= 3; k += 1) {
      this.push(cornerX + Math.sin(this.bodyYaw) * swing * k * 0.15 * u, cy - k * 0.28 * u * grow, cornerZ + Math.cos(this.bodyYaw) * swing * k * 0.15 * u,
        0.24 * u * grow, k === 2 ? TILE_ZERO : TILE_ONE, 0, 1, 0.8, 0.45, 0.8 * bright);
    }
    plate.visible = true;
    plate.position.set(cx, cy + 0.08 * u, cz);
    plate.rotation.set(tilt * 0.5, this.bodyYaw + Math.PI / 4 + Math.sin(this.time * 0.6) * 0.15, Math.sin(this.time * 1.1) * 0.08);
    plate.scale.setScalar(1.25 * u * grow);
  }

  private writeEyes(): void {
    if (!this.head) return;
    const dyingFade = this.deadAge >= 0 ? Math.max(0, 1 - this.deadAge / 1.5) : 1;
    const building = this.materializeAge >= 0 ? smooth01((this.materializeAge - this.materializeSeconds * 0.85) / (this.materializeSeconds * 0.15)) : 1;
    const alpha = dyingFade * building * (1 - 0.55 * this.stunMix);
    if (alpha <= 0) return;
    const u = this.unit;
    const mix = this.phaseMix;
    const r = EYE_ONE.r + (EYE_TWO.r - EYE_ONE.r) * mix;
    const g = EYE_ONE.g + (EYE_TWO.g - EYE_ONE.g) * mix;
    const b = EYE_ONE.b + (EYE_TWO.b - EYE_ONE.b) * mix;
    const flareSize = 1 + 0.5 * this.flare + 0.3 * this.excitement + 0.5 * this.gatherMix + 0.25 * mix;
    for (let i = 0; i < 2; i += 1) {
      const e = this.eyes[i];
      if (mix > 0.01) this.push(e.x, e.y, e.z, EYE_SIZE * 4.2 * u * flareSize, TILE_DOT, 0, AURA_EDGE.r, 0.3, 0.2, 0.45 * mix * alpha);
      this.push(e.x, e.y, e.z, EYE_SIZE * 2.4 * u * flareSize, TILE_DOT, 0, r, g, b, 0.7 * alpha);
      this.push(e.x, e.y, e.z, EYE_SIZE * 0.9 * u * flareSize, TILE_DOT, 0, 1, 1, 1, alpha);
    }
    // A short trail when the head moves fast.
    const trail = Math.min(1, Math.max(0, (this.eyeSpeed - 5) / 8));
    if (trail <= 0) return;
    for (let k = 1; k < TRAIL; k += 1) {
      const index = (this.trailHead - k + TRAIL * 2) % TRAIL;
      const fade = (1 - k / TRAIL) * trail * alpha * 0.6;
      for (let i = 0; i < 2; i += 1) {
        const p = this.trail[i * TRAIL + index];
        this.push(p.x, p.y, p.z, EYE_SIZE * 1.5 * u * (1 - k * 0.15), TILE_DOT, 0, r, g, b, fade);
      }
    }
  }

  private writeChalk(): void {
    if (this.deadAge >= 0) return;
    const building = this.materializeAge >= 0 ? smooth01(this.materializeAge / this.materializeSeconds) : 1;
    const u = this.unit;
    const alpha = (0.16 + 0.5 * this.excitement + 0.1 * this.phaseMix) * building * (1 - 0.6 * this.stunMix);
    const radius = 6.2 * u;
    for (let i = 0; i < CHALK; i += 1) {
      const angle = (i / CHALK) * Math.PI * 2 + this.time * (0.22 + 0.1 * this.phaseMix) * (i & 1 ? 1 : -0.8);
      const y = (3.2 + 2.6 * hash(i + 3) + Math.sin(this.time * 0.8 + i) * 0.4) * u;
      const flicker = 0.75 + 0.25 * Math.sin(this.time * 5 + i * 2.1);
      this.push(this.bodyX + Math.cos(angle) * radius, y, this.bodyZ + Math.sin(angle) * radius, 1.05 * u, TILE_CHALK[i % 4],
        Math.sin(this.time * 0.5 + i) * 0.25, CHALK_WHITE.r, CHALK_WHITE.g, CHALK_WHITE.b, alpha * flicker);
    }
  }

  private spawn(): Particle | null {
    for (let tries = 0; tries < PARTICLES; tries += 1) {
      const p = this.particles[this.nextParticle];
      this.nextParticle = (this.nextParticle + 1) % PARTICLES;
      if (!p.alive) {
        p.alive = true;
        p.age = 0;
        p.spin = 0;
        p.floor = -Infinity;
        p.alpha = 1;
        return p;
      }
    }
    return null;
  }

  private tint(p: Particle, c: THREE.Color, scale: number): void {
    p.r = c.r * scale;
    p.g = c.g * scale;
    p.b = c.b * scale;
  }

  private spawnAura(seconds: number): void {
    if (this.phase !== 2 || this.hidden || this.gone || this.deadAge >= 0 || !this.model) return;
    this.auraWait -= seconds;
    const u = this.unit;
    while (this.auraWait <= 0) {
      this.auraWait += 1 / (46 + 30 * this.excitement);
      const p = this.spawn();
      if (!p) return;
      const fromHorn = Math.random() < 0.38;
      if (fromHorn) {
        const side = Math.random() < 0.5 ? 0 : 1;
        work.copy(this.hornMids[side]).lerp(this.hornTips[side], Math.random());
      } else {
        work.copy(SPINE_AT[(Math.random() * SPINE_AT.length) | 0]);
        work.x += (Math.random() - 0.5) * 1.6;
        work.z += (Math.random() - 0.5) * 0.6;
        this.model.localToWorld(work);
      }
      p.x = work.x;
      p.y = work.y;
      p.z = work.z;
      p.vx = (Math.random() - 0.5) * 0.8;
      p.vz = (Math.random() - 0.5) * 0.8;
      p.vy = (1.6 + Math.random() * 1.8) * (u / 1.3);
      p.life = 1.1 + Math.random() * 0.9;
      p.size = (0.28 + Math.random() * 0.26) * u;
      p.tile = Math.random() < 0.5 ? TILE_ZERO : TILE_ONE;
      const pick = Math.random();
      this.tint(p, pick < 0.45 ? RED_GOLD : pick < 0.8 ? GOLD : VIOLET, 1.15);
      p.alpha = 0.9;
    }
  }

  /**
   * The awakened aura: big soft glows round the body, pulsing, a red-violet edge with a gold-white core. Part of
   * the same instanced batch as everything else here, so it costs no draw call of its own.
   */
  private writeAwakened(): void {
    const mix = this.phaseMix;
    if (mix <= 0.01 || this.deadAge >= 0 || !this.model) return;
    const u = this.unit;
    const dim = 1 - 0.5 * this.stunMix;
    const lift = 1 + 0.5 * this.excitement + 0.6 * this.flare;
    for (let i = 0; i < AURA_POINTS; i += 1) {
      let at: THREE.Vector3;
      let scale = 1;
      if (i < SPINE_AT.length) {
        at = this.spineAt[i];
        scale = 1.15;
      } else if (i < SPINE_AT.length + 2) {
        at = this.hornMids[i - SPINE_AT.length];
        scale = 0.7;
      } else if (i < SPINE_AT.length + 4) {
        at = this.hornTips[i - SPINE_AT.length - 2];
        scale = 0.55;
      } else if (i < SPINE_AT.length + 8) {
        const leg = i - SPINE_AT.length - 4;
        if (leg >= this.legs.length) continue;
        at = this.legAt[leg];
        scale = 0.75;
      } else {
        at = this.eyes[0];
        scale = 0.8;
      }
      const pulse = 0.75 + 0.25 * Math.sin(this.time * 3.2 + i * 1.7);
      const a = mix * dim * lift * pulse;
      this.push(at.x, at.y, at.z, 3.4 * u * scale * (0.92 + 0.12 * pulse), TILE_DOT, 0, AURA_EDGE.r, AURA_EDGE.g, AURA_EDGE.b, 0.13 * a);
      this.push(at.x, at.y + 0.2 * u, at.z, 1.7 * u * scale, TILE_DOT, 0, AURA_CORE.r, AURA_CORE.g, AURA_CORE.b, 0.17 * a);
    }
  }

  /** Embers streaming off its horn tips and hooves while it moves fast, awakened. */
  private spawnTrail(seconds: number): void {
    const amount = this.trailAmount * this.phaseMix;
    if (amount <= 0.01 || this.hidden || this.gone || this.deadAge >= 0 || !this.model) return;
    this.trailWaitEmber -= seconds;
    const u = this.unit;
    const sources = 2 + this.legs.length;
    while (this.trailWaitEmber <= 0) {
      this.trailWaitEmber += 1 / (90 * amount);
      const p = this.spawn();
      if (!p) return;
      const k = (Math.random() * sources) | 0;
      const from = k < 2 ? this.hornTips[k] : this.legAt[k - 2];
      p.x = from.x + (Math.random() - 0.5) * 0.4 * u;
      // Off the legs, from anywhere between the knee and the hoof.
      p.y = k < 2 ? from.y : from.y * Math.random();
      p.z = from.z + (Math.random() - 0.5) * 0.4 * u;
      p.vx = (Math.random() - 0.5) * 0.6;
      p.vz = (Math.random() - 0.5) * 0.6;
      p.vy = 0.6 + Math.random() * 1.4;
      p.life = 0.45 + Math.random() * 0.4;
      const glyph = Math.random() < 0.25;
      p.size = (glyph ? 0.26 : 0.16 + Math.random() * 0.12) * u;
      p.tile = glyph ? (Math.random() < 0.5 ? TILE_ZERO : TILE_ONE) : TILE_DOT;
      this.tint(p, glyph ? RED_GOLD : EMBER, 1.3);
      p.alpha = 1;
    }
  }

  private spawnStream(seconds: number): void {
    const stream = this.stream;
    if (!stream || this.hidden || this.gone || this.deadAge >= 0 || !this.head) return;
    this.streamAge += seconds;
    this.streamWait -= seconds;
    const u = this.unit;
    const rate = stream === 'rain' ? 55 : stream === 'ascend' ? 45 : 40;
    while (this.streamWait <= 0) {
      this.streamWait += 1 / rate;
      const p = this.spawn();
      if (!p) return;
      const side = Math.random() < 0.5 ? 0 : 1;
      const tip = this.hornTips[side];
      if (stream === 'rain') {
        // Up from the horns into the sky.
        p.x = tip.x + (Math.random() - 0.5) * 0.4;
        p.y = tip.y;
        p.z = tip.z + (Math.random() - 0.5) * 0.4;
        p.vx = (Math.random() - 0.5) * 1.2;
        p.vz = (Math.random() - 0.5) * 1.2;
        p.vy = 14 + Math.random() * 8;
        p.life = 1.1;
        p.size = (0.3 + Math.random() * 0.2) * u;
        this.tint(p, Math.random() < 0.6 ? GOLD : CHALK_WHITE, 1.1);
      } else if (stream === 'fork') {
        // Sparks drawn in toward each horn tip, where the orbs gather.
        const angle = Math.random() * Math.PI * 2;
        const lift = (Math.random() - 0.5) * 2;
        const reach = (1.3 + Math.random() * 0.8) * u;
        p.x = tip.x + Math.cos(angle) * reach;
        p.y = tip.y + lift * reach * 0.6;
        p.z = tip.z + Math.sin(angle) * reach;
        p.life = 0.35;
        p.vx = (tip.x - p.x) / p.life;
        p.vy = (tip.y - p.y) / p.life;
        p.vz = (tip.z - p.z) / p.life;
        p.size = 0.22 * u;
        this.tint(p, Math.random() < 0.5 ? VIOLET : GOLD, 1.2);
      } else {
        // The ascent: a storm of digits whirling up round it.
        const angle = Math.random() * Math.PI * 2;
        const reach = (2.2 + Math.random() * 2.5) * u;
        p.x = this.bodyX + Math.cos(angle) * reach;
        p.y = Math.random() * 1.5;
        p.z = this.bodyZ + Math.sin(angle) * reach;
        p.vx = -Math.sin(angle) * 3;
        p.vz = Math.cos(angle) * 3;
        p.vy = 5 + Math.random() * 5;
        p.life = 1.4;
        p.size = (0.35 + Math.random() * 0.3) * u;
        this.tint(p, Math.random() < 0.5 ? VIOLET : GOLD, 1.1);
      }
      p.tile = Math.random() < 0.5 ? TILE_ZERO : TILE_ONE;
      p.alpha = 0.9;
    }
    // The orbs swelling at the horn tips before they fly.
    if (stream === 'fork') {
      const grow = Math.min(1, this.streamAge / 1.1);
      for (let i = 0; i < 2; i += 1) {
        const tip = this.hornTips[i];
        this.push(tip.x, tip.y, tip.z, (0.5 + 1.6 * grow) * u, TILE_DOT, 0, 0.75, 0.5, 1, 0.5 + 0.4 * grow);
        this.push(tip.x, tip.y, tip.z, (0.25 + 0.6 * grow) * u, TILE_DOT, 0, 1, 0.92, 0.7, 0.8);
      }
    }
  }

  private updateMaterialize(seconds: number): void {
    if (this.materializeAge < 0) return;
    this.materializeAge += seconds;
    const total = this.materializeSeconds;
    const t = this.materializeAge;
    const u = this.unit;
    // Builds from the hooves to the horn tips over the last two thirds, with a hot seam at the edge.
    const top = 9 * u;
    const build = smooth01((t - total * 0.3) / (total * 0.65));
    this.uniforms.uHartReveal.value = -0.5 + build * (top + 0.5);
    this.uniforms.uHartSeam.value = build > 0 && build < 1 ? 2.2 : 0;
    // The falling column.
    if (t < total * 0.92) {
      this.fallWait -= seconds;
      while (this.fallWait <= 0) {
        this.fallWait += 1 / 80;
        const p = this.spawn();
        if (!p) break;
        const angle = Math.random() * Math.PI * 2;
        const reach = Math.sqrt(Math.random()) * 3.4 * u;
        p.x = this.materializeX + Math.cos(angle) * reach;
        p.z = this.materializeZ + Math.sin(angle) * reach;
        p.y = 18 + Math.random() * 6;
        p.vx = 0;
        p.vz = 0;
        p.vy = -(14 + Math.random() * 6);
        p.life = 3;
        p.size = (0.3 + Math.random() * 0.25) * u;
        p.tile = Math.random() < 0.5 ? TILE_ZERO : TILE_ONE;
        this.tint(p, Math.random() < 0.7 ? GOLD : CYAN, 1.1);
        p.floor = Math.max(0.1, this.uniforms.uHartReveal.value);
      }
    }
    if (t >= total) {
      this.materializeAge = -1;
      this.uniforms.uHartReveal.value = 1e6;
      this.uniforms.uHartSeam.value = 0;
      this.burst();
    }
  }

  private writeParticles(seconds: number): void {
    for (const p of this.particles) {
      if (!p.alive) continue;
      p.age += seconds;
      p.x += p.vx * seconds;
      p.y += p.vy * seconds;
      p.z += p.vz * seconds;
      if (p.floor > -Infinity && p.y <= p.floor) {
        p.alive = false;
        continue;
      }
      if (p.floor > -Infinity && p.vy > -1) p.vy -= 9 * seconds;
      if (p.age >= p.life) {
        p.alive = false;
        continue;
      }
      const t = p.age / p.life;
      const fade = Math.min(1, t * 8) * (1 - t * t);
      this.push(p.x, p.y, p.z, p.size, p.tile, 0, p.r, p.g, p.b, p.alpha * fade);
    }
  }
}
