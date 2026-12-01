import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { replayFrameIndex, type BossReplay } from '../../../shared/replay';
import { applySnapshot } from '../../../shared/protocol';
import { animationFor, createState, deriveStats, jumpHeight } from '../../../shared/sim';
import { BOSS_MOVES, bossMoveName } from '../../../shared/boss';
import { createCharacter, type CharacterModel } from './characters';
import { createWorld } from './world';

const angle = (a: number, b: number, t: number) => a + Math.atan2(Math.sin(b - a), Math.cos(b - a)) * t;

/** No GameConnection: this scene can only read saved state. All effects use the playback clock. */
export class ReplayScene {
  private renderer = new THREE.WebGLRenderer({ antialias: true });
  private world = createWorld({ fixedPhase: 0.35 });
  private camera = new THREE.PerspectiveCamera(55, 1, 0.1, 1000);
  private controls: OrbitControls;
  private models = new Map<number, CharacterModel>();
  private boss: THREE.Group | null = null;
  private mixer: THREE.AnimationMixer | null = null;
  private clips: THREE.AnimationClip[] = [];
  private effects = new THREE.Group();
  private disposed = false;
  private resize: ResizeObserver;
  private lastMs = -1;
  private lastAttacks = new Map<number, number>();
  private labels: THREE.Sprite[] = [];
  private ringGeometry = new THREE.RingGeometry(0.88, 1, 48);
  private sphereGeometry = new THREE.SphereGeometry(1, 12, 8);
  private warningMaterial = new THREE.MeshBasicMaterial({ color: 0xff8c36, transparent: true, opacity: 0.65, side: THREE.DoubleSide });
  private projectileMaterial = new THREE.MeshBasicMaterial({ color: 0xffd170 });

  constructor(host: HTMLElement, private replay: BossReplay) {
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    host.append(this.renderer.domElement);
    const { x, z } = replay.arena;
    this.camera.position.set(x + 32, 28, z + 36);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(x, 2, z);
    this.controls.minDistance = 8;
    this.controls.maxDistance = 100;
    this.controls.maxPolarAngle = Math.PI * 0.48;
    this.world.scene.add(this.effects);
    this.resize = new ResizeObserver(() => {
      const width = Math.max(1, host.clientWidth), height = Math.max(1, host.clientHeight);
      this.renderer.setSize(width, height);
      this.camera.aspect = width / height;
      this.camera.updateProjectionMatrix();
    });
    this.resize.observe(host);
  }

  async load(): Promise<void> {
    await Promise.all([
      this.world.ready,
      ...this.replay.participants.map(async (p) => {
        const model = await createCharacter(p.classId, p.appearance, p.stats);
        if (this.disposed) { model.dispose(); return; }
        this.models.set(p.id, model);
        this.world.scene.add(model.root);
        const canvas = document.createElement('canvas');
        canvas.width = 512; canvas.height = 64;
        const ctx = canvas.getContext('2d')!;
        ctx.fillStyle = 'rgba(0,0,0,0.75)'; ctx.fillRect(0, 0, 512, 64);
        ctx.fillStyle = '#fff3cc'; ctx.font = '30px sans-serif'; ctx.textAlign = 'center';
        ctx.fillText(p.username, 256, 43);
        const label = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(canvas), depthTest: false }));
        label.position.y = 2.6; label.scale.set(5, 0.625, 1);
        model.root.add(label); this.labels.push(label);
      }),
      new GLTFLoader().loadAsync('/models/animals/bull.glb').then((gltf) => {
        if (this.disposed) { this.disposeObject(gltf.scene); return; }
        this.boss = gltf.scene;
        this.boss.scale.setScalar(0.331 * 4);
        this.world.scene.add(this.boss);
        this.mixer = new THREE.AnimationMixer(this.boss);
        this.clips = gltf.animations;
      }),
    ]);
  }

  draw(ms: number): void {
    if (this.disposed || !this.replay.frames.length) return;
    const frames = this.replay.frames;
    const index = replayFrameIndex(frames, ms);
    const a = frames[index], b = frames[Math.min(index + 1, frames.length - 1)];
    const t = b.ms > a.ms ? Math.min(1, (ms - a.ms) / (b.ms - a.ms)) : 0;
    const dt = Math.max(0, Math.min(0.1, (ms - this.lastMs) / 1000));
    const seek = this.lastMs < 0 || ms < this.lastMs || ms - this.lastMs > 250;
    for (const [id, model] of this.models) {
      const p = a.players.find((entry) => entry[0] === id);
      model.root.visible = !!p;
      if (!p) continue;
      const q = b.players.find((entry) => entry[0] === id) ?? p;
      const blend = Math.hypot(q[1] - p[1], q[2] - p[2]) < 8 ? t : 0;
      const info = this.replay.participants.find((p) => p.id === id)!;
      const state = createState(p[1], p[2], deriveStats(info.stats));
      applySnapshot(p, state);
      model.root.position.set(THREE.MathUtils.lerp(p[1], q[1], blend), jumpHeight(state.jumpTime), THREE.MathUtils.lerp(p[2], q[2], blend));
      model.root.rotation.y = angle(p[3], q[3], t);
      const anim = animationFor(state);
      if (seek) { model.cancelCritical(); model.play('idle', true); }
      if (anim === 'critical') {
        if (model.criticalPhase() < 0 || seek) {
          model.playCritical();
          model.update(Math.max(0, 2.8 - state.criticalTime));
        } else model.update(dt);
      } else {
        model.cancelCritical();
        model.play(anim, seek || (anim === 'attack' && this.lastAttacks.get(id) !== p[8]));
        model.update(seek && anim === 'attack' ? Math.max(0, model.attackSeconds - p[7]) : dt);
      }
      this.lastAttacks.set(id, p[8]);
    }
    if (this.boss && this.mixer) {
      this.boss.position.set(THREE.MathUtils.lerp(a.boss[2], b.boss[2], t), 0, THREE.MathUtils.lerp(a.boss[3], b.boss[3], t));
      this.boss.rotation.y = angle(a.boss[4], b.boss[4], t);
      const names = ['Idle', 'Walk', 'Run', 'Attack_Headbutt', 'Attack_Headbutt', 'Idle', 'Hit', 'Death'];
      const desired = names[a.boss[5]] ?? 'Idle';
      const clip = this.clips.find((c) => c.name === desired) ?? this.clips.find((c) => c.name.startsWith(desired)) ?? this.clips[0];
      if (clip) {
        this.mixer.stopAllAction();
        const action = this.mixer.clipAction(clip);
        action.play();
        action.time = desired === 'Death' ? Math.min(clip.duration - 0.001, Math.max(0, (ms - a.ms) / 1000)) : (ms / 1000 * 0.7) % clip.duration;
        this.mixer.update(0);
      }
    }
    this.drawEffects(ms);
    this.world.update(this.replay.arena.x, this.replay.arena.z);
    this.controls.update();
    this.renderer.render(this.world.scene, this.camera);
    this.lastMs = ms;
  }

  private drawEffects(ms: number): void {
    this.effects.clear();
    // Derive effects from time, so backward seeking cannot leave old projectiles on screen.
    const recent = this.replay.events.filter((e) => e.ms <= ms && e.ms >= ms - 12000);
    for (const item of recent) {
      const e = item.event, age = (ms - item.ms) / 1000;
      if (e.k === 'bossTell' && age < e.t) {
        const move = bossMoveName(e.m);
        const radius = move === 'leap' ? BOSS_MOVES.leap.landingRadius : 6;
        const ring = new THREE.Mesh(this.ringGeometry, this.warningMaterial);
        ring.rotation.x = -Math.PI / 2;
        ring.position.set(move === 'leap' ? e.tx : e.x, 0.12, move === 'leap' ? e.tz : e.z);
        ring.scale.setScalar(radius);
        this.effects.add(ring);
      }
      if (e.k === 'bossShot' || e.k === 'shot') {
        const endKind = e.k === 'bossShot' ? 'bossShotEnd' : 'shotEnd';
        if (age * e.speed > e.range || recent.some((r) => r.ms >= item.ms && r.event.k === endKind && 'id' in r.event && r.event.id === e.id)) continue;
        const shot = new THREE.Mesh(this.sphereGeometry, this.projectileMaterial);
        shot.scale.setScalar(e.k === 'bossShot' ? e.r : 0.2);
        shot.position.set(e.x + Math.sin(e.yaw) * age * e.speed, 1.3, e.z + Math.cos(e.yaw) * age * e.speed);
        this.effects.add(shot);
      }
    }
  }

  private disposeObject(root: THREE.Object3D): void {
    root.traverse((o) => {
      if (o instanceof THREE.Mesh) {
        o.geometry.dispose();
        for (const material of Array.isArray(o.material) ? o.material : [o.material]) {
          const map = (material as THREE.MeshStandardMaterial).map;
          map?.dispose(); material.dispose();
        }
      }
    });
  }

  dispose(): void {
    this.disposed = true;
    this.resize.disconnect();
    this.controls.dispose();
    for (const model of this.models.values()) model.dispose();
    for (const label of this.labels) { label.material.map?.dispose(); label.material.dispose(); }
    if (this.boss) this.disposeObject(this.boss);
    this.world.dispose();
    this.ringGeometry.dispose(); this.sphereGeometry.dispose();
    this.warningMaterial.dispose(); this.projectileMaterial.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}
