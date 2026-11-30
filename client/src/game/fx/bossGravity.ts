import * as THREE from 'three';

/*
 * The Gravity Well while it pulls: a dark singularity over the well with a gold rim, and a vortex of 0s and 1s
 * spiralling into it from the whole pull radius. Two draw calls (the sphere and one instanced batch of glyphs),
 * both moved entirely in their shaders. One well at a time: the boss is one creature and the move has a long
 * cooldown, so a new well simply takes over.
 */

const GLYPHS = 170;
export const WELL_Y = 6.6;
const SPHERE_Y = WELL_Y;
const SPHERE_RADIUS = 1.05;
const OPEN_SECONDS = 0.28;
const CLOSE_SECONDS = 0.22;

const SPHERE_VERTEX = /* glsl */ `
  uniform float uTime;
  uniform float uScale;
  varying vec3 vNormalView;
  varying vec3 vView;
  varying vec3 vLocal;
  void main() {
    vLocal = position;
    // A slow wobble, so it reads as something unstable and not a ball.
    vec3 p = position * (1.0 + 0.07 * sin(uTime * 7.0 + position.y * 5.0) + 0.05 * sin(uTime * 11.0 + position.x * 7.0));
    vec4 view = modelViewMatrix * vec4(p * uScale, 1.0);
    vView = view.xyz;
    vNormalView = normalize(normalMatrix * normal);
    gl_Position = projectionMatrix * view;
  }
`;

const SPHERE_FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform float uTension;
  varying vec3 vNormalView;
  varying vec3 vView;
  varying vec3 vLocal;
  void main() {
    float facing = abs(dot(normalize(vNormalView), normalize(-vView)));
    float rim = pow(1.0 - facing, 2.2);
    // Faint bands of light swirling into the middle.
    float swirl = 0.5 + 0.5 * sin(atan(vLocal.z, vLocal.x) * 5.0 + vLocal.y * 4.0 - uTime * 9.0);
    vec3 core = vec3(0.05, 0.015, 0.09);
    vec3 violet = vec3(0.42, 0.16, 0.75);
    vec3 gold = vec3(1.55, 1.05, 0.42);
    vec3 color = core + violet * swirl * (1.0 - facing) * 0.6 + gold * rim * (1.4 + uTension * 1.6);
    gl_FragColor = vec4(color, 0.96);
  }
`;

const GLYPH_VERTEX = /* glsl */ `
  attribute vec4 iSeed;   // angle, phase, speed, size
  uniform float uTime;
  uniform float uRadius;
  uniform vec3 uCenter;
  uniform float uFade;
  varying vec2 vUv;
  varying float vAlpha;
  varying float vDigit;
  varying vec3 vTint;
  float hash(float n) { return fract(sin(n) * 43758.5453); }
  void main() {
    float period = 1.15 + iSeed.z * 0.9;
    float u = fract(uTime / period + iSeed.y);
    float r = mix(uRadius, 0.9, pow(u, 0.75));
    // Turns faster as it nears the middle, like water down a drain.
    float angle = iSeed.x + u * u * 7.0 + uTime * 0.35;
    vec3 world = uCenter + vec3(cos(angle) * r, mix(0.25 + iSeed.w * 1.6, ${SPHERE_Y.toFixed(2)}, u * u), sin(angle) * r);
    vec4 view = viewMatrix * vec4(world, 1.0);
    float size = 0.32 + iSeed.w * 0.22;
    view.xy += position.xy * size;
    vUv = position.xy + 0.5;
    vAlpha = smoothstep(0.0, 0.12, u) * (1.0 - smoothstep(0.86, 1.0, u)) * uFade;
    float tick = floor(uTime * (7.0 + iSeed.z * 6.0));
    vDigit = step(0.5, hash(iSeed.x * 17.0 + tick));
    float pick = fract(iSeed.y * 3.7);
    vTint = pick < 0.45 ? vec3(1.5, 1.0, 0.4) : pick < 0.8 ? vec3(0.85, 0.5, 1.6) : vec3(0.5, 1.3, 1.6);
    gl_Position = projectionMatrix * view;
  }
`;

const GLYPH_FRAGMENT = /* glsl */ `
  uniform sampler2D tDigits;
  varying vec2 vUv;
  varying float vAlpha;
  varying float vDigit;
  varying vec3 vTint;
  void main() {
    float a = texture2D(tDigits, vec2((vUv.x + vDigit) * 0.5, vUv.y)).a * vAlpha;
    if (a < 0.01) discard;
    gl_FragColor = vec4(vTint * a, 1.0);
  }
`;

export class GravityWellFx {
  private readonly sphere: THREE.Mesh;
  private readonly glyphs: THREE.Mesh;
  private readonly sphereMaterial: THREE.ShaderMaterial;
  private readonly glyphMaterial: THREE.ShaderMaterial;
  private readonly glyphGeometry = new THREE.InstancedBufferGeometry();
  private readonly sphereGeometry = new THREE.SphereGeometry(SPHERE_RADIUS, 20, 14);
  private readonly uniforms = {
    uTime: { value: 0 },
    uScale: { value: 0 },
    uTension: { value: 0 },
    uRadius: { value: 20 },
    uCenter: { value: new THREE.Vector3() },
    uFade: { value: 0 },
  };
  private owner = 0;
  /** Seconds since it opened, or -1 when closed. */
  private age = -1;
  private seconds = 2;
  /** Seconds since it began closing, or -1. */
  private closing = -1;

  constructor(
    private readonly scene: THREE.Scene,
    digits: THREE.Texture,
  ) {
    this.sphereMaterial = new THREE.ShaderMaterial({
      vertexShader: SPHERE_VERTEX,
      fragmentShader: SPHERE_FRAGMENT,
      uniforms: this.uniforms,
      transparent: true,
      depthWrite: false,
    });
    this.sphere = new THREE.Mesh(this.sphereGeometry, this.sphereMaterial);
    this.sphere.visible = false;
    this.sphere.renderOrder = 18;

    const quad = new THREE.PlaneGeometry(1, 1);
    this.glyphGeometry.index = quad.index;
    this.glyphGeometry.setAttribute('position', quad.getAttribute('position'));
    const seeds = new Float32Array(GLYPHS * 4);
    for (let i = 0; i < GLYPHS; i += 1) {
      seeds[i * 4] = Math.random() * Math.PI * 2;
      seeds[i * 4 + 1] = Math.random();
      seeds[i * 4 + 2] = Math.random();
      seeds[i * 4 + 3] = Math.random();
    }
    this.glyphGeometry.setAttribute('iSeed', new THREE.InstancedBufferAttribute(seeds, 4));
    this.glyphGeometry.instanceCount = GLYPHS;
    quad.dispose();
    this.glyphMaterial = new THREE.ShaderMaterial({
      vertexShader: GLYPH_VERTEX,
      fragmentShader: GLYPH_FRAGMENT,
      uniforms: { ...this.uniforms, tDigits: { value: digits } },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.glyphs = new THREE.Mesh(this.glyphGeometry, this.glyphMaterial);
    this.glyphs.frustumCulled = false;
    this.glyphs.visible = false;
    this.glyphs.renderOrder = 19;
    scene.add(this.sphere, this.glyphs);
  }

  /** The well opens at x, z and pulls for seconds, over radius meters. */
  open(owner: number, x: number, z: number, seconds: number, radius: number): void {
    this.owner = owner;
    this.age = 0;
    this.closing = -1;
    this.seconds = Math.max(0.2, seconds);
    this.uniforms.uRadius.value = radius;
    this.uniforms.uCenter.value.set(x, 0, z);
    this.sphere.position.set(x, SPHERE_Y, z);
    this.sphere.visible = true;
    this.glyphs.visible = true;
  }

  /** Where the open well is, or null. */
  get center(): THREE.Vector3 | null {
    return this.age >= 0 && this.closing < 0 ? this.uniforms.uCenter.value : null;
  }

  /** The well of this boss collapses (or fizzles) now. */
  close(owner: number): void {
    if (this.age < 0 || owner !== this.owner || this.closing >= 0) return;
    this.closing = 0;
  }

  update(seconds: number): void {
    if (this.age < 0) return;
    this.age += seconds;
    this.uniforms.uTime.value = this.age;
    // Patience: if the collapse never arrives, it closes on its own a little after it should have.
    if (this.closing < 0 && this.age > this.seconds + 0.8) this.closing = 0;
    let scale = Math.min(1, this.age / OPEN_SECONDS);
    scale = 1 - (1 - scale) * (1 - scale);
    const left = this.seconds - this.age;
    // Tightens in its last half second, the warning that it is about to burst.
    const tension = left < 0.5 ? 1 - Math.max(0, left) / 0.5 : 0;
    this.uniforms.uTension.value = tension;
    let fade = scale;
    if (this.closing >= 0) {
      this.closing += seconds;
      const k = Math.min(1, this.closing / CLOSE_SECONDS);
      scale *= 1 - k * k;
      fade = 1 - k;
      if (k >= 1) {
        this.age = -1;
        this.sphere.visible = false;
        this.glyphs.visible = false;
        return;
      }
    }
    this.uniforms.uScale.value = scale * (1 - tension * 0.25);
    this.uniforms.uFade.value = fade;
  }

  dispose(): void {
    this.scene.remove(this.sphere, this.glyphs);
    this.sphereGeometry.dispose();
    this.glyphGeometry.dispose();
    this.sphereMaterial.dispose();
    this.glyphMaterial.dispose();
  }
}
