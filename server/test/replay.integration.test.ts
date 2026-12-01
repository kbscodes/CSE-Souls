/** Opt-in live test: RUN_REPLAY_INTEGRATION=1 node --import tsx --test test/replay.integration.test.ts
 * Creates two test accounts, walks the real trail, engages the boss, and disconnects to end the encounter.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { FLAG_ATTACK, FLAG_RUN, type PlayerSnapshot, type ServerMessage } from '../../shared/protocol.js';
import type { BossReplay, ReplaySummary } from '../../shared/replay.js';

const BASE = process.env.BASE_URL ?? 'http://localhost:8080';
test('real multiplayer boss encounter is saved once and can be read without changing progress',
  { skip: process.env.RUN_REPLAY_INTEGRATION !== '1', timeout: 180000 }, async () => {
    assert.equal((await fetch(`${BASE}/api/replays`)).status, 401);
    assert.equal((await fetch(`${BASE}/api/replays/1`)).status, 401);
    async function join() {
      const cookies = new Map<string, string>();
      const header = () => [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
      const request = async (path: string, init: RequestInit = {}) => {
        const response = await fetch(BASE + path, { ...init, headers: { Cookie: header(), Origin: BASE, ...init.headers } });
        for (const cookie of response.headers.getSetCookie()) {
          const pair = cookie.split(';')[0], index = pair.indexOf('=');
          cookies.set(pair.slice(0, index), pair.slice(index + 1));
        }
        return response;
      };
      const username = `Replay${randomBytes(4).toString('hex')}`;
      const { token } = await (await request('/auth/xsrf')).json();
      const reg = await request('/register', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-XSRF-Token': token },
        body: JSON.stringify({ username, password: randomBytes(18).toString('hex') + '!aA1' }) });
      assert.equal(reg.status, 201);
      const { xsrfToken } = await (await request('/api/session')).json();
      assert.equal((await request('/api/character', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-XSRF-Token': xsrfToken },
        body: JSON.stringify({ classId: 'juggernaut', appearance: { variant: 0 } }) })).status, 200);
      let id = 0, me: PlayerSnapshot | undefined, seq = 0, engaged = false;
      const socket = new WebSocket(BASE.replace(/^http/, 'ws') + '/ws', { headers: { Origin: BASE, Cookie: header() } });
      socket.on('message', (data) => {
        const message = JSON.parse(String(data)) as ServerMessage;
        if (message.t === 'welcome') id = message.you;
        if (message.t === 's') { me = message.p.find((p) => p[0] === id); if (message.b) engaged = true; }
      });
      socket.on('error', () => {});
      const until = Date.now() + 8000;
      while (!me && Date.now() < until) await sleep(30);
      assert.ok(me, 'connected to the world');
      return { request, socket, username, get me() { return me!; }, get engaged() { return engaged; },
        send(mx: number, mz: number, flags: number) { socket.send(JSON.stringify({ t: 'i', d: [++seq, mx, mz, Math.atan2(mx, mz), flags] })); } };
    }
    const clients = [await join(), await join()];
    try {
      const before = await (await clients[0].request('/api/replays')).json() as ReplaySummary[];
      assert.deepEqual(before, [], 'a new account does not inherit other players recordings');
      assert.equal((await clients[0].request('/api/replays?scope=invalid')).status, 400);
      await Promise.all(clients.map(async (client) => {
        for (const [x, z] of [[-6,175],[-24,173],[-46,168],[-70,166],[-94,163],[-112,161],[-127,160],[-138,160]]) {
          const end = Date.now() + 20000;
          while (Math.hypot(client.me[1] - x, client.me[2] - z) > 2) {
            assert.ok(Date.now() < end, `trail blocked at ${client.me[1]}, ${client.me[2]}`);
            if (client.me[17] > 0) break;
            const yaw = Math.atan2(x - client.me[1], z - client.me[2]);
            client.send(Math.sin(yaw), Math.cos(yaw), client.me[4] > 25 ? FLAG_RUN : 0);
            await sleep(34);
          }
        }
        for (let n = 0; n < 180; n++) {
          client.send(-0.5, 0, FLAG_ATTACK); await sleep(34);
        }
        assert.ok(client.engaged, 'the boss engaged through real gameplay');
      }));
      clients.forEach((client) => client.socket.close());
      let found: ReplaySummary | undefined;
      for (let n = 0; n < 30 && !found; n++) {
        await sleep(1000);
        const list = await (await clients[0].request('/api/replays')).json() as ReplaySummary[];
        found = list.find((r) => !before.some((old) => old.id === r.id) && clients.every((c) => r.participants.includes(c.username)));
      }
      assert.ok(found, 'one shared replay includes both players');
      const all = await (await clients[0].request('/api/replays?scope=all')).json() as ReplaySummary[];
      assert.ok(all.some((r) => r.id === found!.id), 'all players includes the shared encounter');
      const teammate = await (await clients[1].request('/api/replays')).json() as ReplaySummary[];
      assert.ok(teammate.some((r) => r.id === found!.id), 'the same fight belongs in both participants lists');
      assert.ok(teammate.every((r) => r.participants.includes(clients[1].username)));
      const profile = await (await clients[0].request('/api/profile')).json();
      const data = await (await clients[0].request(`/api/replays/${found.id}`)).json() as BossReplay;
      assert.ok(data.frames.length > 10);
      assert.ok(data.events.some((e) => e.event.k === 'bossTell'));
      assert.equal(data.outcome, 'reset');
      assert.equal(data.frames.at(-1)?.ms, data.durationMs);
      assert.deepEqual(await (await clients[0].request('/api/profile')).json(), profile);
      assert.equal((await clients[0].request('/api/replays/not-an-id')).status, 400);
      assert.equal((await clients[0].request('/api/replays/999999999999999999')).status, 404);
      console.log(`Verified replay ${found.id}: ${data.frames.length} frames, ${data.events.length} events, two participants.`);
    } finally { clients.forEach((client) => client.socket.terminate()); }
  });
