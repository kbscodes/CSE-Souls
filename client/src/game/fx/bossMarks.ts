import * as THREE from 'three';

/*
 * Binary Rain's marks: a glowing binary circle on the ground for every spot a glyph will hit, and the falling
 * column of light above it that slams down when it lands. All marks share two instanced meshes, one for the
 * circles and one for the columns, so a rain of 40 marks costs two draw calls. Everything moves in the shaders
 * as a function of time; the CPU writes a mark once when the rain starts and then only checks for landings.
 */

/** The server keeps at most 40 marks alive; a little room over that for a rain ending as the next begins. */
export const MAX_MARKS = 48;
/** How long a landed mark's scorch and pillar stay, in seconds. */
const AFTER_SECONDS = 1.1;
/** Top of the falling column, in meters. */
const COLUMN_HEIGHT = 17;
/** A mark that the server cancelled fades over this long. */
const CANCEL_SECONDS = 0.25;

const MARK_VERTEX = /* glsl */ `
  attribute vec4 iMark;   // x, z, radius, land time
  attribute vec4 iTimes;  // born time, seed, cancel time (or -1), unused
  uniform float uTime;
  varying vec2 vLocal;
  varying vec4 vInfo;     // progress 0..1, seconds since landing, seed, fade
  void main() {
    float born = iTimes.x;
    float land = iMark.w;
    float since = uTime - land;
    float fade = iTimes.z > 0.0 ? 1.0 - clamp((uTime - iTimes.z) / ${CANCEL_SECONDS.toFixed(2)}, 0.0, 1.0) : 1.0;
    if (uTime < born || since > ${AFTER_SECONDS.toFixed(2)} || fade <= 0.0) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
    float size = iMark.z * 1.18;
    vLocal = position.xz * 1.18;
    vec3 world = vec3(iMark.x + position.x * size, 0.075, iMark.y + position.z * size);
    vInfo = vec4(clamp((uTime - born) / max(0.05, land - born), 0.0, 1.0), since, iTimes.y, fade);
    gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
  }
`;

const MARK_FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform sampler2D tDigits;
  varying vec2 vLocal;
  varying vec4 vInfo;
  float hash(float n) { return fract(sin(n) * 43758.5453); }
  void main() {
    float r = length(vLocal);
    if (r > 1.18) discard;
    float progress = vInfo.x;
    float since = vInfo.y;
    float seed = vInfo.z;
    vec3 gold = vec3(1.45, 0.92, 0.34);
    vec3 white = vec3(1.7, 1.55, 1.2);
    vec3 cyan = vec3(0.45, 1.25, 1.55);
    vec3 color = vec3(0.0);
    if (since < 0.0) {
      // The rim: thick and soft, so it survives the low resolution.
      float rim = 1.0 - smoothstep(0.0, 0.11, abs(r - 0.96));
      // A slowly turning ring of 0s and 1s just inside it.
      float angle = atan(vLocal.y, vLocal.x) + uTime * (0.5 + seed * 0.6) * (seed > 0.5 ? 1.0 : -1.0);
      float cells = 14.0;
      float cellF = (angle / 6.28318 + 0.5) * cells;
      float cell = floor(cellF);
      float lv = (r - 0.66) / 0.2;
      float glyph = 0.0;
      if (lv > 0.0 && lv < 1.0) {
        float digit = step(0.5, hash(cell + seed * 97.0 + floor(uTime * 5.0 + seed * 3.0)));
        glyph = texture2D(tDigits, vec2((fract(cellF) * 0.8 + 0.1 + digit) * 0.5, lv)).a;
      }
      // Fills from the centre out as its own glyph falls; the front edge is the brightest.
      float filled = 1.0 - smoothstep(progress - 0.03, progress, r);
      float front = 1.0 - smoothstep(0.0, 0.07, abs(r - progress));
      float urgent = smoothstep(0.7, 1.0, progress);
      float beat = 0.82 + 0.18 * sin(uTime * (8.0 + urgent * 22.0) + seed * 6.0);
      color = gold * rim * (0.85 + urgent * 0.6) + cyan * glyph * 0.75 + gold * filled * (0.14 + urgent * 0.16) + white * front * 0.55;
      color *= beat;
    } else {
      // Landed: a white flash, then a cooling glyph scorch.
      float flash = exp(-since * 9.0) * (1.0 - smoothstep(0.2, 1.1, r)) * 2.2;
      float scorchRing = (1.0 - smoothstep(0.0, 0.16, abs(r - 0.6 - since * 0.25))) * exp(-since * 3.0);
      float cool = exp(-since * 2.4) * (1.0 - smoothstep(0.1, 0.9, r)) * 0.45;
      color = white * flash + gold * scorchRing * 1.2 + vec3(1.2, 0.45, 0.15) * cool;
    }
    gl_FragColor = vec4(color * vInfo.w, 1.0);
  }
`;

const PILLAR_VERTEX = /* glsl */ `
  attribute vec4 iMark;
  attribute vec4 iTimes;
  uniform float uTime;
  varying vec3 vWorld;
  varying vec4 vInfo;     // progress, since landing, seed, fade
  varying float vFacing;
  varying float vAngle;
  void main() {
    float born = iTimes.x;
    float land = iMark.w;
    float since = uTime - land;
    float fade = iTimes.z > 0.0 ? 1.0 - clamp((uTime - iTimes.z) / ${CANCEL_SECONDS.toFixed(2)}, 0.0, 1.0) : 1.0;
    if (uTime < born || since > 0.75 || fade <= 0.0) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
    float progress = clamp((uTime - born) / max(0.05, land - born), 0.0, 1.0);
    float radius = iMark.z;
    // Thin while it falls, then it slams down wide and spreads as it fades.
    float width = since < -0.08 ? radius * 0.1 : since < 0.0 ? mix(radius * 0.1, radius * 0.5, (since + 0.08) / 0.08) : radius * (0.5 + since * 0.5);
    float height = ${COLUMN_HEIGHT.toFixed(1)};
    vec3 world = vec3(iMark.x + position.x * width, position.y * height, iMark.y + position.z * width);
    vWorld = world;
    vAngle = atan(position.z, position.x);
    vec4 view = viewMatrix * vec4(world, 1.0);
    vec3 normalView = normalize((viewMatrix * vec4(position.x, 0.0, position.z, 0.0)).xyz);
    vFacing = abs(dot(normalView, normalize(-view.xyz)));
    vInfo = vec4(progress, since, iTimes.y, fade);
    gl_Position = projectionMatrix * view;
  }
`;

const PILLAR_FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform sampler2D tDigits;
  varying vec3 vWorld;
  varying vec4 vInfo;
  varying float vFacing;
  varying float vAngle;
  float hash(float n) { return fract(sin(n) * 43758.5453); }
  void main() {
    float progress = vInfo.x;
    float since = vInfo.y;
    float seed = vInfo.z;
    float height = ${COLUMN_HEIGHT.toFixed(1)};
    float y = vWorld.y;
    // Falling digits down the column's face.
    float rows = y / 0.55 + uTime * 9.0 + seed * 13.0;
    float cols = (vAngle / 6.28318 + 0.5) * 5.0;
    float digit = step(0.5, hash(floor(rows) * 7.0 + floor(cols) * 31.0 + seed * 101.0));
    float glyph = texture2D(tDigits, vec2((fract(cols) * 0.8 + 0.1 + digit) * 0.5, fract(rows))).a;
    float core = pow(vFacing, 1.6);
    float top = 1.0 - smoothstep(height * 0.55, height, y);
    vec3 gold = vec3(1.4, 0.95, 0.4);
    vec3 white = vec3(1.7, 1.6, 1.3);
    vec3 color;
    if (since < 0.0) {
      // The column reaches down from the sky as its time runs out, and touches the ground as it lands.
      float reach = height * (1.0 - progress * progress);
      float below = smoothstep(reach - 0.6, reach + 0.6, y);
      float strength = (0.18 + 0.6 * progress) * below * top;
      color = (gold * glyph * 0.9 + white * core * 0.35) * strength;
    } else {
      float slam = exp(-since * 6.0);
      color = (white * core * 1.6 + gold * glyph * 1.1) * slam * top * (1.0 - smoothstep(0.0, 4.0, y) * 0.4);
    }
    gl_FragColor = vec4(color * vInfo.w, 1.0);
  }
`;

interface Mark {
  active: boolean;
  owner: number;
  x: number;
  z: number;
  radius: number;
  land: number;
  landed: boolean;
  onLand: ((x: number, z: number) => void) | undefined;
}

/** Called once for each mark as it lands, for the particles, light and scorch that go with it. */
export type MarkLanded = (x: number, z: number, radius: number, index: number) => void;

export class BossMarks {
  private readonly marks: Mark[] = [];
  private readonly markData = new Float32Array(MAX_MARKS * 4);
  private readonly timeData = new Float32Array(MAX_MARKS * 4);
  private readonly markAttribute: THREE.InstancedBufferAttribute;
  private readonly timeAttribute: THREE.InstancedBufferAttribute;
  private readonly decalGeometry = new THREE.InstancedBufferGeometry();
  private readonly pillarGeometry = new THREE.InstancedBufferGeometry();
  private readonly decalMaterial: THREE.ShaderMaterial;
  private readonly pillarMaterial: THREE.ShaderMaterial;
  private readonly decals: THREE.Mesh;
  private readonly pillars: THREE.Mesh;
  private readonly time = { value: 0 };
  private clock = 0;
  private live = 0;
  /** Gives each mark of one rain a different turn and flicker. */
  private seed = 0;

  constructor(
    private readonly scene: THREE.Scene,
    digits: THREE.Texture,
    private readonly landed: MarkLanded,
  ) {
    for (let i = 0; i < MAX_MARKS; i += 1) {
      this.marks.push({ active: false, owner: 0, x: 0, z: 0, radius: 1, land: 0, landed: true, onLand: undefined });
      this.timeData[i * 4] = 1e9;
      this.markData[i * 4 + 3] = -1e9;
    }
    this.markAttribute = new THREE.InstancedBufferAttribute(this.markData, 4);
    this.timeAttribute = new THREE.InstancedBufferAttribute(this.timeData, 4);
    this.markAttribute.setUsage(THREE.DynamicDrawUsage);
    this.timeAttribute.setUsage(THREE.DynamicDrawUsage);

    const plane = new THREE.PlaneGeometry(2, 2).rotateX(-Math.PI / 2);
    this.decalGeometry.index = plane.index;
    this.decalGeometry.setAttribute('position', plane.getAttribute('position'));
    this.decalGeometry.setAttribute('iMark', this.markAttribute);
    this.decalGeometry.setAttribute('iTimes', this.timeAttribute);
    this.decalGeometry.instanceCount = MAX_MARKS;

    const tube = new THREE.CylinderGeometry(1, 1, 1, 10, 1, true).translate(0, 0.5, 0);
    this.pillarGeometry.index = tube.index;
    this.pillarGeometry.setAttribute('position', tube.getAttribute('position'));
    this.pillarGeometry.setAttribute('iMark', this.markAttribute);
    this.pillarGeometry.setAttribute('iTimes', this.timeAttribute);
    this.pillarGeometry.instanceCount = MAX_MARKS;

    const uniforms = { uTime: this.time, tDigits: { value: digits } };
    this.decalMaterial = new THREE.ShaderMaterial({
      vertexShader: MARK_VERTEX,
      fragmentShader: MARK_FRAGMENT,
      uniforms,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.pillarMaterial = new THREE.ShaderMaterial({
      vertexShader: PILLAR_VERTEX,
      fragmentShader: PILLAR_FRAGMENT,
      uniforms,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.decals = new THREE.Mesh(this.decalGeometry, this.decalMaterial);
    this.pillars = new THREE.Mesh(this.pillarGeometry, this.pillarMaterial);
    for (const mesh of [this.decals, this.pillars]) {
      mesh.frustumCulled = false;
      mesh.visible = false;
      scene.add(mesh);
    }
    this.decals.renderOrder = 17;
    this.pillars.renderOrder = 19;
    plane.dispose();
    tube.dispose();
  }

  /**
   * A rain began: points are x, z pairs, and mark i lands delay + i * stagger seconds from now, as the server
   * says. onLand runs as each one lands, for its sound.
   */
  add(owner: number, points: readonly number[], delay: number, stagger: number, radius: number, onLand?: (x: number, z: number) => void): void {
    const count = Math.floor(points.length / 2);
    let next = 0;
    for (let i = 0; i < count; i += 1) {
      const x = points[i * 2];
      const z = points[i * 2 + 1];
      if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
      while (next < MAX_MARKS && this.marks[next].active) next += 1;
      if (next >= MAX_MARKS) break;
      const mark = this.marks[next];
      mark.active = true;
      mark.owner = owner;
      mark.x = x;
      mark.z = z;
      mark.radius = Math.max(0.3, radius);
      mark.land = this.clock + Math.max(0, delay) + i * Math.max(0, stagger);
      mark.landed = false;
      mark.onLand = onLand;
      this.seed = (this.seed + 0.6180339) % 1;
      const o = next * 4;
      this.markData[o] = x;
      this.markData[o + 1] = z;
      this.markData[o + 2] = mark.radius;
      this.markData[o + 3] = mark.land;
      this.timeData[o] = this.clock;
      this.timeData[o + 1] = this.seed;
      this.timeData[o + 2] = -1;
      this.live += 1;
    }
    this.flush();
  }

  /** Takes back every mark of this boss that hasn't landed, as when the fight resets or the boss dies. */
  cancel(owner: number): void {
    let changed = false;
    for (let i = 0; i < MAX_MARKS; i += 1) {
      const mark = this.marks[i];
      if (!mark.active || mark.owner !== owner || mark.landed) continue;
      mark.landed = true;
      mark.onLand = undefined;
      // Keep it alive just long enough to fade.
      mark.land = this.clock + CANCEL_SECONDS - AFTER_SECONDS;
      this.timeData[i * 4 + 2] = this.clock;
      changed = true;
    }
    if (changed) this.flush();
  }

  /** How many marks are falling or fading right now. */
  get count(): number {
    return this.live;
  }

  private flush(): void {
    this.markAttribute.needsUpdate = true;
    this.timeAttribute.needsUpdate = true;
    const any = this.live > 0;
    this.decals.visible = any;
    this.pillars.visible = any;
  }

  update(seconds: number): void {
    this.clock += seconds;
    this.time.value = this.clock;
    if (this.live === 0) return;
    let ended = false;
    for (let i = 0; i < MAX_MARKS; i += 1) {
      const mark = this.marks[i];
      if (!mark.active) continue;
      if (!mark.landed && this.clock >= mark.land) {
        mark.landed = true;
        this.landed(mark.x, mark.z, mark.radius, i);
        const onLand = mark.onLand;
        mark.onLand = undefined;
        onLand?.(mark.x, mark.z);
      }
      if (this.clock > mark.land + AFTER_SECONDS) {
        mark.active = false;
        this.markData[i * 4 + 3] = -1e9;
        this.timeData[i * 4] = 1e9;
        this.live -= 1;
        ended = true;
      }
    }
    if (ended) this.flush();
  }

  dispose(): void {
    this.scene.remove(this.decals, this.pillars);
    this.decalGeometry.dispose();
    this.pillarGeometry.dispose();
    this.decalMaterial.dispose();
    this.pillarMaterial.dispose();
  }
}
