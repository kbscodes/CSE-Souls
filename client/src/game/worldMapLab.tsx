import '@fontsource/cinzel/400.css';
import '@fontsource/cinzel/600.css';
import '@fontsource/cinzel/700.css';
import '@fontsource/eb-garamond/400.css';
import '@fontsource/eb-garamond/500.css';
import '../styles/base.css';
import '../styles/components.css';
import '../styles/pages.css';
import '../styles/pad.css';
import '../styles/menus.css';
import { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { MAP } from '../../../shared/mapData';
import type { PlayerInfo } from '../../../shared/protocol';
import { GraceMenu } from '../components/GraceMenu';
import { WorldMap, WorldMapLegend } from '../components/WorldMap';
import type { MapView } from './GameClient';

/*
 * Development page for the map screen and the grace menu, at /worldmap-lab.html on the Vite dev server.
 * URL options: screen=map|grace, lit=<grace ids, comma separated> (all by default), here=<grace id>.
 */

const params = new URLSearchParams(location.search);
const lit = params.get('lit')?.split(',').map(Number).filter(Number.isFinite) ?? MAP.graces.map((grace) => grace.id);
const here = Number(params.get('here') ?? 101);
const others: MapView['others'] = Array.from({ length: 24 }, (_, i) => ({
  x: Math.sin(i * 2.3) * 6,
  z: 80 - i * 7.5,
  name: `demo_player_${i + 1}`,
}));
const view = (): MapView => ({ me: { x: 1.5, z: 40, yaw: Math.PI }, others });

const me = {
  id: 1,
  username: 'demo_viewer',
  avatarUrl: null,
  classId: 'duelist',
  appearance: { variant: 0 },
  level: 12,
  stats: { health: 12, stamina: 11, arcane: 8, strength: 10, dexterity: 12, speed: 9 },
} as unknown as PlayerInfo;

function Lab() {
  const back = useRef<(() => boolean) | null>(null);
  const [chosen, setChosen] = useState<number | null>(null);
  if (params.get('screen') === 'grace') {
    return (
      <div className="grace-screen" data-pad-scope="grace">
        <GraceMenu
          grace={here}
          me={me}
          dust={4200}
          backRef={back}
          onUpgrade={() => undefined}
          onStand={() => undefined}
        />
      </div>
    );
  }
  return (
    <div className="map-screen" data-pad-scope="map">
      <div className="map-screen__card">
        <header className="map-screen__head">
          <h1 className="menu-title">Map</h1>
          <button type="button" className="btn btn--small">Close</button>
        </header>
        <WorldMap
          view={view}
          lit={lit}
          here={here}
          selected={chosen}
          onSelect={setChosen}
          onPick={(grace) => console.log('travel to', grace)}
        />
        <div className="map-travel" role="status">
          <p className="map-travel__hint">{chosen === null ? 'Nothing chosen.' : `Chosen: grace ${chosen}`}</p>
        </div>
        <WorldMapLegend />
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <MemoryRouter>
    <Lab />
  </MemoryRouter>,
);
