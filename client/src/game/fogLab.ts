import * as THREE from 'three';
import { FOG_REACH_SECONDS, FOG_WALK_SECONDS, FOG_WALK_SPEED, fogWalkStart, type GateSpot } from '../../../shared/arena';
import { FOG_GATE } from '../../../shared/layout';
import { sound, type GameSfxName, type LoopHandle } from '../sound';
import { FogGateView, fogPrompt } from './fogGate';
import { PsxRenderer, applyVertexSnap } from './psxRenderer';

/*
 * Development page for the fog gate and the demo's new sounds, at /fog-lab.html on the Vite dev server.
 * The gate stands where it does in the game, between two stand-in posts in a stand-in wall, with the game's
 * PS1 pipeline and fog. Add ?manual to drive time from a script through window.foglab.step.
 */

const canvas = document.getElementById('view') as HTMLCanvasElement;
const psx = new PsxRenderer(canvas);
psx.setSize(window.innerWidth, window.innerHeight);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x07070a);
scene.fog = new THREE.Fog(0x000000, 18, 150);
scene.add(new THREE.HemisphereLight(0x8a90a8, 0x1a140e, 1.1));
const moon = new THREE.DirectionalLight(0xb8c4ff, 0.9);
moon.position.set(-20, 30, 10);
scene.add(moon);

const stone = (color: number) => {
  const material = new THREE.MeshLambertMaterial({ color });
  applyVertexSnap(material);
  return material;
};
const ground = new THREE.Mesh(new THREE.PlaneGeometry(120, 120, 30, 30), stone(0x3a3630));
ground.rotation.x = -Math.PI / 2;
ground.position.set(FOG_GATE.x, 0, FOG_GATE.z);
scene.add(ground);

// Stand-in posts (|across| 3.4 to 4.6), wall and arch, like the world's gate.
const wallMaterial = stone(0x55504a);
const addBox = (w: number, h: number, d: number, x: number, y: number, z: number) => {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), wallMaterial);
  mesh.position.set(FOG_GATE.x + x, y, FOG_GATE.z + z);
  scene.add(mesh);
};
addBox(1.2, 8.5, 1.6, -4.0, 4.25, 0);
addBox(1.2, 8.5, 1.6, 4.0, 4.25, 0);
addBox(9.2, 1.4, 1.6, 0, 8.2, 0);
addBox(14, 6, 1.2, -11.6, 3, 0);
addBox(14, 6, 1.2, 11.6, 3, 0);
// Braziers' glow, so the gold has something warm beside it.
for (const side of [-1, 1]) {
  const fire = new THREE.Mesh(new THREE.SphereGeometry(0.35, 8, 6), new THREE.MeshBasicMaterial({ color: 0xff8a2a }));
  fire.position.set(FOG_GATE.x + side * 7, 1.4, FOG_GATE.z + 6);
  scene.add(fire);
}

const camera = new THREE.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.1, 400);
const gate = new FogGateView(scene, camera);
gate.setUp(true, false);

// A stand-in walker: a capsule the height of a player.
const walkerMaterial = stone(0x8a7a66);
const makeWalker = () => {
  const mesh = new THREE.Mesh(new THREE.CapsuleGeometry(0.4, 1.0, 4, 8), walkerMaterial);
  mesh.visible = false;
  scene.add(mesh);
  return mesh;
};
const myBody = makeWalker();
const otherBody = makeWalker();

interface Walk {
  id: number;
  body: THREE.Mesh;
  time: number;
  start: GateSpot;
  x: number;
  z: number;
}
const walks: Walk[] = [];

function startWalk(id: number, body: THREE.Mesh, fromAcross: number): void {
  if (walks.some((walk) => walk.id === id)) return;
  const start = fogWalkStart(FOG_GATE.x + FOG_GATE.nz * fromAcross, FOG_GATE.z - FOG_GATE.nx * fromAcross + FOG_GATE.nz * 2.5, { x: 0, z: 0, yaw: 0 });
  walks.push({ id, body, time: FOG_WALK_SECONDS, start, x: start.x, z: start.z });
  if (id === 1) followAt.set(start.x + FOG_GATE.nx * 4.5, 2.4, start.z + FOG_GATE.nz * 4.5);
  body.visible = true;
  gate.enter(start.x, start.z, id === 1);
}

/** The same motion as stepPlayer's fog walk: still for the reach, then straight in along -n. */
function advanceWalk(walk: Walk, dt: number): void {
  const before = walk.time;
  walk.time = Math.max(0, walk.time - dt);
  const walked = Math.max(0, FOG_WALK_SECONDS - FOG_REACH_SECONDS - walk.time) - Math.max(0, FOG_WALK_SECONDS - FOG_REACH_SECONDS - before);
  walk.x -= FOG_GATE.nx * FOG_WALK_SPEED * walked;
  walk.z -= FOG_GATE.nz * FOG_WALK_SPEED * walked;
  walk.body.position.set(walk.x, 0.9, walk.z);
}

type ViewName = 'outside' | 'inside' | 'side' | 'far' | 'follow';
let view: ViewName = 'outside';
const VIEWS: Record<Exclude<ViewName, 'follow'>, { from: [number, number, number]; to: [number, number, number] }> = {
  outside: { from: [2.5, 2.6, 10], to: [0, 3.2, 0] },
  inside: { from: [-2.5, 2.6, -10], to: [0, 3.2, 0] },
  side: { from: [9, 3.2, 5], to: [0, 3, 0] },
  far: { from: [0, 4, 45], to: [0, 3, 0] },
};
const followAt = new THREE.Vector3();
const followGoal = new THREE.Vector3();
/** Where your last walk ended, so the follow camera stays with you inside. */
const lastMine: { x: number; z: number; used: boolean } = { x: FOG_GATE.x, z: FOG_GATE.z + FOG_GATE.nz * 4, used: false };

function placeCamera(dt: number): void {
  const mine = walks.find((walk) => walk.id === 1);
  if (mine) {
    lastMine.x = mine.x;
    lastMine.z = mine.z;
    lastMine.used = true;
  }
  if (view === 'follow' || mine || lastMine.used) {
    // Behind the walker, a following camera that lags a little, as in the game.
    const x = lastMine.x + FOG_GATE.nx * 4.5;
    const z = lastMine.z + FOG_GATE.nz * 4.5;
    followAt.lerp(followGoal.set(x, 2.4, z), Math.min(1, dt * 5));
    camera.position.copy(followAt);
    camera.lookAt(followAt.x - FOG_GATE.nx * 6, 1.6, followAt.z - FOG_GATE.nz * 6);
    return;
  }
  const { from, to } = VIEWS[view];
  camera.position.set(FOG_GATE.x + from[0], from[1], FOG_GATE.z + from[2]);
  followAt.copy(camera.position);
  camera.lookAt(FOG_GATE.x + to[0], to[1], FOG_GATE.z + to[2]);
}

const promptLine = document.getElementById('prompt')!;

function step(seconds: number): void {
  const dt = Math.min(0.1, Math.max(0, seconds));
  let myFogTime = 0;
  for (let i = walks.length - 1; i >= 0; i -= 1) {
    const walk = walks[i];
    advanceWalk(walk, dt);
    if (walk.id === 1) myFogTime = walk.time;
    if (walk.time > 0) gate.walkerAt(walk.id, walk.x, walk.z, walk.time);
    else {
      walks.splice(i, 1);
      window.setTimeout(() => { walk.body.visible = false; }, 1500);
    }
  }
  placeCamera(dt);
  sound.setListener(camera.position.x, camera.position.z, Math.atan2(-(FOG_GATE.x - camera.position.x), -(FOG_GATE.z - camera.position.z)) + Math.PI);
  gate.update(dt, camera.position.x, camera.position.z, myFogTime);
  // A player standing 2 m in front of the mist, with the mist up (ARENA_FOG).
  const prompt = fogPrompt(FOG_GATE.x + FOG_GATE.nx * 2, FOG_GATE.z + FOG_GATE.nz * 2, 1, myFogTime);
  promptLine.textContent = prompt ? `Press E ${prompt}` : '';
  psx.render(scene, camera, dt);
}

const NEW_SOUNDS: GameSfxName[] = [
  'fog-enter', 'fog-seal', 'fog-clear', 'boss-name-reveal', 'boss-gravity-charge', 'boss-gravity-burst', 'boss-rain-cast',
  'boss-glyph-impact', 'boss-dive-launch', 'boss-dive-fall', 'boss-dive-impact', 'boss-fork-launch', 'boss-fork-split',
  'boss-phase-shift', 'boss-respawn',
];
const loops: Partial<Record<'fog-hum' | 'boss-gravity-pull', LoopHandle>> = {};

const ACTIONS: Record<string, () => void> = {
  'sound on': () => {
    sound.enableForGame();
    sound.preloadGroup('boss');
  },
  up: () => gate.setUp(true, true),
  down: () => gate.setUp(false, true),
  'snap up': () => gate.setUp(true, false),
  'snap down': () => gate.setUp(false, false),
  enter: () => gate.enter(FOG_GATE.x + (Math.random() * 4 - 2), FOG_GATE.z + 1.7, false),
  seal: () => gate.seal(),
  'my walk': () => startWalk(1, myBody, Math.random() * 2 - 1),
  'their walk': () => startWalk(2, otherBody, Math.random() * 4 - 2),
  outside: () => { view = 'outside'; lastMine.used = false; },
  inside: () => { view = 'inside'; lastMine.used = false; },
  side: () => { view = 'side'; lastMine.used = false; },
  far: () => { view = 'far'; lastMine.used = false; },
  // The helpers as GameClient calls them, from the gate.
  'tell gravity': () => sound.bossTell('gravityWell', { x: 0, z: -110 }),
  'hit gravity': () => sound.bossHitFor('gravityWell', { x: 0, z: -110 }),
  'pulse gravity': () => sound.bossPulse('gravityWell', { x: 0, z: -110 }, 7),
  'fizzle gravity': () => sound.bossPulse('gravityWell', { x: 0, z: -110 }, 0),
  'glyph burst': () => {
    for (let i = 0; i < 12; i += 1) window.setTimeout(() => sound.glyphImpact({ x: Math.random() * 10 - 5, z: -100 }), i * 40);
  },
  'dive (tell)': () => {
    sound.bossTell('meteorDive', { x: 0, z: -110 });
    sound.bossDive({ x: 0, z: -110 }, 3, 0.8);
    window.setTimeout(() => sound.bossHitFor('meteorDive', { x: 0, z: -106 }), 3000);
  },
  'ascend (tell+hit)': () => {
    sound.bossTell('ascend', { x: 0, z: -110 });
    window.setTimeout(() => sound.bossHitFor('ascend', { x: 0, z: -110 }), 2200);
  },
  'roar open': () => sound.bossRoarOpen({ x: 0, z: -110 }),
};
for (const name of NEW_SOUNDS) ACTIONS[`play ${name}`] = () => sound.playGame(name, {});
for (const name of ['fog-hum', 'boss-gravity-pull'] as const) {
  ACTIONS[`loop ${name}`] = () => {
    const running = loops[name];
    if (running) {
      running.stop(0.5);
      delete loops[name];
    } else {
      loops[name] = sound.startLoop(name, {});
    }
  };
}

declare global {
  interface Window {
    foglab: unknown;
  }
}
window.foglab = {
  gate,
  sound,
  step,
  act: (name: string) => ACTIONS[name]?.(),
  view: (name: ViewName) => { view = name; },
  grab: () => canvas.toDataURL('image/png'),
};

const bar = document.getElementById('bar')!;
for (const name of Object.keys(ACTIONS)) {
  const button = document.createElement('button');
  button.textContent = name;
  button.addEventListener('click', () => ACTIONS[name]());
  bar.append(button);
}
window.addEventListener('resize', () => {
  psx.setSize(window.innerWidth, window.innerHeight);
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
});

// ?view=inside&acts=my%20walk,seal&warm=1.2 sets up a shot for the screenshot scripts: warm runs that many seconds first.
const params = new URLSearchParams(location.search);
const startView = params.get('view');
if (startView && (startView in VIEWS || startView === 'follow')) view = startView as ViewName;
for (const act of (params.get('acts') ?? '').split(',')) if (act) ACTIONS[act]?.();
const warm = Number(params.get('warm') ?? 0);
for (let t = 0; t < warm; t += 1 / 30) step(1 / 30);

if (!params.has('manual')) {
  let last = performance.now();
  const frame = (now: number) => {
    requestAnimationFrame(frame);
    const seconds = Math.min(0.1, (now - last) / 1000);
    last = now;
    step(seconds);
  };
  requestAnimationFrame(frame);
}
