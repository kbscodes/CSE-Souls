import { HeavyId } from '../../../../shared/combat';
import { IMPACT_EMBER, IMPACT_FRAME, type ImpactFrame } from '../impactFrames';

/*
 * The dithered impact frames for your own heavy hits (SPEC2.md section 3.9). Played by GameClient through
 * psx.impact.play(frames, { accent, focus }), which already does nothing when the Impact frames setting is off and
 * turns every sequence into one soft dim under prefers-reduced-motion.
 *
 * PHOTOSENSITIVITY (same counting as impactFrames.ts: the scene is dark, so threshold/edge frames read dark and
 * inverted/flash frames read bright). Each sequence is at most 0.35 s, has at most two dark-to-bright flips in its
 * first 0.3 s, and nothing flips after 0.3 s:
 *   Crescent Bit   black, split (dark), one inverted beat (bright), still dark hold: 1 flip, 0.27 s.
 *   Bitquake full  flash + inverted (bright), black-on-white edge (bright), accent fading (dark): 1 flip, 0.27 s.
 *   Piercing Bit   flash (bright), tight lines (dark), inverted (bright), accent release: 2 flips inside 0.12 s.
 */

const F = IMPACT_FRAME;
/** The crescent's pale cyan, burning through the black and white. */
const CRESCENT_ACCENT = 0x9fe8ff;
const PIERCE_ACCENT = 0x9fe8ff;
/** The hammer's ember, a little warmer than the critical's so the slam reads as its own. */
const QUAKE_ACCENT = IMPACT_EMBER;

/** The katana's wave cutting through: a near-level slice with one side inverted, one inverted beat, a dead-still hold. */
const CRESCENT: readonly ImpactFrame[] = [
  { look: 'flash', seconds: F, invert: true },
  { look: 'edge', seconds: 2 * F, split: -8, shake: 2, accent: true },
  { look: 'inverted', seconds: F, split: -8, shake: 2 },
  { look: 'accent', seconds: 0.12, accent: true, still: true },
  { look: 'accent', seconds: 0.08, accent: true, fade: true },
];

/** A fully charged hammer slam: white, inverted with rings of lines, an outline, the ember burning through, eased back. */
const QUAKE: readonly ImpactFrame[] = [
  { look: 'flash', seconds: F, shake: 3 },
  { look: 'inverted', seconds: 2 * F, lines: 1, clear: 0.12, shake: 3 },
  { look: 'edge', seconds: 2 * F, invert: true, lines: 0.6, shake: 3 },
  { look: 'accent', seconds: 3 * F, accent: true, lines: 0.5, shake: 2 },
  { look: 'accent', seconds: 0.13, accent: true, fade: true, shake: 1 },
];

/** A fully charged bow shot landing: the arrow's shape, lines converging tight on the hit point. */
const PIERCE: readonly ImpactFrame[] = [
  { look: 'flash', seconds: F, shake: 1 },
  { look: 'threshold', seconds: 3 * F, lines: 1, clear: 0.05, shake: 1 },
  { look: 'inverted', seconds: 2 * F, lines: 0.7, clear: 0.05, shake: 2 },
  { look: 'accent', seconds: 0.1, accent: true, lines: 0.4, clear: 0.05, fade: true },
];

const CRESCENT_PLAY = { frames: CRESCENT, accent: CRESCENT_ACCENT } as const;
const QUAKE_PLAY = { frames: QUAKE, accent: QUAKE_ACCENT } as const;
const PIERCE_PLAY = { frames: PIERCE, accent: PIERCE_ACCENT } as const;

/** The impact frames for your own hit with heavy h, or null for none (section 3.9). */
export function heavyImpactFrames(h: number, full: boolean): { frames: readonly ImpactFrame[]; accent: number } | null {
  if (h === HeavyId.CrescentBit) return CRESCENT_PLAY;
  if (h === HeavyId.Bitquake && full) return QUAKE_PLAY;
  if (h === HeavyId.PiercingBit && full) return PIERCE_PLAY;
  return null;
}
