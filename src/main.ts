import { aimBoxHtml, clipIsOpen } from './clip';
import './style.css';
import { api, canChange, canDelete, canReview, loadMe, me } from './auth';
import { executes, isLower, lineups, loadLineups, mapById, maps, NADE_LABEL, refreshLineups, signInRequired, siteTitle, THROW_KINDS, spawnsOn, toRadar, type Execute, type Lineup, type MapInfo, type NadeType, type Side } from './data';
import { renderGuide, updateGuideBanner } from './guide';
import { renderAccount, renderReview, renderSignin, renderSignup, renderUsers, renderWelcome } from './pages';
import { renderAbout } from './about';
import { bindEditor, bindExecute, cancelEditor, editorHtml, editorSteps, execHref, executeHtml, executesHtml, largeHtml, usedIn } from './executes';
import { renderSettings } from './settings';
import { CLICK_LABEL, href, matches, mouseIcon, nadeIcon, throwLabel, typeKey, TYPE_FILTER_LABEL, TYPE_FILTERS, type Filter, type TypeFilter } from './shared';
import { accountHtml, bindCopy, brandHtml, confirmModal, esc, showError } from './ui';

const app = document.getElementById('app')!;

let lowerLevel = false;
/** The lineup being edited (only one at a time), or null. */
let editingId: string | null = null;


// ---------- routing ----------
type Page = 'signin' | 'signup' | 'welcome' | 'account' | 'users' | 'review' | 'guide' | 'settings' | 'about';
type Route = { view: 'home' } | { view: 'map'; map: MapInfo; filter: Filter; lineup?: Lineup; execute?: Execute; player?: number; large?: boolean; editor?: 'new' | 'edit' } | { view: Page; arg?: string };
type MapRoute = Extract<Route, { view: 'map' }>;
const PAGES: Page[] = ['signin', 'signup', 'welcome', 'account', 'users', 'review', 'guide', 'settings', 'about'];

/** "21 Dec 2026": the day a lineup was recorded, spelled out so it can't be misread. */
function recordedDate(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return `${d.getDate()} ${d.toLocaleString('en', { month: 'short' })} ${d.getFullYear()}`;
}

function parseRoute(): Route {
  // #/<map>[/<t|ct>][/<type>][/<lineup id>, or /execute/...]: the side and type segments are optional filters.
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  const mapId = parts.shift();
  if (PAGES.includes(mapId as Page)) return { view: mapId as Page, arg: parts[0] };
  const map = mapId ? mapById(mapId) : undefined;
  if (!map) return { view: 'home' };
  const filter: Filter = { side: null, type: null };
  const s = parts[0]?.toUpperCase();
  if (s === 'T' || s === 'CT') { filter.side = s; parts.shift(); }
  if (TYPE_FILTERS.includes(parts[0] as TypeFilter)) filter.type = parts.shift() as TypeFilter;
  const find = (id?: string) => (id ? lineups.find((l) => l.map === map.id && l.id === id) : undefined);
  if (parts[0] !== 'execute') return { view: 'map', map, filter, lineup: find(parts[0]) };
  // .../execute/new, or .../execute/<id>[/edit], or .../execute/<id>[/p<player>[/large]][/<lineup id>]
  if (parts[1] === 'new') return { view: 'map', map, filter, editor: canReview() ? 'new' : undefined };
  const execute = executes.find((e) => e.map === map.id && e.id === parts[1]);
  if (!execute) return { view: 'map', map, filter };
  if (parts[2] === 'edit') return { view: 'map', map, filter, execute, editor: canReview() ? 'edit' : undefined };
  const player = /^p([1-5])$/.exec(parts[2] ?? '');
  if (player && parts[3] === 'large') return { view: 'map', map, filter, execute, player: Number(player[1]), large: true };
  return { view: 'map', map, filter, execute, player: player ? Number(player[1]) : undefined, lineup: find(parts[player ? 3 : 2]) };
}

/** The filters in the current address. */
function routeFilter(): Filter {
  const r = parseRoute();
  return r.view === 'map' ? r.filter : { side: null, type: null };
}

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
/** Whether a lineup is on the lower level of its map. */
const onLower = (map: MapInfo, l?: Lineup) => !!l && isLower(map, l.to ?? l.from);
/** The execute whose level is shown: opening another one picks its level, after that it's up to the visitor. */
let levelFor: string | undefined;
/** The list that was open last, when nothing was opened from it since: the large view goes back to it. */
let fromList: { map: string; hash: string } | undefined;

function renderMap(route: MapRoute) {
  const { map, filter: f, lineup: selected, execute, player, large, editor } = route;
  if (!large) fromList = execute || selected || editor ? undefined : { map: map.id, hash: location.hash };
  // The nades to number on the map: those of the execute that is open or being made.
  const steps = editor ? editorSteps(map, execute) : execute && !selected ? execute.steps : [];
  const mine = new Set(steps.filter((s) => editor || !player || s.player === player).map((s) => s.lineup));
  const inSteps = new Set(steps.map((s) => s.lineup));
  const showing = steps.length && !editor ? `${execute!.id}/${player ?? ''}` : undefined;
  if (!map.hasLower) lowerLevel = false;
  else if (selected) lowerLevel = onLower(map, selected);
  else if (showing && showing !== levelFor) lowerLevel = onLower(map, lineups.find((l) => l.map === map.id && mine.has(l.id)));
  levelFor = showing;
  document.title = `${execute && !selected ? `${execute.title}, ` : ''}${[map.name, f.side, f.type && TYPE_FILTER_LABEL[f.type]].filter(Boolean).join(' ')} | ${siteTitle()}`;

  const onMap = lineups.filter((l) => l.map === map.id);
  const shown = onMap.filter((l) => matches(l, f));
  const here = (l: Lineup) => !map.hasLower || onLower(map, l) === lowerLevel;
  const visible = shown.filter(here);
  // On the map also the execute's own nades, whatever the filters say, and those on top.
  const drawn = onMap.filter((l) => here(l) && (inSteps.has(l.id) || matches(l, f))).sort((a, b) => Number(mine.has(a.id)) - Number(mine.has(b.id)));
  const linkTo = (l: Lineup) => (execute && !editor && (selected || inSteps.has(l.id)) && execute.steps.some((s) => s.lineup === l.id) ? execHref(map.id, f, execute.id, player, l.id) : href(map.id, f, l.id));
  // While making an execute, the filters are for finding lineups: they don't leave it.
  const filterHref = (to: Filter) => (editor ? href(map.id, to, editor === 'new' ? 'execute/new' : `execute/${execute!.id}/edit`) : href(map.id, to));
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
          .map((s) => `<a class="side ${s.toLowerCase()} ${!f.side || s === f.side ? 'on' : ''}" href="${filterHref({ ...f, side: s === f.side ? null : s })}">${s}<small>${sideCount(s)}</small></a>`)
          .join('')}
      </nav>
      ${types.length ? `<nav class="types" title="Show only one grenade type. Click it again to show all.">
        ${types
          .map((t) => `<a class="type ${!f.type || t === f.type ? 'on' : ''}" href="${filterHref({ ...f, type: t === f.type ? null : t })}" title="${t === 'molotov' ? 'Molotov and incendiary' : TYPE_FILTER_LABEL[t]}">${nadeIcon(t)}${TYPE_FILTER_LABEL[t]}<small>${typeCount(t)}</small></a>`)
          .join('')}
      </nav>` : ''}
      ${map.hasLower ? `<nav class="levels"><button data-level="upper" class="${lowerLevel ? '' : 'on'}">Upper</button><button data-level="lower" class="${lowerLevel ? 'on' : ''}">Lower</button></nav>` : ''}
      ${accountHtml()}
    </header>
    <main class="map-view ${large ? 'large' : selected || player ? 'has-detail' : ''}">
      <section class="radar-wrap">
        <img class="map-bg" src="/maps/${map.id}/cover.webp" alt="" decoding="sync" />
        <div class="radar ${selected || showing ? 'has-selection' : ''} ${showing ? 'executing' : ''}" style="--ar: ${vw / vh}">
          <svg viewBox="${vx} ${vy} ${vw} ${vh}">
            ${SVG_DEFS}
            <image href="${radarSrc}" x="0" y="0" width="${map.radarSize}" height="${map.radarSize}" />
            ${spawnsSvg(map)}
            ${drawn.map((l) => markerSvg(map, l, linkTo(l), l.id === selected?.id || mine.has(l.id), inSteps.has(l.id))).join('')}
            ${stepNumbersSvg(map, drawn, steps, mine)}
          </svg>
        </div>
      </section>
      <aside class="panel">${
        editor ? editorHtml(map, f, execute)
        : selected ? detailHtml(map, selected, execute && execHref(map.id, f, execute.id, player), execute)
        : large ? largeHtml(map, f, execute!, player!, fromList?.map === map.id ? fromList.hash : undefined)
        : execute ? executeHtml(map, f, execute, player, (l) => !here(l))
        : listHtml(map, f, shown, visible) + executesHtml(map, f)
      }</aside>
    </main>
    <div class="lightbox" hidden><div class="large-picture"><img alt="" /><div class="aim-zoom" hidden></div></div></div>`;

  bindMap(map, f, route);
}

/** Every spawn of both sides, dim and under the lineups: a throw from a spawn lights its dot up. On both levels, like throw spots. */
function spawnsSvg(map: MapInfo) {
  const all = spawnsOn(map.id);
  if (!all) return '';
  return (['T', 'CT'] as Side[]).map((s) => all[s].map(([x, y], i) => {
    const [cx, cy] = toRadar(map, { x, y });
    return `<circle class="spawn side-${s.toLowerCase()}" cx="${cx}" cy="${cy}" r="5"><title>${s} spawn ${i + 1}</title></circle>`;
  }).join('')).join('');
}

/** The numbers of an execute's nades, where they land. */
function stepNumbersSvg(map: MapInfo, drawn: Lineup[], steps: Execute['steps'], bright: Set<string>) {
  const placed: [number, number][] = [];
  const r = map.radarSize / 80;
  return drawn.map((l) => {
    const at = [...new Set(steps.filter((s) => s.lineup === l.id).map((s) => s.at))].join(', ');
    const p = l.to ?? l.from;
    if (!at || !p) return '';
    let [x, y] = toRadar(map, p);
    while (placed.some(([a, b]) => Math.hypot(a - x, b - y) < r * 2)) x += r * 2.1; // side by side, not on top of each other
    placed.push([x, y]);
    const w = Math.max(r * 2, r * (0.9 + at.length * 0.62));
    return `<g class="step-number ${bright.has(l.id) ? '' : 'dim'}"><rect x="${x - w / 2}" y="${y - r}" width="${w}" height="${r * 2}" rx="${r}" /><text x="${x}" y="${y}" font-size="${r * 1.35}">${esc(at)}</text></g>`;
  }).join('');
}

function markerSvg(map: MapInfo, l: Lineup, link: string, selected: boolean, inExecute: boolean) {
  const from = l.from ? toRadar(map, l.from) : undefined;
  const to = l.to ? toRadar(map, l.to) : undefined;
  return `
    <a href="${esc(link)}" class="lineup ${esc(l.type)} side-${esc(l.side).toLowerCase()} ${selected ? 'selected' : ''} ${inExecute ? 'in-execute' : ''} ${l.approx ? 'approx' : ''}" data-id="${esc(l.id)}">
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

/** back: the address of the execute it was opened from. */
function detailHtml(map: MapInfo, l: Lineup, back?: string, execute?: Execute) {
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
      ${back ? `<a class="back-to" href="${esc(back)}">← ${esc(execute!.title)}</a>` : ''}
      <div class="detail-head">
        <h2>${esc(l.title)}${l.author ? ` <small class="by">by ${esc(l.author)}</small>` : ''}</h2>
        ${
          !canChange(l) ? (canDelete(l) ? '<div class="head-actions"><button class="delete-btn">Delete</button></div>' : '')
          : editing ? '<div class="head-actions"><button class="delete-btn">Delete</button><button class="edit-btn done">Done</button></div>'
          : '<div class="head-actions"><button class="edit-btn pen" title="Edit" aria-label="Edit"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20l1-5L16 4l4 4L9 19z M13.5 6.5l4 4" /></svg></button></div>'
        }
        <a class="close" href="${esc(back ?? href(map.id, routeFilter()))}" title="Close" aria-label="Close">×</a>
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

function bindMap(map: MapInfo, f: Filter, route: MapRoute) {
  const radar = app.querySelector<HTMLDivElement>('.radar')!;
  const lightbox = app.querySelector<HTMLDivElement>('.lightbox')!;

  // Hovering a list row highlights its marker.
  app.querySelectorAll<HTMLElement>('.panel [data-id]:not(form)').forEach((a) => {
    const g = () => radar.querySelector(`.lineup[data-id="${a.dataset.id}"]`);
    a.addEventListener('mouseenter', () => g()?.classList.add('hover'));
    a.addEventListener('mouseleave', () => g()?.classList.remove('hover'));
  });

  app.querySelectorAll<HTMLButtonElement>('[data-level]').forEach((b) =>
    b.addEventListener('click', () => {
      lowerLevel = b.dataset.level === 'lower';
      if (route.lineup) location.hash = href(map.id, f);
      render();
    }),
  );

  bindShots();
  lightbox.addEventListener('click', () => { if (!lightbox.classList.contains('clip')) lightbox.hidden = true; });

  bindCopy(app);
  bindReview(map, f);
  bindEdit(map, f);
  bindDelete(map, f);
  if (route.editor) bindEditor(map, f, render, route.execute);
  else if (route.execute) bindExecute();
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
      text: `${l.title}${usedIn(l)}`,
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
    case 'map': return renderMap(route);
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
  if (route.view === 'map' && route.large) return app.querySelector<HTMLElement>('.large-view .close')?.click();
  if (route.view === 'map' && route.editor) return cancelEditor(route.map, route.filter, route.execute);
  if (route.view === 'map') location.hash = route.lineup && route.execute ? execHref(route.map.id, route.filter, route.execute.id, route.player) : route.lineup || route.execute ? href(route.map.id, route.filter) : '#/';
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
    const r = parseRoute();
    const v = r.view;
    if (r.view === 'map' && r.editor) return;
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
