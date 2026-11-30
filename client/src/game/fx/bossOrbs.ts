import * as THREE from 'three';

/*
 * The boss's orbs, drawn as camera-facing quads in one instanced batch: a Bit Bolt is a white-hot binary core
 * in a violet-gold halo, and a Fork Bomb orb is a dark violet sphere with a gold rim and a ring of 0s and 1s
 * turning round it, which spins and pulses faster just before it splits. The trails are particles; this is
 * only the body. One draw call however many orbs fly.
 */

export const MAX_ORBS = 24;
export const ORB_BOLT = 0;
export const ORB_FORK = 1;

const VERTEX = /* glsl */ `
  attribute vec4 iCenter;  // x, y, z, size (0 hides it)
  attribute vec4 iLook;    // form, spin, urgency 0..1, seed
  varying vec2 vP;
  varying vec4 vLook;
  void main() {
    if (iCenter.w <= 0.0) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
    vec4 view = viewMatrix * vec4(iCenter.xyz, 1.0);
    view.xy += position.xy * iCenter.w;
    vP = position.xy * 2.0;
    vLook = iLook;
    gl_Position = projectionMatrix * view;
  }
`;

const FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform sampler2D tDigits;
  varying vec2 vP;
  varying vec4 vLook;
  float hash(float n) { return fract(sin(n) * 43758.5453); }
  // A ring of glyphs between r0 and r1, turned by spin.
  float glyphRing(vec2 p, float r0, float r1, float cells, float spin, float seed, float rate) {
    float r = length(p);
    float lv = (r - r0) / (r1 - r0);
    if (lv < 0.0 || lv > 1.0) return 0.0;
    float cellF = (atan(p.y, p.x) / 6.28318 + 0.5) * cells + spin;
    float cell = floor(cellF);
    float digit = step(0.5, hash(mod(cell, cells) * 13.0 + seed * 71.0 + floor(uTime * rate)));
    return texture2D(tDigits, vec2((fract(cellF) * 0.8 + 0.1 + digit) * 0.5, lv)).a;
  }
  void main() {
    vec2 p = vP;
    float r = length(p);
    if (r > 1.0) discard;
    float form = vLook.x;
    float spin = vLook.y;
    float urgency = vLook.z;
    float seed = vLook.w;
    vec3 white = vec3(1.8, 1.65, 1.3);
    vec3 gold = vec3(1.5, 0.98, 0.38);
    vec3 violet = vec3(0.8, 0.38, 1.5);
    vec3 color;
    if (form < 0.5) {
      // Bit Bolt: a hot core with a flickering digit in it, a violet halo and a thin gold ring.
      float core = exp(-r * r * 22.0);
      float halo = exp(-r * r * 5.0);
      float ring = 1.0 - smoothstep(0.0, 0.08, abs(r - 0.58));
      float digit = step(0.5, hash(seed * 31.0 + floor(uTime * 12.0)));
      vec2 g = p * 2.4 + 0.5;
      float glyph = (g.x > 0.0 && g.x < 1.0 && g.y > 0.0 && g.y < 1.0) ? texture2D(tDigits, vec2((g.x + digit) * 0.5, g.y)).a : 0.0;
      float orbit = glyphRing(p, 0.66, 0.86, 9.0, spin, seed, 8.0);
      color = white * core * 1.3 + violet * halo * 0.75 + gold * ring * 0.7 + gold * orbit * 0.8 - vec3(0.6, 0.4, 0.1) * glyph * core;
    } else {
      // Fork Bomb orb: a dark heart with a gold rim and a turning ring of glyphs that beats faster near the split.
      float body = 1.0 - smoothstep(0.42, 0.47, r);
      float rim = 1.0 - smoothstep(0.0, 0.06 + urgency * 0.03, abs(r - 0.44));
      float beat = 0.7 + 0.3 * sin(uTime * (7.0 + urgency * 30.0) + seed * 6.0);
      float swirl = 0.5 + 0.5 * sin(atan(p.y, p.x) * 3.0 - uTime * 6.0 + r * 9.0);
      float orbit = glyphRing(p, 0.58, 0.84, 11.0, spin, seed, 6.0 + urgency * 14.0);
      float halo = exp(-r * r * 4.0) * (1.0 - body);
      color = violet * body * (0.12 + swirl * 0.28) + gold * rim * (1.2 + urgency * 1.4) * beat
        + mix(gold, white, urgency) * orbit * (0.85 + urgency * 0.9) + violet * halo * 0.45 * beat;
    }
    gl_FragColor = vec4(max(color, vec3(0.0)), 1.0);
  }
`;

export class BossOrbs {
  private readonly centers = new Float32Array(MAX_ORBS * 4);
  private readonly looks = new Float32Array(MAX_ORBS * 4);
  private readonly centerAttribute: THREE.InstancedBufferAttribute;
  private readonly lookAttribute: THREE.InstancedBufferAttribute;
  private readonly geometry = new THREE.InstancedBufferGeometry();
  private readonly material: THREE.ShaderMaterial;
  private readonly mesh: THREE.Mesh;
  private readonly time = { value: 0 };
  private shown = 0;

  constructor(
    private readonly scene: THREE.Scene,
    digits: THREE.Texture,
  ) {
    const quad = new THREE.PlaneGeometry(1, 1);
    this.geometry.index = quad.index;
    this.geometry.setAttribute('position', quad.getAttribute('position'));
    this.centerAttribute = new THREE.InstancedBufferAttribute(this.centers, 4);
    this.lookAttribute = new THREE.InstancedBufferAttribute(this.looks, 4);
    this.centerAttribute.setUsage(THREE.DynamicDrawUsage);
    this.lookAttribute.setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('iCenter', this.centerAttribute);
    this.geometry.setAttribute('iLook', this.lookAttribute);
    this.geometry.instanceCount = MAX_ORBS;
    quad.dispose();
    this.material = new THREE.ShaderMaterial({
      vertexShader: VERTEX,
      fragmentShader: FRAGMENT,
      uniforms: { uTime: this.time, tDigits: { value: digits } },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.renderOrder = 19;
    scene.add(this.mesh);
  }

  /** Places orb slot i this frame. size 0 hides it. */
  set(i: number, x: number, y: number, z: number, size: number, form: number, spin: number, urgency: number, seed: number): void {
    const o = i * 4;
    this.centers[o] = x;
    this.centers[o + 1] = y;
    this.centers[o + 2] = z;
    this.centers[o + 3] = size;
    this.looks[o] = form;
    this.looks[o + 1] = spin;
    this.looks[o + 2] = urgency;
    this.looks[o + 3] = seed;
    if (size > 0) this.shown += 1;
  }

  hide(i: number): void {
    this.centers[i * 4 + 3] = 0;
  }

  /** Call once a frame after every set(): uploads and shows the batch only when something flies. */
  update(seconds: number): void {
    this.time.value += seconds;
    this.mesh.visible = this.shown > 0;
    if (this.shown > 0) {
      this.centerAttribute.needsUpdate = true;
      this.lookAttribute.needsUpdate = true;
    }
    this.shown = 0;
  }

  dispose(): void {
    this.scene.remove(this.mesh);
    this.geometry.dispose();
    this.material.dispose();
  }
}
