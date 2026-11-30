import * as THREE from 'three';
import type { MapRelic, MapRelicKind } from '../../../shared/mapTypes';
import { seededRandom } from '../scene/psx';
import { applyVertexSnap, makeTextureCrunchy, snapUniform } from './psxRenderer';

/*
 * The glowing computer-science relics of the Whispering Woods, all drawn from code: no model or image files.
 * - obelisk: a tapered basalt needle carved with bands of amber binary that breathe and flicker.
 * - monolith: a black slab like a server rack, rows of blinking cyan and amber lights, vents, and a cracked screen
 *   of scrolling 0s and 1s. fallenMonolith: the same tipped on its side, half sunk, nearly dark.
 * - runeDisc: a glowing circle on the ground, rings of binary turning one way and a branching tree the other.
 * - chalkboard: Hartlof The Bull's giant cracked slate board, covered in glowing chalk.
 * One instanced mesh per kind and one cloud of drifting digits for all of them: six draw calls, no lights, and
 * nothing allocated per frame. Everything is lit and fogged like the rest of the world, so relics fade with the
 * zone fog; the glow is emissive and breathes on a shared clock.
 */

export interface RelicField {
  /** Advances the glow, the turning discs and the drifting digits. Call once a frame. */
  update(seconds: number, cameraX: number, cameraZ: number): void;
  dispose(): void;
}

const MONO = '"Courier New", Courier, monospace';

/* ---------- Small helpers ---------- */

function canvas(width: number, height: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const element = document.createElement('canvas');
  element.width = width;
  element.height = height;
  return [element, element.getContext('2d')!];
}

function texture(element: HTMLCanvasElement, crunchy: boolean): THREE.CanvasTexture {
  const result = new THREE.CanvasTexture(element);
  result.colorSpace = THREE.SRGBColorSpace;
  if (crunchy) makeTextureCrunchy(result);
  else {
    result.minFilter = THREE.LinearFilter;
    result.magFilter = THREE.LinearFilter;
    result.generateMipmaps = false;
  }
  return result;
}

/** Speckled dark stone, the base of every slab. */
function stone(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, base: [number, number, number], random: () => number, grain = 0.5): void {
  ctx.fillStyle = `rgb(${base[0]}, ${base[1]}, ${base[2]})`;
  ctx.fillRect(x, y, w, h);
  const count = Math.round((w * h) / 18);
  for (let i = 0; i < count; i += 1) {
    const v = (random() - 0.5) * 34 * grain;
    ctx.fillStyle = `rgba(${base[0] + v}, ${base[1] + v}, ${base[2] + v * 1.1}, 0.75)`;
    ctx.fillRect(x + random() * w, y + random() * h, 1 + random() * 3, 1 + random() * 3);
  }
}

/** Adds per-face UVs to a box: each face maps into its own rectangle of a texture atlas, as u0, v0, u1, v1. */
function boxGeometry(width: number, height: number, depth: number, faces: Partial<Record<'px' | 'nx' | 'py' | 'ny' | 'pz' | 'nz', number[]>>, fallback: number[]): THREE.BufferGeometry {
  const geometry = new THREE.BoxGeometry(width, height, depth);
  const uv = geometry.getAttribute('uv') as THREE.BufferAttribute;
  const order = ['px', 'nx', 'py', 'ny', 'pz', 'nz'] as const;
  order.forEach((face, f) => {
    const [u0, v0, u1, v1] = faces[face] ?? fallback;
    for (let i = f * 4; i < f * 4 + 4; i += 1) uv.setXY(i, u0 + uv.getX(i) * (u1 - u0), v0 + uv.getY(i) * (v1 - v0));
  });
  return geometry;
}

/** Builds a mesh from quads: four corners and their four UVs each, flat shaded. */
class QuadBuilder {
  private readonly positions: number[] = [];
  private readonly uvs: number[] = [];
  quad(p: number[][], t: number[][]): void {
    for (const i of [0, 1, 2, 0, 2, 3]) {
      this.positions.push(...p[i]);
      this.uvs.push(...t[i]);
    }
  }
  build(): THREE.BufferGeometry {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3));
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(this.uvs, 2));
    geometry.computeVertexNormals();
    return geometry;
  }
}

/* ---------- Materials: lit and fogged like the world, with an animated glow ---------- */

const RELIC_VERTEX_SEED = /* glsl */ `#include <begin_vertex>
  #ifdef USE_INSTANCING
    vRelicSeed = fract(instanceMatrix[3][0] * 0.1373 + instanceMatrix[3][2] * 0.0711);
  #else
    vRelicSeed = 0.0;
  #endif`;

const HASH = /* glsl */ `
  float relicHash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }`;

interface GlowUniforms {
  uTime: { value: number };
  uPower: { value: number };
  uAlive: { value: number };
}

/** A Lambert material whose emissive map is animated by `glow`, GLSL that sets vec3 relicGlow from vec2 uv. */
function glowMaterial(name: string, map: THREE.Texture, emissiveMap: THREE.Texture, glow: string, uniforms: GlowUniforms): THREE.MeshLambertMaterial {
  const material = new THREE.MeshLambertMaterial({ map, emissiveMap, emissive: 0xffffff, color: 0xffffff });
  applyVertexSnap(material);
  const snap = material.onBeforeCompile;
  material.onBeforeCompile = (shader, renderer) => {
    snap.call(material, shader, renderer);
    shader.uniforms.uTime = uniforms.uTime;
    shader.uniforms.uPower = uniforms.uPower;
    shader.uniforms.uAlive = uniforms.uAlive;
    shader.vertexShader = `varying float vRelicSeed;\n${shader.vertexShader}`.replace('#include <begin_vertex>', RELIC_VERTEX_SEED);
    shader.fragmentShader = `uniform float uTime;\nuniform float uPower;\nuniform float uAlive;\nvarying float vRelicSeed;\n${HASH}\n${shader.fragmentShader}`.replace(
      '#include <emissivemap_fragment>',
      `vec2 uv = vEmissiveMapUv;
       vec3 relicGlow = vec3(0.0);
       ${glow}
       totalEmissiveRadiance *= relicGlow * uPower;`,
    );
  };
  material.customProgramCacheKey = () => `relic-${name}`;
  return material;
}

/* ---------- Obelisk ---------- */

// Atlas: the shaft's face on the left three quarters (its pointed cap at the top), plinth stone on the right.
const OB_SPLIT = 0.75;
const OB_CAP_V = 0.92;

function obeliskArt(): { map: THREE.CanvasTexture; glow: THREE.CanvasTexture } {
  const W = 256;
  const H = 512;
  const [albedo, a] = canvas(W, H);
  const [emissive, e] = canvas(W, H);
  const random = seededRandom(101);
  stone(a, 0, 0, W, H, [24, 22, 30], random, 0.7);
  // Rough plinth stone on the right.
  stone(a, W * OB_SPLIT, 0, W * (1 - OB_SPLIT), H, [38, 35, 40], random, 1);
  e.fillStyle = '#000';
  e.fillRect(0, 0, W, H);
  const face = W * OB_SPLIT;
  // Polished edges: darker toward each side of the face.
  const edge = a.createLinearGradient(0, 0, face, 0);
  edge.addColorStop(0, 'rgba(0,0,0,0.55)');
  edge.addColorStop(0.18, 'rgba(0,0,0,0)');
  edge.addColorStop(0.82, 'rgba(0,0,0,0)');
  edge.addColorStop(1, 'rgba(0,0,0,0.55)');
  a.fillStyle = edge;
  a.fillRect(0, 0, face, H);

  const capY = H * (1 - OB_CAP_V);
  // Bands of carved binary, top to bottom, with a thin carved rule above and below each.
  const glyph = (x: number, y: number, text: string, size: number, bright: number) => {
    a.font = `bold ${size}px ${MONO}`;
    a.textAlign = 'center';
    a.textBaseline = 'middle';
    a.fillStyle = 'rgba(6, 5, 8, 0.95)';
    a.fillText(text, x, y);
    e.font = `bold ${size}px ${MONO}`;
    e.textAlign = 'center';
    e.textBaseline = 'middle';
    e.shadowColor = 'rgba(255, 150, 40, 0.9)';
    e.shadowBlur = 6;
    e.fillStyle = `rgba(255, ${150 + bright * 70}, ${50 + bright * 60}, 1)`;
    e.fillText(text, x, y);
    e.shadowBlur = 0;
  };
  const bands = [capY + 34, capY + 112, capY + 196, capY + 282, capY + 372];
  bands.forEach((y, band) => {
    for (const rule of [y - 22, y + 22]) {
      a.fillStyle = 'rgba(4, 3, 6, 0.9)';
      a.fillRect(10, rule, face - 20, 2);
      e.fillStyle = 'rgba(255, 140, 40, 0.35)';
      e.fillRect(14, rule, face - 28, 1);
    }
    for (let row = 0; row < 2; row += 1) {
      let text = '';
      for (let i = 0; i < 8; i += 1) text += random() > 0.5 ? '1' : '0';
      glyph(face / 2, y - 8 + row * 16, text.split('').join(' '), 15, band === 2 ? 1 : random());
    }
  });
  // A single thread of digits climbing between the bands.
  for (let y = capY + 52; y < H - 20; y += 13) {
    if (bands.some((band) => Math.abs(band - y) < 28)) continue;
    glyph(face / 2, y, random() > 0.5 ? '1' : '0', 11, 0.3);
  }
  // The cap: dark stone with a ring of light at its base and a hot point.
  stone(a, 0, 0, face, capY, [18, 16, 22], random, 0.5);
  e.fillStyle = 'rgba(255, 170, 60, 0.85)';
  e.fillRect(6, capY - 5, face - 12, 3);
  const tip = e.createRadialGradient(face / 2, 4, 0, face / 2, 4, 26);
  tip.addColorStop(0, 'rgba(255, 230, 160, 1)');
  tip.addColorStop(1, 'rgba(255, 140, 40, 0)');
  e.fillStyle = tip;
  e.fillRect(0, 0, face, capY);
  return { map: texture(albedo, true), glow: texture(emissive, true) };
}

function obeliskGeometry(): THREE.BufferGeometry {
  const q = new QuadBuilder();
  const plinthHalf = 0.95;
  const plinth = 0.5;
  const base = 0.7;
  const top = 0.28;
  const shaftTop = 5.9;
  const tipY = 6.5;
  const corners = (h: number, y: number) => [[-h, y, h], [h, y, h], [h, y, -h], [-h, y, -h]];
  const P = corners(plinthHalf, 0);
  const PT = corners(plinthHalf, plinth);
  const B = corners(base, plinth);
  const T = corners(top, shaftTop);
  const plinthUv = (u0: number, u1: number) => [[OB_SPLIT + u0 * (1 - OB_SPLIT), 0], [OB_SPLIT + u1 * (1 - OB_SPLIT), 0], [OB_SPLIT + u1 * (1 - OB_SPLIT), 0.12], [OB_SPLIT + u0 * (1 - OB_SPLIT), 0.12]];
  for (let i = 0; i < 4; i += 1) {
    const j = (i + 1) % 4;
    // Plinth side, then its top rim, then the shaft face, then the cap.
    q.quad([P[i], P[j], PT[j], PT[i]], plinthUv(0, 1));
    q.quad([PT[i], PT[j], B[j], B[i]], [[OB_SPLIT, 0.2], [1, 0.2], [1, 0.3], [OB_SPLIT, 0.3]]);
    q.quad([B[i], B[j], T[j], T[i]], [[0, 0], [OB_SPLIT, 0], [OB_SPLIT, OB_CAP_V], [0, OB_CAP_V]]);
    q.quad([T[i], T[j], [0, tipY, 0], [0, tipY, 0]], [[0, OB_CAP_V], [OB_SPLIT, OB_CAP_V], [OB_SPLIT / 2, 1], [OB_SPLIT / 2, 1]]);
  }
  return q.build();
}

const OBELISK_GLOW = /* glsl */ `
  vec4 glowTex = texture2D(emissiveMap, uv);
  float breathe = 0.6 + 0.4 * sin(uTime * 1.05 + vRelicSeed * 6.28);
  // A brighter band of light climbing the needle, as if something is being read up it.
  float climb = fract(uTime * 0.11 + vRelicSeed);
  float scan = exp(-pow((uv.y - climb) * 8.0, 2.0)) * 1.3;
  // Single digits flicker off and on.
  vec2 cell = floor(uv * vec2(24.0, 64.0));
  float flick = step(0.16, relicHash(cell + floor(uTime * 1.7 + vRelicSeed * 9.0)));
  relicGlow = glowTex.rgb * (breathe * (0.5 + 0.5 * flick) + scan);`;

/* ---------- Server-rack monolith ---------- */

// Atlas (512 square): the front on the left half, side and back panels on the right half.
const RACK = {
  /** The cracked screen, in atlas UVs. Its glow scrolls inside this box. */
  screen: [24 / 512, 1 - 420 / 512, 232 / 512, 1 - 246 / 512],
  rowHeight: 18,
};

function monolithArt(): { map: THREE.CanvasTexture; glow: THREE.CanvasTexture } {
  const S = 512;
  const [albedo, a] = canvas(S, S);
  const [emissive, e] = canvas(S, S);
  const random = seededRandom(202);
  stone(a, 0, 0, S, S, [16, 17, 20], random, 0.45);
  e.fillStyle = '#000';
  e.fillRect(0, 0, S, S);
  const F = 256;
  // Bezels and panel seams on the front.
  a.strokeStyle = 'rgba(70, 74, 84, 0.8)';
  a.lineWidth = 2;
  a.strokeRect(6, 6, F - 12, S - 12);
  a.strokeStyle = 'rgba(0, 0, 0, 0.9)';
  for (const y of [20, 152, 238, 424, 476]) {
    a.beginPath();
    a.moveTo(8, y);
    a.lineTo(F - 8, y);
    a.stroke();
  }
  // A thin cold trim round the front and down the panel seams, so the slab's shape reads in the dark.
  e.strokeStyle = 'rgba(40, 170, 200, 0.55)';
  e.lineWidth = 2;
  e.strokeRect(7, 7, F - 14, S - 14);
  for (const y of [152, 238, 424]) {
    e.fillStyle = 'rgba(40, 150, 190, 0.35)';
    e.fillRect(10, y, F - 20, 1);
  }
  // Rows of lights, on an 8 px grid so the shader can blink each one on its own.
  const led = (x: number, y: number, color: string, w = 6, h = 4) => {
    a.fillStyle = 'rgba(8, 10, 12, 1)';
    a.fillRect(x - 1, y - 1, w + 2, h + 2);
    a.fillStyle = color;
    a.globalAlpha = 0.35;
    a.fillRect(x, y, w, h);
    a.globalAlpha = 1;
    e.fillStyle = color;
    e.fillRect(x, y, w, h);
  };
  for (let row = 0; row < 8; row += 1) {
    for (let col = 0; col < 12; col += 1) {
      if (random() < 0.12) continue;
      const color = random() < 0.62 ? '#46e8ff' : random() < 0.75 ? '#ffb040' : '#ff5a4a';
      led(24 + col * 16 + 1, 32 + row * 16 + 2, color);
    }
    // A drive bay outline at the end of each row.
    a.strokeStyle = 'rgba(60, 64, 72, 0.7)';
    a.lineWidth = 1;
    a.strokeRect(20, 30 + row * 16, F - 40, 12);
  }
  // Vent grille, with a warm glow from the works inside showing through the slats.
  for (let y = 164; y < 230; y += 6) {
    a.fillStyle = 'rgba(0, 0, 0, 0.95)';
    a.fillRect(22, y, F - 44, 3);
    a.fillStyle = 'rgba(80, 86, 96, 0.5)';
    a.fillRect(22, y + 3, F - 44, 1);
    const heat = 0.25 + 0.35 * Math.sin((y - 164) / 20);
    e.fillStyle = `rgba(255, 120, 40, ${Math.max(0.12, heat)})`;
    e.fillRect(30, y + 1, F - 60, 1);
  }
  // The screen: deep blue-black glass, cracked, with rows of binary in the glow map that tile vertically.
  const [sx0, sy0, sx1, sy1] = [24, 246, 232, 420];
  a.fillStyle = '#0c1e28';
  a.fillRect(sx0, sy0, sx1 - sx0, sy1 - sy0);
  e.font = `bold 13px ${MONO}`;
  e.textBaseline = 'top';
  for (let y = sy0; y + RACK.rowHeight <= sy1 + 0.5; y += RACK.rowHeight) {
    let text = '';
    for (let i = 0; i < 24; i += 1) text += random() > 0.5 ? '1' : '0';
    const hot = random() < 0.25;
    e.fillStyle = hot ? 'rgba(190, 255, 240, 1)' : 'rgba(80, 230, 215, 0.9)';
    e.fillText(text, sx0 + 6, y + 3);
    // The glass glows faintly between the digits.
    e.fillStyle = 'rgba(20, 70, 80, 0.5)';
    e.fillRect(sx0, y, sx1 - sx0, RACK.rowHeight);
  }
  // Cracks across the glass: black in the colour map, which the shader reads to cut the glow.
  a.strokeStyle = '#000000';
  a.lineWidth = 2.5;
  const crack = (x: number, y: number, steps: number) => {
    a.beginPath();
    a.moveTo(x, y);
    let cx = x;
    let cy = y;
    for (let i = 0; i < steps; i += 1) {
      cx += (random() - 0.35) * 38;
      cy += (random() - 0.5) * 34;
      a.lineTo(Math.max(sx0, Math.min(sx1, cx)), Math.max(sy0, Math.min(sy1, cy)));
    }
    a.stroke();
  };
  crack(140, 300, 6);
  crack(140, 300, 5);
  crack(140, 300, 4);
  crack(60, 380, 4);
  // A lower strip of status lights, and a maker's plate.
  for (let col = 0; col < 14; col += 1) led(26 + col * 15, 436, col % 3 === 0 ? '#ffb040' : '#46e8ff', 8, 3);
  a.fillStyle = 'rgba(90, 92, 100, 0.6)';
  a.fillRect(F / 2 - 30, 488, 60, 10);

  // Side and back panels: seams, rivets, a back vent and a few dim lights.
  a.strokeStyle = 'rgba(0, 0, 0, 0.9)';
  a.lineWidth = 2;
  for (let x = F + 40; x < S; x += 70) {
    a.beginPath();
    a.moveTo(x, 4);
    a.lineTo(x, S - 4);
    a.stroke();
  }
  for (let y = 60; y < S; y += 110) {
    for (let x = F + 14; x < S; x += 70) {
      a.fillStyle = 'rgba(90, 94, 104, 0.8)';
      a.fillRect(x, y, 3, 3);
    }
  }
  for (let y = 300; y < 380; y += 6) {
    a.fillStyle = 'rgba(0,0,0,0.95)';
    a.fillRect(F + 30, y, 150, 3);
  }
  for (let i = 0; i < 6; i += 1) led(F + 30 + i * 16, 400, '#46e8ff');
  for (let x = F + 40; x < S; x += 70) {
    e.fillStyle = 'rgba(40, 150, 190, 0.35)';
    e.fillRect(x - 1, 10, 2, S - 20);
  }
  return { map: texture(albedo, true), glow: texture(emissive, true) };
}

function monolithGeometry(): THREE.BufferGeometry {
  // 2 m wide, 4.2 m tall, 0.9 m deep, standing on the ground; the front (+Z) shows the lights and the screen.
  const side = [0.5, 0, 0.5 + 0.5 * 0.45, 1];
  const geometry = boxGeometry(2, 4.2, 0.9, { pz: [0, 0, 0.5, 1], nz: [0.5, 0, 1, 1], px: side, nx: side, py: [0.5, 0.9, 0.7, 1], ny: [0.5, 0.9, 0.7, 1] }, side);
  geometry.translate(0, 2.1, 0);
  return geometry;
}

function rackGlow(): string {
  const [u0, v0, u1, v1] = RACK.screen.map((v) => v.toFixed(5));
  return /* glsl */ `
  vec4 glowTex;
  if (uv.x > ${u0} && uv.x < ${u1} && uv.y > ${v0} && uv.y < ${v1}) {
    // The screen: its rows of digits scroll up through the cracked glass.
    float h = ${v1} - ${v0};
    vec2 scrolled = vec2(uv.x, ${v0} + mod(uv.y - ${v0} - uTime * 0.03 - vRelicSeed * 0.3, h));
    glowTex = texture2D(emissiveMap, scrolled);
    // The map is decoded to linear light, where the glass is about 0.01 and a crack is 0.
    float intact = step(0.002, dot(texture2D(map, uv).rgb, vec3(0.333)));
    float flicker = 0.8 + 0.2 * step(0.5, relicHash(vec2(floor(uTime * 9.0), vRelicSeed)));
    glowTex *= intact * flicker * mix(0.35, 1.0, uAlive);
  } else {
    // Every light on its own: some dead, some steady, some blinking fast or slow.
    glowTex = texture2D(emissiveMap, uv);
    vec2 block = floor(uv * 64.0);
    float h1 = relicHash(block + vRelicSeed * 17.0);
    float alive = step(h1, uAlive);
    float rate = 0.6 + h1 * 7.0;
    float on = step(0.35, relicHash(block * 1.7 + floor(uTime * rate + h1 * 10.0)));
    glowTex *= alive * mix(1.0, on, step(0.45, h1));
  }
  relicGlow = glowTex.rgb * (0.9 + 0.1 * sin(uTime * 2.0 + vRelicSeed * 6.0)) * 2.2;`;
}

/* ---------- Rune disc ---------- */

function runeDiscArt(): THREE.CanvasTexture {
  // Red: the outer rings of binary, which turn one way. Green: the branching tree and inner ring, which turn the
  // other. Blue: a soft halo that stays still.
  const S = 512;
  const [element, c] = canvas(S, S);
  const random = seededRandom(303);
  c.fillStyle = '#000';
  c.fillRect(0, 0, S, S);
  c.globalCompositeOperation = 'lighter';
  const mid = S / 2;
  const ringText = (radius: number, size: number, color: string, count: number) => {
    c.fillStyle = color;
    c.font = `bold ${size}px ${MONO}`;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    for (let i = 0; i < count; i += 1) {
      const a = (i / count) * Math.PI * 2;
      c.save();
      c.translate(mid + Math.cos(a) * radius, mid + Math.sin(a) * radius);
      c.rotate(a + Math.PI / 2);
      c.fillText(random() > 0.5 ? '1' : '0', 0, 0);
      c.restore();
    }
  };
  const ring = (radius: number, width: number, color: string) => {
    c.strokeStyle = color;
    c.lineWidth = width;
    c.beginPath();
    c.arc(mid, mid, radius, 0, Math.PI * 2);
    c.stroke();
  };
  // Outer rings (red).
  ring(248, 3, '#ff0000');
  ring(236, 1.5, '#880000');
  ringText(222, 17, '#ff0000', 72);
  ring(206, 2, '#ff0000');
  ringText(192, 13, '#cc0000', 60);
  ring(180, 1.5, '#aa0000');
  for (let i = 0; i < 16; i += 1) {
    const a = (i / 16) * Math.PI * 2;
    c.strokeStyle = '#ff0000';
    c.lineWidth = 2;
    c.beginPath();
    c.moveTo(mid + Math.cos(a) * 180, mid + Math.sin(a) * 180);
    c.lineTo(mid + Math.cos(a) * 166, mid + Math.sin(a) * 166);
    c.stroke();
  }
  // The tree (green): a root in the middle branching outward, two ways at each level, nodes as small rings.
  const branch = (x: number, y: number, angle: number, length: number, depth: number) => {
    const nx = x + Math.cos(angle) * length;
    const ny = y + Math.sin(angle) * length;
    c.strokeStyle = '#00ff00';
    c.lineWidth = Math.max(1.2, depth * 0.9);
    c.beginPath();
    c.moveTo(x, y);
    c.lineTo(nx, ny);
    c.stroke();
    c.beginPath();
    c.arc(nx, ny, 3 + depth * 0.6, 0, Math.PI * 2);
    c.stroke();
    if (depth > 0) {
      branch(nx, ny, angle - 0.5, length * 0.7, depth - 1);
      branch(nx, ny, angle + 0.5, length * 0.7, depth - 1);
    }
  };
  for (let i = 0; i < 3; i += 1) branch(mid, mid, (i / 3) * Math.PI * 2 - Math.PI / 2, 48, 3);
  c.strokeStyle = '#00ff00';
  c.lineWidth = 3;
  c.beginPath();
  c.arc(mid, mid, 9, 0, Math.PI * 2);
  c.stroke();
  ring(156, 2, '#00ff00');
  ringText(146, 11, '#00cc00', 48);
  // The halo (blue).
  const halo = c.createRadialGradient(mid, mid, 20, mid, mid, 250);
  halo.addColorStop(0, 'rgba(0, 0, 255, 0.9)');
  halo.addColorStop(0.7, 'rgba(0, 0, 160, 0.4)');
  halo.addColorStop(1, 'rgba(0, 0, 0, 0)');
  c.fillStyle = halo;
  c.fillRect(0, 0, S, S);
  return texture(element, false);
}

function runeDiscMaterial(art: THREE.Texture, uTime: { value: number }): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    fog: true,
    uniforms: { ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog), uTime, uArt: { value: art }, uSnap: snapUniform },
    vertexShader: /* glsl */ `
      uniform vec2 uSnap;
      varying vec2 vUv;
      varying float vSeed;
      varying float vDepth;
      void main() {
        vUv = uv;
        mat4 placed = modelMatrix;
        #ifdef USE_INSTANCING
          placed = modelMatrix * instanceMatrix;
          vSeed = fract(instanceMatrix[3][0] * 0.1373 + instanceMatrix[3][2] * 0.0711);
        #else
          vSeed = 0.0;
        #endif
        vec4 view = viewMatrix * placed * vec4(position, 1.0);
        vDepth = -view.z;
        gl_Position = projectionMatrix * view;
        vec3 ndc = gl_Position.xyz / gl_Position.w;
        ndc.xy = floor(ndc.xy * uSnap + 0.5) / uSnap;
        gl_Position.xyz = ndc * gl_Position.w;
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform sampler2D uArt;
      uniform float fogNear;
      uniform float fogFar;
      varying vec2 vUv;
      varying float vSeed;
      varying float vDepth;
      mat2 turn(float a) { float c = cos(a); float s = sin(a); return mat2(c, -s, s, c); }
      void main() {
        vec2 p = vUv * 2.0 - 1.0;
        float r = length(p);
        if (r > 1.0) discard;
        float outer = texture2D(uArt, turn(uTime * 0.07 + vSeed * 6.28) * p * 0.5 + 0.5).r;
        float inner = texture2D(uArt, turn(-uTime * 0.12 - vSeed * 3.0) * p * 0.5 + 0.5).g;
        float halo = texture2D(uArt, vUv).b;
        float pulse = 0.72 + 0.28 * sin(uTime * 1.25 + vSeed * 5.0);
        // A ring of light sweeping outward now and then, like a signal leaving the root.
        float wave = exp(-pow((r - fract(uTime * 0.16 + vSeed)) * 9.0, 2.0));
        vec3 color = vec3(0.3, 0.92, 1.0) * outer * (1.7 + wave * 2.0) + vec3(1.0, 0.72, 0.28) * inner * (1.8 + wave * 1.0);
        color += vec3(0.25, 0.55, 0.7) * halo * 0.3;
        float fog = smoothstep(fogNear, fogFar, vDepth);
        gl_FragColor = vec4(color * pulse * (1.0 - fog) * smoothstep(1.0, 0.94, r), 1.0);
      }`,
  });
}

/* ---------- The chalkboard ---------- */

// Atlas: the board's face over the top 512 rows, iron and plain slate in the 64 rows below it.
const BOARD_W = 1024;
const BOARD_H = 576;
const BOARD_FACE_V = 64 / BOARD_H;

function chalkboardArt(): { map: THREE.CanvasTexture; glow: THREE.CanvasTexture } {
  const [albedo, a] = canvas(BOARD_W, BOARD_H);
  const [emissive, e] = canvas(BOARD_W, BOARD_H);
  const random = seededRandom(404);
  stone(a, 0, 0, BOARD_W, 512, [26, 34, 31], random, 0.35);
  // Old chalk, half wiped: pale haze in broad smears.
  for (let i = 0; i < 40; i += 1) {
    a.fillStyle = `rgba(200, 210, 205, ${0.02 + random() * 0.04})`;
    a.beginPath();
    a.ellipse(random() * BOARD_W, random() * 512, 40 + random() * 120, 10 + random() * 30, random() * 3, 0, Math.PI * 2);
    a.fill();
  }
  // Iron below: the frame's strip, and dark slate for the back.
  stone(a, 0, 512, BOARD_W / 2, 64, [30, 28, 30], random, 0.8);
  stone(a, BOARD_W / 2, 512, BOARD_W / 2, 64, [20, 24, 23], random, 0.4);
  e.fillStyle = '#000';
  e.fillRect(0, 0, BOARD_W, BOARD_H);

  // Everything is drawn twice, once as dusty chalk on slate and once as its glow.
  const both = (draw: (ctx: CanvasRenderingContext2D, glow: boolean) => void) => {
    a.save();
    draw(a, false);
    a.restore();
    e.save();
    draw(e, true);
    e.restore();
  };
  const chalk = (ctx: CanvasRenderingContext2D, glow: boolean, tint: string, width = 3) => {
    ctx.strokeStyle = glow ? tint : 'rgba(220, 226, 224, 0.82)';
    ctx.fillStyle = ctx.strokeStyle;
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (glow) {
      ctx.shadowColor = tint;
      ctx.shadowBlur = 8;
    }
  };
  const write = (text: string, x: number, y: number, size: number, tint = '#cfe9ff', align: CanvasTextAlign = 'left') => {
    both((ctx, glow) => {
      chalk(ctx, glow, tint);
      ctx.font = `bold ${Math.round(size * 1.12)}px ${MONO}`;
      ctx.textAlign = align;
      ctx.textBaseline = 'middle';
      ctx.fillText(text, x, y);
    });
  };
  const stroke = (path: (ctx: CanvasRenderingContext2D) => void, tint = '#cfe9ff', width = 2.2) => {
    both((ctx, glow) => {
      chalk(ctx, glow, tint, width);
      ctx.beginPath();
      path(ctx);
      ctx.stroke();
    });
  };
  const node = (x: number, y: number, label: string, tint = '#cfe9ff') => {
    stroke((ctx) => ctx.arc(x, y, 15, 0, Math.PI * 2), tint);
    write(label, x, y + 1, 16, tint, 'center');
  };
  const edge = (x0: number, y0: number, x1: number, y1: number, tint = '#cfe9ff') => {
    const d = Math.hypot(x1 - x0, y1 - y0);
    const ux = (x1 - x0) / d;
    const uy = (y1 - y0) / d;
    stroke((ctx) => {
      ctx.moveTo(x0 + ux * 15, y0 + uy * 15);
      ctx.lineTo(x1 - ux * 15, y1 - uy * 15);
    }, tint, 1.8);
  };

  // Left pane: recurrences and a binary tree.
  write('T(n) = 2T(n/2) + n', 30, 50, 24);
  write('     = O(n log n)', 30, 86, 24, '#ffd27a');
  const tree: Array<[number, number, string]> = [[170, 160, '8'], [100, 225, '3'], [240, 225, '10'], [62, 290, '1'], [138, 290, '6'], [278, 290, '14'], [112, 350, '4'], [164, 350, '7']];
  const links = [[0, 1], [0, 2], [1, 3], [1, 4], [2, 5], [4, 6], [4, 7]];
  for (const [i, j] of links) edge(tree[i][0], tree[i][1], tree[j][0], tree[j][1]);
  tree.forEach(([x, y, label]) => node(x, y, label));
  write('1 + 2 + 4 + ... + 2^k', 30, 410, 21);
  write('  = 2^(k+1) - 1', 30, 440, 21, '#ffd27a');
  write('log2(1024) = 10', 30, 478, 19, '#9fe8ff');

  // Middle pane: the big probability formula, a truth table and a small graph.
  write('P(A|B) =', 366, 66, 26, '#ffe7a8');
  write('P(B|A) P(A)', 514, 46, 21, '#ffe7a8');
  stroke((ctx) => {
    ctx.moveTo(508, 68);
    ctx.lineTo(676, 68);
  }, '#ffe7a8', 2.6);
  write('P(B)', 562, 92, 22, '#ffe7a8');
  stroke((ctx) => {
    ctx.moveTo(360, 118);
    ctx.lineTo(670, 122);
  }, '#ffe7a8', 1.6);
  write('A B | A AND B | A XOR B', 372, 160, 17);
  stroke((ctx) => {
    ctx.moveTo(366, 174);
    ctx.lineTo(650, 174);
  });
  [['0 0', '0', '0'], ['0 1', '0', '1'], ['1 0', '0', '1'], ['1 1', '1', '0']].forEach(([ab, and, xor], row) => {
    write(`${ab} |    ${and}    |    ${xor}`, 372, 196 + row * 24, 17);
  });
  const graph: Array<[number, number]> = [[420, 340], [500, 300], [590, 330], [460, 420], [560, 420], [640, 390]];
  for (const [i, j] of [[0, 1], [1, 2], [0, 3], [1, 3], [3, 4], [2, 4], [2, 5], [4, 5]]) edge(graph[i][0], graph[i][1], graph[j][0], graph[j][1], '#9fe8ff');
  graph.forEach(([x, y], i) => node(x, y, String.fromCharCode(65 + i), '#9fe8ff'));
  write('BFS from A', 380, 474, 19, '#9fe8ff');

  // Right pane: binary, an automaton, a growth plot and a loop.
  write('01000011 01010011', 706, 44, 22, '#ffd27a');
  write('01000101 00100001', 706, 72, 22, '#ffd27a');
  const states: Array<[number, number, string]> = [[740, 150, 'q0'], [840, 150, 'q1'], [940, 150, 'q2']];
  edge(740, 150, 840, 150);
  edge(840, 150, 940, 150);
  states.forEach(([x, y, label]) => node(x, y, label));
  stroke((ctx) => ctx.arc(940, 150, 20, 0, Math.PI * 2));
  stroke((ctx) => {
    ctx.moveTo(732, 136);
    ctx.bezierCurveTo(716, 96, 764, 96, 748, 136);
  }, '#cfe9ff', 1.6);
  write('0', 740, 98, 15, '#cfe9ff', 'center');
  write('1', 790, 136, 15, '#cfe9ff', 'center');
  write('1', 890, 136, 15, '#cfe9ff', 'center');
  // Axes and two curves: n squared climbs away from n log n.
  stroke((ctx) => {
    ctx.moveTo(720, 400);
    ctx.lineTo(720, 230);
    ctx.moveTo(720, 400);
    ctx.lineTo(980, 400);
  });
  stroke((ctx) => {
    ctx.moveTo(720, 400);
    for (let i = 1; i <= 40; i += 1) {
      const t = i / 40;
      ctx.lineTo(720 + t * 250, 400 - t * t * 165);
    }
  }, '#ff9a8a');
  stroke((ctx) => {
    ctx.moveTo(720, 400);
    for (let i = 1; i <= 40; i += 1) {
      const t = i / 40;
      ctx.lineTo(720 + t * 250, 400 - t * Math.log2(1 + t * 7) * 30);
    }
  }, '#9fe8ff');
  write('n^2', 952, 240, 17, '#ff9a8a');
  write('n log n', 900, 318, 17, '#9fe8ff');
  write('while (!done) learn();', 706, 456, 20);

  // The board is cracked into three panes, and the cracks run on into them.
  const crack = (x: number, y: number, steps: number, dx: number, dy: number) => {
    for (const ctx of [a, e]) {
      ctx.save();
      ctx.strokeStyle = ctx === a ? '#050706' : '#000';
      ctx.lineWidth = ctx === a ? 3 : 5;
      ctx.beginPath();
      ctx.moveTo(x, y);
      let cx = x;
      let cy = y;
      const r = seededRandom(Math.round(x * 7 + y));
      for (let i = 0; i < steps; i += 1) {
        cx += dx + (r() - 0.5) * 30;
        cy += dy + (r() - 0.5) * 30;
        ctx.lineTo(cx, cy);
      }
      ctx.stroke();
      ctx.restore();
    }
  };
  crack(341, 0, 9, 4, 58);
  crack(683, 512, 9, -3, -58);
  crack(341, 250, 4, -40, 12);
  crack(683, 140, 3, 36, -10);
  crack(150, 512, 4, 18, -40);
  crack(900, 0, 3, -20, 34);
  return { map: texture(albedo, true), glow: texture(emissive, true) };
}

function chalkboardGeometry(): THREE.BufferGeometry {
  // A 14 x 7 m slab, its bottom 1.3 m up, in an iron frame with two bars splitting it into three panes.
  const bottom = 1.3;
  const width = 14;
  const height = 7;
  const iron = [0, 0, 0.5, BOARD_FACE_V];
  const back = [0.5, 0, 1, BOARD_FACE_V];
  const parts: THREE.BufferGeometry[] = [];
  const slab = boxGeometry(width, height, 0.4, { pz: [0, BOARD_FACE_V, 1, 1] }, back);
  slab.translate(0, bottom + height / 2, 0);
  parts.push(slab);
  const bar = (w: number, h: number, d: number, x: number, y: number, z: number) => {
    const g = boxGeometry(w, h, d, {}, iron);
    g.translate(x, y, z);
    parts.push(g);
  };
  bar(width + 0.8, 0.45, 0.62, 0, bottom + height + 0.22, 0);
  bar(width + 0.8, 0.45, 0.62, 0, bottom - 0.22, 0);
  bar(0.42, height + 0.9, 0.62, -width / 2 - 0.2, bottom + height / 2, 0);
  bar(0.42, height + 0.9, 0.62, width / 2 + 0.2, bottom + height / 2, 0);
  bar(0.26, height, 0.5, -width / 6, bottom + height / 2, 0.02);
  bar(0.26, height, 0.5, width / 6, bottom + height / 2, 0.02);
  // A chalk ledge along the bottom.
  bar(width, 0.12, 0.55, 0, bottom + 0.06, 0.4);
  const geometry = mergeBoxes(parts);
  parts.forEach((part) => part.dispose());
  return geometry;
}

/** Merges indexed boxes into one plain geometry (position, normal, uv). */
function mergeBoxes(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  for (const part of parts) {
    const flat = part.index ? part.toNonIndexed() : part;
    const p = flat.getAttribute('position');
    const n = flat.getAttribute('normal');
    const t = flat.getAttribute('uv');
    for (let i = 0; i < p.count; i += 1) {
      positions.push(p.getX(i), p.getY(i), p.getZ(i));
      normals.push(n.getX(i), n.getY(i), n.getZ(i));
      uvs.push(t.getX(i), t.getY(i));
    }
    if (flat !== part) flat.dispose();
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  return geometry;
}

const BOARD_GLOW = /* glsl */ `
  vec4 glowTex = texture2D(emissiveMap, uv);
  float breathe = 0.72 + 0.28 * sin(uTime * 0.7);
  float shimmer = 0.86 + 0.14 * sin(uTime * 2.3 + uv.x * 40.0 + uv.y * 23.0);
  // A slow wash of light passing along the board, as if someone is reading it.
  float sweep = exp(-pow((uv.x - fract(uTime * 0.045)) * 5.0, 2.0)) * 0.9;
  relicGlow = glowTex.rgb * (breathe * shimmer + sweep) * 1.35;`;

/* ---------- Drifting digits ---------- */

const MOTE_VERTEX = /* glsl */ `
  attribute vec4 aEmitter;
  attribute vec4 aSeed;
  attribute vec3 aColor;
  uniform float uTime;
  uniform float fogNear;
  uniform float fogFar;
  uniform vec2 uSnap;
  varying float vDigit;
  varying float vAlpha;
  varying vec3 vColor;
  void main() {
    float cycle = fract(uTime * (0.05 + 0.05 * aSeed.x) + aSeed.y);
    float angle = aSeed.z * 6.283 + uTime * (0.2 + 0.2 * aSeed.x);
    float radius = aEmitter.w * (0.35 + 0.65 * aSeed.w);
    vec3 world = aEmitter.xyz + vec3(cos(angle) * radius, cycle * (2.4 + aSeed.x * 2.2), sin(angle) * radius);
    world.x += sin(uTime * 0.6 + aSeed.y * 20.0) * 0.2;
    vec4 view = viewMatrix * vec4(world, 1.0);
    gl_Position = projectionMatrix * view;
    vec3 ndc = gl_Position.xyz / gl_Position.w;
    ndc.xy = floor(ndc.xy * uSnap + 0.5) / uSnap;
    gl_Position.xyz = ndc * gl_Position.w;
    gl_PointSize = clamp((0.1 + 0.06 * aSeed.x) * projectionMatrix[1][1] * uSnap.y / max(0.1, -view.z), 2.0, 12.0);
    vDigit = step(0.5, fract(sin(aSeed.y * 91.7 + floor(uTime * (0.8 + aSeed.z * 2.0))) * 43758.5));
    float fog = smoothstep(fogNear, fogFar, -view.z);
    vAlpha = smoothstep(0.0, 0.15, cycle) * (1.0 - smoothstep(0.55, 1.0, cycle)) * (1.0 - fog);
    vColor = aColor;
  }`;

const MOTE_FRAGMENT = /* glsl */ `
  uniform sampler2D tDigits;
  varying float vDigit;
  varying float vAlpha;
  varying vec3 vColor;
  void main() {
    vec4 tex = texture2D(tDigits, vec2((gl_PointCoord.x + vDigit) * 0.5, 1.0 - gl_PointCoord.y));
    float alpha = tex.a * vAlpha;
    if (alpha < 0.01) discard;
    gl_FragColor = vec4(vColor * tex.rgb * alpha * 1.4, 1.0);
  }`;

/* ---------- The field ---------- */

/** How each relic kind places its instance: an extra turn and lift on top of the map's x, z, yaw and scale. */
function placement(kind: MapRelicKind, relic: MapRelic, target: THREE.Matrix4): void {
  const position = new THREE.Vector3(relic.x, 0, relic.z);
  const rotation = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), relic.yaw);
  const scale = new THREE.Vector3().setScalar(relic.scale);
  if (kind === 'fallenMonolith') {
    // Tipped onto its side along its own right hand, half sunk, its middle on the spot, a little askew.
    const tip = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), -Math.PI / 2);
    const roll = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), 0.14);
    rotation.multiply(roll).multiply(tip);
    const right = new THREE.Vector3(Math.cos(relic.yaw), 0, -Math.sin(relic.yaw));
    position.addScaledVector(right, -2.1 * relic.scale);
    position.y = 0.55 * relic.scale;
  } else if (kind === 'runeDisc') {
    position.y = 0.05;
  } else if (kind === 'monolith' || kind === 'obelisk') {
    position.y = -0.05;
  }
  target.compose(position, rotation, scale);
}

export function createRelics(scene: THREE.Scene, relics: readonly MapRelic[]): RelicField {
  const root = new THREE.Group();
  root.name = 'relics';
  scene.add(root);
  const uTime = { value: 0 };
  const geometries: THREE.BufferGeometry[] = [];
  const materials: THREE.Material[] = [];
  const textures: THREE.Texture[] = [];
  const byKind = (kind: MapRelicKind) => relics.filter((relic) => relic.kind === kind);

  const instanced = (kind: MapRelicKind, geometry: THREE.BufferGeometry, material: THREE.Material) => {
    const list = byKind(kind);
    if (list.length === 0) return;
    const mesh = new THREE.InstancedMesh(geometry, material, list.length);
    const matrix = new THREE.Matrix4();
    list.forEach((relic, index) => {
      placement(kind, relic, matrix);
      mesh.setMatrixAt(index, matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    mesh.name = `relic_${kind}`;
    root.add(mesh);
  };
  const glowUniforms = (power: number, alive: number): GlowUniforms => ({ uTime, uPower: { value: power }, uAlive: { value: alive } });

  if (byKind('obelisk').length) {
    const art = obeliskArt();
    const geometry = obeliskGeometry();
    const material = glowMaterial('obelisk', art.map, art.glow, OBELISK_GLOW, glowUniforms(1.5, 1));
    textures.push(art.map, art.glow);
    geometries.push(geometry);
    materials.push(material);
    instanced('obelisk', geometry, material);
  }
  if (byKind('monolith').length || byKind('fallenMonolith').length) {
    const art = monolithArt();
    const geometry = monolithGeometry();
    textures.push(art.map, art.glow);
    geometries.push(geometry);
    const standing = glowMaterial('monolith', art.map, art.glow, rackGlow(), glowUniforms(1, 0.82));
    // The fallen ones are nearly dead: a few lights still blinking, the screen faint.
    const fallen = glowMaterial('monolith-fallen', art.map, art.glow, rackGlow(), glowUniforms(0.55, 0.14));
    materials.push(standing, fallen);
    instanced('monolith', geometry, standing);
    instanced('fallenMonolith', geometry, fallen);
  }
  if (byKind('runeDisc').length) {
    const art = runeDiscArt();
    const geometry = new THREE.PlaneGeometry(10, 10).rotateX(-Math.PI / 2);
    const material = runeDiscMaterial(art, uTime);
    textures.push(art);
    geometries.push(geometry);
    materials.push(material);
    instanced('runeDisc', geometry, material);
  }
  if (byKind('chalkboard').length) {
    const art = chalkboardArt();
    const geometry = chalkboardGeometry();
    const material = glowMaterial('chalkboard', art.map, art.glow, BOARD_GLOW, glowUniforms(1, 1));
    textures.push(art.map, art.glow);
    geometries.push(geometry);
    materials.push(material);
    instanced('chalkboard', geometry, material);
  }

  // Digits drifting up from every relic: amber off obelisks, cyan off racks and discs, chalk white off the board.
  const emitters: number[] = [];
  const seeds: number[] = [];
  const colors: number[] = [];
  const random = seededRandom(505);
  const AMBER = [1, 0.66, 0.24];
  const CYAN = [0.35, 0.95, 1];
  const CHALK = [0.85, 0.93, 1];
  for (const relic of relics) {
    const s = relic.scale;
    const spec: Record<MapRelicKind, [number, number, number, number[]]> = {
      obelisk: [6, 1.2 * s, 1.1 * s, AMBER],
      monolith: [3, 2.4 * s, 0.9 * s, CYAN],
      fallenMonolith: [1, 0.8 * s, 1.2 * s, CYAN],
      runeDisc: [10, 0.1, 4.2 * s, CYAN],
      chalkboard: [22, 2 * s, 6.5 * s, CHALK],
    };
    const [count, height, spread, color] = spec[relic.kind];
    for (let i = 0; i < count; i += 1) {
      const front = relic.kind === 'chalkboard' ? 0.6 : 0;
      const along = relic.kind === 'chalkboard' ? (random() - 0.5) * 12 * s : 0;
      emitters.push(
        relic.x + Math.sin(relic.yaw) * front + Math.cos(relic.yaw) * along,
        height + random() * (relic.kind === 'chalkboard' ? 5 : 1),
        relic.z + Math.cos(relic.yaw) * front - Math.sin(relic.yaw) * along,
        relic.kind === 'chalkboard' ? 0.6 : spread,
      );
      seeds.push(random(), random(), random(), random());
      const warm = relic.kind === 'runeDisc' && random() < 0.4;
      colors.push(...(warm ? AMBER : color));
    }
  }
  let digits: THREE.Texture | null = null;
  if (emitters.length) {
    digits = new THREE.TextureLoader().load('/fx/binary.png');
    digits.minFilter = THREE.NearestFilter;
    digits.magFilter = THREE.NearestFilter;
    digits.generateMipmaps = false;
    textures.push(digits);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(emitters.length / 4 * 3), 3));
    geometry.setAttribute('aEmitter', new THREE.Float32BufferAttribute(emitters, 4));
    geometry.setAttribute('aSeed', new THREE.Float32BufferAttribute(seeds, 4));
    geometry.setAttribute('aColor', new THREE.Float32BufferAttribute(colors, 3));
    const material = new THREE.ShaderMaterial({
      vertexShader: MOTE_VERTEX,
      fragmentShader: MOTE_FRAGMENT,
      uniforms: { ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog), uTime, uSnap: snapUniform, tDigits: { value: digits } },
      fog: true,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      toneMapped: false,
    });
    const points = new THREE.Points(geometry, material);
    points.frustumCulled = false;
    points.renderOrder = 12;
    points.name = 'relic_digits';
    geometries.push(geometry);
    materials.push(material);
    root.add(points);
  }

  return {
    update(seconds: number) {
      // Wrapped well before float precision in the shaders suffers.
      uTime.value = (uTime.value + Math.min(seconds, 0.25)) % 3600;
    },
    dispose() {
      scene.remove(root);
      geometries.forEach((geometry) => geometry.dispose());
      materials.forEach((material) => material.dispose());
      textures.forEach((item) => item.dispose());
    },
  };
}
