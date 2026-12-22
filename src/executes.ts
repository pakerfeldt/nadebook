// Executes: a map's lineups thrown together, in order, each by one of up to five players. Shown under the
// lineup list; opening one numbers its nades on the map. Admins and publishers make and change them.
import { api, canReview } from './auth';
import { aimBoxHtml, LARGE } from './clip';
import { executes, lineups, loadLineups, MAX_PLAYERS, NADE_LABEL, type Execute, type Lineup, type MapInfo, type Side, type Step } from './data';
import { CLICK_LABEL, href, matches, mouseIcon, nadeIcon, throwLabel, typeKey, TYPE_FILTER_LABEL, TYPE_FILTERS, type Filter } from './shared';
import { confirmModal, esc, showError } from './ui';

export const execHref = (map: string, f: Filter, id: string, player?: number, lineup?: string) =>
  href(map, f, ['execute', id, player && `p${player}`, lineup].filter(Boolean).join('/'));

const lineupOf = (map: MapInfo, s: { lineup: string }) => lineups.find((l) => l.map === map.id && l.id === s.lineup);
const playersOf = (steps: { player: number }[]) => [...new Set(steps.map((s) => s.player))].sort((a, b) => a - b);
const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;
const typeIcon = (l: Lineup) => `<span class="type-icon" title="${esc(NADE_LABEL[l.type] ?? l.type)}">${nadeIcon(l.type)}</span>`;

/** For the question before a lineup is deleted. */
export function usedIn(l: Lineup) {
  const n = executes.filter((e) => e.map === l.map && e.steps.some((s) => s.lineup === l.id)).length;
  return n ? `. Used in ${count(n, 'execute')}.` : '';
}

/** How many of each grenade it takes. */
function neededHtml(map: MapInfo, e: Execute) {
  const types = e.steps.map((s) => lineupOf(map, s)).filter((l) => !!l).map((l) => typeKey(l.type));
  return `<span class="needed">${TYPE_FILTERS.map((t) => [t, types.filter((x) => x === t).length] as const).filter(([, n]) => n)
    .map(([t, n]) => `<span title="${n} ${TYPE_FILTER_LABEL[t]}">${nadeIcon(t)}${n}</span>`).join('')}</span>`;
}

/** The map's executes, under its lineups. */
export function executesHtml(map: MapInfo, f: Filter) {
  const all = executes.filter((e) => e.map === map.id && (!f.side || e.side === f.side));
  const canMake = canReview() && lineups.some((l) => l.map === map.id);
  if (!all.length && !canMake) return '';
  return `
    <section class="executes">
      <div class="executes-head"><h2>${all.length ? count(all.length, 'execute') : 'Executes'}</h2>${canMake ? `<a class="btn" href="${href(map.id, f, 'execute/new')}">New execute</a>` : ''}</div>
      <ul class="lineup-list">
        ${all.map((e) => `<li class="execute-row side-${esc(e.side).toLowerCase()}">
          <a class="open" href="${esc(execHref(map.id, f, e.id))}"><i class="side-tag">${esc(e.side)}</i><span class="name">${esc(e.title)}</span>${neededHtml(map, e)}</a>
          ${e.steps.length ? '<span class="muted small">Player</span>' : ''}
          ${playersOf(e.steps).map((p) => `<a class="as-player" href="${esc(largeHref(map.id, f, e.id, p))}" title="Player ${p}'s aim pictures" aria-label="Player ${p}'s aim pictures">${p}</a>`).join('')}
        </li>`).join('')}
      </ul>
    </section>`;
}

/** An aim picture with the spot to stand on in its corner. */
function aimHtml(l: Lineup, label: string, how = '') {
  const caption = `<figcaption>${esc(label)}${how ? ` <small>${esc(how)}</small>` : ''}</figcaption>`;
  return aimBoxHtml({ ...l, clip: undefined }, l.images.aim
    ? `<figure class="shot aim"><img src="${esc(l.images.aim)}" alt="${esc(label)}" />${caption}</figure>`
    : `<figure class="shot aim missing"><div>No aim picture</div>${caption}</figure>`,
    l.images.position ? `<figure class="shot stand" title="Stand here"><img src="${esc(l.images.position)}" alt="Stand here" /></figure>` : '');
}

const largeHref = (map: string, f: Filter, id: string, player: number) => `${execHref(map, f, id, player)}/large`;

/** One player's aim pictures instead of the map, as large as they fit together. back: where the cross goes. */
export function largeHtml(map: MapInfo, f: Filter, e: Execute, player: number, back = execHref(map.id, f, e.id, player)) {
  const mine = e.steps.filter((s) => s.player === player).map((s) => ({ s, l: lineupOf(map, s) })).filter((r): r is { s: Step; l: Lineup } => !!r.l);
  // How many rows they take in 1, 2, 3 and 4 columns: the CSS picks what gives the largest pictures.
  const rows = [1, 2, 3, 4].map((c) => `--r${c}: ${Math.max(1, Math.ceil(mine.length / c))}`).join('; ');
  return `
    <div class="large-view side-${esc(e.side).toLowerCase()}">
      <div class="detail-head">
        <h2><i class="side-tag">${esc(e.side)}</i>${esc(e.title)}</h2>
        <nav class="players">${playersOf(e.steps).map((p) => `<a class="${p === player ? 'on' : ''}" href="${esc(largeHref(map.id, f, e.id, p))}">Player ${p}</a>`).join('')}</nav>
        <a class="close" href="${esc(back)}" title="Back to the map" aria-label="Back to the map">×</a>
      </div>
      <div class="large-aims" style="${rows}"><div>
        ${mine.length ? mine.map(({ s, l }) => aimHtml(l, `${s.at}. ${l.title}`, [throwLabel(l), l.click && CLICK_LABEL[l.click]].filter(Boolean).join(', '))).join('') : '<p class="muted">Nothing to throw.</p>'}
      </div></div>
    </div>`;
}

/** An open execute: its nades in order and, for one player, their aim pictures. */
export function executeHtml(map: MapInfo, f: Filter, e: Execute, player: number | undefined, elsewhere: (l: Lineup) => boolean) {
  const rows = e.steps.map((s) => ({ s, l: lineupOf(map, s) })).filter((r): r is { s: Step; l: Lineup } => !!r.l);
  const hidden = map.hasLower ? new Set(rows.filter((r) => (!player || r.s.player === player) && elsewhere(r.l)).map((r) => r.l.id)).size : 0;
  const tab = (p: number | undefined, label: string) => `<a class="${p === player ? 'on' : ''}" href="${esc(execHref(map.id, f, e.id, p))}">${label}</a>`;
  return `
    <div class="detail execute side-${esc(e.side).toLowerCase()}">
      <div class="detail-head">
        <h2><i class="side-tag">${esc(e.side)}</i>${esc(e.title)}</h2>
        ${canReview() ? `<div class="head-actions"><a class="edit-btn pen" href="${esc(execHref(map.id, f, e.id))}/edit" title="Edit" aria-label="Edit"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20l1-5L16 4l4 4L9 19z M13.5 6.5l4 4" /></svg></a></div>` : ''}
        <a class="close" href="${href(map.id, f)}" title="Close" aria-label="Close">×</a>
      </div>
      <nav class="players">${tab(undefined, 'Everyone')}${playersOf(e.steps).map((p) => tab(p, `Player ${p}`)).join('')}
        ${player ? `<a class="enlarge" href="${esc(largeHref(map.id, f, e.id, player))}">${LARGE}Large</a>` : ''}</nav>
      ${rows.length ? '' : '<p class="muted">Its lineups are gone.</p>'}
      ${hidden ? `<p class="muted small">${count(hidden, 'nade')} on the other level.</p>` : ''}
      <ol class="steps">
        ${rows.map(({ s, l }, i) => `<li data-id="${esc(l.id)}" class="${player ? (s.player === player ? 'on' : 'off') : ''} ${rows[i - 1]?.s.at === s.at ? 'same' : ''}">
          <b class="number">${s.at}</b>
          <a class="what" href="${esc(execHref(map.id, f, e.id, player, l.id))}">${typeIcon(l)}<span>${esc(l.title)}</span>${mouseIcon(l.click)}${l.throw && l.throw !== 'regular' ? `<small>${esc(throwLabel(l))}</small>` : ''}</a>
          <a class="who" href="${esc(execHref(map.id, f, e.id, s.player === player ? undefined : s.player))}">Player ${s.player}</a>
        </li>`).join('')}
      </ol>
      ${player ? `<div class="aims">
        ${rows.filter((r) => r.s.player === player).map(({ s, l }) => aimHtml(l, `${s.at}. ${l.title}`)).join('')}
      </div>` : ''}
    </div>`;
}

export function bindExecute() {
  // The whole row opens the lineup, except the player.
  document.querySelectorAll<HTMLElement>('.steps li').forEach((li) =>
    li.addEventListener('click', (e) => { if (!(e.target as HTMLElement).closest('a')) li.querySelector<HTMLAnchorElement>('.what')!.click(); }));
}

// ---------- making and changing one ----------

/** same: thrown at the same time as the one above it. */
interface Row { lineup: string; player: number; same: boolean }
interface Draft { of: string; title: string; side: Side; rows: Row[]; players: number; player: number; changed: boolean }
/** Kept until it's saved or cancelled, also when the visitor looks at something else in between. */
let draft: Draft | null = null;

function draftFor(map: MapInfo, e?: Execute, side: Side = 'T'): Draft {
  const of = `${map.id}/${e?.id ?? 'new'}`;
  if (draft?.of !== of) {
    const rows = (e?.steps ?? []).map((s, i, all) => ({ lineup: s.lineup, player: s.player, same: all[i - 1]?.at === s.at }));
    draft = { of, title: e?.title ?? '', side: e?.side ?? side, rows, players: Math.max(1, ...rows.map((r) => r.player)), player: 1, changed: false };
  }
  draft.rows = draft.rows.filter((r) => lineupOf(map, r)); // deleted meanwhile
  separate(draft.rows);
  return draft;
}

/** The players who throw at the same time as row i would, if it went with the one above it. */
function groupAbove(rows: Row[], i: number) {
  const players: number[] = [];
  for (let j = i - 1; j >= 0; j--) { players.push(rows[j].player); if (!rows[j].same) break; }
  return players;
}
const canJoin = (rows: Row[], i: number) => i > 0 && !groupAbove(rows, i).includes(rows[i].player);
/** Nobody throws two nades at once: after any change, a row that can't go with the one above it doesn't. */
function separate(rows: Row[]) {
  rows.forEach((r, i) => { if (r.same && !canJoin(rows, i)) r.same = false; });
}

function toSteps(rows: Row[]): Step[] {
  let at = 0;
  return rows.map((r) => ({ lineup: r.lineup, player: r.player, at: r.same ? at : ++at }));
}
export const editorSteps = (map: MapInfo, e?: Execute) => toSteps(draftFor(map, e).rows);

/** Takes a row out. The next one leads its group if this one did. */
function take(rows: Row[], i: number) {
  if (!rows[i].same && rows[i + 1]?.same) rows[i + 1].same = false;
  return rows.splice(i, 1)[0];
}
/** Moves a row. Dropped between nades that go together, it goes with them. */
function move(rows: Row[], from: number, to: number) {
  const row = take(rows, from);
  row.same = !!rows[to]?.same;
  rows.splice(to, 0, row);
}

export function editorHtml(map: MapInfo, f: Filter, e?: Execute) {
  const d = draftFor(map, e, f.side ?? 'T');
  const steps = toSteps(d.rows);
  const choices = lineups.filter((l) => l.map === map.id && l.status !== 'pending' && matches(l, f)).sort((a, b) => Number(b.side === d.side) - Number(a.side === d.side));
  return `
    <div class="detail execute-editor">
      <div class="detail-head">
        <h2>${e ? 'Edit execute' : 'New execute'}</h2>
        <div class="head-actions">${e ? '<button type="button" class="delete-btn remove">Delete</button>' : ''}<button type="button" class="edit-btn cancel">Cancel</button><button type="button" class="edit-btn done save">Save</button></div>
      </div>
      <div class="edit-form name-row">
        <label>Name <input name="title" value="${esc(d.title)}" maxlength="120" placeholder="A split" /></label>
        <label>Side <select name="side">${(['T', 'CT'] as Side[]).map((s) => `<option ${s === d.side ? 'selected' : ''}>${s}</option>`).join('')}</select></label>
      </div>
      <nav class="players">
        ${Array.from({ length: d.players }, (_, i) => `<button type="button" data-player="${i + 1}" class="${i + 1 === d.player ? 'on' : ''}">Player ${i + 1}</button>`).join('')}
        ${d.players < MAX_PLAYERS ? '<button type="button" class="add-player">+ Player</button>' : ''}
      </nav>
      <p class="muted small">Click lineups on the map or below to add them for Player ${d.player}.</p>
      ${d.rows.length ? `<ol class="steps">
        ${d.rows.map((r, i) => {
          const l = lineupOf(map, r)!;
          return `<li data-id="${esc(l.id)}" data-row="${i}" class="${r.same ? 'same' : ''}">
            <button type="button" class="grip" title="Drag to move" aria-label="Move, with the arrow keys">⠿</button>
            <b class="number">${steps[i].at}</b>
            <div class="what-when"><span class="what">${typeIcon(l)}<span>${esc(l.title)}</span></span>
            ${canJoin(d.rows, i) ? `<button type="button" class="same-time ${r.same ? 'on' : ''}" aria-pressed="${r.same}">Same time as ${esc(lineupOf(map, d.rows[i - 1])!.title)}</button>` : ''}</div>
            <select class="row-player" aria-label="Player">${Array.from({ length: d.players }, (_, p) => `<option value="${p + 1}" ${p + 1 === r.player ? 'selected' : ''}>Player ${p + 1}</option>`).join('')}</select>
            <button type="button" class="take" title="Remove" aria-label="Remove">×</button>
          </li>`;
        }).join('')}
      </ol>` : ''}
      <h2 class="choices-title">Lineups</h2>
      <ul class="lineup-list choices">
        ${choices.map((l) => `<li><a href="#" role="button" data-id="${esc(l.id)}" data-add="${esc(l.id)}" class="side-${esc(l.side).toLowerCase()}">
          <span><i class="side-tag">${esc(l.side)}</i>${typeIcon(l)}${esc(l.title)}</span>
          <span class="badges">${l.throw ? `<b class="throw">${esc(throwLabel(l))}</b>` : ''}${l.click && CLICK_LABEL[l.click] ? mouseIcon(l.click) : ''}</span></a></li>`).join('')}
      </ul>
    </div>`;
}

function leave(map: MapInfo, f: Filter, id?: string) {
  draft = null;
  location.hash = id ? execHref(map.id, f, id) : href(map.id, f);
}
export function cancelEditor(map: MapInfo, f: Filter, e?: Execute) {
  if (document.querySelector('.modal-back')) return;
  if (!draft?.changed) return leave(map, f, e?.id);
  confirmModal({ title: 'Discard your changes?', text: draft.title || (e ? e.title : 'New execute'), confirm: 'Discard', onConfirm: () => leave(map, f, e?.id) });
}

export function bindEditor(map: MapInfo, f: Filter, render: () => void, e?: Execute) {
  const d = draft!;
  const panel = document.querySelector<HTMLElement>('.panel')!;
  const on = <T extends HTMLElement>(sel: string, event: string, run: (el: T, ev: Event) => void) =>
    panel.querySelectorAll<T>(sel).forEach((el) => el.addEventListener(event, (ev) => run(el, ev)));
  const rowOf = (el: HTMLElement) => Number(el.closest<HTMLElement>('[data-row]')!.dataset.row);
  /** Draws it again where it was scrolled to; focus: what to focus after. */
  const redraw = (focus?: string) => {
    const top = panel.scrollTop;
    render();
    document.querySelector('.panel')!.scrollTop = top;
    if (focus) document.querySelector<HTMLElement>(focus)?.focus();
  };
  const change = (run: () => void, focus?: string) => { run(); d.changed = true; redraw(focus); };
  const add = (id: string) => change(() => d.rows.push({ lineup: id, player: d.player, same: false }));

  on<HTMLInputElement>('[name=title]', 'input', (i) => { d.title = i.value; d.changed = true; });
  on<HTMLSelectElement>('[name=side]', 'change', (i) => change(() => { d.side = i.value as Side; }));
  on('[data-player]', 'click', (b) => { d.player = Number(b.dataset.player); redraw(); });
  on('.add-player', 'click', () => { d.player = ++d.players; redraw(); });
  on('.same-time', 'click', (b) => change(() => { const r = d.rows[rowOf(b)]; r.same = !r.same; }));
  on<HTMLSelectElement>('.row-player', 'change', (s) => change(() => { d.rows[rowOf(s)].player = Number(s.value); }));
  on('.take', 'click', (b) => change(() => { take(d.rows, rowOf(b)); }));
  on('[data-add]', 'click', (a, ev) => { ev.preventDefault(); add(a.dataset.add!); });
  document.querySelectorAll<SVGAElement>('.radar .lineup').forEach((a) => a.addEventListener('click', (ev) => {
    ev.preventDefault();
    const l = lineups.find((x) => x.map === map.id && x.id === a.dataset.id);
    if (l?.status === 'pending') return showError('This lineup is a suggestion. Approve it first.');
    if (l) add(l.id);
  }));

  // Dragging by the grip, with a mouse or a finger. The other rows make room while it moves.
  on('.grip', 'pointerdown', (grip, ev) => {
    const li = grip.closest('li')!, list = li.parentElement!, from = rowOf(grip);
    ev.preventDefault();
    grip.focus();
    li.classList.add('dragging');
    const onMove = (m: PointerEvent) => {
      const middle = (x: Element) => { const b = x.getBoundingClientRect(); return b.top + b.height / 2; };
      for (let p = li.previousElementSibling; p && m.clientY < middle(p); p = li.previousElementSibling) li.after(p);
      for (let n = li.nextElementSibling; n && m.clientY > middle(n); n = li.nextElementSibling) li.before(n);
    };
    const stop = (u: PointerEvent) => {
      removeEventListener('pointermove', onMove);
      removeEventListener('pointerup', stop);
      removeEventListener('pointercancel', stop);
      const to = [...list.children].indexOf(li);
      if (u.type === 'pointerup' && to !== from) change(() => move(d.rows, from, to)); else redraw();
    };
    addEventListener('pointermove', onMove);
    addEventListener('pointerup', stop);
    addEventListener('pointercancel', stop);
  });
  on('.grip', 'keydown', (grip, ev) => {
    const from = rowOf(grip), to = from + ({ ArrowUp: -1, ArrowDown: 1 }[(ev as KeyboardEvent).key] ?? 0);
    if (to === from || to < 0 || to >= d.rows.length) return;
    ev.preventDefault();
    change(() => move(d.rows, from, to), `[data-row="${to}"] .grip`);
  });

  on('.cancel', 'click', () => cancelEditor(map, f, e));
  on<HTMLButtonElement>('.save', 'click', async (b) => {
    if (!d.title.trim()) return panel.querySelector<HTMLInputElement>('[name=title]')!.focus();
    if (!d.rows.length) return showError('Add at least one lineup.');
    b.disabled = true;
    try {
      const { id } = await api<{ id: string }>(e ? 'PUT' : 'POST', `/api/execute/${map.id}${e ? `/${e.id}` : ''}`, { title: d.title, side: d.side, steps: toSteps(d.rows) });
      await loadLineups();
      leave(map, { ...f, side: f.side && d.side }, id);
    } catch (err) {
      b.disabled = false;
      showError((err as Error).message);
    }
  });
  on('.remove', 'click', () => confirmModal({
    title: 'Delete this execute?', text: `${e!.title}. Its lineups stay.`, confirm: 'Delete',
    onConfirm: async () => {
      try { await api('DELETE', `/api/execute/${map.id}/${e!.id}`); await loadLineups(); leave(map, f); }
      catch (err) { showError((err as Error).message); }
    },
  }));
}
