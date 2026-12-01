/**
 * Builds client/public/map/world.webp, the painted picture under the world map screen, and surround.webp,
 * the dimmer wooded hills that fill the window around it.
 *
 * It renders the real 3D world from straight above through the map lab page, so every tree, wall and ruin is
 * where it is in the game, then paints them onto an invented land: the game's ground is flat where you walk, so
 * the hills here are for reading the land only. The woods edge in shared/layout.ts is the edge of the valley
 * floor, and outside it the ground climbs into wooded hills. The picture covers MAP.bounds exactly, north up.
 *
 * Needs: Google Chrome, and sharp and esbuild (looked for in server/ and client/ node_modules, and $TOOL_MODULES).
 *        Chrome is driven over the DevTools protocol with Node's own WebSocket, so no browser package is needed.
 *        The Vite dev server is used if it answers, or started in the background (and left running) if not.
 * Run:   node tools/build-world-map.mjs              renders, then paints (a few minutes on a software renderer)
 *        node tools/build-world-map.mjs --reuse      paints again from the last renders, for tuning colors
 *        node tools/build-world-map.mjs --data-only  paints from the map data alone, without Chrome
 *        Options: --url=http://localhost:5173  --lab=<url of map-lab.html>  --out=<world.webp path>
 *                 --chrome=<Chrome binary>  --profile=<Chrome profile folder>  --cache=<folder for the renders>
 * If Chrome can't render, it paints from the map data alone, so a correct map always comes out.
 * It also prints how far each Binary Grace's bonfire sits from where the map says it is, in pixels.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const option = (name, fallback) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.split('=').slice(1).join('=') ?? fallback;
const REUSE = process.argv.includes('--reuse');
const DATA_ONLY = process.argv.includes('--data-only');
const OUT = resolve(option('out', join(ROOT, 'client/public/map/world.webp')));
const BASE_URL = option('url', 'http://localhost:5173').replace(/\/$/, '');
const LAB = option('lab', `${BASE_URL}/map-lab.html`);
const CACHE = resolve(option('cache', join(tmpdir(), 'cse-world-map-v4')));
const CHROME = option('chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
const PROFILE = resolve(option('profile', join(tmpdir(), 'cse-world-map-chrome')));

function need(name) {
  const places = [import.meta.url, join(ROOT, 'server/package.json'), join(ROOT, 'client/package.json'), join(process.env.TOOL_MODULES ?? ROOT, '_.js')];
  for (const place of places) {
    try {
      return createRequire(place)(name);
    } catch {
      // The next place might have it.
    }
  }
  throw new Error(`Can't find ${name}. It comes with server/ or client/ (npm ci there), or point TOOL_MODULES at a node_modules folder that has it.`);
}
const sharp = need('sharp');

/** Loads one of the shared TypeScript files. They only import types, so stripping the types is all it takes. */
async function loadShared(name) {
  const { transformSync } = need('esbuild');
  const { code } = transformSync(readFileSync(join(ROOT, 'shared', name), 'utf8'), { loader: 'ts', format: 'esm' });
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}
const LAYOUT = await loadShared('layout.ts');
const { MAP } = await loadShared('mapData.ts');

/* ---------- What the picture is ---------- */

const { minX: MIN_X, maxX: MAX_X, minZ: MIN_Z, maxZ: MAX_Z } = MAP.bounds;
/** Pixels per meter on the sheet. The map screen lets you zoom to a little past this. */
const PPM = 8;
const W = Math.round((MAX_X - MIN_X) * PPM);
const H = Math.round((MAX_Z - MIN_Z) * PPM);
/** Rendered bigger and shrunk, which gives clean edges on thin branches and wall tops. */
const RENDER = { width: W * 2, height: H * 2 };
/** Lights the invented relief: northwest and fairly low, the way shaded relief maps are lit, so that ranges read. */
const SUN = norm([-1, 1.3, -1]);
/** Lights the render: nearly overhead, as a low sun's long shadows read as stripes across the map. */
const RENDER_SUN = norm([-0.1, 1, -0.13]);
const KINDS = {
  /** Anything that isn't a plant or a stone: walls, ruins, relics and camps. */
  built: '^(?!tree_|bush|fern|grass|mushroom|log_|stump_|rock_|plant|flower|dead_|hills)',
  bonfire: '^bonfire',
};

function norm(v) {
  const size = Math.hypot(...v);
  return v.map((part) => part / size);
}
function smooth(from, to, value) {
  const t = Math.min(1, Math.max(0, (value - from) / (to - from)));
  return t * t * (3 - 2 * t);
}
const mix = (a, b, t) => a + (b - a) * t;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/* ---------- Chrome, over the DevTools protocol ---------- */

async function answers(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(4000) });
    return response.ok;
  } catch {
    return false;
  }
}

/** Uses a running Vite dev server, or starts one in the background and leaves it running for next time. */
async function ensureDevServer() {
  if (await answers(LAB)) return;
  if (!/^http:\/\/(localhost|127\.0\.0\.1):5173$/.test(BASE_URL)) throw new Error(`Nothing answers at ${LAB}.`);
  mkdirSync(CACHE, { recursive: true });
  const log = openSync(join(CACHE, 'vite.log'), 'a');
  console.log(`starting the Vite dev server (log: ${join(CACHE, 'vite.log')})`);
  const vite = spawn('npx', ['vite', '--port', '5173', '--strictPort'], { cwd: join(ROOT, 'client'), detached: true, stdio: ['ignore', log, log] });
  vite.unref();
  for (let tries = 0; tries < 90; tries += 1) {
    await sleep(1000);
    if (await answers(LAB)) return;
  }
  throw new Error('The Vite dev server did not start within 90 seconds.');
}

function freePort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

/** The smallest DevTools client that does the job: numbered calls, and events by name. */
class DevTools {
  constructor(url) {
    this.socket = new WebSocket(url);
    this.next = 1;
    this.waiting = new Map();
    this.listeners = new Map();
    this.socket.addEventListener('message', (event) => {
      const message = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'));
      if (message.id && this.waiting.has(message.id)) {
        const { done, fail } = this.waiting.get(message.id);
        this.waiting.delete(message.id);
        if (message.error) fail(new Error(`${message.error.message} ${message.error.data ?? ''}`));
        else done(message.result);
      } else if (message.method) {
        for (const listener of this.listeners.get(message.method) ?? []) listener(message.params);
      }
    });
    const failAll = (why) => {
      for (const { fail } of this.waiting.values()) fail(new Error(why));
      this.waiting.clear();
    };
    this.socket.addEventListener('close', () => failAll('Chrome closed the connection.'));
    this.socket.addEventListener('error', () => failAll('The connection to Chrome failed.'));
    this.opened = new Promise((done, fail) => {
      this.socket.addEventListener('open', done, { once: true });
      this.socket.addEventListener('error', fail, { once: true });
    });
  }

  send(method, params = {}, timeoutMs = 600000) {
    const id = this.next;
    this.next += 1;
    return new Promise((done, fail) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        fail(new Error(`${method} took longer than ${timeoutMs / 1000}s`));
      }, timeoutMs);
      this.waiting.set(id, {
        done: (value) => {
          clearTimeout(timer);
          done(value);
        },
        fail: (error) => {
          clearTimeout(timer);
          fail(error);
        },
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, listener) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(listener);
  }

  close() {
    try {
      this.socket.close();
    } catch {
      // Already gone.
    }
  }
}

async function render() {
  await ensureDevServer();
  mkdirSync(CACHE, { recursive: true });
  mkdirSync(PROFILE, { recursive: true });
  const port = await freePort();
  const chrome = spawn(
    CHROME,
    [
      '--headless=new',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${PROFILE}`,
      // Works without a GPU, and a software renderer has no trouble with a few still pictures.
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
      '--mute-audio',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--window-size=640,480',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let chromeLog = '';
  chrome.stderr.on('data', (chunk) => {
    chromeLog = (chromeLog + chunk).slice(-4000);
  });
  let devtools = null;
  try {
    let target = null;
    for (let tries = 0; tries < 60 && !target; tries += 1) {
      await sleep(500);
      if (chrome.exitCode !== null) throw new Error(`Chrome quit at once:\n${chromeLog}`);
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        target = list.find((entry) => entry.type === 'page' && entry.webSocketDebuggerUrl) ?? null;
      } catch {
        // Not listening yet.
      }
    }
    if (!target) throw new Error('Chrome never opened its DevTools port.');
    devtools = new DevTools(target.webSocketDebuggerUrl);
    await devtools.opened;
    devtools.on('Runtime.exceptionThrown', ({ exceptionDetails }) => console.log('page error:', String(exceptionDetails.exception?.description ?? exceptionDetails.text).slice(0, 300)));
    devtools.on('Runtime.consoleAPICalled', ({ type, args }) => {
      if (type === 'error') console.log('page console:', args.map((arg) => arg.value ?? arg.description ?? '').join(' ').slice(0, 300));
    });
    await devtools.send('Runtime.enable');
    await devtools.send('Page.enable');
    // The dev server reloads the page whenever a source file is saved, which kills a render halfway.
    // A socket that never connects keeps its hot reload quiet; the map lab needs no network of its own.
    await devtools.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'window.WebSocket = class { addEventListener() {} removeEventListener() {} send() {} close() {} };',
    });
    await devtools.send('Page.navigate', { url: `${LAB}?manual=1&phase=0.5` });

    const evaluate = async (expression) => {
      const { result, exceptionDetails } = await devtools.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (exceptionDetails) throw new Error(String(exceptionDetails.exception?.description ?? exceptionDetails.text));
      return result.value;
    };
    let labUp = false;
    for (let tries = 0; tries < 180 && !labUp; tries += 1) {
      await sleep(500);
      labUp = await evaluate('!!window.lab').catch(() => false);
    }
    if (!labUp) throw new Error('The map lab page never finished loading.');
    await evaluate('window.lab.ready.then(() => true)');
    await sleep(1500);

    const pass = async (name, options) => {
      const started = Date.now();
      const png = await evaluate(`window.lab.bakeTopDown(${JSON.stringify({ sun: RENDER_SUN, ...options })})`);
      if (typeof png !== 'string' || png.length < 100) throw new Error(`The ${name} render came back empty.`);
      writeFileSync(join(CACHE, `${name}.png`), Buffer.from(png, 'base64'));
      console.log(`rendered ${name} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    };
    // The small masks go first: after the huge renders the software GL context can come back empty,
    // which left every mask blank and every grace reporting "no bonfire found".
    await pass('props', { width: W, height: H, propsOnly: true });
    await pass('built', { width: W, height: H, propsOnly: true, match: KINDS.built });
    await pass('bonfire', { width: W, height: H, propsOnly: true, match: KINDS.bonfire });
    await pass('lit', RENDER);
    await pass('plain', { ...RENDER, shadows: false });
    writeFileSync(join(CACHE, 'data.json'), JSON.stringify(await evaluate('window.lab.mapData()')));
  } finally {
    devtools?.close();
    chrome.kill('SIGTERM');
    await sleep(300);
    if (chrome.exitCode === null) chrome.kill('SIGKILL');
  }
}

/* ---------- Small tools on float images ---------- */

async function readColor(name) {
  const { data } = await sharp(join(CACHE, `${name}.png`)).removeAlpha().resize(W, H, { kernel: 'lanczos3' }).raw().toBuffer({ resolveWithObject: true });
  const out = new Float32Array(W * H * 3);
  for (let i = 0; i < out.length; i += 1) out[i] = data[i] / 255;
  return out;
}

async function readAlpha(name) {
  const { data } = await sharp(join(CACHE, `${name}.png`)).ensureAlpha().extractChannel(3).raw().toBuffer({ resolveWithObject: true });
  const out = new Float32Array(W * H);
  for (let i = 0; i < out.length; i += 1) out[i] = data[i] / 255;
  return out;
}

/** Three box blurs in a row, which is close to a Gaussian and doesn't care how big the radius gets. */
function blur(source, width, height, sigma, channels = 1, channel = 0) {
  const radius = Math.max(1, Math.round(sigma * 1.1));
  const out = new Float32Array(width * height);
  for (let i = 0; i < out.length; i += 1) out[i] = source[i * channels + channel];
  const line = new Float32Array(Math.max(width, height));
  const run = (count, length, at, step) => {
    for (let n = 0; n < count; n += 1) {
      const start = at(n);
      let sum = 0;
      for (let i = -radius; i <= radius; i += 1) sum += out[start + Math.max(0, Math.min(length - 1, i)) * step];
      for (let i = 0; i < length; i += 1) {
        line[i] = sum;
        sum += out[start + Math.min(length - 1, i + radius + 1) * step] - out[start + Math.max(0, i - radius) * step];
      }
      for (let i = 0; i < length; i += 1) out[start + i * step] = line[i] / (radius * 2 + 1);
    }
  };
  for (let pass = 0; pass < 3; pass += 1) {
    run(height, width, (row) => row * width, 1);
    run(width, height, (column) => column, width);
  }
  return out;
}

/** The fixed noise the whole picture is built from, so that every run paints the same land. Integer mixing, as a sine hash beats into visible stripes. */
function hash(x, z) {
  let h = (Math.imul(Math.floor(x), 374761393) + Math.imul(Math.floor(z), 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h = Math.imul(h ^ (h >>> 15), 2147483629);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function noise(x, z) {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const tx = x - ix;
  const tz = z - iz;
  const fx = tx * tx * tx * (tx * (tx * 6 - 15) + 10);
  const fz = tz * tz * tz * (tz * (tz * 6 - 15) + 10);
  const a = hash(ix, iz);
  const b = hash(ix + 1, iz);
  const c = hash(ix, iz + 1);
  const d = hash(ix + 1, iz + 1);
  return a + (b - a) * fx + (c - a) * fz + (a - b - c + d) * fx * fz;
}
// Each octave is turned a little, or the noise's square grid shows through as boxy ridges.
function fbm(x, z, octaves = 4) {
  let total = 0;
  let amplitude = 0.5;
  for (let i = 0; i < octaves; i += 1) {
    total += noise(x + i * 37.7, z - i * 19.3) * amplitude;
    amplitude *= 0.5;
    const turned = x * 1.66 - z * 1.11;
    z = x * 1.11 + z * 1.66;
    x = turned;
  }
  return total;
}
function ridged(x, z, octaves = 4) {
  // Bent first, so the crests wander like real ridgelines.
  const bentX = x + (fbm(x * 0.7 + 3, z * 0.7, 2) - 0.37) * 1.5;
  const bentZ = z + (fbm(x * 0.7, z * 0.7 + 8, 2) - 0.37) * 1.5;
  let total = 0;
  let amplitude = 0.56;
  let u = bentX;
  let v = bentZ;
  for (let i = 0; i < octaves; i += 1) {
    const n = 1 - Math.abs(noise(u + i * 11.3, v - i * 7.9) * 2 - 1);
    total += n * n * amplitude;
    amplitude *= 0.47;
    const turned = u * 1.72 - v * 1.15;
    v = u * 1.15 + v * 1.72;
    u = turned;
  }
  return total;
}

function toLine(points) {
  const segments = [];
  for (let i = 0; i + 3 < points.length; i += 2) segments.push([points[i], points[i + 1], points[i + 2] - points[i], points[i + 3] - points[i + 1]]);
  return segments;
}
function distanceTo(segments, x, z) {
  let best = Infinity;
  for (const [ax, az, dx, dz] of segments) {
    const t = Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz)));
    best = Math.min(best, Math.hypot(x - ax - dx * t, z - az - dz * t));
  }
  return best;
}
function rectDistance(x, z, minX, maxX, minZ, maxZ) {
  return Math.hypot(Math.max(minX - x, 0, x - maxX), Math.max(minZ - z, 0, z - maxZ));
}

/** A mild painterly filter: every pixel takes the color of the calmest quarter of its neighborhood. */
function kuwahara(image, width, height, radius) {
  const out = new Float32Array(image.length);
  const quarters = [[-radius, 0, -radius, 0], [0, radius, -radius, 0], [-radius, 0, 0, radius], [0, radius, 0, radius]];
  const count = (radius + 1) ** 2;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let best = Infinity;
      let r = 0;
      let g = 0;
      let b = 0;
      for (const [left, right, top, bottom] of quarters) {
        let sr = 0;
        let sg = 0;
        let sb = 0;
        let squares = 0;
        for (let v = top; v <= bottom; v += 1) {
          const row = Math.max(0, Math.min(height - 1, y + v)) * width;
          for (let u = left; u <= right; u += 1) {
            const i = (row + Math.max(0, Math.min(width - 1, x + u))) * 3;
            const cr = image[i];
            const cg = image[i + 1];
            const cb = image[i + 2];
            const luma = cr * 0.3 + cg * 0.59 + cb * 0.11;
            sr += cr;
            sg += cg;
            sb += cb;
            squares += luma * luma;
          }
        }
        const meanLuma = (sr * 0.3 + sg * 0.59 + sb * 0.11) / count;
        const variance = squares / count - meanLuma * meanLuma;
        if (variance < best) {
          best = variance;
          r = sr / count;
          g = sg / count;
          b = sb / count;
        }
      }
      const o = (y * width + x) * 3;
      out[o] = r;
      out[o + 1] = g;
      out[o + 2] = b;
    }
  }
  return out;
}

/** Colors along a ramp from 0 to 1, in the sRGB values the picture is stored in. */
function ramp(stops, t, out) {
  const clamped = Math.min(1, Math.max(0, t));
  let i = 0;
  while (i < stops.length - 2 && clamped > stops[i + 1][0]) i += 1;
  const [t0, r0, g0, b0] = stops[i];
  const [t1, r1, g1, b1] = stops[i + 1];
  const f = (clamped - t0) / (t1 - t0);
  out[0] = (r0 + (r1 - r0) * f) / 255;
  out[1] = (g0 + (g1 - g0) * f) / 255;
  out[2] = (b0 + (b1 - b0) * f) / 255;
}

/* ---------- Carving the land ---------- */

/** The game's own hills (MAP.hills), the same shape world.ts draws, standing on the invented land. */
function hillsAt(x, z, hills) {
  let total = 0;
  for (let i = 0; i + 5 < hills.length; i += 6) {
    const [hx, hz, rx, rz, height, yaw] = hills.slice(i, i + 6);
    const dx = x - hx;
    const dz = z - hz;
    if (Math.abs(dx) > Math.max(rx, rz) || Math.abs(dz) > Math.max(rx, rz)) continue;
    const u = (dx * Math.cos(yaw) - dz * Math.sin(yaw)) / rx;
    const v = (dx * Math.sin(yaw) + dz * Math.cos(yaw)) / rz;
    total += Math.max(0, hillSurface(i / 6, height, height / Math.min(rx, rz), u, v));
  }
  return total;
}

/** Copied from tools/build-map.mjs. */
function hillSurface(index, height, steep, u, v) {
  const r2 = u * u + v * v;
  if (r2 >= 1) return -0.3;
  const r = Math.sqrt(r2);
  const angle = Math.atan2(v, u);
  const rock = smooth(0.9, 1.6, steep);
  const bump = (0.08 * Math.sin(angle * 3 + index * 1.7) + 0.05 * Math.sin(angle * 5 + index * 2.9 + r * 3)) * (1 + rock) * r;
  return (height + 0.3) * Math.pow(1 - r2, 1.5 - 0.7 * rock) * (1 + bump) - 0.3;
}

/**
 * Heights for everything the map shows, carved by water. Noise alone never looks like mountains: it makes
 * smooth worms. Letting rain find its way downhill and cut channels (a simple stream-power model) gives the
 * branching valleys and sharp spurs of a real range. Only high ground is carved, so the flat places stay flat.
 */
function erodedField() {
  const step = 2;
  const { minX, maxX, minZ, maxZ } = SURROUND;
  const columns = (maxX - minX) / step;
  const rows = (maxZ - minZ) / step;
  const count = columns * rows;
  const start = new Float32Array(count);
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      const x = minX + (column + 0.5) * step;
      const z = minZ + (row + 0.5) * step;
      const height = landHeight(x, z);
      // Rough ground gives the water something to choose between. On smooth ground it just runs in parallel.
      start[row * columns + column] = height + smooth(CARVE_FROM, CARVE_TO, height) * (fbm(x * 0.07 + 13, z * 0.07 - 29, 5) - 0.48) * 22;
    }
  }
  const field = start.slice();
  const carve = start.map((value) => smooth(CARVE_FROM, CARVE_TO, value));
  const order = new Int32Array(count);
  const receiver = new Int32Array(count);
  const seen = new Uint8Array(count);
  const area = new Float32Array(count);
  const heap = new Int32Array(count);
  const keys = new Float32Array(count);
  const distances = [step, step, step, step, step * Math.SQRT2, step * Math.SQRT2, step * Math.SQRT2, step * Math.SQRT2];
  const moves = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  for (let pass = 0; pass < 30; pass += 1) {
    // Water drains from the lowest ground outward, so that every cell has a way down, even out of a hollow.
    seen.fill(0);
    let size = 0;
    const push = (cell, key) => {
      let i = size;
      size += 1;
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (keys[heap[parent]] <= key) break;
        heap[i] = heap[parent];
        i = parent;
      }
      heap[i] = cell;
      keys[cell] = key;
    };
    const pop = () => {
      const top = heap[0];
      size -= 1;
      const last = heap[size];
      const key = keys[last];
      let i = 0;
      for (;;) {
        let child = i * 2 + 1;
        if (child >= size) break;
        if (child + 1 < size && keys[heap[child + 1]] < keys[heap[child]]) child += 1;
        if (keys[heap[child]] >= key) break;
        heap[i] = heap[child];
        i = child;
      }
      heap[i] = last;
      return top;
    };
    for (let row = 0; row < rows; row += 1) {
      for (let column = 0; column < columns; column += 1) {
        const cell = row * columns + column;
        if (carve[cell] === 0 || row === 0 || column === 0 || row === rows - 1 || column === columns - 1) {
          seen[cell] = 1;
          receiver[cell] = -1;
          push(cell, field[cell]);
        }
      }
    }
    let visited = 0;
    while (size > 0) {
      const cell = pop();
      order[visited] = cell;
      visited += 1;
      const row = Math.floor(cell / columns);
      const column = cell - row * columns;
      for (const [dx, dz] of moves) {
        const nextColumn = column + dx;
        const nextRow = row + dz;
        if (nextColumn < 0 || nextRow < 0 || nextColumn >= columns || nextRow >= rows) continue;
        const next = nextRow * columns + nextColumn;
        if (seen[next]) continue;
        seen[next] = 1;
        receiver[next] = cell;
        push(next, Math.max(field[next], keys[cell] + 0.001));
      }
    }
    area.fill(1);
    for (let i = visited - 1; i >= 0; i -= 1) if (receiver[order[i]] >= 0) area[receiver[order[i]]] += area[order[i]];
    for (let i = 0; i < visited; i += 1) {
      const cell = order[i];
      const down = receiver[cell];
      if (down < 0) continue;
      const pull = (EROSION * Math.sqrt(area[cell]) * carve[cell]) / step;
      field[cell] = (field[cell] + pull * field[down]) / (1 + pull);
    }
    // The ranges keep rising a little as they wear down, so that peaks survive between the valleys.
    for (let i = 0; i < count; i += 1) field[i] += (start[i] - field[i]) * 0.07 * carve[i];
  }
  return { field, columns, rows, step };
}

/** The carved heights resampled for one picture. */
function heightGrid(area, width, height, pixelsPerMeter, eroded) {
  const { field, columns, rows, step } = eroded;
  const full = new Float32Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const v = Math.min(rows - 1.001, Math.max(0, (area.minZ + (y + 0.5) / pixelsPerMeter - SURROUND.minZ) / step - 0.5));
    const iv = Math.floor(v);
    for (let x = 0; x < width; x += 1) {
      const u = Math.min(columns - 1.001, Math.max(0, (area.minX + (x + 0.5) / pixelsPerMeter - SURROUND.minX) / step - 0.5));
      const iu = Math.floor(u);
      const a = field[iv * columns + iu];
      const b = field[iv * columns + iu + 1];
      const c = field[(iv + 1) * columns + iu];
      const d = field[(iv + 1) * columns + iu + 1];
      full[y * width + x] = mix(mix(a, b, u - iu), mix(c, d, u - iu), v - iv);
    }
  }
  return { area, width, height, pixelsPerMeter, heights: blur(full, width, height, 0.67 * pixelsPerMeter) };
}

/** Adds a soft dot to a float image. */
function plot(image, width, height, x, y, amount) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  if (ix < 0 || iy < 0 || ix >= width - 1 || iy >= height - 1) return;
  const fx = x - ix;
  const fy = y - iy;
  image[iy * width + ix] += amount * (1 - fx) * (1 - fy);
  image[iy * width + ix + 1] += amount * fx * (1 - fy);
  image[(iy + 1) * width + ix] += amount * (1 - fx) * fy;
  image[(iy + 1) * width + ix + 1] += amount * fx * fy;
}

/**
 * The land's shape as layers to paint with. The raw noise lit directly reads as crumpled foil, so
 * mountains are lit from heights smoothed by about 2 m, then given their form back three ways:
 * broad shading for the massifs, a lighter crest and darker gully, and hachures down the steep faces.
 */
function buildRelief(grid) {
  const { width: w, height: h, pixelsPerMeter: ppm, heights, area } = grid;
  const soft = blur(heights, w, h, 2 * ppm);
  const wide = blur(heights, w, h, 8 * ppm);
  const broad = blur(heights, w, h, 22 * ppm);
  const contourBase = blur(heights, w, h, 1.4 * ppm);
  const mountain = new Float32Array(w * h);
  const relief = new Float32Array(w * h);
  const surface = new Float32Array(w * h);
  const meter = 1 / ppm;
  const flatLight = SUN[1];
  const lighting = (slopeX, slopeZ, exaggeration) => {
    const nx = -slopeX * exaggeration;
    const nz = -slopeZ * exaggeration;
    return ((nx * SUN[0] + SUN[1] + nz * SUN[2]) / Math.hypot(nx, 1, nz)) / flatLight;
  };
  for (let y = 0; y < h; y += 1) {
    const wz = area.minZ + ((y + 0.5) / ppm);
    for (let x = 0; x < w; x += 1) {
      const at = y * w + x;
      const wx = area.minX + ((x + 0.5) / ppm);
      mountain[at] = smooth(ROCK_FROM, ROCK_TO, soft[at] + (noise(wx * 0.09, wz * 0.09) - 0.5) * 12);
      surface[at] = mix(contourBase[at], soft[at], mountain[at]);
      // Fine broken rock, for the light only. The carved heights are too coarse to hold up when zoomed in.
      soft[at] += (fbm(wx * 0.21 + 3, wz * 0.21 + 91, 4) - 0.47) * 4.5 * mountain[at];
    }
  }
  for (let y = 0; y < h; y += 1) {
    const up = Math.max(0, y - 1) * w;
    const down = Math.min(h - 1, y + 1) * w;
    for (let x = 0; x < w; x += 1) {
      const at = y * w + x;
      const left = Math.max(0, x - 1);
      const right = Math.min(w - 1, x + 1);
      const m = mountain[at];
      const near = lighting((mix(heights[y * w + right], soft[y * w + right], m) - mix(heights[y * w + left], soft[y * w + left], m)) / (2 * meter), (mix(heights[down + x], soft[down + x], m) - mix(heights[up + x], soft[up + x], m)) / (2 * meter), mix(0.9, 1.25, m));
      const far = lighting((broad[y * w + right] - broad[y * w + left]) / (2 * meter), (broad[down + x] - broad[up + x]) / (2 * meter), 1.5);
      // A soft ceiling on the light, because a hard one turns every face either full light or full dark.
      const lit = mix(mix(1, near, 0.42), near, m) - 1;
      const base = 1 + (lit > 0 ? 0.24 * Math.tanh(lit / 0.24) : 0.33 * Math.tanh(lit / 0.33));
      const crest = Math.min(1, Math.max(-1, (soft[at] - wide[at]) / 5));
      relief[at] = base * (1 + m * 0.14 * Math.tanh((far - 1) / 0.3)) * (1 + m * crest * 0.2);
    }
  }
  return { mountain, relief, surface, soft };
}

/** Short ink strokes running straight downhill on steep faces, the old engravers' way of drawing a mountain. */
function traceHachures(grid, relief, spacing) {
  const { width: w, height: h, pixelsPerMeter: ppm } = grid;
  const { soft, mountain } = relief;
  const ink = new Float32Array(w * h);
  const toSun = norm([SUN[0], SUN[2]]);
  const step = spacing * ppm;
  for (let gy = 0; gy * step < h; gy += 1) {
    for (let gx = 0; gx * step < w; gx += 1) {
      let px = (gx + hash(gx + 11, gy) * 0.9) * step;
      let py = (gy + hash(gx, gy + 23) * 0.9) * step;
      const slopeAt = (x, y) => {
        const ix = Math.max(1, Math.min(w - 2, Math.round(x)));
        const iy = Math.max(1, Math.min(h - 2, Math.round(y)));
        return [(soft[iy * w + ix + 1] - soft[iy * w + ix - 1]) * 0.5 * ppm, (soft[(iy + 1) * w + ix] - soft[(iy - 1) * w + ix]) * 0.5 * ppm, iy * w + ix];
      };
      const [startX, startY, at] = slopeAt(px, py);
      const steep = Math.hypot(startX, startY);
      if (steep < 0.38 || mountain[at] < 0.3) continue;
      const faces = (-startX * toSun[0] - startY * toSun[1]) / steep;
      const strength = mountain[at] * smooth(0.38, 1, steep) * mix(1, 0.42, smooth(-0.4, 0.4, faces));
      const length = Math.min(7, 1.6 + steep * 4) * ppm;
      for (let walked = 0; walked < length; walked += 0.7) {
        const [sx, sy] = slopeAt(px, py);
        const size = Math.hypot(sx, sy);
        if (size < 0.05) break;
        // Tapers off downhill, as a pen stroke does.
        plot(ink, w, h, px, py, strength * (1 - (walked / length) * 0.7));
        px -= (sx / size) * 0.7;
        py -= (sy / size) * 0.7;
      }
    }
  }
  return ink;
}

/**
 * Real contour lines, followed from end to end, so that small loops can be thrown away and the rest smoothed.
 * Lowland gets few lines and only long ones: its hills are invented noise, and every small loop there reads as a stray scribble.
 */
function traceContours(grid, relief) {
  const { width: w, height: h, pixelsPerMeter: ppm } = grid;
  const { surface } = relief;
  const thin = new Float32Array(w * h);
  const index = new Float32Array(w * h);
  const cell = Math.max(2, Math.round(0.8 * ppm));
  const columns = Math.floor((w - 1) / cell);
  const rows = Math.floor((h - 1) / cell);
  const sample = new Float32Array((columns + 1) * (rows + 1));
  let top = 0;
  for (let j = 0; j <= rows; j += 1) {
    for (let i = 0; i <= columns; i += 1) {
      const value = surface[j * cell * w + i * cell];
      sample[j * (columns + 1) + i] = value;
      top = Math.max(top, value);
    }
  }
  for (let level = CONTOUR; level < top; level += CONTOUR) {
    const lowland = level < LOWLAND;
    if (lowland && level % (CONTOUR * 2) !== 0) continue;
    const isIndex = level % (CONTOUR * 5) === 0;
    const links = new Map();
    const pointOf = new Map();
    const edgePoint = (i, j, vertical) => {
      const id = (j * (columns + 1) + i) * 2 + (vertical ? 1 : 0);
      if (!pointOf.has(id)) {
        const a = sample[j * (columns + 1) + i];
        const b = vertical ? sample[(j + 1) * (columns + 1) + i] : sample[j * (columns + 1) + i + 1];
        const t = (level - a) / (b - a);
        pointOf.set(id, vertical ? [i * cell, (j + t) * cell] : [(i + t) * cell, j * cell]);
      }
      return id;
    };
    const link = (a, b) => {
      if (!links.has(a)) links.set(a, []);
      if (!links.has(b)) links.set(b, []);
      links.get(a).push(b);
      links.get(b).push(a);
    };
    for (let j = 0; j < rows; j += 1) {
      for (let i = 0; i < columns; i += 1) {
        const a = sample[j * (columns + 1) + i] >= level;
        const b = sample[j * (columns + 1) + i + 1] >= level;
        const c = sample[(j + 1) * (columns + 1) + i + 1] >= level;
        const d = sample[(j + 1) * (columns + 1) + i] >= level;
        if (a === b && b === c && c === d) continue;
        const crossings = [];
        if (a !== b) crossings.push(edgePoint(i, j, false));
        if (b !== c) crossings.push(edgePoint(i + 1, j, true));
        if (c !== d) crossings.push(edgePoint(i, j + 1, false));
        if (d !== a) crossings.push(edgePoint(i, j, true));
        link(crossings[0], crossings[1]);
        if (crossings.length === 4) link(crossings[2], crossings[3]);
      }
    }
    const seen = new Set();
    const follow = (start) => {
      const chain = [start];
      seen.add(start);
      for (let walking = true; walking;) {
        walking = false;
        for (const next of links.get(chain[chain.length - 1])) {
          if (seen.has(next)) continue;
          seen.add(next);
          chain.push(next);
          walking = true;
          break;
        }
      }
      return chain;
    };
    const ends = [...links.keys()].filter((id) => links.get(id).length === 1);
    for (const start of [...ends, ...links.keys()]) {
      if (seen.has(start)) continue;
      const chain = follow(start);
      const closed = links.get(chain[chain.length - 1]).includes(start) && chain.length > 2;
      let points = chain.map((id) => pointOf.get(id));
      if (closed) points.push(points[0]);
      let length = 0;
      for (let p = 1; p < points.length; p += 1) length += Math.hypot(points[p][0] - points[p - 1][0], points[p][1] - points[p - 1][1]);
      length /= ppm;
      if ((closed && length < 40) || (lowland && length < 60) || length < 12) continue;
      for (let pass = 0; pass < 3; pass += 1) {
        points = points.map((point, p) => {
          const before = points[closed ? (p - 1 + points.length - 1) % (points.length - 1) : Math.max(0, p - 1)];
          const after = points[closed ? (p + 1) % (points.length - 1) : Math.min(points.length - 1, p + 1)];
          return [point[0] * 0.5 + (before[0] + after[0]) * 0.25, point[1] * 0.5 + (before[1] + after[1]) * 0.25];
        });
      }
      const target = isIndex ? index : thin;
      const strength = lowland ? 0.65 : 1;
      for (let p = 1; p < points.length; p += 1) {
        const [ax, ay] = points[p - 1];
        const dx = points[p][0] - ax;
        const dy = points[p][1] - ay;
        const size = Math.hypot(dx, dy);
        for (let t = 0; t < size; t += 0.7) plot(target, w, h, ax + (dx * t) / size, ay + (dy * t) / size, 0.7 * strength);
      }
    }
  }
  return { thin, index };
}

/* ---------- The invented land ---------- */

/** The painted hills around the sheet, so a wide window shows land rather than empty sides. Must match SURROUND_AREA in WorldMap.tsx. */
const SURROUND = { minX: -200, maxX: 200, minZ: -280, maxZ: 230, pixelsPerMeter: 3 };
/** Contours every this many meters, an index line every fifth. */
const CONTOUR = 3;
/** Below this, only every second contour, and only long ones: the valley's little rolls are invented. */
const LOWLAND = 12;
/** How hard water cuts. Higher digs deeper, branchier valleys. */
const EROSION = 0.07;
/** Water only carves ground this high, so the valley floor and its flats stay put. */
const CARVE_FROM = 16;
const CARVE_TO = 34;
/** Ground this high turns to bare rock, with hachures down its faces: the far crests, never the woods you walk. */
const ROCK_FROM = 34;
const ROCK_TO = 56;

/**
 * Where players can walk: the woods edge chain, closed by the arena wall's arc round the north. Inside it is the
 * valley floor; outside, the land climbs into the hills.
 */
const VALLEY = (() => {
  const points = [];
  const edge = LAYOUT.WOODS_EDGE;
  for (let i = 0; i + 1 < edge.length; i += 2) points.push([edge[i], edge[i + 1]]);
  const { x: cx, z: cz, wallRadius } = LAYOUT.ARENA;
  const last = points[points.length - 1];
  const first = points[0];
  const from = Math.atan2(last[1] - cz, last[0] - cx);
  let to = Math.atan2(first[1] - cz, first[0] - cx);
  // Round the far side of the arena, away from the gate.
  const gate = Math.atan2(LAYOUT.FOG_GATE.z - cz, LAYOUT.FOG_GATE.x - cx);
  while (to <= from) to += Math.PI * 2;
  const mid = (from + to) / 2;
  const across = Math.abs(Math.atan2(Math.sin(mid - gate), Math.cos(mid - gate))) < Math.PI / 2;
  if (across) to -= Math.PI * 2;
  const steps = 64;
  for (let i = 1; i < steps; i += 1) {
    const angle = from + ((to - from) * i) / steps;
    points.push([cx + Math.cos(angle) * wallRadius, cz + Math.sin(angle) * wallRadius]);
  }
  return points;
})();
const VALLEY_EDGES = VALLEY.map(([ax, az], i) => {
  const [bx, bz] = VALLEY[(i + 1) % VALLEY.length];
  return [ax, az, bx - ax, bz - az];
});

function insideValley(x, z) {
  let inside = false;
  for (let i = 0, j = VALLEY.length - 1; i < VALLEY.length; j = i, i += 1) {
    const [xi, zi] = VALLEY[i];
    const [xj, zj] = VALLEY[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

/** Meters from the valley's edge: negative inside, positive out in the hills. */
function valleyDistanceExact(x, z) {
  const distance = distanceTo(VALLEY_EDGES, x, z);
  return insideValley(x, z) ? -distance : distance;
}

/** The same on a 1 m grid over the whole surround, read back smoothly. Painting asks millions of times. */
const VALLEY_FIELD = (() => {
  const columns = SURROUND.maxX - SURROUND.minX + 1;
  const rows = SURROUND.maxZ - SURROUND.minZ + 1;
  const field = new Float32Array(columns * rows);
  for (let row = 0; row < rows; row += 1) for (let column = 0; column < columns; column += 1) field[row * columns + column] = valleyDistanceExact(SURROUND.minX + column, SURROUND.minZ + row);
  return { field, columns, rows };
})();
function valleyDistance(x, z) {
  const { field, columns, rows } = VALLEY_FIELD;
  const u = Math.min(columns - 1.001, Math.max(0, x - SURROUND.minX));
  const v = Math.min(rows - 1.001, Math.max(0, z - SURROUND.minZ));
  const iu = Math.floor(u);
  const iv = Math.floor(v);
  const a = field[iv * columns + iu];
  const b = field[iv * columns + iu + 1];
  const c = field[(iv + 1) * columns + iu];
  const d = field[(iv + 1) * columns + iu + 1];
  return mix(mix(a, b, u - iu), mix(c, d, u - iu), v - iv);
}

const ROAD_LINE = toLine(LAYOUT.ROAD);
const TRAIL_LINES = LAYOUT.TRAILS.map((trail) => toLine(trail));
const ARENA = LAYOUT.ARENA;
const GATE = LAYOUT.FOG_GATE;
const arenaDistance = (x, z) => Math.hypot(x - ARENA.x, z - ARENA.z);
/** The valley climbs gently from the spawn in the south to the arena in the north. */
const tiltAt = (z) => ((MAX_Z - z) / (MAX_Z - MIN_Z)) * 6;
/** Flat places sit halfway between contour lines, so that no line runs through them. */
const levelBetween = (height, extra = 0) => (Math.floor(height / CONTOUR) + 0.5 + extra) * CONTOUR;
const ARENA_LEVEL = levelBetween(tiltAt(ARENA.z), 1);

/**
 * Meters of height at one point. The game's ground is flat where you can walk, so this only has to agree with
 * what stands there: a gently rolling valley floor inside the woods edge, the road a shallow cut, the clearings
 * level, the arena a raised stone floor, and outside the edge wooded hills that climb into far crests.
 */
function landHeight(x, z) {
  const d = valleyDistance(x, z);
  const wobble = (fbm(x * 0.025 + 5, z * 0.025 - 3, 3) - 0.44) * 18 + (fbm(x * 0.08, z * 0.08 + 7, 2) - 0.37) * 5;
  // How far up into the hills: the foot of the slope wanders a few meters either side of the real edge.
  const out = Math.max(0, d + wobble * smooth(-12, 8, d));
  let height = tiltAt(z) + (fbm(x * 0.045 + 9, z * 0.045 + 2, 3) - 0.46) * 2.4;
  const rolling = (fbm(x * 0.018 + 31, z * 0.018 - 11, 4) - 0.45) * 26;
  const crests = mix(ridged(x * 0.011 + 40, z * 0.016 - 17), ridged(x * 0.016, z * 0.011 + 5), smooth(-60, 60, Math.abs(x) - Math.abs(z - 0)));
  height += out * 0.3 + smooth(0, 50, out) * rolling + smooth(40, 150, out) * crests * 64;

  const flatten = (amount, level) => {
    height = mix(height, level, Math.min(1, Math.max(0, amount)));
  };
  // The road is a shallow cut through the woods, and the trails fainter ones.
  if (d < 0) {
    height -= 0.9 * Math.exp(-((distanceTo(ROAD_LINE, x, z) / 5) ** 2)) * smooth(0, -6, d);
    for (const clearing of LAYOUT.CLEARINGS) flatten(1 - smooth(clearing.radius * 0.7, clearing.radius + 8, Math.hypot(x - clearing.x, z - clearing.z) + wobble * 0.15), levelBetween(tiltAt(clearing.z)));
  }
  // The arena: a raised stone floor, its wall's ring a little higher still, and a ramp down through the gate.
  const fromArena = arenaDistance(x, z);
  flatten(1 - smooth(ARENA.wallRadius - 2, ARENA.wallRadius + 7, fromArena + wobble * 0.08), ARENA_LEVEL);
  height += 1.4 * Math.exp(-(((fromArena - ARENA.wallRadius - 1.5) / 2.2) ** 2));
  const ramp = Math.exp(-((Math.abs((x - GATE.x) * GATE.nz - (z - GATE.z) * GATE.nx) / 7) ** 2)) * smooth(18, 0, Math.abs((x - GATE.x) * GATE.nx + (z - GATE.z) * GATE.nz));
  flatten(ramp * 0.9, mix(levelBetween(tiltAt(-82)), ARENA_LEVEL, smooth(10, -6, (x - GATE.x) * GATE.nx + (z - GATE.z) * GATE.nz)));
  return height + hillsAt(x, z, MAP.hills ?? []);
}

/* ---------- Painting ---------- */

const LAND_RAMP = [[0, 20, 13, 8], [0.22, 52, 38, 24], [0.48, 112, 88, 58], [0.72, 170, 142, 96], [1, 226, 205, 158]];
const ROCK_RAMP = [[0, 48, 35, 24], [0.3, 92, 73, 52], [0.62, 136, 113, 82], [1, 192, 170, 132]];
const INK = [34 / 255, 23 / 255, 13 / 255];
/** Contour ink, a warm umber, so that lines sit in the paint rather than on it. */
const UMBER = [0x3a / 255, 0x2a / 255, 0x18 / 255];
/** The ground in each zone, by name, north of where the previous one ends. Old paper's browns, not real greens. */
const ZONE_COLORS = {
  "Wanderer's Hearth": [168, 140, 96],
  'Whispering Woods': [124, 106, 72],
  Mistgate: [150, 131, 100],
  "Hartlof's Arena": [160, 142, 110],
};
/** The deep woods outside the edge, and the flagstones of the arena floor. */
const DEEP_WOODS = [82, 70, 46];
const ARENA_FLOOR = [176, 158, 124];
const CLEARING = [158, 133, 92];

/**
 * The ground's color, and how much of a forest it is. Zones are straight bands in the game's data, so the
 * point is pushed around by noise first and neighbours blend across about 20 m.
 */
function groundAt(wx, wz, out) {
  const pz = wz + (fbm(wx * 0.03 + 3, wz * 0.03 + 8, 3) - 0.44) * 26;
  let total = 0;
  let r = 0;
  let g = 0;
  let b = 0;
  for (const zone of MAP.zones) {
    const color = ZONE_COLORS[zone.name] ?? ZONE_COLORS['Whispering Woods'];
    const weight = smooth(-10, 10, Math.min(pz - zone.minZ, zone.maxZ - pz)) + 1e-4;
    total += weight;
    r += color[0] * weight;
    g += color[1] * weight;
    b += color[2] * weight;
  }
  r /= total;
  g /= total;
  b /= total;
  // Open ground in the clearings and along the road.
  let open = 0;
  for (const clearing of LAYOUT.CLEARINGS) open = Math.max(open, 1 - smooth(clearing.radius * 0.6, clearing.radius + 4, Math.hypot(wx - clearing.x, wz - clearing.z)));
  r = mix(r, CLEARING[0], open * 0.55);
  g = mix(g, CLEARING[1], open * 0.55);
  b = mix(b, CLEARING[2], open * 0.55);
  // The arena's paved floor, worn in rings round the middle.
  const fromArena = arenaDistance(wx, wz);
  const paved = 1 - smooth(ARENA.wallRadius - 1.5, ARENA.wallRadius + 0.5, fromArena);
  if (paved > 0) {
    const angle = Math.atan2(wz - ARENA.z, wx - ARENA.x);
    const ring = Math.floor(fromArena / 2.6);
    const slab = hash(ring * 7 + 3, Math.floor((angle / (Math.PI * 2)) * Math.max(6, ring * 6.5)) + ring * 31) - 0.5;
    const seam = smooth(0.12, 0.0, Math.abs((fromArena / 2.6) % 1 - 0.5) - 0.38) * 0.1;
    const shade = 1 + slab * 0.1 - seam - (1 - smooth(0.3, 1.2, Math.abs(fromArena - ARENA.leash))) * 0.06;
    r = mix(r, ARENA_FLOOR[0] * shade, paved);
    g = mix(g, ARENA_FLOOR[1] * shade, paved);
    b = mix(b, ARENA_FLOOR[2] * shade, paved);
  }
  // Out past the woods edge: deep forest floor.
  const forest = smooth(-6, 10, valleyDistance(wx, wz) + (fbm(wx * 0.06, wz * 0.06 + 3, 2) - 0.37) * 10) * smooth(ARENA.wallRadius + 1, ARENA.wallRadius + 6, fromArena);
  r = mix(r, DEEP_WOODS[0], forest);
  g = mix(g, DEEP_WOODS[1], forest);
  b = mix(b, DEEP_WOODS[2], forest);
  // Slow patches of light and dark, then a finer mottle, as thin paint settles on rough paper.
  const patches = 1 + (fbm(wx * 0.035 + 71, wz * 0.035 - 13, 4) - 0.47) * 0.45 + (fbm(wx * 0.16, wz * 0.16 + 5, 3) - 0.44) * 0.2;
  const warmth = (fbm(wx * 0.05 - 9, wz * 0.05 + 41, 2) - 0.37) * 0.12;
  out[0] = (r / 255) * patches * (1 + warmth);
  out[1] = (g / 255) * patches;
  out[2] = (b / 255) * patches * (1 - warmth);
  return forest;
}

function rockAt(wx, wz, height, out) {
  ramp(ROCK_RAMP, 0.38 + (height / 130) * 0.3 + (fbm(wx * 0.09, wz * 0.09, 3) - 0.44) * 0.2, out);
}

function stampInto(image, width, height, cx, cy, radius, strength, keepHighest) {
  const reach = Math.ceil(radius);
  for (let y = Math.max(0, Math.floor(cy) - reach); y <= Math.min(height - 1, Math.ceil(cy) + reach); y += 1) {
    for (let x = Math.max(0, Math.floor(cx) - reach); x <= Math.min(width - 1, Math.ceil(cx) + reach); x += 1) {
      const value = (1 - smooth(radius * 0.25, radius, Math.hypot(x - cx, y - cy))) * strength;
      image[y * width + x] = keepHighest ? Math.max(image[y * width + x], value) : image[y * width + x] + value;
    }
  }
}
const stamp = (image, cx, cy, radius, strength, keepHighest) => stampInto(image, W, H, cx, cy, radius, strength, keepHighest);

/** Every tree in the map data, as world points and sizes. */
function realTrees() {
  const trees = [];
  for (const batch of MAP.props) {
    if (!batch.node.startsWith('tree_')) continue;
    for (let i = 0; i + 3 < batch.items.length; i += 4) trees.push({ wx: batch.items[i], wz: batch.items[i + 1], scale: batch.items[i + 3], real: true });
  }
  return trees;
}

/** Whether the tree scatter keeps out of this spot: the road, the trails, the clearings and the arena. */
function keptOpen(x, z) {
  if (arenaDistance(x, z) < ARENA.wallRadius + 3) return true;
  if (distanceTo(ROAD_LINE, x, z) < LAYOUT.ROAD_CLEAR) return true;
  for (const trail of TRAIL_LINES) if (distanceTo(trail, x, z) < LAYOUT.TRAIL_CLEAR) return true;
  for (const clearing of LAYOUT.CLEARINGS) if (Math.hypot(x - clearing.x, z - clearing.z) < clearing.radius) return true;
  for (const piece of LAYOUT.STRUCTURES) if (Math.hypot(x - piece.x, z - piece.z) < 3 * piece.scale) return true;
  return false;
}

/**
 * Trees painted where the map data has none: always out past the woods edge, where the game's own trees thin
 * out, and inside it too if the map has no trees at all yet (an early, bare map). Each lands on a jittered grid
 * cell that no real tree is near.
 */
function paintedTrees(area, spacing, real) {
  const cell = 3;
  const taken = new Set(real.map(({ wx, wz }) => `${Math.floor(wx / cell)},${Math.floor(wz / cell)}`));
  const near = (x, z) => {
    const cx = Math.floor(x / cell);
    const cz = Math.floor(z / cell);
    for (let dz = -1; dz <= 1; dz += 1) for (let dx = -1; dx <= 1; dx += 1) if (taken.has(`${cx + dx},${cz + dz}`)) return true;
    return false;
  };
  const fillInside = real.length === 0;
  const trees = [];
  for (let gx = area.minX; gx < area.maxX; gx += spacing) {
    for (let gz = area.minZ; gz < area.maxZ; gz += spacing) {
      const x = gx + hash(gx * 3 + 1, gz * 7) * spacing;
      const z = gz + hash(gz * 5 + 2, gx * 11) * spacing;
      const d = valleyDistance(x, z);
      if (d < 0.5 && !(fillInside && !keptOpen(x, z))) continue;
      if (near(x, z)) continue;
      // A few gaps, so the canopy breathes.
      if (hash(x * 13, z * 17) < 0.08 + smooth(0.6, 0.85, fbm(x * 0.04 + 77, z * 0.04, 2)) * 0.5) continue;
      trees.push({ wx: x, wz: z, scale: 0.85 + hash(gx, gz + 9) * 0.45, real: false });
    }
  }
  return trees;
}

/** Stone the map should always show: the arena's wall ring, from the colliders, whatever the render managed. */
function wallMask(includeAll) {
  const mask = new Float32Array(W * H);
  const real = realTrees();
  const treeAt = (x, z) => real.some((tree) => Math.abs(tree.wx - x) < 0.6 && Math.abs(tree.wz - z) < 0.6);
  const edge = toLine(LAYOUT.WOODS_EDGE);
  for (const collider of MAP.colliders) {
    if (collider.t === 'r') {
      // The woods edge is solid in the game but hidden in trees: it isn't a wall to draw.
      if (distanceTo(edge, collider.x, collider.z) < 0.6) continue;
      const onRing = Math.abs(arenaDistance(collider.x, collider.z) - ARENA.wallRadius) < 3;
      if (!onRing && !includeAll) continue;
      const reach = Math.hypot(collider.hw, collider.hd) + 0.5;
      const x0 = Math.max(0, Math.floor((collider.x - reach - MIN_X) * PPM));
      const x1 = Math.min(W - 1, Math.ceil((collider.x + reach - MIN_X) * PPM));
      const y0 = Math.max(0, Math.floor((collider.z - reach - MIN_Z) * PPM));
      const y1 = Math.min(H - 1, Math.ceil((collider.z + reach - MIN_Z) * PPM));
      for (let y = y0; y <= y1; y += 1) {
        for (let x = x0; x <= x1; x += 1) {
          const dx = MIN_X + (x + 0.5) / PPM - collider.x;
          const dz = MIN_Z + (y + 0.5) / PPM - collider.z;
          // Local axes as shared/collision.ts has them.
          const along = dx * collider.cos - dz * collider.sin;
          const across = dx * collider.sin + dz * collider.cos;
          const inside = Math.min(collider.hw - Math.abs(along), collider.hd - Math.abs(across));
          mask[y * W + x] = Math.max(mask[y * W + x], smooth(-0.1, 0.12, inside));
        }
      }
    } else if (includeAll && collider.r >= 0.25 && !treeAt(collider.x, collider.z)) {
      stamp(mask, (collider.x - MIN_X) * PPM, (collider.z - MIN_Z) * PPM, collider.r * PPM * 1.3, 1, true);
    }
  }
  if (includeAll) {
    // With no render, every structure still gets a small mark where it stands.
    for (const piece of LAYOUT.STRUCTURES) {
      const size = { pillarRing: 0, lantern: 0.5, brazier: 0.8, camp: 2.2, tower: 4.2, runeCircle: 0, chalkboard: 0, graves: 1.6, cart: 1.4 }[piece.kind] ?? 1.2;
      if (size > 0) stamp(mask, (piece.x - MIN_X) * PPM, (piece.z - MIN_Z) * PPM, size * piece.scale * PPM, 1, true);
      if (piece.kind === 'pillarRing') {
        for (let i = 0; i < 10; i += 1) {
          const angle = piece.yaw + Math.PI / 2 + ((i + 1) / 12) * Math.PI * 2;
          stamp(mask, (piece.x + Math.sin(angle) * 15 * piece.scale - MIN_X) * PPM, (piece.z + Math.cos(angle) * 15 * piece.scale - MIN_Z) * PPM, 0.9 * PPM, 1, true);
        }
      }
    }
  }
  return mask;
}

async function paint(synthetic) {
  const worldX = (x) => MIN_X + ((x + 0.5) / W) * (MAX_X - MIN_X);
  const worldZ = (y) => MIN_Z + ((y + 0.5) / H) * (MAX_Z - MIN_Z);
  const toPixelX = (wx) => ((wx - MIN_X) / (MAX_X - MIN_X)) * W;
  const toPixelY = (wz) => ((wz - MIN_Z) / (MAX_Z - MIN_Z)) * H;

  let lit;
  let plain;
  let props;
  let built;
  const walls = wallMask(synthetic);
  if (synthetic) {
    console.log('painting from the map data alone (no renders)');
    built = walls;
    props = walls.slice();
    lit = new Float32Array(W * H * 3).fill(0.55);
    plain = lit;
  } else {
    console.log('reading renders');
    lit = await readColor('lit');
    plain = await readColor('plain');
    props = await readAlpha('props');
    built = await readAlpha('built');
    reportAlignment(await readAlpha('bonfire'));
    for (let i = 0; i < W * H; i += 1) {
      built[i] = Math.max(built[i], walls[i]);
      props[i] = Math.max(props[i], walls[i]);
    }
  }

  console.log('building the land');
  const eroded = erodedField();
  const grid = heightGrid({ minX: MIN_X, maxX: MAX_X, minZ: MIN_Z, maxZ: MAX_Z }, W, H, PPM, eroded);
  const heights = grid.heights;
  const land = buildRelief(grid);
  const hachures = traceHachures(grid, land, 1.7);
  const contours = traceContours(grid, land);

  console.log('painting');
  // Forest mass: a painted crown under every tree, the real ones and the woods beyond the edge.
  const crown = new Float32Array(W * H);
  const crownLight = new Float32Array(W * H);
  const crownShadow = new Float32Array(W * H);
  const groundColor = [0, 0, 0];
  const real = realTrees();
  const stands = [...real, ...paintedTrees({ minX: MIN_X - 8, maxX: MAX_X + 8, minZ: MIN_Z - 8, maxZ: MAX_Z + 8 }, 5.2, real)];
  for (const { wx, wz, scale, real: isReal } of stands) {
    const seed = hash(wx * 37, wz * 91);
    const cx = toPixelX(wx);
    const cy = toPixelY(wz);
    const meters = (isReal ? 3.6 + seed * 1.8 : 3.4 + seed * 1.6) * Math.max(0.8, Math.min(1.5, scale));
    const radius = meters * PPM;
    stamp(crownShadow, cx + radius * 0.55, cy + radius * 0.6, radius * 1.1, 0.5, true);
    const reach = Math.ceil(radius * 1.25);
    for (let y = Math.max(0, Math.floor(cy) - reach); y <= Math.min(H - 1, Math.ceil(cy) + reach); y += 1) {
      for (let x = Math.max(0, Math.floor(cx) - reach); x <= Math.min(W - 1, Math.ceil(cx) + reach); x += 1) {
        const dx = (x - cx) / radius;
        const dy = (y - cy) / radius;
        const lobes = (noise(x * 0.07 + seed * 90, y * 0.07) - 0.5) * 0.55;
        const shape = 1 - smooth(0.55, 1.05, Math.hypot(dx, dy) + lobes);
        if (shape <= 0) continue;
        const at = y * W + x;
        if (shape > crown[at]) {
          crown[at] = shape;
          // Rounded like a ball lit from the northwest.
          crownLight[at] = 0.5 + (-dx * SUN[0] - dy * SUN[2]) * -0.62 + (noise(x * 0.2, y * 0.2) - 0.5) * 0.5;
        }
      }
    }
  }
  console.log(`  ${real.length} trees from the map, ${stands.length - real.length} painted beyond them`);

  // Shadows on their own, softened and put back faint.
  const shadowRaw = new Float32Array(W * H);
  for (let i = 0; i < shadowRaw.length; i += 1) {
    const a = lit[i * 3] * 0.3 + lit[i * 3 + 1] * 0.59 + lit[i * 3 + 2] * 0.11;
    const b = plain[i * 3] * 0.3 + plain[i * 3 + 1] * 0.59 + plain[i * 3 + 2] * 0.11;
    shadowRaw[i] = Math.min(1, (a + 0.012) / (b + 0.012));
  }
  const shadows = blur(shadowRaw, W, H, 3);
  const painted = synthetic ? plain : kuwahara(plain, W, H, 1);

  const crownShadowSoft = blur(crownShadow, W, H, 4);
  const nearProps = blur(props, W, H, 5);
  const builtEdge = blur(built, W, H, 1.6);
  const builtNear = blur(built, W, H, 10);

  // Contours keep clear of the graces and the spawn, where the map's own marks go.
  const clearing = new Float32Array(W * H);
  for (const mark of [...MAP.graces, MAP.spawn]) stamp(clearing, toPixelX(mark.x), toPixelY(mark.z), 9 * PPM, 1, true);

  // Auto levels: the render's own brightness range mapped onto the ramp, ignoring the darkest and brightest few percent of what stands on the land.
  const histogram = new Uint32Array(256);
  let counted = 0;
  for (let i = 0; i < W * H; i += 2) {
    if (props[i] < 0.5) continue;
    histogram[Math.min(255, Math.floor((painted[i * 3] * 0.3 + painted[i * 3 + 1] * 0.59 + painted[i * 3 + 2] * 0.11) * 255))] += 1;
    counted += 1;
  }
  const percentile = (share) => {
    let seen = 0;
    for (let i = 0; i < 256; i += 1) {
      seen += histogram[i];
      if (seen >= counted * share) return i / 255;
    }
    return 1;
  };
  const blackPoint = synthetic ? 0.2 : percentile(0.02);
  const whitePoint = synthetic ? 0.9 : Math.max(blackPoint + 0.05, percentile(0.985));

  const out = Buffer.alloc(W * H * 3);
  // Paper's tooth: random speckle, softened a little, so that it isn't one-pixel static.
  const speckle = new Float32Array(W * H);
  for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) speckle[y * W + x] = hash(x + 5000, y + 9000) - 0.5;
  const grain = blur(speckle, W, H, 1);
  const tone = [0, 0, 0];
  const rock = [0, 0, 0];

  for (let y = 0; y < H; y += 1) {
    const wz = worldZ(y);
    for (let x = 0; x < W; x += 1) {
      const at = y * W + x;
      const wx = worldX(x);
      const height = heights[at];
      const mountain = land.mountain[at];

      groundAt(wx, wz, groundColor);
      let r = groundColor[0];
      let g = groundColor[1];
      let b = groundColor[2];

      // Whatever stands on the land keeps its render, graded onto the map's own ramp. Built things fully; plants
      // only faintly, over the painted crowns below, which read better from above than leaves seen end on.
      const standing = Math.min(1, built[at] * 1.3 + Math.max(0, props[at] - built[at]) * 0.42);
      if (standing > 0) {
        const r0 = painted[at * 3];
        const g0 = painted[at * 3 + 1];
        const b0 = painted[at * 3 + 2];
        const luma = r0 * 0.3 + g0 * 0.59 + b0 * 0.11;
        const level = Math.min(1, Math.max(0, (luma - blackPoint) / (whitePoint - blackPoint)));
        ramp(LAND_RAMP, 0.06 + 0.86 * level ** 0.86, tone);
        const scale = (0.08 + tone[0] * 0.3 + tone[1] * 0.59 + tone[2] * 0.11) / (luma + 0.08);
        r = mix(r, mix(tone[0], r0 * scale, 0.14), standing);
        g = mix(g, mix(tone[1], g0 * scale, 0.14), standing);
        b = mix(b, mix(tone[2], b0 * scale, 0.14), standing);
      }

      // Forest mass: painted crowns under the rendered branches. Bare rock crests carry fewer.
      const c = crown[at] * (1 - mountain * 0.75) * (1 - built[at]);
      if (c > 0) {
        const l = Math.min(1, Math.max(0, crownLight[at]));
        const amount = c * 0.9;
        r = mix(r, mix(0.09, 0.27, l), amount);
        g = mix(g, mix(0.088, 0.24, l), amount);
        b = mix(b, mix(0.06, 0.15, l), amount);
      }

      // Bare rock on the far crests, painted from the height alone.
      if (mountain > 0) {
        rockAt(wx, wz, height, rock);
        const keep = mountain * (1 - built[at]) * (1 - c * 0.9);
        r = mix(r, rock[0], keep);
        g = mix(g, rock[1], keep);
        b = mix(b, rock[2], keep);
      }

      // The road and trails stay pale and easy to find, with a hand-inked edge.
      const edgeNoise = (noise(wx * 0.5, wz * 0.5) - 0.5) * 0.7;
      const roadDistance = wx > -12 && wx < 12 ? distanceTo(ROAD_LINE, wx, wz) + edgeNoise : 99;
      let trailDistance = 99;
      for (const trail of TRAIL_LINES) trailDistance = Math.min(trailDistance, distanceTo(trail, wx, wz) + edgeNoise);
      const half = LAYOUT.ROAD_WIDTH / 2;
      const roadPale = 1 - smooth(half - 0.9, half + 0.1, roadDistance);
      const roadInk = (1 - smooth(half, half + 0.9, roadDistance)) * (1 - roadPale);
      const trailPale = 1 - smooth(0.9, 1.8, trailDistance);
      const trailInk = (1 - smooth(1.6, 2.3, trailDistance)) * (1 - trailPale);
      const paleAmount = Math.max(roadPale * 0.82, trailPale * 0.55) * (1 - c * 0.7);
      const inkAmount = Math.max(roadInk * 0.32, trailInk * 0.16) * (1 - c * 0.7);
      if (paleAmount > 0 || inkAmount > 0) {
        r = mix(mix(r, 0.8, paleAmount), INK[0], inkAmount);
        g = mix(mix(g, 0.7, paleAmount), INK[1], inkAmount);
        b = mix(mix(b, 0.52, paleAmount), INK[2], inkAmount);
      }

      const relief = land.relief[at];
      r *= relief;
      g *= relief * mix(1, 0.97, 1 - Math.min(1, relief));
      b *= relief * mix(1, 0.9, 1 - Math.min(1, relief));

      // Cast shadows, and the faint dark that gathers around everything standing on the ground.
      const shadow = Math.min(mix(1, shadows[at], 0.42 + 0.58 * (1 - Math.min(1, builtNear[at] * 1.5))), 1 - crownShadowSoft[at] * (1 - c));
      const shadowed = 1 - (1 - shadow) * 0.7;
      r *= shadowed * mix(0.9, 1, shadow) * (1 - nearProps[at] * 0.06);
      g *= shadowed * mix(0.87, 1, shadow) * (1 - nearProps[at] * 0.06);
      b *= shadowed * mix(0.78, 1, shadow) * (1 - nearProps[at] * 0.06);

      // A faint dark line just outside walls and ruins, so they read like drawn plans without a halo.
      const outline = Math.min(1, Math.max(0, builtEdge[at] - built[at]) * 3.6);
      if (outline > 0) {
        r = mix(r, INK[0], outline * 0.45);
        g = mix(g, INK[1], outline * 0.45);
        b = mix(b, INK[2], outline * 0.45);
      }
      if (built[at] > 0) {
        const lift = 1 + built[at] * 0.14;
        r *= lift;
        g *= lift;
        b *= lift * 0.97;
      }

      // Hachures on the steep faces, then contours, kept off everything the land is carrying.
      // Contours run on through the woods, fainter under the canopy, so the hills still read.
      const clear = (1 - c * 0.5) * (1 - Math.max(roadPale, roadInk, trailPale * 0.7)) * (1 - Math.min(1, builtNear[at] * 1.5)) * (1 - clearing[at]);
      const hachure = Math.min(1, hachures[at] * 0.9) * 0.36 * (1 - built[at]) * (1 - c * 0.6);
      if (hachure > 0) {
        r = mix(r, INK[0], hachure);
        g = mix(g, INK[1], hachure);
        b = mix(b, INK[2], hachure);
      }
      const line = (Math.min(1, contours.thin[at] * 1.3) * 0.16 + Math.min(1, contours.index[at] * 1.3) * 0.32) * clear;
      if (line > 0) {
        r = mix(r, UMBER[0], line);
        g = mix(g, UMBER[1], line);
        b = mix(b, UMBER[2], line);
      }

      // Old paper: fine grain and slow blotches. The burn at the edges is drawn on screen, around the whole view.
      const fine = (hash(x, y) - 0.5) * 0.7 + grain[at] * 9;
      const blotch = fbm(x * 0.004, y * 0.004, 3) - 0.45;
      const paper = 1 + fine * 0.05 + blotch * 0.14;
      const o = at * 3;
      out[o] = Math.round(Math.min(1, Math.max(0, r * paper)) * 255);
      out[o + 1] = Math.round(Math.min(1, Math.max(0, g * paper)) * 255);
      out[o + 2] = Math.round(Math.min(1, Math.max(0, b * paper * 0.98)) * 255);
    }
  }

  mkdirSync(dirname(OUT), { recursive: true });
  const info = await sharp(out, { raw: { width: W, height: H, channels: 3 } }).webp({ quality: 88, effort: 6, smartSubsample: true }).toFile(OUT);
  console.log(`wrote ${OUT}: ${info.width}x${info.height}, ${(info.size / 1048576).toFixed(2)} MB`);
  await paintSurround(eroded);
}

/**
 * The same wooded hills carried on past the map, in the map's own paint but dimmer, and fading out into the
 * frame. Dimmed about as much as unexplored land, because many sheets end in the unexplored veil.
 */
async function paintSurround(eroded) {
  const area = SURROUND;
  const ppm = area.pixelsPerMeter;
  const width = (area.maxX - area.minX) * ppm;
  const height = (area.maxZ - area.minZ) * ppm;
  const grid = heightGrid(area, width, height, ppm, eroded);
  const land = buildRelief(grid);
  const hachures = traceHachures(grid, land, 2.6);
  const contours = traceContours(grid, land);
  // The canopy, stamped coarsely: at this size a tree is a few pixels.
  const crown = new Float32Array(width * height);
  const crownLight = new Float32Array(width * height);
  const real = realTrees();
  // The game's own trees past the edge, then painted ones on out to the hills.
  for (const { wx, wz, scale } of [...real, ...paintedTrees(area, 5.6, real)]) {
    const cx = (wx - area.minX) * ppm;
    const cy = (wz - area.minZ) * ppm;
    const at = Math.min(height - 1, Math.max(0, Math.round(cy))) * width + Math.min(width - 1, Math.max(0, Math.round(cx)));
    if (hash(wx * 3, wz * 7) < land.mountain[at] * 0.85) continue;
    const radius = (3.8 + hash(wx, wz) * 1.6) * scale * ppm;
    const reach = Math.ceil(radius * 1.2);
    for (let y = Math.max(0, Math.floor(cy) - reach); y <= Math.min(height - 1, Math.ceil(cy) + reach); y += 1) {
      for (let x = Math.max(0, Math.floor(cx) - reach); x <= Math.min(width - 1, Math.ceil(cx) + reach); x += 1) {
        const dx = (x - cx) / radius;
        const dy = (y - cy) / radius;
        const shape = 1 - smooth(0.5, 1.05, Math.hypot(dx, dy) + (noise(x * 0.3, y * 0.3) - 0.5) * 0.4);
        const i = y * width + x;
        if (shape > crown[i]) {
          crown[i] = shape;
          crownLight[i] = 0.5 + (-dx * SUN[0] - dy * SUN[2]) * -0.62;
        }
      }
    }
  }
  const out = Buffer.alloc(width * height * 4);
  const ground = [0, 0, 0];
  const rock = [0, 0, 0];
  for (let y = 0; y < height; y += 1) {
    const wz = area.minZ + (y + 0.5) / ppm;
    for (let x = 0; x < width; x += 1) {
      const at = y * width + x;
      const wx = area.minX + (x + 0.5) / ppm;
      const o = at * 4;
      // Under the middle of the sheet nothing shows, and empty pixels cost next to nothing to store.
      if (wx > MIN_X + 40 && wx < MAX_X - 40 && wz > MIN_Z + 40 && wz < MAX_Z - 40) continue;
      groundAt(wx, wz, ground);
      rockAt(wx, wz, grid.heights[at], rock);
      const m = land.mountain[at];
      let r = mix(ground[0], rock[0], m);
      let g = mix(ground[1], rock[1], m);
      let b = mix(ground[2], rock[2], m);
      const c = crown[at] * (1 - m * 0.7);
      if (c > 0) {
        const l = Math.min(1, Math.max(0, crownLight[at]));
        r = mix(r, mix(0.09, 0.27, l), c * 0.85);
        g = mix(g, mix(0.088, 0.24, l), c * 0.85);
        b = mix(b, mix(0.06, 0.15, l), c * 0.85);
      }
      r *= land.relief[at];
      g *= land.relief[at];
      b *= land.relief[at];
      const hachure = Math.min(1, hachures[at] * 1.3) * 0.2 * (1 - c * 0.6);
      const line = (Math.min(1, contours.thin[at] * 1.3) * 0.1 + Math.min(1, contours.index[at] * 1.3) * 0.24) * (1 - c * 0.5);
      r = mix(mix(r, INK[0], hachure), UMBER[0], line);
      g = mix(mix(g, INK[1], hachure), UMBER[1], line);
      b = mix(mix(b, INK[2], hachure), UMBER[2], line);
      const luma = r * 0.3 + g * 0.59 + b * 0.11;
      const dim = 0.66;
      out[o] = Math.round(Math.min(1, mix(luma, r, 0.75) * dim) * 255);
      out[o + 1] = Math.round(Math.min(1, mix(luma, g, 0.75) * dim) * 255);
      out[o + 2] = Math.round(Math.min(1, mix(luma, b, 0.75) * dim) * 255);
      const fade = Math.min(smooth(0, 70, wx - area.minX), smooth(0, 70, area.maxX - wx), smooth(0, 60, wz - area.minZ), smooth(0, 60, area.maxZ - wz));
      out[o + 3] = Math.round(fade * 255);
    }
  }
  const path = join(dirname(OUT), 'surround.webp');
  const info = await sharp(out, { raw: { width, height, channels: 4 } }).webp({ quality: 72, alphaQuality: 70, effort: 6 }).toFile(path);
  console.log(`wrote ${path}: ${info.width}x${info.height}, ${(info.size / 1048576).toFixed(2)} MB`);
}

/** Each grace has a bonfire model standing on it. Its pixels should center where the map data says the grace is. */
function reportAlignment(mask) {
  console.log('grace alignment (bonfire render against the map point):');
  for (const grace of MAP.graces) {
    const px = ((grace.x - MIN_X) / (MAX_X - MIN_X)) * W;
    const py = ((grace.z - MIN_Z) / (MAX_Z - MIN_Z)) * H;
    let total = 0;
    let sx = 0;
    let sy = 0;
    const reach = 3 * PPM;
    for (let y = Math.max(0, Math.round(py - reach)); y < Math.min(H, py + reach); y += 1) {
      for (let x = Math.max(0, Math.round(px - reach)); x < Math.min(W, px + reach); x += 1) {
        const value = mask[y * W + x];
        total += value;
        sx += (x + 0.5) * value;
        sy += (y + 0.5) * value;
      }
    }
    const offset = total > 0 ? `${(sx / total - px).toFixed(1)}, ${(sy / total - py).toFixed(1)} px` : 'no bonfire found';
    console.log(`  ${grace.id} ${grace.name}: map point (${px.toFixed(0)}, ${py.toFixed(0)}), bonfire offset ${offset}`);
  }
}

const haveRenders = ['props', 'built', 'bonfire', 'lit', 'plain'].every((name) => existsSync(join(CACHE, `${name}.png`)));
let synthetic = DATA_ONLY;
if (!synthetic && !(REUSE && haveRenders)) {
  try {
    await render();
  } catch (error) {
    console.log(`Chrome could not render the map (${error instanceof Error ? error.message : error}).`);
    console.log('Painting from the map data alone instead. Run this again once Chrome and the dev server work, for the full render.');
    synthetic = true;
  }
}
await paint(synthetic);
