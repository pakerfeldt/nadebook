// Pieces that the map, the lineups and the executes share: filters, addresses, icons.
import { THROW_KINDS, type Lineup, type NadeType, type Side } from './data';

export const throwLabel = (l: Lineup) => (l.throw ? THROW_KINDS[l.throw] ?? l.throw : undefined);
export const CLICK_LABEL: Record<string, string> = { left: 'Left click', right: 'Right click', both: 'Left + right click' };
/** A mouse with the button(s) to press filled in. */
export const mouseIcon = (click?: string) => {
  if (!click || !CLICK_LABEL[click]) return '';
  const on = (b: string) => (click === b || click === 'both' ? 'class="on"' : '');
  return `<svg class="mouse-icon" viewBox="0 0 20 26" role="img" aria-label="${CLICK_LABEL[click]}"><title>${CLICK_LABEL[click]}</title><path ${on('left')} d="M9.3 1.5A7.5 7.5 0 0 0 2 9v2h7.3z" /><path ${on('right')} d="M10.7 1.5A7.5 7.5 0 0 1 18 9v2h-7.3z" /><path d="M2 12.5h16V17a8 8 0 0 1-16 0z" /></svg>`;
};

/** Grenade-type filters. Molotov covers incendiaries too: the same lineup, thrown by the other side. */
export type TypeFilter = 'smoke' | 'flash' | 'he' | 'molotov' | 'decoy';
export const TYPE_FILTERS: TypeFilter[] = ['smoke', 'flash', 'he', 'molotov', 'decoy'];
export const TYPE_FILTER_LABEL: Record<TypeFilter, string> = { smoke: 'Smoke', flash: 'Flash', he: 'HE', molotov: 'Molotov', decoy: 'Decoy' };
export const typeKey = (t: NadeType): TypeFilter => (t === 'incendiary' ? 'molotov' : t);

/** The map view's filters: null shows everything. */
export interface Filter { side: Side | null; type: TypeFilter | null }
export const matches = (l: Lineup, f: Filter) => (!f.side || l.side === f.side) && (!f.type || typeKey(l.type) === f.type);

export const href = (map: string, f?: Partial<Filter> | null, lineup?: string) =>
  `#/${[map, f?.side?.toLowerCase(), f?.type, lineup].filter(Boolean).join('/')}`;

/** Small icon for a grenade type, for the filters and the list. */
export function nadeIcon(t: TypeFilter | NadeType) {
  const k = typeKey(t as NadeType);
  const body: Record<TypeFilter, string> = {
    smoke: '<circle cx="7" cy="11" r="4.5" fill="#cfd4da"/><circle cx="13" cy="11" r="4.5" fill="#e3e7eb"/><circle cx="10" cy="7.5" r="4.5" fill="#f2f4f6"/>',
    flash: '<polygon points="10,1 11.6,7.4 17.8,5.5 12.9,10 17.8,14.5 11.6,12.6 10,19 8.4,12.6 2.2,14.5 7.1,10 2.2,5.5 8.4,7.4" fill="#fff4b8"/>',
    he: '<polygon points="10,1 12,6.5 17.5,4.5 14,9 19,11 13.5,12.5 15,18 10,14.5 5,18 6.5,12.5 1,11 6,9 2.5,4.5 8,6.5" fill="#f0712c"/><circle cx="10" cy="10.5" r="2.6" fill="#ffd34a"/>',
    molotov: '<path d="M10 1.5c.6 3.4 5.5 5.6 5.5 10.6a5.5 5.5 0 0 1-11 0c0-2.7 1.6-3.8 2.2-6.2.9 1.1 1.3 2.3 1.3 3.7 1.2-1.9 2.2-4.6 2-8.1z" fill="#f2652a"/><path d="M10 9.5c1.4 1.5 2.8 2.6 2.8 4.6a2.8 2.8 0 0 1-5.6 0c0-1.6 1.6-2.5 2.8-4.6z" fill="#ffc94a"/>',
    decoy: '<circle cx="10" cy="10" r="3" fill="#a7afb8"/><circle cx="10" cy="10" r="6" fill="none" stroke="#a7afb8" stroke-width="1.2" stroke-dasharray="2 2"/><circle cx="10" cy="10" r="9" fill="none" stroke="#a7afb8" stroke-width="1" stroke-dasharray="2 2.5" opacity="0.6"/>',
  };
  return `<svg class="nade-icon" viewBox="0 0 20 20" aria-hidden="true">${body[k]}</svg>`;
}
