/**
 * The demo world's fixed places, placed by hand: the spawn clearing, the one straight road north, the side
 * clearings in the woods, every Binary Grace, and Hartlof The Bull's walled arena with its fog gate.
 *
 * tools/build-map.mjs reads this file and generates shared/mapData.ts from it (trees, props, colliders and
 * everything else that is scattered). The game reads the arena and the fog gate from here directly, so the
 * walls, the mist and the rules always agree. Change a number here, then run the map generator again.
 *
 * Directions: +x is east and +z is south, so north is -z. A yaw faces (sin yaw, cos yaw): yaw 0 faces south,
 * yaw PI faces north. The road runs straight north along x = 0, from the spawn to the arena's fog gate.
 *
 * Only plain data lives here, with type-only imports, so the map generator can load it with tsx.
 */
import type { MapBounds, MapCamp, MapChest, MapGrace, MapZone } from './mapTypes.js';

/** MAP.version for this layout. Browsers on an older map reload once when they see a newer one. */
export const LAYOUT_MAP_VERSION = 4;

/** The world's hard edge (collision clamps here). The woods edge below keeps players well inside it. */
export const BOUNDS: MapBounds = { minX: -84, maxX: 84, minZ: -172, maxZ: 124 };

/** New characters appear within radius of this point, around the first grace. */
export const SPAWN = { x: 0, z: 96, radius: 7 } as const;

/** The road: one straight line from the spawn clearing to the apron in front of the fog gate. x, z pairs. */
export const ROAD: readonly number[] = [0, 90, 0, 60, 0, 30, 0, 0, 0, -30, 0, -60, 0, -90];
/** Painted width of the road, in meters. Trees keep ROAD_CLEAR meters from its centre line. */
export const ROAD_WIDTH = 6;
export const ROAD_CLEAR = 7;

/** Footpaths from the road to each side clearing, for the ground painter and the tree scatter. x, z pairs. */
export const TRAILS: readonly (readonly number[])[] = [
  // West, to the Fallen Server Grove.
  [0, 46, -14, 45, -30, 42, -44, 40],
  // East, to Obelisk Hollow.
  [0, 16, 14, 15, 30, 12, 44, 11],
  // West, to the Forgotten Camp.
  [0, -38, -14, -39, -30, -41, -42, -43],
  // East, to the Sentinel Tower.
  [0, -50, 14, -51, 28, -53, 42, -55],
];
/** Trees keep this far from a trail's centre line. */
export const TRAIL_CLEAR = 3.5;

/** Open ground that the tree scatter must keep out of. Each one is a circle. */
export interface Clearing {
  /** Not shown to players. For the generator's comments and the map lab. */
  name: string;
  x: number;
  z: number;
  radius: number;
}

export const CLEARINGS: readonly Clearing[] = [
  { name: 'spawn', x: 0, z: 96, radius: 20 },
  { name: 'grove', x: -48, z: 44, radius: 16 },
  { name: 'hollow', x: 46, z: 11, radius: 16 },
  { name: 'cairn', x: -6, z: -16, radius: 9 },
  { name: 'camp', x: -46, z: -46, radius: 14 },
  { name: 'tower', x: 46, z: -58, radius: 14 },
  { name: 'apron', x: 0, z: -82, radius: 16 },
];

/**
 * Where the woods close in: an open chain of points (x, z pairs) from the arena wall on the east side, round the
 * south past the spawn, back to the arena wall on the west side. The arena's own wall closes the loop in the
 * north. Players can only walk inside this chain and inside the arena. The generator turns each segment into a
 * solid edge hidden in thick trees; the woods outside it are scenery only.
 */
export const WOODS_EDGE: readonly number[] = [
  14, -99, 26, -86, 61, -70, 66, -38, 68, 22, 66, 72, 52, 104, 34, 118,
  -34, 118, -52, 104, -66, 72, -68, 22, -66, -38, -61, -70, -26, -86, -14, -99,
];

/**
 * Hartlof The Bull's arena: a ring wall round open ground. A living player inside radius is in the arena (the wall
 * stops anyone standing further out), and the boss never takes its centre further than leash from the middle.
 */
export const ARENA = {
  x: 0,
  z: -130,
  /** Inside this distance from the centre is "in the arena". The wall's centre line is here too. */
  radius: 34,
  /** Where the wall's centre line runs. Nothing solid may stand nearer than leash + 3.2 m (the boss's body). */
  wallRadius: 34,
  /** The boss's centre stays within this of the arena centre. Matches the bull_boss leash in shared/creatures.ts. */
  leash: 26,
} as const;

/**
 * The one way in: an opening in the arena wall filled with golden mist while the boss lives. The mist is a slab
 * centred on (x, z), halfWidth to either side along the wall and halfDepth deep. (nx, nz) is the unit vector
 * pointing out of the arena, toward the road. The wall's two posts stand just past halfWidth on either side.
 */
export const FOG_GATE = {
  x: 0,
  z: -96,
  nx: 0,
  nz: 1,
  halfWidth: 3.5,
  halfDepth: 0.6,
} as const;

/** Where a player who travels to the boss grace during a fight arrives: just inside the gate, facing in. */
export const ARENA_ARRIVAL = {
  x: 0,
  z: -101,
  yaw: Math.PI,
  /** Arrivals are spread this far to either side of x, so a group doesn't stack up. */
  spread: 3,
} as const;

/** Grace ids are saved per character. The demo's are new numbers, so old saves from the big map can't light them. */
export const SPAWN_GRACE_ID = 101;
/** The grace inside the arena. It only lights by defeating the boss, and only works while the boss is down. */
export const BOSS_GRACE_ID = 109;
/** Where someone whose last grace is the boss grace comes back, while the boss is alive: just outside the gate. */
export const BOSS_GRACE_FALLBACK_ID = 108;

export const GRACES: readonly MapGrace[] = [
  { id: 101, x: 0, z: 96, name: "Wanderer's Hearth" },
  { id: 102, x: 6, z: 52, name: 'Lantern Way' },
  { id: 103, x: -44, z: 38, name: 'Fallen Server Grove' },
  { id: 104, x: 46, z: 11, name: 'Obelisk Hollow' },
  { id: 105, x: -6, z: -16, name: 'Hollow Cairn' },
  { id: 106, x: -42, z: -42, name: 'Forgotten Camp' },
  { id: 107, x: 42, z: -54, name: 'Sentinel Tower' },
  { id: 108, x: 9, z: -76, name: 'Mistgate Vigil' },
  { id: 109, x: 0, z: -154, name: "Hartlof's Lectern", boss: true },
];

/** Chest ids are saved per character too, so these are new numbers. */
export const CHESTS: readonly MapChest[] = [
  { id: 21, x: -55, z: 47, yaw: 1.2, dust: 40 },
  { id: 22, x: 55, z: 17, yaw: -1.2, dust: 50 },
  { id: 23, x: -53, z: -51, yaw: 0.8, dust: 60 },
  { id: 24, x: 8, z: -158, yaw: -0.3, dust: 150, model: 'chest_gilded' },
];

/**
 * Creatures. Hunters stay 18 m or more from every grace and well away from the road, so the way to the boss is
 * safe and the side clearings are where the fights are. The boss's camp is the arena's centre.
 */
export const CAMPS: readonly MapCamp[] = [
  { kind: 'deer', x: -22, z: 72, count: 3, radius: 10 },
  { kind: 'fox', x: 22, z: 78, count: 2, radius: 8 },
  { kind: 'stag', x: -26, z: 14, count: 1, radius: 8 },
  { kind: 'deer', x: -30, z: -14, count: 3, radius: 9 },
  { kind: 'fox', x: 30, z: -28, count: 1, radius: 8 },
  { kind: 'wolf', x: -56, z: 22, count: 3, radius: 6 },
  { kind: 'wolf', x: 56, z: 30, count: 3, radius: 5 },
  { kind: 'wolf', x: -52, z: -64, count: 3, radius: 5 },
  { kind: 'bull', x: 58, z: -38, count: 1, radius: 4 },
  { kind: 'bull_boss', x: ARENA.x, z: ARENA.z, count: 1, radius: 2 },
];

/** Areas, for fog and light, footstep sounds and the map's labels. The rectangles may overlap; nearest wins. */
export const ZONES: readonly MapZone[] = [
  { name: "Wanderer's Hearth", minX: -84, maxX: 84, minZ: 72, maxZ: 124, fogNear: 22, fogFar: 90 },
  { name: 'Whispering Woods', minX: -84, maxX: 84, minZ: -66, maxZ: 72, fogNear: 10, fogFar: 58 },
  { name: 'Mistgate', minX: -84, maxX: 84, minZ: -96, maxZ: -66, fogNear: 14, fogFar: 70 },
  { name: "Hartlof's Arena", minX: -84, maxX: 84, minZ: -172, maxZ: -96, fogNear: 30, fogFar: 120 },
];

/**
 * The hand-placed structures. The generator turns each kind into props and colliders (and procedural relics for
 * the glowing computer-science pieces); see SPEC.md for what each kind is made of.
 * - pillarRing: a ring of old columns, radius 15 * scale, with a gap where the front faces.
 * - arch / brokenArch: a gothic arch, or a half-fallen one, standing across the way the front faces.
 * - statue: a statue on a plinth, facing the front. fallenStatue: the same lying toppled, with rubble.
 * - obelisk: a tall dark stone needle carved with glowing binary. monolith: a black slab like a server rack,
 *   with rows of glowing lights. fallenMonolith: one that has tipped over.
 * - runeCircle: standing stones round a glowing rune disc on the ground, radius 5 * scale.
 * - camp: a cold campfire with logs, crates, barrels and a weapon rack.
 * - lantern: an iron post with a small flame. brazier: a standing fire bowl.
 * - graves: a small cluster of gravestones and candles.
 * - tower: a ruined round tower stump with rubble. ruinWall: a broken stretch of wall.
 * - shrine: a small arch with candles and a skull, facing the front.
 * - cart: an abandoned cart with crates.
 * - chalkboard: the professor's giant broken slate board, covered in glowing chalk, facing the front.
 */
export type StructureKind =
  | 'pillarRing'
  | 'arch'
  | 'brokenArch'
  | 'statue'
  | 'fallenStatue'
  | 'obelisk'
  | 'monolith'
  | 'fallenMonolith'
  | 'runeCircle'
  | 'camp'
  | 'lantern'
  | 'brazier'
  | 'graves'
  | 'tower'
  | 'ruinWall'
  | 'shrine'
  | 'cart'
  | 'chalkboard';

export interface Structure {
  kind: StructureKind;
  x: number;
  z: number;
  /** The way its front faces: (sin yaw, cos yaw). */
  yaw: number;
  scale: number;
}

const HALF_TURN = Math.PI;
const QUARTER_TURN = Math.PI / 2;

export const STRUCTURES: readonly Structure[] = [
  // Wanderer's Hearth: a ring of columns round the first grace, opening north onto the road under a tall arch.
  { kind: 'pillarRing', x: 0, z: 96, yaw: HALF_TURN, scale: 1 },
  { kind: 'arch', x: 0, z: 78, yaw: 0, scale: 1.9 },
  { kind: 'statue', x: 0, z: 113, yaw: HALF_TURN, scale: 1.4 },
  { kind: 'brazier', x: -7, z: 107, yaw: 0, scale: 1.2 },
  { kind: 'brazier', x: 7, z: 107, yaw: 0, scale: 1.2 },
  { kind: 'ruinWall', x: -17, z: 109, yaw: 0.5, scale: 1 },
  { kind: 'ruinWall', x: 18, z: 107, yaw: -0.6, scale: 1 },
  { kind: 'cart', x: 15, z: 86, yaw: 2.2, scale: 1 },

  // Lanterns down the road, every 16 m on alternating sides.
  { kind: 'lantern', x: 4.2, z: 70, yaw: -QUARTER_TURN, scale: 1 },
  { kind: 'lantern', x: -4.2, z: 54, yaw: QUARTER_TURN, scale: 1 },
  { kind: 'lantern', x: 4.2, z: 38, yaw: -QUARTER_TURN, scale: 1 },
  { kind: 'lantern', x: -4.2, z: 22, yaw: QUARTER_TURN, scale: 1 },
  { kind: 'lantern', x: 4.2, z: 6, yaw: -QUARTER_TURN, scale: 1 },
  { kind: 'lantern', x: -4.2, z: -10, yaw: QUARTER_TURN, scale: 1 },
  { kind: 'lantern', x: 4.2, z: -26, yaw: -QUARTER_TURN, scale: 1 },
  { kind: 'lantern', x: -4.2, z: -42, yaw: QUARTER_TURN, scale: 1 },
  { kind: 'lantern', x: 4.2, z: -58, yaw: -QUARTER_TURN, scale: 1 },

  // Along the road.
  { kind: 'shrine', x: 10, z: 34, yaw: -QUARTER_TURN, scale: 1 },
  { kind: 'obelisk', x: -8, z: 30, yaw: 0.4, scale: 1 },
  { kind: 'fallenStatue', x: 10, z: 18, yaw: 1.1, scale: 1.2 },
  { kind: 'monolith', x: 8, z: -13, yaw: -0.3, scale: 1 },
  { kind: 'brokenArch', x: 0, z: -30, yaw: 0, scale: 1.7 },
  { kind: 'graves', x: -11, z: -60, yaw: 0.2, scale: 1 },

  // Fallen Server Grove: dead server monoliths in a broken ring.
  { kind: 'monolith', x: -39, z: 43, yaw: 1.3, scale: 1.1 },
  { kind: 'monolith', x: -44, z: 52, yaw: 0.4, scale: 1 },
  { kind: 'monolith', x: -54, z: 52, yaw: -0.5, scale: 1.2 },
  { kind: 'monolith', x: -58, z: 42, yaw: -1.4, scale: 0.9 },
  { kind: 'fallenMonolith', x: -51, z: 34, yaw: 2.0, scale: 1.1 },

  // Obelisk Hollow: four obelisks round a rune circle, with the grace in the middle.
  { kind: 'runeCircle', x: 46, z: 11, yaw: 0, scale: 1 },
  { kind: 'obelisk', x: 38, z: 19, yaw: 0.3, scale: 1.1 },
  { kind: 'obelisk', x: 54, z: 19, yaw: -0.4, scale: 1.3 },
  { kind: 'obelisk', x: 54, z: 3, yaw: 2.6, scale: 1 },
  { kind: 'obelisk', x: 38, z: 3, yaw: -2.4, scale: 0.9 },

  // Forgotten Camp.
  { kind: 'camp', x: -49, z: -49, yaw: 0.6, scale: 1 },
  { kind: 'ruinWall', x: -36, z: -54, yaw: 0.4, scale: 1 },
  { kind: 'fallenStatue', x: -55, z: -37, yaw: 2.3, scale: 1 },

  // Sentinel Tower.
  { kind: 'tower', x: 53, z: -64, yaw: 0.3, scale: 1.2 },
  { kind: 'graves', x: 35, z: -66, yaw: -0.3, scale: 1 },
  { kind: 'ruinWall', x: 56, z: -50, yaw: -1, scale: 1 },

  // Lone pieces deep in the woods, to be stumbled on.
  { kind: 'obelisk', x: -24, z: 64, yaw: 2, scale: 0.8 },
  { kind: 'monolith', x: 28, z: 56, yaw: -0.8, scale: 0.9 },
  { kind: 'runeCircle', x: -24, z: 6, yaw: 0, scale: 0.7 },
  { kind: 'obelisk', x: 24, z: -36, yaw: 1, scale: 0.9 },
  { kind: 'fallenMonolith', x: -26, z: -70, yaw: 0.3, scale: 1 },
  { kind: 'shrine', x: 30, z: 36, yaw: -2, scale: 0.9 },

  // Mistgate: fires and two watching statues before the arena's gate.
  { kind: 'brazier', x: -7, z: -90, yaw: 0, scale: 1.3 },
  { kind: 'brazier', x: 7, z: -90, yaw: 0, scale: 1.3 },
  { kind: 'statue', x: -11, z: -84, yaw: 0, scale: 1.3 },
  { kind: 'statue', x: 11, z: -84, yaw: 0, scale: 1.3 },

  // Inside the arena, against the north wall, facing the gate.
  { kind: 'chalkboard', x: 0, z: -162.5, yaw: 0, scale: 1 },
];
