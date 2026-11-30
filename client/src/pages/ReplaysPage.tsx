import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { replayFrameIndex, type BossReplay, type ReplaySummary } from '../../../shared/replay';
import { MAP } from '../../../shared/mapData';
import { ReplayScene } from '../game/ReplayScene';
import '../styles/replays.css';

const time = (ms: number) => `${Math.floor(ms / 60000)}:${Math.floor(ms / 1000 % 60).toString().padStart(2, '0')}`;
const outcomes = { victory: 'Boss defeated', reset: 'Encounter reset', limit: 'Recording limit reached' };

async function get<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal, credentials: 'same-origin' });
  if (!response.ok) throw new Error(response.status === 401 ? 'Please log in to view replays.' : 'Unable to load this replay. It may have expired; refresh the list.');
  return response.json() as Promise<T>;
}

function Viewer({ replay }: { replay: BossReplay }) {
  const host = useRef<HTMLDivElement>(null);
  const position = useRef(0);
  const running = useRef(false);
  const rate = useRef(1);
  const [ms, setMs] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!host.current) return;
    let scene: ReplayScene;
    try { scene = new ReplayScene(host.current, replay); }
    catch { setError('The replay viewer needs WebGL. Try enabling hardware acceleration in your browser.'); return; }
    let stopped = false, loaded = false, frame = 0, previous = performance.now(), lastUi = 0;
    void scene.load().then(() => {
      if (!stopped) { loaded = true; setReady(true); }
    }).catch(() => { if (!stopped) setError('Some replay models could not load. Reload this page to try again.'); });
    const draw = (now: number) => {
      if (stopped) return;
      if (loaded && running.current) {
        position.current = Math.min(replay.durationMs, position.current + Math.min(now - previous, 100) * rate.current);
        if (position.current >= replay.durationMs) { running.current = false; setPlaying(false); }
      }
      previous = now;
      if (loaded) scene.draw(position.current);
      if (now - lastUi > 100) { setMs(position.current); lastUi = now; }
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => { stopped = true; cancelAnimationFrame(frame); scene.dispose(); };
  }, [replay]);
  const snapshot = replay.frames[replayFrameIndex(replay.frames, ms)];
  const events = replay.events.filter((e) => e.ms <= ms && e.ms > ms - 4000).slice(-5);
  const name = (id: number) => replay.participants.find((p) => p.id === id)?.username ?? 'Player';
  return <section aria-label="Boss replay viewer">
    <h2>{replay.bossName}</h2>
    <p>{outcomes[replay.outcome]} · {new Date(replay.startedAt).toLocaleString()}</p>
    {replay.mapVersion !== MAP.version && <p role="status">This encounter used an older map. The scenery may differ.</p>}
    {error && <p role="alert">{error}</p>}
    {!ready && !error && <p role="status">Loading the arena and characters…</p>}
    <div className="replay-scene" ref={host} aria-label="3D spectator view. Drag to rotate, right-drag to pan, scroll to zoom." />
    <p>Drag to rotate · Right-drag to pan · Scroll to zoom</p>
    <div className="replay-controls">
      <button className="btn btn--primary" disabled={!ready} onClick={() => {
        if (position.current >= replay.durationMs) position.current = 0;
        running.current = !running.current; setPlaying(running.current);
      }}>{playing ? 'Pause' : ms >= replay.durationMs ? 'Play again' : 'Play'}</button>
      <label>Playback speed <select value={speed} onChange={(e) => { const value = Number(e.target.value); rate.current = value; setSpeed(value); }}>
        {[0.25, 0.5, 1, 2].map((value) => <option key={value} value={value}>{value}×</option>)}
      </select></label>
      <output>{time(ms)} / {time(replay.durationMs)}</output>
      <input aria-label="Replay timeline" type="range" min={0} max={replay.durationMs} step={33} value={ms}
        onChange={(e) => { position.current = Number(e.target.value); setMs(position.current); }} />
    </div>
    {snapshot && <div className="replay-stats">
      <div><strong>Boss health: {Math.max(0, Math.ceil(snapshot.hp))} / {replay.maxHealth}</strong>
        <progress aria-label="Boss health" value={Math.max(0, snapshot.hp)} max={replay.maxHealth} />
      </div>
      {snapshot.players.map((p) => <span key={p[0]}>{name(p[0])}: {Math.max(0, Math.ceil(p[12]))} HP{p[17] > 0 ? ' · Fallen' : ''}</span>)}
    </div>}
    <ul className="replay-events" aria-label="Recent combat events">{events.map(({ ms: at, event }, i) => {
      let label: string = event.k;
      if ('dmg' in event) label += ` · ${Math.round(event.dmg)} damage`;
      if ('by' in event) label = `${name(event.by)} · ${label}`;
      return <li key={`${at}-${i}`}>{time(at)} · {label}</li>;
    })}</ul>
  </section>;
}

export default function ReplaysPage() {
  const [params] = useSearchParams();
  const id = params.get('id');
  const [list, setList] = useState<ReplaySummary[]>([]);
  const [replay, setReplay] = useState<BossReplay | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError(''); setReplay(null);
    const load = async () => {
      if (id) {
        const data = await get<BossReplay>(`/api/replays/${encodeURIComponent(id)}`, controller.signal);
        if (data.version !== 1 || !data.frames.length) throw new Error('This replay format is not supported.');
        if (!controller.signal.aborted) setReplay(data);
      } else {
        const data = await get<ReplaySummary[]>('/api/replays', controller.signal);
        if (!controller.signal.aborted) setList(data);
      }
    };
    void load().catch((e: Error) => { if (!controller.signal.aborted) setError(e.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [id, refresh]);
  return <div className="page replays-page">
    <h1>Boss Replays</h1>
    <p>Watch recent shared encounters with the Great Bull. Fights are saved after the boss falls or resets.</p>
    <div className="replay-controls"><Link className="btn btn--ghost" to="/play">Return to game</Link>
      {id ? <Link className="btn btn--ghost" to="/replays">All replays</Link> : <button className="btn btn--ghost" onClick={() => setRefresh((n) => n + 1)}>Refresh</button>}
    </div>
    {loading && <p role="status">Loading replays…</p>}
    {error && <p role="alert">{error}</p>}
    {replay && <Viewer key={id} replay={replay} />}
    {!id && !loading && !error && (list.length ? <div className="replay-list">{list.map((item) =>
      <Link className="replay-card" key={item.id} to={`/replays?id=${item.id}`}>
        <strong>{item.bossName} · {outcomes[item.outcome]}</strong>
        <span>{new Date(item.startedAt).toLocaleString()} · {time(item.durationMs)}</span>
        <span>{item.participants.join(', ')}</span>
      </Link>)} </div> : <p>No boss fights have been recorded yet. Challenge Cinderhorn, then return here once the encounter ends.</p>)}
  </div>;
}
