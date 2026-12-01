import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CLASSES, DEFAULT_APPEARANCE } from '../../shared/classes.js';
import { packSnapshot, type PlayerInfo } from '../../shared/protocol.js';
import { createState, deriveStats } from '../../shared/sim.js';
import { replayFrameIndex, type BossReplay } from '../../shared/replay.js';
import { ReplayRecorder, type EncounterSample } from '../src/app/replayRecorder.js';

const player: PlayerInfo = { id: 1, username: 'ReplayTester', avatarUrl: null,
  classId: CLASSES[0].id, appearance: { ...DEFAULT_APPEARANCE }, level: 1, stats: { ...CLASSES[0].baseStats } };
function sample(tick: number, overrides: Partial<EncounterSample> = {}): EncounterSample {
  return { tick, alive: true, engaged: true, participants: [player], events: [],
    frame: { players: [packSnapshot(1, createState(0, 0, deriveStats(player.stats)))], boss: [1, 5, 0, 0, 0, 0, 100], hp: 900, stance: 0 },
    ...overrides };
}
function setup(maxMs?: number, maxBytes?: number) {
  const saved: BossReplay[] = [];
  const recorder = new ReplayRecorder({ mapVersion: 1, bossName: 'Bull', maxHealth: 900, arena: { x: 0, z: 0, radius: 24 } },
    (replay) => saved.push(replay), maxMs, maxBytes);
  return { recorder, saved };
}
test('idle world is not recorded; a shared encounter produces one victory with its last frame', () => {
  const { recorder, saved } = setup();
  recorder.observe(sample(0, { engaged: false }));
  for (let tick = 1; tick < 10; tick++) recorder.observe(sample(tick));
  recorder.observe(sample(10, { alive: false, events: [{ k: 'critHit', by: 1, c: 1, x: 0, z: 0, dmg: 100, kill: 1 }] }));
  recorder.observe(sample(11, { alive: false }));
  assert.equal(saved.length, 1);
  assert.equal(saved[0].outcome, 'victory');
  assert.equal(saved[0].durationMs, 300);
  assert.equal(saved[0].frames.at(-1)?.ms, 300);
  assert.equal(saved[0].events.length, 1);
  assert.equal(saved[0].participants.length, 1);
});
test('reset ends a recording and the next engagement starts a separate recording', () => {
  const { recorder, saved } = setup();
  recorder.observe(sample(1)); recorder.observe(sample(3, { engaged: false }));
  recorder.observe(sample(4)); recorder.observe(sample(8, { alive: false }));
  assert.deepEqual(saved.map((r) => r.outcome), ['reset', 'victory']);
  assert.equal(saved[1].frames[0].ms, 0);
});
test('participants joining later are captured and appearance is copied', () => {
  const { recorder, saved } = setup();
  const second = structuredClone(player); second.id = 2;
  recorder.observe(sample(0));
  recorder.observe(sample(3, { participants: [player, second] }));
  second.level = 99;
  recorder.observe(sample(6, { engaged: false, participants: [] }));
  assert.equal(saved[0].participants.length, 2);
  assert.equal(saved[0].participants[1].level, 1);
});
test('events between sampled frames are retained once and ordered', () => {
  const { recorder, saved } = setup();
  recorder.observe(sample(0));
  recorder.observe(sample(1, { events: [{ k: 'death', v: 1 }] }));
  recorder.observe(sample(2, { events: [{ k: 'drink', v: 1 }] }));
  recorder.observe(sample(3, { engaged: false }));
  assert.equal(saved[0].frames.length, 2);
  assert.deepEqual(saved[0].events.map((e) => e.ms), [33, 67]);
});
test('duration and byte limits stop once rather than continuously recording the same encounter', () => {
  for (const limits of [[100, 1000000], [1000000, 1]]) {
    const { recorder, saved } = setup(...limits);
    for (let i = 0; i < 50; i++) recorder.observe(sample(i));
    assert.equal(saved.length, 1); assert.equal(saved[0].outcome, 'limit');
    recorder.observe(sample(51, { engaged: false }));
    for (let i = 52; i < 60; i++) recorder.observe(sample(i));
    assert.equal(saved.length, 2);
  }
});
test('timeline search supports backward seeks, exact frames and end clamping', () => {
  const frames = [0, 100, 200, 300].map((ms) => ({ ...sample(0).frame, ms }));
  assert.equal(replayFrameIndex(frames, 250), 2);
  assert.equal(replayFrameIndex(frames, 50), 0);
  assert.equal(replayFrameIndex(frames, 100), 1);
  assert.equal(replayFrameIndex(frames, 1000), 3);
});
