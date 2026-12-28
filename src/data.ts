import mapsJson from './maps.json';
import spawnsJson from '../tools/capture/spawns.json';

export type Side = 'T' | 'CT';
export type NadeType = 'smoke' | 'flash' | 'molotov' | 'incendiary' | 'he' | 'decoy';

export const NADE_LABEL: Record<NadeType, string> = {
  smoke: 'Smoke',
  flash: 'Flash',
  molotov: 'Molotov',
  incendiary: 'Incendiary',
  he: 'HE grenade',
  decoy: 'Decoy',
};
export type ThrowKind = 'regular' | 'crouch' | 'walk' | 'run' | 'jump' | 'crouchjump' | 'walkjump' | 'runjump';

export const THROW_KINDS: Record<ThrowKind, string> = {
  regular: 'Regular',
  crouch: 'Crouch',
  walk: 'Walk',
  run: 'Run',
  jump: 'Jump',
  crouchjump: 'Crouch + jump',
  walkjump: 'Walk + jump',
  runjump: 'Run + jump',
};

export interface Vec3 { x: number; y: number; z?: number }

export interface MapInfo {
  id: string;
  name: string;
  posX: number;
  posY: number;
  scale: number;
  radarSize: number;
  /** Visible part of the radar in radar pixels: [x, y, w, h]. */
  view?: [number, number, number, number];
  lowerBelowZ?: number;
  hasLower?: boolean;
}

/** On-disk shape of content/lineups/<map>/<id>/lineup.json */
export interface LineupFile {
  title: string;
  side: Side;
  type?: NadeType;
  /** Where you stand: world coordinates from getpos. */
  from?: Vec3;
  /** Where it lands: world coordinates. */
  to?: Vec3;
  /** View angles from getpos (setang pitch yaw). */
  angle?: { pitch: number; yaw: number };
  throw?: ThrowKind;
  click?: 'left' | 'right' | 'both';
  /** Exact getpos output, ready to paste into the console. */
  setpos?: string;
  /** Server log replay of the throw (sv_throw_...), reproduces it exactly on a server with cheats. */
  throwCmd?: string;
  /** Seconds from the throw until the grenade goes off. */
  airTime?: number;
  /** When it was recorded in game (ISO time). */
  captured?: string;
  /** true when from/to were placed by hand rather than taken from getpos. */
  approx?: boolean;
  notes?: string;
  /** Who submitted it. */
  author?: string;
  /** Recorded by whoever is signed in. */
  mine?: boolean;
  /** "pending": a contributor's suggestion, not shown to everyone until an admin or publisher approves it. */
  status?: 'pending';
  created?: string;
  /** For reviewers of a suggestion: what they are looking at, sent along when they approve it. */
  version?: string;
  approvedBy?: string;
  approvedAt?: string;
  /** The CS2 build it was recorded on (from the game's steam.inf). */
  game?: { version?: string; build?: string; date?: string };
}

export interface Lineup extends LineupFile {
  id: string;
  map: string;
  type: NadeType;
  images: { position?: string; aim?: string; result?: string };
  /** A video of the throw. */
  clip?: string;
}

/** One nade of an execute. Nades with the same `at` are thrown at the same time. */
export interface Step { lineup: string; player: number; at: number }
/** Lineups thrown together, in order. The server leaves out steps whose lineup is gone. */
export interface Execute { id: string; map: string; title: string; side: Side; steps: Step[] }
export const MAX_PLAYERS = 5;

export const maps = mapsJson as unknown as MapInfo[];
export const mapById = (id: string) => maps.find((m) => m.id === id);

/** Where a competitive match can start you, [x, y, z, yaw]: the same list, in the same order, as the app's buttons. */
export const spawnsOn = (map: string) => (spawnsJson as unknown as Record<string, Record<Side, number[][]> | undefined>)[`de_${map}`];

// Lineups come from the server at runtime (GET /api/lineups), so new ones show up without a
// rebuild. `lineups` is replaced in place; importers always see the current list.
export let lineups: Lineup[] = [];
export let executes: Execute[] = [];
let rev: number | null = null;

type ServerLineup = LineupFile & { id: string; map: string; images?: Lineup['images'] };

/** This server's own name (set with `npm run name`), or null. */
export let serverName: string | null = null;
/** "Nadebook - <server name>", or just "Nadebook". */
export const siteTitle = () => (serverName ? `Nadebook - ${serverName}` : 'Nadebook');

/** True on a protected server while nobody is signed in: the site shows only the sign-in page. */
export let signInRequired = false;

export async function loadLineups(): Promise<void> {
  const res = await fetch('/api/lineups', { cache: 'no-store' });
  if (res.status === 401) {
    const b = await res.json().catch(() => ({}));
    serverName = b.name ?? null;
    lineups = [];
    executes = [];
    signInRequired = true;
    return;
  }
  signInRequired = false;
  if (!res.ok) throw new Error(`loading lineups failed: ${res.status}`);
  const body: { rev: number; name: string | null; lineups: ServerLineup[]; executes: Execute[] } = await res.json();
  rev = body.rev;
  serverName = body.name;
  executes = body.executes;
  lineups = body.lineups.map((l) => ({ ...l, type: l.type ?? 'smoke', images: l.images ?? {} }));
}

/** Reloads the lineups if the server has changes. True when it did. */
export async function refreshLineups(): Promise<boolean> {
  const res = await fetch('/api/lineups/rev', { cache: 'no-store' });
  if (!res.ok) return false;
  const body: { rev: number; name: string | null } = await res.json();
  if (body.rev === rev && body.name === serverName) return false;
  await loadLineups();
  return true;
}

/** World coordinates → radar pixel coordinates (0..radarSize). */
export function toRadar(m: MapInfo, p: Vec3): [number, number] {
  return [(p.x - m.posX) / m.scale, (m.posY - p.y) / m.scale];
}

/** Radar pixel coordinates → world coordinates. */
export function toWorld(m: MapInfo, px: number, py: number): Vec3 {
  return { x: Math.round(m.posX + px * m.scale), y: Math.round(m.posY - py * m.scale) };
}

/** Which radar level a point belongs to on multi-level maps. */
export function isLower(m: MapInfo, p?: Vec3): boolean {
  return !!(m.hasLower && m.lowerBelowZ !== undefined && p?.z !== undefined && p.z < m.lowerBelowZ);
}
