import * as THREE from 'three';
import { BOSS_MOVES, BOSS_MOVE_NAMES, type BossMoveName } from '../../../shared/boss';
import { CREATURES, CreatureState } from '../../../shared/creatures';
import type { CreatureSnapshot } from '../../../shared/protocol';
import { CreatureField } from './creatures';
import { GameFx } from './fx/effects';
import { PsxRenderer, applyVertexSnap } from './psxRenderer';

/*
 * Development page for Hartlof The Bull, at /hartloff-lab.html on the Vite dev server: the boss on bare ground, drawn by
 * the game's own CreatureField and PS1 pipeline, with a button for every move. The buttons send the same calls the
 * game makes from server events (bossTell, bossHit, bossAim, bossPulse, bossRoar, bossSpawn, setBossPhase), with the
 * server's timings from shared/boss.ts. Drag to orbit, wheel to zoom. window.hlab drives it from scripts.
 */

const canvas = document.getElementById('view') as HTMLCanvasElement;
const plates = document.getElementById('plates') as HTMLElement;
const info = document.getElementById('info') as HTMLElement;
const psx = new PsxRenderer(canvas);
psx.setSize(window.innerWidth, window.innerHeight);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0b0a10);
scene.fog = new THREE.Fog(0x0b0a10, 30, 110);
scene.add(new THREE.HemisphereLight(0xb8b0c8, 0x231d18, 1.3));
const sun = new THREE.DirectionalLight(0xffe0b0, 1.1);
sun.position.set(-6, 10, 8);
scene.add(sun);

const groundTexture = new THREE.TextureLoader().load('/textures/ground-dirt.png');
groundTexture.wrapS = groundTexture.wrapT = THREE.RepeatWrapping;
groundTexture.repeat.set(30, 30);
groundTexture.colorSpace = THREE.SRGBColorSpace;
groundTexture.magFilter = THREE.NearestFilter;
const groundMaterial = new THREE.MeshLambertMaterial({ map: groundTexture, color: 0x9a9088 });
applyVertexSnap(groundMaterial);
const ground = new THREE.Mesh(new THREE.PlaneGeometry(160, 160, 40, 40), groundMaterial);
ground.rotation.x = -Math.PI / 2;
scene.add(ground);
// A 1.8 m post beside it, for scale.
const person = new THREE.Mesh(new THREE.BoxGeometry(0.5, 1.8, 0.3), new THREE.MeshLambertMaterial({ color: 0x6a6a7a }));
person.position.set(7, 0.9, 6);
scene.add(person);

const camera = new THREE.PerspectiveCamera(55, window.innerWidth / window.innerHeight, 0.1, 500);
const fx = new GameFx(scene, camera);
const creatures = new CreatureField(scene, fx, camera, canvas, plates);

const KIND = CREATURES.findIndex((kind) => kind.id === 'bull_boss');
const ID = 9001;
const boss = { x: 0, z: 0, yaw: 0, state: CreatureState.Idle as number, health: 100 };
let snapshotWait = 0;
let lastSnapshot = 0;

function snapshot(): void {
  const list: CreatureSnapshot[] = [[ID, KIND, boss.x, boss.z, boss.yaw, boss.state, boss.health]];
  creatures.applySnapshot(list);
}

/** The point a move aims at: 14 m in front of it. */
const target = { x: 0, z: 14 };
/** Events on the lab's own clock, so a slowed or frozen lab still lands every hit on time. */
let clock = 0;
const timers: { at: number; run: () => void }[] = [];
function later(seconds: number, run: () => void): void {
  timers.push({ at: clock + seconds, run });
}
function clearTimers(): void {
  timers.length = 0;
}
function runTimers(): void {
  for (let i = 0; i < timers.length; ) {
    if (timers[i].at <= clock) {
      const [timer] = timers.splice(i, 1);
      timer.run();
    } else {
      i += 1;
    }
  }
}

function play(name: BossMoveName): void {
  clearTimers();
  const id = BOSS_MOVE_NAMES.indexOf(name);
  const move = BOSS_MOVES[name];
  const windup = move.windupSeconds;
  let tx = target.x;
  let tz = target.z;
  if (name === 'leap') {
    tx = boss.x + Math.sin(boss.yaw) * 12;
    tz = boss.z + Math.cos(boss.yaw) * 12;
  }
  creatures.bossTell(ID, id, boss.x, boss.z, boss.yaw, tx, tz, windup);
  if (name === 'ascend') {
    // The awakening, as the server runs it: the gather, the launch ('bossLaunch') to the target, the crash there.
    const { gatherSeconds, impactRadius, outerRadius } = BOSS_MOVES.ascend;
    fx.boss.tell(ID, name, boss.x, boss.z, boss.yaw, boss.x, boss.z, windup);
    later(gatherSeconds, () => {
      const fromX = boss.x;
      const fromZ = boss.z;
      boss.x = tx;
      boss.z = tz;
      creatures.bossLaunch(ID, fromX, fromZ, tx, tz, windup - gatherSeconds);
      fx.boss.launch(ID, fromX, fromZ, tx, tz, windup - gatherSeconds, impactRadius, outerRadius);
    });
    later(windup, () => {
      creatures.bossHit(ID, id, boss.x, boss.z, boss.yaw);
      fx.boss.hit(ID, name, boss.x, boss.z, boss.yaw, creatures.bossSize(ID));
      setPhase(2);
    });
    return;
  }
  if (name === 'meteorDive') {
    // The landing point follows a target walking in a circle until it locks, as the server's bossAim does.
    const { crouchSeconds, lockSeconds } = BOSS_MOVES.meteorDive;
    let aimX = tx;
    let aimZ = tz;
    for (let t = crouchSeconds; t <= windup - lockSeconds + 1e-6; t += 0.25) {
      later(t, () => {
        const a = t * 0.9;
        aimX = 12 * Math.sin(a);
        aimZ = 12 * Math.cos(a);
        boss.x = aimX;
        boss.z = aimZ;
        creatures.bossAim(ID, aimX, aimZ);
      });
    }
    later(windup, () => creatures.bossHit(ID, id, boss.x, boss.z, boss.yaw));
    return;
  }
  later(windup, () => {
    if (name === 'leap') {
      boss.x = tx;
      boss.z = tz;
    }
    creatures.bossHit(ID, id, name === 'leap' ? tx : boss.x, name === 'leap' ? tz : boss.z, boss.yaw);
  });
  if (name === 'gravityWell') later(windup + BOSS_MOVES.gravityWell.pullSeconds, () => creatures.bossPulse(ID, id));
}

let phase = 1;
function setPhase(next: number): void {
  phase = next;
  phaseButton.textContent = `phase ${phase}`;
  phaseButton.classList.toggle('on', phase === 2);
}

const bar = document.getElementById('bar') as HTMLElement;
function button(label: string, run: () => void): HTMLButtonElement {
  const element = document.createElement('button');
  element.textContent = label;
  element.addEventListener('click', run);
  bar.append(element);
  return element;
}
for (const name of BOSS_MOVE_NAMES) button(name, () => play(name));
const phaseButton = button('phase 1', () => setPhase(phase === 2 ? 1 : 2));
button('roar', () => creatures.bossRoar(ID));
button('spawn', () => creatures.bossSpawn(ID, boss.x, boss.z));
button('break', () => creatures.bossBreak(ID));
button('rise', () => creatures.bossRise(ID));
button('walk', () => { boss.state = boss.state === CreatureState.Walk ? CreatureState.Idle : CreatureState.Walk; });
button('kill', () => {
  boss.state = CreatureState.Dead;
  boss.health = 0;
  creatures.onHit(ID, 100, boss.yaw, true, true);
});
button('revive', () => {
  boss.state = CreatureState.Idle;
  boss.health = 100;
  boss.x = 0;
  boss.z = 0;
});
button('home', () => { boss.x = 0; boss.z = 0; });
button('fight reset', () => {
  clearTimers();
  fx.boss.reset(ID);
  setPhase(1);
});

/* Orbit camera. */
const orbit = { yaw: 0.7, pitch: 0.28, distance: 26, x: 0, y: 4, z: 0, follow: true };
let dragging = false;
let lastX = 0;
let lastY = 0;
canvas.addEventListener('pointerdown', (event) => { dragging = true; lastX = event.clientX; lastY = event.clientY; });
window.addEventListener('pointerup', () => { dragging = false; });
window.addEventListener('pointermove', (event) => {
  if (!dragging) return;
  orbit.yaw -= (event.clientX - lastX) * 0.006;
  orbit.pitch = Math.max(-0.1, Math.min(1.4, orbit.pitch + (event.clientY - lastY) * 0.005));
  lastX = event.clientX;
  lastY = event.clientY;
});
canvas.addEventListener('wheel', (event) => { orbit.distance = Math.max(6, Math.min(120, orbit.distance * (event.deltaY > 0 ? 1.1 : 0.9))); });
window.addEventListener('resize', () => {
  psx.setSize(window.innerWidth, window.innerHeight);
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
});

const feet = { x: 0, y: 0, z: 0 };
let last = performance.now();
let speed = 1;
let frozen = false;
function frame(): void {
  const now = performance.now();
  const seconds = Math.min(0.1, (now - last) / 1000) * speed;
  last = now;
  if (!frozen) tick(seconds);
  requestAnimationFrame(frame);
}

function tick(seconds: number): void {
  clock += seconds;
  runTimers();
  // 15 a second like the server, and always first after a pause, so a frozen lab never times the boss out.
  snapshotWait -= seconds;
  if (snapshotWait <= 0 || performance.now() - lastSnapshot > 200) {
    snapshotWait = 1 / 15;
    lastSnapshot = performance.now();
    snapshot();
  }
  creatures.setBossPhase(ID, phase);
  fx.boss.setPhase(ID, phase);
  creatures.update(seconds, seconds, seconds);
  fx.update(seconds);
  if (orbit.follow && creatures.copyFeet(ID, feet) && !creatures.isBossAirborne(ID)) {
    orbit.x += (feet.x - orbit.x) * Math.min(1, seconds * 3);
    orbit.z += (feet.z - orbit.z) * Math.min(1, seconds * 3);
  }
  camera.position.set(
    orbit.x + Math.sin(orbit.yaw) * Math.cos(orbit.pitch) * orbit.distance,
    orbit.y + Math.sin(orbit.pitch) * orbit.distance,
    orbit.z + Math.cos(orbit.yaw) * Math.cos(orbit.pitch) * orbit.distance,
  );
  camera.lookAt(orbit.x, orbit.y, orbit.z);
  psx.render(scene, camera, seconds);
  const calls = psx.renderer.info.render.calls;
  info.textContent = `airborne ${creatures.isBossAirborne(ID)}  locks ${creatures.livingTargets().length}  phase ${phase}  draw calls ${calls}  programs ${psx.renderer.info.programs?.length ?? 0}`;
}
requestAnimationFrame(frame);

declare global {
  interface Window {
    hlab: unknown;
  }
}

window.hlab = {
  play,
  setPhase,
  roar: () => creatures.bossRoar(ID),
  spawn: () => creatures.bossSpawn(ID, boss.x, boss.z),
  breakStance: () => creatures.bossBreak(ID),
  rise: () => creatures.bossRise(ID),
  view: (yaw: number, pitch: number, distance: number, y = 4) => Object.assign(orbit, { yaw, pitch, distance, y }),
  speed: (value: number) => { speed = value; },
  /** Stops the clock; advance() then moves it by hand, a frame at a time, for screenshots. */
  freeze: (value = true) => { frozen = value; },
  advance: (seconds: number, frameSeconds = 1 / 30) => {
    for (let t = 0; t < seconds - 1e-6; t += frameSeconds) tick(Math.min(frameSeconds, seconds - t));
  },
  creatures,
  boss,
  orbit,
  calls: () => psx.renderer.info.render.calls,
};
