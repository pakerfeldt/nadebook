import { aimBoxHtml, clipIsOpen } from './clip';
import './style.css';
import { api, canChange, canDelete, canReview, loadMe, me } from './auth';
import { isLower, lineups, loadLineups, mapById, maps, NADE_LABEL, refreshLineups, signInRequired, siteTitle, THROW_KINDS, toRadar, type Lineup, type MapInfo, type NadeType, type Side } from './data';
import { renderGuide, updateGuideBanner } from './guide';
import { renderAccount, renderReview, renderSignin, renderSignup, renderUsers, renderWelcome } from './pages';
import { renderAbout } from './about';
import { renderSettings } from './settings';
import { accountHtml, bindCopy, brandHtml, confirmModal, esc, showError } from './ui';

const app = document.getElementById('app')!;

const throwLabel = (l: Lineup) => (l.throw ? THROW_KINDS[l.throw] ?? l.throw : undefined);
const CLICK_LABEL: Record<string, string> = { left: 'Left click', right: 'Right click', both: 'Left + right click' };
/** A mouse with the button(s) to press filled in. */
const mouseIcon = (click?: string) => {
  if (!click || !CLICK_LABEL[click]) return '';
  const on = (b: string) => (click === b || click === 'both' ? 'class="on"' : '');
  return `<svg class="mouse-icon" viewBox="0 0 20 26" role="img" aria-label="${CLICK_LABEL[click]}"><title>${CLICK_LABEL[click]}</title><path ${on('left')} d="M9.3 1.5A7.5 7.5 0 0 0 2 9v2h7.3z" /><path ${on('right')} d="M10.7 1.5A7.5 7.5 0 0 1 18 9v2h-7.3z" /><path d="M2 12.5h16V17a8 8 0 0 1-16 0z" /></svg>`;
};

let lowerLevel = false;
/** The lineup being edited (only one at a time), or null. */
let editingId: string | null = null;


// ---------- routing ----------
type Page = 'signin' | 'signup' | 'welcome' | 'account' | 'users' | 'review' | 'guide' | 'settings' | 'about';
/** Grenade-type filters. Molotov covers incendiaries too: the same lineup, thrown by the other side. */
type TypeFilter = 'smoke' | 'flash' | 'he' | 'molotov' | 'decoy';
const TYPE_FILTERS: TypeFilter[] = ['smoke', 'flash', 'he', 'molotov', 'decoy'];
const TYPE_FILTER_LABEL: Record<TypeFilter, string> = { smoke: 'Smoke', flash: 'Flash', he: 'HE', molotov: 'Molotov', decoy: 'Decoy' };
const typeKey = (t: NadeType): TypeFilter => (t === 'incendiary' ? 'molotov' : t);

/** The map view's filters: null shows everything. */
interface Filter { side: Side | null; type: TypeFilter | null }
const matches = (l: Lineup, f: Filter) => (!f.side || l.side === f.side) && (!f.type || typeKey(l.type) === f.type);

type Route = { view: 'home' } | { view: 'map'; map: MapInfo; filter: Filter; lineup?: Lineup } | { view: Page; arg?: string };
const PAGES: Page[] = ['signin', 'signup', 'welcome', 'account', 'users', 'review', 'guide', 'settings', 'about'];

/** "21 Dec 2026": the day a lineup was recorded, spelled out so it can't be misread. */
function recordedDate(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return `${d.getDate()} ${d.toLocaleString('en', { month: 'short' })} ${d.getFullYear()}`;
}

function parseRoute(): Route {
  // #/<map>[/<t|ct>][/<type>][/<lineup id>]: the side and type segments are optional filters.
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  const mapId = parts.shift();
  if (PAGES.includes(mapId as Page)) return { view: mapId as Page, arg: parts[0] };
  const map = mapId ? mapById(mapId) : undefined;
  if (!map) return { view: 'home' };
  const filter: Filter = { side: null, type: null };
  const s = parts[0]?.toUpperCase();
  if (s === 'T' || s === 'CT') { filter.side = s; parts.shift(); }
  if (TYPE_FILTERS.includes(parts[0] as TypeFilter)) filter.type = parts.shift() as TypeFilter;
  const lineupId = parts[0];
  const lineup = lineupId ? lineups.find((l) => l.map === map.id && l.id === lineupId) : undefined;
  return { view: 'map', map, filter, lineup };
}

/** The filters in the current address. */
function routeFilter(): Filter {
  const r = parseRoute();
  return r.view === 'map' ? r.filter : { side: null, type: null };
}

const href = (map: string, f?: Partial<Filter> | null, lineup?: string) =>
  `#/${[map, f?.side?.toLowerCase(), f?.type, lineup].filter(Boolean).join('/')}`;

// ---------- home ----------
function renderHome() {
  document.title = siteTitle();
  app.innerHTML = `
    <header class="top">${brandHtml()}<span class="muted">Pick a map</span>${accountHtml()}</header>
    <main class="maps">
      ${maps
        .map((m) => {
          const ls = lineups.filter((l) => l.map === m.id);
          const t = ls.filter((l) => l.side === 'T').length;
          const ct = ls.length - t;
          return `
          <a class="map-card ${ls.length ? '' : 'empty'}" href="${href(m.id)}">
            <img src="/maps/${m.id}/cover.webp" alt="" loading="lazy" />
            <div class="map-card-body">
              <span class="map-name">${esc(m.name)}</span>
              <span class="counts">${ls.length ? `<b class="t">${t} T</b><b class="ct">${ct} CT</b>` : '<span class="muted">No lineups yet</span>'}</span>
            </div>
          </a>`;
        })
        .join('')}
    </main>`;
}

// ---------- map ----------
function renderMap(map: MapInfo, f: Filter, selected?: Lineup) {
  if (!map.hasLower) lowerLevel = false;
  else if (selected) lowerLevel = isLower(map, selected.to ?? selected.from);
  document.title = `${[map.name, f.side, f.type && TYPE_FILTER_LABEL[f.type]].filter(Boolean).join(' ')} | ${siteTitle()}`;

  const onMap = lineups.filter((l) => l.map === map.id);
  const shown = onMap.filter((l) => matches(l, f));
  const visible = shown.filter((l) => !map.hasLower || isLower(map, l.to ?? l.from) === lowerLevel);
  // Each filter's counts respect the other filter.
  const sideCount = (s: Side) => onMap.filter((l) => matches(l, { ...f, side: s })).length;
  const typeCount = (t: TypeFilter) => onMap.filter((l) => matches(l, { ...f, type: t })).length;
  const types = TYPE_FILTERS.filter((t) => t === f.type || onMap.some((l) => typeKey(l.type) === t));
  const radarSrc = `/maps/${map.id}/${lowerLevel ? 'radar_lower' : 'radar'}.webp`;
  const [vx, vy, vw, vh] = map.view ?? [0, 0, map.radarSize, map.radarSize];

  app.innerHTML = `
    <header class="top">
      ${brandHtml()}
      <span class="top-sep"></span>
      <a class="back" href="#/" title="All maps">←</a>
      <h1>${esc(map.name)}</h1>
      <nav class="sides" title="Show only one side. Click it again to show both.">
        ${(['T', 'CT'] as Side[])
          .map((s) => `<a class="side ${s.toLowerCase()} ${!f.side || s === f.side ? 'on' : ''}" href="${href(map.id, { ...f, side: s === f.side ? null : s })}">${s}<small>${sideCount(s)}</small></a>`)
          .join('')}
      </nav>
      ${types.length ? `<nav class="types" title="Show only one grenade type. Click it again to show all.">
        ${types
          .map((t) => `<a class="type ${!f.type || t === f.type ? 'on' : ''}" href="${href(map.id, { ...f, type: t === f.type ? null : t })}" title="${t === 'molotov' ? 'Molotov and incendiary' : TYPE_FILTER_LABEL[t]}">${nadeIcon(t)}${TYPE_FILTER_LABEL[t]}<small>${typeCount(t)}</small></a>`)
          .join('')}
      </nav>` : ''}
      ${map.hasLower ? `<nav class="levels"><button data-level="upper" class="${lowerLevel ? '' : 'on'}">Upper</button><button data-level="lower" class="${lowerLevel ? 'on' : ''}">Lower</button></nav>` : ''}
      ${accountHtml()}
    </header>
    <main class="map-view ${selected ? 'has-detail' : ''}">
      <section class="radar-wrap">
        <img class="map-bg" src="/maps/${map.id}/cover.webp" alt="" decoding="sync" />
        <div class="radar ${selected ? 'has-selection' : ''}" style="--ar: ${vw / vh}">
          <svg viewBox="${vx} ${vy} ${vw} ${vh}">
            ${SVG_DEFS}
            <image href="${radarSrc}" x="0" y="0" width="${map.radarSize}" height="${map.radarSize}" />
            ${visible.map((l) => markerSvg(map, l, l.id === selected?.id)).join('')}
          </svg>
        </div>
      </section>
      <aside class="panel">${selected ? detailHtml(map, selected) : listHtml(map, f, shown, visible)}</aside>
    </main>
    <div class="lightbox" hidden><div class="large-picture"><img alt="" /><div class="aim-zoom" hidden></div></div></div>`;

  bindMap(map, f);
}

function markerSvg(map: MapInfo, l: Lineup, selected: boolean) {
  const from = l.from ? toRadar(map, l.from) : undefined;
  const to = l.to ? toRadar(map, l.to) : undefined;
  const link = href(map.id, routeFilter(), l.id);
  return `
    <a href="${esc(link)}" class="lineup ${esc(l.type)} side-${esc(l.side).toLowerCase()} ${selected ? 'selected' : ''} ${l.approx ? 'approx' : ''}" data-id="${esc(l.id)}">
      <title>${esc(l.title)}</title>
      ${from && to ? `<line class="path" x1="${from[0]}" y1="${from[1]}" x2="${to[0]}" y2="${to[1]}" />` : ''}
      ${to ? landingSvg(l, to[0], to[1], map.scale) : ''}
      ${from ? `<circle class="from" cx="${from[0]}" cy="${from[1]}" r="6" />` : ''}
    </a>`;
}

/** A CS2 smoke covers roughly this radius, in world units. */
const SMOKE_RADIUS = 144;

/** Seeded random numbers, so a lineup's shape stays the same between renders. */
function seeded(id: string) {
  let seed = [...id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
  return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

/** What lands: drawn per grenade type, at roughly its real size (in world units, scaled to the radar). */
function landingSvg(l: Lineup, x: number, y: number, scale: number) {
  const size = (world: number, minPx: number) => Math.max(world / scale, minPx);
  switch (l.type) {
    case 'molotov':
    case 'incendiary':
      return fireSvg(l.id, x, y, size(115, 12), l.type);
    case 'he':
      return burstSvg(l.id, x, y, size(95, 11), 12, 0.55, 'he', 'url(#he-burst)');
    case 'flash':
      return `<circle class="flash-glow" cx="${x}" cy="${y}" r="${size(110, 13)}" fill="url(#flash-glow)" />`
        + burstSvg(l.id, x, y, size(80, 10), 8, 0.3, 'flash', 'url(#flash-burst)');
    case 'decoy': {
      const r = size(24, 4);
      return `<g class="decoy"><circle class="wave" cx="${x}" cy="${y}" r="${r * 2.2}" /><circle class="wave" cx="${x}" cy="${y}" r="${r * 3.4}" />
        <circle class="body" cx="${x}" cy="${y}" r="${r}" /></g>`;
    }
    default:
      return smokeCloud(l.id, x, y, size(SMOKE_RADIUS, 14));
  }
}

/** Burning area: irregular flame puffs. */
function fireSvg(id: string, cx: number, cy: number, r: number, type: 'molotov' | 'incendiary') {
  const rand = seeded(id);
  const fill = type === 'incendiary' ? 'url(#inc-puff)' : 'url(#fire-puff)';
  const puffs = [`<circle cx="${cx}" cy="${cy}" r="${r * 0.6}" />`];
  for (let i = 0; i < 9; i++) {
    const a = (i / 9) * Math.PI * 2 + rand() * 0.7;
    const d = r * (0.3 + rand() * 0.35);
    puffs.push(`<circle cx="${cx + Math.cos(a) * d}" cy="${cy + Math.sin(a) * d}" r="${r * (0.3 + rand() * 0.2)}" />`);
  }
  return `<g class="fire ${type}" fill="${fill}" filter="url(#fire-filter)">${puffs.join('')}</g>`;
}

/** Explosion or flash: a spiky star. */
function burstSvg(id: string, cx: number, cy: number, r: number, spikes: number, inner: number, cls: string, fill: string) {
  const rand = seeded(id);
  const pts: string[] = [];
  for (let i = 0; i < spikes * 2; i++) {
    const a = (i / (spikes * 2)) * Math.PI * 2 - Math.PI / 2;
    const d = i % 2 ? r * inner * (0.85 + rand() * 0.3) : r * (0.8 + rand() * 0.2);
    pts.push(`${(cx + Math.cos(a) * d).toFixed(1)},${(cy + Math.sin(a) * d).toFixed(1)}`);
  }
  return `<polygon class="${cls}" points="${pts.join(' ')}" fill="${fill}" />`;
}

/** Small icon for a grenade type, for the filters and the list. */
function nadeIcon(t: TypeFilter | NadeType) {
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

/** Soft cluster of puffs, drawn at the smoke's real size. Puff layout is seeded by the lineup id so it stays stable. */
function smokeCloud(id: string, cx: number, cy: number, r: number) {
  const rand = seeded(id);
  const puffs = [`<circle cx="${cx}" cy="${cy}" r="${r * 0.72}" />`];
  for (let i = 0; i < 7; i++) {
    const a = (i / 7) * Math.PI * 2 + rand() * 0.6;
    const d = r * (0.38 + rand() * 0.18);
    puffs.push(`<circle cx="${cx + Math.cos(a) * d}" cy="${cy + Math.sin(a) * d}" r="${r * (0.42 + rand() * 0.16)}" />`);
  }
  return `<g class="smoke" filter="url(#smoke-filter)">${puffs.join('')}</g>`;
}

const SVG_DEFS = `
  <defs>
    <radialGradient id="smoke-puff">
      <stop offset="0" stop-color="#eef1f4" stop-opacity="0.95" />
      <stop offset="0.6" stop-color="#d4d9df" stop-opacity="0.75" />
      <stop offset="1" stop-color="#b9c0c8" stop-opacity="0" />
    </radialGradient>
    <radialGradient id="fire-puff">
      <stop offset="0" stop-color="#ffe08a" stop-opacity="0.95" />
      <stop offset="0.45" stop-color="#ff9a2e" stop-opacity="0.85" />
      <stop offset="1" stop-color="#d9361a" stop-opacity="0" />
    </radialGradient>
    <radialGradient id="inc-puff">
      <stop offset="0" stop-color="#fff6c9" stop-opacity="0.95" />
      <stop offset="0.45" stop-color="#ffc23d" stop-opacity="0.85" />
      <stop offset="1" stop-color="#e5671f" stop-opacity="0" />
    </radialGradient>
    <radialGradient id="he-burst">
      <stop offset="0" stop-color="#fff0a0" />
      <stop offset="0.35" stop-color="#ffb02e" />
      <stop offset="1" stop-color="#d8401c" />
    </radialGradient>
    <radialGradient id="flash-burst">
      <stop offset="0" stop-color="#ffffff" />
      <stop offset="1" stop-color="#fff1a8" />
    </radialGradient>
    <radialGradient id="flash-glow">
      <stop offset="0" stop-color="#fffbe0" stop-opacity="0.8" />
      <stop offset="1" stop-color="#fffbe0" stop-opacity="0" />
    </radialGradient>
    <filter id="fire-filter" x="-50%" y="-50%" width="200%" height="200%">
      <feTurbulence type="fractalNoise" baseFrequency="0.16" numOctaves="2" seed="8" result="noise" />
      <feDisplacementMap in="SourceGraphic" in2="noise" scale="9" xChannelSelector="R" yChannelSelector="G" />
    </filter>
    <filter id="smoke-filter" x="-50%" y="-50%" width="200%" height="200%">
      <feTurbulence type="fractalNoise" baseFrequency="0.09" numOctaves="2" seed="3" result="noise" />
      <feDisplacementMap in="SourceGraphic" in2="noise" scale="7" xChannelSelector="R" yChannelSelector="G" result="wisp" />
      <feGaussianBlur in="wisp" stdDeviation="1.4" />
    </filter>
  </defs>`;

function listHtml(map: MapInfo, f: Filter, all: Lineup[], visible: Lineup[]) {
  const what = [f.side, f.type && TYPE_FILTER_LABEL[f.type].toLowerCase()].filter(Boolean).join(' ');
  if (!all.length)
    return `<div class="empty-panel"><h2>No ${what ? `${what} ` : ''}lineups on ${esc(map.name)}${f.side || f.type ? '' : ' yet'}</h2>
      ${me ? '<p class="muted">Record one in game: <code>nade_capture_on</code> in the console, then F5 (position), F6 (aim) and throw. It shows up here by itself.</p>' : ''}</div>`;
  const hidden = all.length - visible.length;
  return `
    <h2>${all.length} ${what ? `${what} ` : ''}lineup${all.length === 1 ? '' : 's'}</h2>
    ${hidden ? `<p class="muted">${hidden} more on the ${lowerLevel ? 'upper' : 'lower'} level.</p>` : ''}
    <ul class="lineup-list">
      ${all
        .map(
          (l) => `<li><a href="${esc(href(map.id, f, l.id))}" data-id="${esc(l.id)}" class="side-${esc(l.side).toLowerCase()}">
            <span><i class="side-tag">${esc(l.side)}</i><span class="type-icon" title="${esc(NADE_LABEL[l.type] ?? l.type)}">${nadeIcon(l.type)}</span>${esc(l.title)}${l.author ? ` <small class="by">${esc(l.author)}</small>` : ''}</span>
            <span class="badges">${l.status === 'pending' ? '<b class="pending">Suggestion</b>' : ''}${l.throw ? `<b class="throw">${esc(throwLabel(l))}</b>` : ''}${mouseIcon(l.click)}${l.approx ? '<b class="warn">approx</b>' : ''}</span>
          </a></li>`,
        )
        .join('')}
    </ul>`;
}

function detailHtml(map: MapInfo, l: Lineup) {
  const editing = editingId === l.id;
  const setpos =
    l.setpos ??
    (l.from && l.angle ? `setpos ${l.from.x} ${l.from.y} ${l.from.z ?? 0};setang ${l.angle.pitch} ${l.angle.yaw} 0` : undefined);
  const shot = (key: 'position' | 'aim' | 'result', label: string) =>
    l.images[key]
      ? `<figure class="shot ${key}"><img src="${esc(l.images[key])}" alt="${label}" loading="lazy" /><figcaption>${label}</figcaption></figure>`
      : `<figure class="shot ${key} missing"><div>No shot yet</div><figcaption>${label}</figcaption></figure>`;
  const side = `
        <div class="detail-side">
          ${setpos ? `<button class="copy" data-copy="${esc(setpos)}" title="Paste into the CS2 console to stand on the spot"><small>Go to the spot</small><code>${esc(setpos)}</code><span>Copy</span></button>` : ''}
          ${l.throwCmd ? `<button class="copy" data-copy="${esc(l.throwCmd)}" title="Paste into the CS2 console (practice, sv_cheats 1) to replay this exact throw"><small>Replay the throw</small><code>${esc(l.throwCmd)}</code><span>Copy</span></button>` : ''}
        </div>`;
  const how = [throwLabel(l), l.click ? CLICK_LABEL[l.click] : undefined].filter(Boolean).join(', ');
  const air = l.type === 'smoke' && typeof l.airTime === 'number'
    ? `<span class="air-time" title="From the throw until it blooms"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="14" r="8" /><path d="M12 14V9.5M9.5 2.5h5M12 2.5V6M18.5 7.5l1.5-1.5" /></svg>${l.airTime.toFixed(1)} s</span>` : '';
  return `
    <div class="detail">
      <div class="detail-head">
        <h2>${esc(l.title)}${l.author ? ` <small class="by">by ${esc(l.author)}</small>` : ''}</h2>
        ${
          !canChange(l) ? (canDelete(l) ? '<div class="head-actions"><button class="delete-btn">Delete</button></div>' : '')
          : editing ? '<div class="head-actions"><button class="delete-btn">Delete</button><button class="edit-btn done">Done</button></div>'
          : '<div class="head-actions"><button class="edit-btn pen" title="Edit" aria-label="Edit"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20l1-5L16 4l4 4L9 19z M13.5 6.5l4 4" /></svg></button></div>'
        }
        <a class="close" href="${href(map.id, routeFilter())}" title="Close" aria-label="Close">×</a>
      </div>
      ${
        l.status !== 'pending' ? ''
        : canReview()
          ? `<div class="review-bar"><span>Suggestion by ${esc(l.author ?? 'unknown')}, waiting for review.</span><button class="btn reject">Reject</button><button class="btn primary approve">Approve</button></div>`
          : '<div class="review-bar"><span>Waiting for review by an admin or publisher. Only you and they can see it.</span></div>'
      }
      ${editing ? editFormHtml(l) : ''}
      <div class="howto ${how || editing ? '' : 'unset'}">
        <span class="howto-label">How to throw</span>
        ${
          editing
            ? `<div class="throw-picker">${Object.entries(THROW_KINDS).map(([k, v]) => `<button type="button" class="${k === l.throw ? 'active' : ''}" data-throw="${k}">${v}</button>`).join('')}</div>`
            : `<span class="howto-value">${how ? esc(how) : 'Throw style not set'}</span>${mouseIcon(l.click)}${air}`
        }
        ${l.approx ? '<b class="approx-badge" title="Placed by hand. Re-capture with getpos for exact spots.">approx position</b>' : ''}
      </div>
      ${l.notes && !editing ? `<p class="notes">${esc(l.notes)}</p>` : ''}
      <div class="media" data-files="${esc(JSON.stringify([l.images, l.clip]))}">
      ${aimBoxHtml(l, shot('aim', 'Aim'))}
      <div class="shot-row">
        ${shot('position', 'Stand here')}
        ${l.images.result ? shot('result', 'Result') : side}
      </div>
      ${l.images.result ? side : ''}
      </div>
      <p class="meta">${esc(NADE_LABEL[l.type] ?? l.type)}${l.captured ? `, recorded ${recordedDate(l.captured)}` : ''}${l.game?.version ? `, CS2 ${esc(l.game.version)}` : ''}</p>
    </div>`;
}

/** While a lineup is being edited the page is left alone, but its video and result picture often come just then. */
function showNewMedia() {
  const r = parseRoute();
  const old = app.querySelector<HTMLElement>('.media');
  if (r.view !== 'map' || !r.lineup || !old) return;
  const t = document.createElement('template');
  t.innerHTML = detailHtml(r.map, r.lineup);
  const now = t.content.querySelector<HTMLElement>('.media')!;
  if (now.dataset.files === old.dataset.files) return;
  old.replaceWith(now);
  bindShots();
  bindCopy(now);
}

/** A click on a picture shows it large. */
function bindShots() {
  const lightbox = app.querySelector<HTMLDivElement>('.lightbox')!;
  app.querySelectorAll<HTMLImageElement>('.shot img').forEach((img) =>
    img.addEventListener('click', () => {
      lightbox.querySelector('img')!.src = img.src;
      const zoom = lightbox.querySelector<HTMLElement>('.aim-zoom')!;
      zoom.hidden = !img.closest('.shot.aim');
      zoom.style.backgroundImage = `url('${img.src}')`;
      lightbox.hidden = false;
    }),
  );
}

function bindMap(map: MapInfo, f: Filter) {
  const radar = app.querySelector<HTMLDivElement>('.radar')!;
  const lightbox = app.querySelector<HTMLDivElement>('.lightbox')!;

  // Hovering a list row highlights its marker.
  app.querySelectorAll<HTMLAnchorElement>('.lineup-list a').forEach((a) => {
    const g = () => radar.querySelector(`.lineup[data-id="${a.dataset.id}"]`);
    a.addEventListener('mouseenter', () => g()?.classList.add('hover'));
    a.addEventListener('mouseleave', () => g()?.classList.remove('hover'));
  });

  app.querySelectorAll<HTMLButtonElement>('[data-level]').forEach((b) =>
    b.addEventListener('click', () => {
      lowerLevel = b.dataset.level === 'lower';
      location.hash = href(map.id, f);
      render();
    }),
  );

  bindShots();
  lightbox.addEventListener('click', () => { if (!lightbox.classList.contains('clip')) lightbox.hidden = true; });

  bindCopy(app);
  bindReview(map, f);
  bindEdit(map, f);
  bindDelete(map, f);
}

// ---------- reviewing a suggestion ----------
function bindReview(map: MapInfo, f: Filter) {
  const r = parseRoute();
  const l = r.view === 'map' ? r.lineup : undefined;
  if (!l || l.status !== 'pending') return;
  const url = `/api/lineup/${l.map}/${l.id}`;
  app.querySelector('.approve')?.addEventListener('click', async () => {
    try { await api('POST', `${url}/approve`, { version: l.version }); }
    catch (err) { showError((err as Error).message); }
    await loadLineups().catch(() => {});
    render();
  });
  app.querySelector('.reject')?.addEventListener('click', () =>
    confirmModal({
      title: 'Reject this suggestion?',
      text: `"${l.title}" by ${l.author ?? 'unknown'} is moved to the trash and not published.`,
      confirm: 'Reject',
      onConfirm: async () => {
        try { await api('POST', `${url}/reject`); await loadLineups(); location.hash = href(map.id, f); render(); }
        catch (err) { showError((err as Error).message); }
      },
    }),
  );
}

// ---------- editing (who may: canChange in auth.ts; the server checks again) ----------

function editFormHtml(l: Lineup) {
  const opt = (v: string, label: string, cur?: string) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${label}</option>`;
  return `
    <form class="edit-form" data-map="${esc(l.map)}" data-id="${esc(l.id)}">
      <label>Title <input name="title" value="${esc(l.title)}" maxlength="120" required /></label>
      <div class="edit-row">
        <label>Side <select name="side">${opt('T', 'T', l.side)}${opt('CT', 'CT', l.side)}</select></label>
        <label>Type <select name="type">${(Object.keys(NADE_LABEL) as NadeType[]).map((t) => opt(t, NADE_LABEL[t], l.type)).join('')}</select></label>
        <label>Mouse <select name="click">${opt('', 'Not set', l.click ?? '')}${Object.entries(CLICK_LABEL).map(([k, v]) => opt(k, v, l.click)).join('')}</select></label>
      </div>
      <label>Notes <textarea name="notes" rows="3">${esc(l.notes ?? '')}</textarea></label>
      ${l.clip ? '<label class="check"><input type="checkbox" name="removeClip" value="1" /> Remove video</label>' : ''}
      <input type="hidden" name="throw" value="${esc(l.throw)}" />
    </form>`;
}

function bindEdit(map: MapInfo, f: Filter) {
  const editBtn = app.querySelector<HTMLButtonElement>('.edit-btn');
  if (!editBtn) return;
  if (!editBtn.classList.contains('done')) {
    editBtn.addEventListener('click', () => {
      const r = parseRoute();
      editingId = r.view === 'map' ? r.lineup?.id ?? null : null;
      render();
      app.querySelector<HTMLInputElement>('.edit-form input[name=title]')?.focus();
    });
    return;
  }
  const form = app.querySelector<HTMLFormElement>('.edit-form')!;
  const url = `/api/lineup/${form.dataset.map}/${form.dataset.id}`;

  app.querySelectorAll<HTMLButtonElement>('.throw-picker button').forEach((b) =>
    b.addEventListener('click', () => {
      app.querySelectorAll('.throw-picker button').forEach((x) => x.classList.toggle('active', x === b));
      form.querySelector<HTMLInputElement>('input[name=throw]')!.value = b.dataset.throw!;
    }),
  );

  // Done saves what was changed and leaves edit mode.
  const done = async () => {
    const body = Object.fromEntries(new FormData(form)) as Record<string, string>;
    editBtn.disabled = true;
    const res = await fetch(url, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    editBtn.disabled = false;
    if (!res.ok) return showError(`Saving failed: ${(await res.json()).error}`);
    editingId = null;
    await loadLineups();
    // If the edit moved the lineup out of the current filter, follow it.
    const next: Filter = {
      side: f.side && body.side && body.side !== f.side ? (body.side as Side) : f.side,
      type: f.type && body.type && typeKey(body.type as NadeType) !== f.type ? typeKey(body.type as NadeType) : f.type,
    };
    if (next.side !== f.side || next.type !== f.type) location.hash = href(map.id, next, form.dataset.id);
    else render();
  };
  editBtn.addEventListener('click', done);
  form.addEventListener('submit', (e) => { e.preventDefault(); void done(); });
}

function bindDelete(map: MapInfo, f: Filter) {
  app.querySelector('.delete-btn')?.addEventListener('click', () => {
    const r = parseRoute();
    const l = r.view === 'map' ? r.lineup : null;
    if (!l) return;
    confirmModal({
      title: 'Delete this lineup?',
      text: l.title,
      confirm: 'Delete',
      onConfirm: async () => {
        const res = await fetch(`/api/lineup/${l.map}/${l.id}`, { method: 'DELETE' });
        if (!res.ok) return showError('Deleting failed.');
        editingId = null;
        await loadLineups();
        location.hash = href(map.id, f);
        render();
      },
    });
  });
}

// ---------- shell ----------
/** Where "Sign in" returns to: the last map page or home. */
let lastPage = '#/';

function render() {
  renderRoute();
  updateGuideBanner();
}

function renderRoute() {
  const route = parseRoute();
  if (editingId && !(route.view === 'map' && route.lineup?.id === editingId)) editingId = null;
  if (route.view === 'home' || route.view === 'map') lastPage = location.hash || '#/';
  // A protected server shows nothing but the sign-in page (and sign-up links) until you sign in.
  if (signInRequired && !me && route.view !== 'signup') return renderSignin(lastPage, true, route.view === 'signin' ? route.arg : undefined);
  switch (route.view) {
    case 'home': return renderHome();
    case 'map': return renderMap(route.map, route.filter, route.lineup);
    case 'signin': return me ? void (location.hash = lastPage) : renderSignin(lastPage, false, route.arg);
    case 'signup': return void renderSignup(route.arg ?? '');
    case 'welcome': return void renderWelcome();
    case 'account': return void renderAccount(route.arg);
    case 'users': return void renderUsers();
    case 'review': return renderReview();
    case 'guide': return renderGuide();
    case 'about': return renderAbout();
    case 'settings': return void renderSettings();
  }
}

addEventListener('hashchange', render);
addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const lb = app.querySelector<HTMLDivElement>('.lightbox');
  if (lb && !lb.hidden) return void (lb.hidden = true);
  if (editingId) { editingId = null; return render(); }
  const route = parseRoute();
  if (route.view === 'map') location.hash = route.lineup ? href(route.map.id, route.filter) : '#/';
  else if (route.view !== 'home' && route.view !== 'signup') location.hash = lastPage;
});
// Picks up lineups added, changed or deleted on the server, in place: no page reload. Waits while
// an edit form or an enlarged screenshot is open, so nothing is lost under the user's hands.
function startLiveUpdates() {
  let pending = false;
  setInterval(async () => {
    if (document.hidden) return;
    try { if (await refreshLineups()) pending = true; } catch { /* server restarting */ }
    if (!pending) return;
    const lb = app.querySelector<HTMLDivElement>('.lightbox');
    if (clipIsOpen() || document.querySelector('.modal-back') || (lb && !lb.hidden)) return;
    if (editingId) return showNewMedia(); // still pending: the rest follows after the form
    // Pages with forms are left alone; the review queue and the maps refresh.
    const v = parseRoute().view;
    if (v !== 'home' && v !== 'map' && v !== 'review') return;
    pending = false;
    const panel = app.querySelector('.panel');
    const scroll = panel?.scrollTop ?? 0;
    render();
    const after = app.querySelector('.panel');
    if (after) after.scrollTop = scroll;
  }, 2000);
}

Promise.all([loadMe(), loadLineups()])
  .catch((e) => console.error(e))
  .finally(() => {
    render();
    startLiveUpdates();
  });
