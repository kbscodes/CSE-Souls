import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type LeaderboardEntry, type RealmStatus } from '../api';
import { artUrl } from '../art';
import { CLASSES, type ClassId } from '../../../shared/classes';
import { Avatar } from '../components/Avatar';
import { Icon } from '../components/Icon';
import { ControlsList, HudPreview } from '../components/Hud';
import { Divider, Panel, Reveal, SectionHeading } from '../components/Ornaments';
import { HeroScene } from '../scene/HeroScene';
import { ditherTo15Bit } from '../scene/psx';
import { Vignette, type VignetteKind } from '../scene/Vignette';
import { timeOfDayName, worldPhase } from '../scene/worldClock';
import { useSession } from '../session';
import { PadHints, type PadHint } from '../ui/PadHints';
import '../styles/map-demo.css';

const HINTS: PadHint[] = [
  { button: 'dpad', label: 'Move' },
  { button: 'confirm', label: 'Select' },
  { button: 'scroll', label: 'Scroll' },
];

/**
 * The cards that describe the game are stops for the controller's highlight, so moving down the
 * page walks through them instead of jumping past them to the next button. They are made into
 * items here because the shared Reveal wrapper takes no extra attributes.
 */
const CONTENT_STOPS = '.class-tile, .area, .boss__text, .features > li, .gameplay__panel';

const CLASS_ICONS: Record<ClassId, string> = {
  juggernaut: 'battle-axe',
  duelist: 'katana',
  arcanist: 'wizard-staff',
  ranger: 'bow-arrow',
};

/** The demo's four places, south to north along the one road. The pictures are the closest of the site's paintings. */
const AREAS: Array<{ kind: VignetteKind; name: string; text: string; art: string }> = [
  {
    kind: 'throne',
    name: "Wanderer's Hearth",
    text: 'Every journey starts here: a ring of old columns round a Binary Grace, at the edge of the woods.',
    art: 'land-throne',
  },
  {
    kind: 'forest',
    name: 'Whispering Woods',
    text: 'A lantern-lit road through dark woods, with clearings full of dead servers, carved obelisks and hungry wolves.',
    art: 'land-forest',
  },
  {
    kind: 'citadel',
    name: 'Mistgate',
    text: 'The road ends at a wall of golden mist. Step through, and there is no way back but victory.',
    art: 'land-citadel',
  },
  {
    kind: 'graveyard',
    name: "Hartlof's Arena",
    text: 'Hartlof The Bull, Professor of the Binary Arts, waits inside. Bring friends: the more of you, the harder it fights.',
    art: 'land-graveyard',
  },
];

const ATTACKS = [
  ['Gravity Well', 'It drags everyone in close, then the ground bursts. Sprint out of the pull.'],
  ['Binary Rain', 'Glowing digits fall on every fighter. Keep moving and they miss.'],
  ['Stack Overflow', 'Late in the fight it leaps into the sky and crashes down on one player.'],
];

const FEATURES = [
  ['Binary Dust', 'Kill enemies and animals to collect Binary Dust, then spend it to raise your stats at a Binary Grace.'],
  ['Binary Graces', 'Golden lights along the road and in the clearings. Sit down at one to heal, level up or load another save. Open the map anywhere to travel to the graces you have found.'],
  ['Free sprinting', 'Run as far as you like in the woods. Only inside the boss arena does sprinting cost stamina.'],
  ['Heavy attacks', 'Every weapon has a heavy attack of binary magic. Hold the button to charge it.'],
  ['Healing potions', 'You carry three. Refill them by resting at a Binary Grace.'],
  ['Play together', 'Everyone online is in the same world, in real time.'],
];

/**
 * Hartlof The Bull, painted in code in the same small dithered style as the area cards: a black bull's head
 * with swept horns, white-hot eyes and a crown of binary digits, in gold light. Drawn once.
 */
function HartloffPortrait() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const ctx = canvasRef.current?.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    ctx.imageSmoothingEnabled = false;
    paintHartloff(ctx);
    // The same 15-bit dither as the other cards, so it sits with them.
    const image = ctx.getImageData(0, 0, 160, 240);
    ditherTo15Bit(image);
    ctx.putImageData(image, 0, 0);
  }, []);
  return (
    <span className="vignette">
      <canvas ref={canvasRef} width={160} height={240} aria-hidden="true" />
    </span>
  );
}

function paintHartloff(ctx: CanvasRenderingContext2D): void {
  const W = 160;
  const H = 240;
  const sky = ctx.createLinearGradient(0, 0, 0, H);
  sky.addColorStop(0, '#07040a');
  sky.addColorStop(0.55, '#1a0d10');
  sky.addColorStop(1, '#050304');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, W, H);
  const glow = (x: number, y: number, r: number, color: string) => {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, color);
    g.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = g;
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
  };
  glow(80, 96, 110, 'rgba(255, 196, 110, 0.42)');
  glow(80, 40, 60, 'rgba(170, 120, 255, 0.28)');

  // Faint chalk sums on the dark behind it.
  ctx.font = '7px monospace';
  ctx.fillStyle = 'rgba(232, 226, 210, 0.16)';
  const chalk = ['P(A|B)', 'O(n log n)', 'f(n)=2f(n/2)+n', '0110 1001', 'log2 n', 'a -> b', 'x = x + 1', '1010 0111'];
  chalk.forEach((line, index) => ctx.fillText(line, 6 + (index % 2) * 84, 128 + Math.floor(index / 2) * 26));

  // The crown: a ring of digits floating over the head.
  ctx.save();
  ctx.translate(80, 40);
  ctx.font = 'bold 9px monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (let i = 0; i < 14; i += 1) {
    const angle = (i / 14) * Math.PI * 2;
    const x = Math.cos(angle) * 30;
    const y = Math.sin(angle) * 8;
    ctx.fillStyle = y < 0 ? 'rgba(255, 214, 140, 0.55)' : 'rgba(255, 228, 170, 0.95)';
    ctx.fillText(i % 3 === 0 ? '0' : '1', x, y);
  }
  ctx.restore();
  // The scholar's square plate at the crown's middle.
  ctx.fillStyle = '#d9b66a';
  ctx.beginPath();
  ctx.moveTo(80, 32);
  ctx.lineTo(96, 38);
  ctx.lineTo(80, 44);
  ctx.lineTo(64, 38);
  ctx.closePath();
  ctx.fill();

  const shape = (points: Array<[number, number]>, fill: string | CanvasGradient) => {
    ctx.fillStyle = fill;
    ctx.beginPath();
    points.forEach(([x, y], index) => (index ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
    ctx.fill();
  };
  const mirrored = (points: Array<[number, number]>, fill: string | CanvasGradient) => {
    shape(points, fill);
    shape(points.map(([x, y]) => [160 - x, y] as [number, number]), fill);
  };

  // Shoulders and the mantle over them, then the horns, swept out and up like a crescent.
  shape([[18, 240], [26, 170], [50, 140], [110, 140], [134, 170], [142, 240]], '#060405');
  mirrored([[30, 176], [56, 146], [74, 160], [66, 240], [36, 240]], '#3a0f16');
  mirrored([[34, 182], [40, 178], [44, 240], [38, 240]], '#c9a04f');
  const horn = ctx.createLinearGradient(0, 74, 0, 14);
  horn.addColorStop(0, '#9c8f78');
  horn.addColorStop(0.45, '#eee3c8');
  horn.addColorStop(1, '#ffcf6e');
  mirrored([[58, 74], [40, 72], [22, 62], [10, 44], [8, 24], [16, 38], [28, 50], [44, 58], [60, 62]], horn);
  mirrored([[8, 24], [6, 12], [12, 30]], '#ffd27a');
  // Glowing bands etched round each horn.
  ctx.strokeStyle = 'rgba(255, 214, 120, 0.85)';
  ctx.lineWidth = 1;
  for (const [x, y, dx, dy] of [[22, 58, 5, -8], [14, 46, 6, -5], [138, 58, -5, -8], [146, 46, -6, -5]]) {
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + dx, y + dy);
    ctx.stroke();
  }
  // The head: broad brow, long face, heavy muzzle.
  const head: Array<[number, number]> = [[56, 62], [104, 62], [112, 80], [104, 104], [98, 150], [88, 166], [72, 166], [62, 150], [56, 104], [48, 80]];
  // Gold light catching the edge of the head, from the glow behind it.
  ctx.save();
  ctx.shadowColor = 'rgba(255, 190, 100, 0.8)';
  ctx.shadowBlur = 6;
  shape(head, '#0a0708');
  ctx.restore();
  ctx.strokeStyle = 'rgba(255, 200, 120, 0.35)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  head.forEach(([x, y], index) => (index ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  ctx.closePath();
  ctx.stroke();
  mirrored([[48, 80], [36, 86], [44, 96], [56, 94]], '#0a0708');
  shape([[66, 146], [94, 146], [92, 164], [68, 164]], '#120c0d');
  // Glowing circuit lines down the face.
  ctx.strokeStyle = 'rgba(120, 230, 255, 0.7)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(80, 64);
  ctx.lineTo(80, 84);
  ctx.lineTo(72, 92);
  ctx.lineTo(72, 120);
  ctx.moveTo(80, 84);
  ctx.lineTo(88, 92);
  ctx.lineTo(88, 124);
  ctx.moveTo(64, 70);
  ctx.lineTo(70, 76);
  ctx.moveTo(96, 70);
  ctx.lineTo(90, 76);
  ctx.stroke();
  // White-hot eyes.
  for (const x of [64, 96]) {
    glow(x, 92, 10, 'rgba(255, 236, 170, 0.9)');
    ctx.fillStyle = '#fffbe8';
    ctx.fillRect(x - 3, 91, 6, 2);
  }
  // Breath, and gold light rising off the stole.
  glow(80, 172, 22, 'rgba(255, 214, 150, 0.18)');
  ctx.font = '6px monospace';
  for (let i = 0; i < 18; i += 1) {
    ctx.fillStyle = `rgba(255, 214, 120, ${0.25 + (i % 4) * 0.12})`;
    ctx.fillText(i % 2 ? '1' : '0', 38 + ((i * 37) % 84), 236 - ((i * 23) % 60));
  }
}

function useServerStats(): RealmStatus | null {
  const [status, setStatus] = useState<RealmStatus | null>(null);
  useEffect(() => {
    let active = true;
    const load = () =>
      api.realm().then(
        (result) => active && setStatus(result),
        () => undefined,
      );
    void load();
    const timer = window.setInterval(load, 30_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);
  return status;
}

function StatsStrip() {
  const status = useServerStats();
  const [timeOfDay, setTimeOfDay] = useState(() => timeOfDayName(worldPhase()));
  useEffect(() => {
    const timer = window.setInterval(() => setTimeOfDay(timeOfDayName(worldPhase())), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <dl className="stats-strip">
      <div>
        <dt>In-game time</dt>
        <dd>{timeOfDay}</dd>
      </div>
      <div>
        <dt>Players online</dt>
        <dd>{status ? status.online.toLocaleString() : '–'}</dd>
      </div>
      <div>
        <dt>Registered players</dt>
        <dd>{status ? status.registered.toLocaleString() : '–'}</dd>
      </div>
      <div>
        <dt>Boss kills</dt>
        <dd>{status ? status.bossKills.toLocaleString() : '–'}</dd>
      </div>
    </dl>
  );
}

function TopPlayers() {
  const [entries, setEntries] = useState<LeaderboardEntry[] | null>(null);
  useEffect(() => {
    api.leaderboard('boss_kills', 5, 0).then(
      (result) => setEntries(result.entries),
      () => setEntries([]),
    );
  }, []);

  if (entries === null) return <p className="muted center">Loading…</p>;
  if (entries.length === 0) {
    return <p className="muted center">No players yet. You could be the first.</p>;
  }
  return (
    <ol className="top-list">
      {entries.map((entry) => (
        <li key={entry.username}>
          <span className="top-list__rank">{entry.rank}</span>
          <Avatar url={entry.avatarUrl} name={entry.username} size={40} />
          <Link to={`/players/${entry.username}`} className="top-list__name">{entry.username}</Link>
          <span className="top-list__stat">
            {entry.bossKills.toLocaleString()} <small>boss kills</small>
          </span>
          <span className="top-list__stat top-list__stat--optional">Level {entry.level}</span>
        </li>
      ))}
    </ol>
  );
}

export function HomePage() {
  const { user } = useSession();
  const logo = artUrl('logo');
  const page = useRef<HTMLDivElement>(null);

  useEffect(() => {
    page.current?.querySelectorAll(CONTENT_STOPS).forEach((element) => element.setAttribute('data-pad-item', ''));
  }, []);

  return (
    <div ref={page} className="home">
      <section className="hero">
        <HeroScene className="hero__scene" />
        <div className="hero__veil" />
        <div className="hero__content">
          <p className="eyebrow hero__eyebrow">A co-op dark fantasy RPG you play in your browser</p>
          {logo ? (
            <h1 className="hero__logo"><img src={logo} alt="CSE Souls" /></h1>
          ) : (
            <h1 className="hero__title"><span>CSE Souls</span></h1>
          )}
          <Divider className="hero__divider" />
          <p className="hero__tagline">
            Run the dark woods, level up, and bring down Hartlof The Bull with everyone online.
          </p>
          <div className="hero__actions">
            {user ? (
              <>
                <Link className="btn btn--primary btn--large" to="/play" data-pad-default>Play Now</Link>
                <Link className="btn btn--large" to="/character">My Character</Link>
              </>
            ) : (
              <>
                <Link className="btn btn--primary btn--large" to="/register" data-pad-default>Create Account</Link>
                <Link className="btn btn--large" to="/login">Log In</Link>
              </>
            )}
          </div>
        </div>
        <StatsStrip />
      </section>

      <section className="section">
        <SectionHeading eyebrow="Classes" title="Choose how you fight">
          Four classes, each with its own weapon and starting stats. Customize how yours looks.
        </SectionHeading>
        <ul className="classes">
          {CLASSES.map((item, index) => (
            <Reveal as="li" key={item.id} delay={index * 70} className="class-tile">
              {artUrl(`class-${item.id}`) ? (
                <img className="class-tile__art" src={artUrl(`class-${item.id}`)} alt="" loading="lazy" />
              ) : (
                <span className="class-tile__icon"><Icon name={CLASS_ICONS[item.id]} /></span>
              )}
              <h3>{item.name}</h3>
              <p className="class-tile__weapon">{item.weaponType}</p>
              <p>{item.summary}</p>
            </Reveal>
          ))}
        </ul>
      </section>

      <section className="section section--world">
        <SectionHeading eyebrow="The World" title="One road. One boss.">
          A small wood with one straight road north, shared with every player online.
        </SectionHeading>
        <ol className="areas areas--four">
          {AREAS.map((area, index) => (
            <Reveal as="li" key={area.kind} delay={index * 70} className="area">
              <Vignette kind={area.kind} art={area.art} />
              <span className="area__number">{index + 1}</span>
              <div className="area__caption">
                <h3>{area.name}</h3>
                <p>{area.text}</p>
              </div>
            </Reveal>
          ))}
        </ol>
      </section>

      <section className="section section--boss">
        <div className="boss">
          <Reveal className="boss__art">
            <HartloffPortrait />
          </Reveal>
          <Reveal className="boss__text">
            <p className="eyebrow">The Final Boss</p>
            <h2>Hartlof The Bull</h2>
            <p className="lede">
              Professor of the Binary Arts: a huge black bull with glowing horns and a crown of
              spinning digits. Walk through the golden mist to face it. Every player inside the
              arena fights it together, and each one makes it tougher. When it falls, it comes back
              one minute later.
            </p>
            <ul className="attacks">
              {ATTACKS.map(([name, text]) => (
                <li key={name}>
                  <strong>{name}</strong>
                  <span>{text}</span>
                </li>
              ))}
            </ul>
            <p className="boss__warning">At half health it rears up, and new attacks begin.</p>
          </Reveal>
        </div>
        <Reveal className="bossbar">
          <p className="bossbar__name">Hartlof The Bull</p>
          <div className="bossbar__track"><span /></div>
        </Reveal>
      </section>

      <section className="section">
        <SectionHeading eyebrow="Gameplay" title="How it plays">
          The game is still in development. Right now you can create a character, explore the world with
          other players, hunt its animals for Binary Dust and open chests.
        </SectionHeading>
        <div className="gameplay">
          <Reveal>
            <ul className="features">
              {FEATURES.map(([name, text]) => (
                <li key={name}>
                  <h3>{name}</h3>
                  <p>{text}</p>
                </li>
              ))}
            </ul>
          </Reveal>
          <Reveal>
            <Panel className="gameplay__panel">
              <HudPreview />
              <Divider />
              <ControlsList />
            </Panel>
          </Reveal>
        </div>
      </section>

      <section className="section section--top">
        <SectionHeading eyebrow="Leaderboard" title="Top players" />
        <Reveal className="top">
          <Panel>
            <TopPlayers />
            <div className="center top__more">
              <Link className="btn btn--small" to="/leaderboard">See Full Leaderboard</Link>
            </div>
          </Panel>
        </Reveal>
      </section>

      <section className="closing">
        <p className="closing__line">Ready to play?</p>
        <Link className="btn btn--primary btn--large" to={user ? '/play' : '/register'}>
          {user ? 'Play Now' : 'Create Account'}
        </Link>
      </section>
      <PadHints hints={HINTS} />
    </div>
  );
}
