// The pages around the maps: signing in, choosing a password from a sign-up link, your account and
// app keys, managing users (admins) and the review queue (admins and publishers).
import { api, canReview, loadMe, me, ROLE_LABEL, setMe, steam, type Me, type Role } from './auth';
import { loadLineups, lineups, mapById, siteTitle } from './data';
import { updateGuideBanner } from './guide';
import { accountHtml, bindCopy, brandHtml, confirmModal, esc, fmtDate, revealHtml, showError } from './ui';

const app = document.getElementById('app')!;

function page(title: string, body: string) {
  document.title = `${title} | ${siteTitle()}`;
  app.innerHTML = `
    <header class="top">${brandHtml()}<span class="top-sep"></span><h1>${esc(title)}</h1>${accountHtml()}</header>
    <main class="page">${body}</main>`;
}

const formData = (f: HTMLFormElement) => Object.fromEntries(new FormData(f)) as Record<string, string>;

/** Shows an error under a form (or clears it). */
function formError(f: HTMLFormElement, text = '') {
  let p = f.querySelector<HTMLParagraphElement>('.form-error');
  if (!p) { p = document.createElement('p'); p.className = 'form-error'; f.append(p); }
  p.textContent = text;
  p.hidden = !text;
}

async function afterSignIn(user: Me, to: string) {
  await setMe(user);
  updateGuideBanner();
  await loadLineups().catch(() => {});
  if (location.hash === to) dispatchEvent(new HashChangeEvent('hashchange'));
  else location.hash = to;
}

// ---------- Steam ----------
/** What the server says in the address when someone comes back from Steam and it didn't work. */
const STEAM_ERROR: Record<string, string> = {
  'steam-unknown': 'That Steam account has no access here. Ask an admin of this site for a sign-up link.',
  'steam-taken': 'That Steam account belongs to another user here.',
  'steam-link': 'This link has expired or was already used. Ask an admin for a new one.',
  'steam-busy': 'Too many attempts. Try again in a few minutes.',
  'steam-failed': 'Signing in through Steam did not work. Try again.',
};
/** Valve asks sites to use this picture of theirs. */
const steamButton = () => '<button type="button" class="steam"><img src="/steam.png" alt="Sign in through Steam" /></button>';

/** Off to Steam's own page. The server sends the browser back. */
async function toSteam(body: { token?: string; connect?: boolean; password?: string } = {}) {
  const { url } = await api<{ url: string }>('POST', '/api/auth/steam', body);
  location.assign(url);
}

// ---------- sign in ----------
export function renderSignin(returnTo: string, required = false, error = '') {
  page('Sign in', `
    <form class="card narrow signin">
      ${required ? '<p class="muted">Sign in to see the lineups on this site.</p>' : ''}
      <label>Name <input name="name" autocomplete="username" required /></label>
      <label>Password <input name="password" type="password" autocomplete="current-password" required /></label>
      <button class="btn primary">Sign in</button>
      ${steam ? `<div class="or">or</div>${steamButton()}` : ''}
      <p class="muted small">No account? Ask an admin of this site for a sign-up link.</p>
    </form>`);
  const f = app.querySelector<HTMLFormElement>('form')!;
  f.querySelector<HTMLInputElement>('input')!.focus();
  if (STEAM_ERROR[error]) formError(f, STEAM_ERROR[error]);
  f.querySelector('.steam')?.addEventListener('click', () => toSteam().catch((err) => formError(f, err.message)));
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    formError(f);
    try {
      const { user } = await api('POST', '/api/auth/login', formData(f));
      await afterSignIn(user, returnTo);
    } catch (err) { formError(f, (err as Error).message); }
  });
}

// ---------- sign-up link: choose a name and a password ----------
export async function renderSignup(token: string) {
  const here = location.hash;
  page('Sign up', '<div class="card narrow"><p class="muted">Checking the link...</p></div>');
  let info: { name: string | null; reset: boolean };
  try { info = await api('POST', '/api/auth/invite/check', { token }); }
  catch (err) { if (location.hash === here) page('Sign up', `<div class="card narrow"><p>${esc((err as Error).message)}</p></div>`); return; }
  if (location.hash !== here) return; // moved on to another page while this one loaded
  page(info.reset ? 'New password' : 'Sign up', `
    <form class="card narrow">
      ${steam && !info.reset ? `${steamButton()}<div class="or">or choose a password</div>` : ''}
      ${info.reset ? `<p>Choose a new password for <b>${esc(info.name)}</b>.</p>
      <p class="muted small">This replaces how you signed in before and deletes your app keys. Make a new one for the Nadebook app afterwards.</p>
      <input type="text" name="username" value="${esc(info.name)}" autocomplete="username" hidden />` : `
      <label>Your name <input name="name" value="${esc(info.name ?? '')}" autocomplete="username" maxlength="32" required /></label>`}
      <label>Password <input name="password" type="password" autocomplete="new-password" minlength="8" required /></label>
      <label>Repeat it <input name="repeat" type="password" autocomplete="new-password" minlength="8" required /></label>
      <button class="btn primary">Save and sign in</button>
      ${steam && info.reset ? `<div class="or">or</div>${steamButton()}` : ''}
    </form>`);
  const f = app.querySelector<HTMLFormElement>('form')!;
  f.querySelector<HTMLInputElement>(info.reset ? 'input[name=password]' : 'input[name=name]')!.focus();
  f.querySelector('.steam')?.addEventListener('click', () => toSteam({ token }).catch((err) => formError(f, err.message)));
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const d = formData(f);
    if (d.password !== d.repeat) return formError(f, 'The two passwords are not the same.');
    try {
      const { user } = await api('POST', '/api/auth/invite', { token, name: d.name, password: d.password });
      // Drop the token from the address bar and history.
      history.replaceState(null, '', '#/account');
      await afterSignIn(user, '#/account');
    } catch (err) { formError(f, (err as Error).message); }
  });
}

// ---------- your name ----------
/** A form with a name field: saves it, then goes on. */
function bindName(f: HTMLFormElement, then: () => void) {
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    formError(f);
    try {
      const { user } = await api<{ user: Me }>('POST', '/api/auth/name', { name: formData(f).name });
      await setMe(user);
      await loadLineups().catch(() => {});
      then();
    } catch (err) { formError(f, (err as Error).message); }
  });
}

/** Just signed up with Steam: keep the name from there, or choose another. */
export function renderWelcome() {
  if (!me) return void (location.hash = '#/signin');
  page('Welcome', `
    <form class="card narrow">
      <label>Your name on this site <input name="name" value="${esc(me.name)}" maxlength="32" required /></label>
      <button class="btn primary">Done</button>
    </form>`);
  const f = app.querySelector<HTMLFormElement>('form')!;
  f.querySelector('input')!.select();
  bindName(f, () => (location.hash = '#/account'));
}

// ---------- your account ----------
type Key = { id: string; hint: string | null; created: string; lastUsed: string | null };

export async function renderAccount(error = '') {
  if (!me) return void (location.hash = '#/signin');
  const here = location.hash;
  const { keys } = await api<{ keys: Key[] }>('GET', '/api/auth/keys').catch(() => ({ keys: [] as Key[] }));
  if (location.hash !== here) return; // moved on to another page while this one loaded
  page('Account', `
    <section class="card">
      <div class="card-head">
        <div><h2>${esc(me.name)}</h2><p class="muted">${ROLE_LABEL[me.role]}</p></div>
        <button class="btn signout">Sign out</button>
      </div>
      <form class="rename">
        <label>Name</label>
        <div class="row"><input name="name" value="${esc(me.name)}" maxlength="32" aria-label="Name" required /><button class="btn" disabled>Change</button></div>
        ${me.renameFrom ? `<p class="muted small">You can change it again on ${fmtDate(me.renameFrom)}.</p>` : ''}
      </form>
    </section>
    <section class="card">
      <h3>Getting started</h3>
      <p class="muted">How to install the Nadebook app and record your first lineup, step by step.</p>
      <a class="btn" href="#/guide">Open the guide</a>
    </section>
    <section class="card">
      <h3>Capture program</h3>
      <p class="muted">The capture program on your gaming PC sends lineups with an app key. Make one here and paste it into the program's setup screen.${me.role === 'contributor' ? ' Your lineups are suggestions until an admin or publisher approves them.' : ''}</p>
      ${keys.length ? `<ul class="keys">${keys.map((k) => `
        <li><code>...${esc(k.hint ?? '')}</code>
          <span class="muted">Made ${fmtDate(k.created)}${k.lastUsed ? `, last used ${fmtDate(k.lastUsed)}` : ', not used yet'}</span>
          <button class="btn subtle danger-text" data-key="${esc(k.id)}">Delete</button></li>`).join('')}</ul>` : ''}
      <div class="new-key-out"></div>
      <button class="btn new-key">New app key</button>
    </section>
    ${steam && (me.hasPassword || me.hasSteam) ? `<form class="card steam-account">
      <h3>Steam</h3>
      ${me.hasSteam ? `<p class="muted">${me.hasPassword ? 'You can sign in through Steam.' : 'You sign in through Steam.'}</p>
      ${me.hasPassword ? '<button type="button" class="btn disconnect">Disconnect</button>' : ''}` : `
      <p class="muted">Sign in through Steam instead of with your password.</p>
      <input type="text" name="username" value="${esc(me.name)}" autocomplete="username" hidden />
      <label>Current password <input name="password" type="password" autocomplete="current-password" required /></label>
      <button class="btn">Connect Steam</button>`}
    </form>` : ''}
    ${me.hasPassword ? `<form class="card password">
      <h3>Change password</h3>
      <input type="text" name="username" value="${esc(me.name)}" autocomplete="username" hidden />
      <label>Current password <input name="current" type="password" autocomplete="current-password" required /></label>
      <label>New password <input name="password" type="password" autocomplete="new-password" minlength="8" required /></label>
      <label>Repeat it <input name="repeat" type="password" autocomplete="new-password" minlength="8" required /></label>
      <label class="check"><input name="deleteKeys" type="checkbox" /> Delete my app keys too</label>
      <button class="btn">Change password</button>
    </form>` : ''}`);
  const nf = app.querySelector<HTMLFormElement>('form.rename')!;
  bindName(nf, () => void renderAccount());
  nf.querySelector('input')!.addEventListener('input', () => {
    const name = formData(nf).name.trim();
    // Only upper and lower case can always change.
    nf.querySelector('button')!.disabled = name === me!.name || (!!me!.renameFrom && name.toLowerCase() !== me!.name.toLowerCase());
  });
  const st = app.querySelector<HTMLFormElement>('form.steam-account');
  if (st && STEAM_ERROR[error]) formError(st, STEAM_ERROR[error]);
  st?.addEventListener('submit', (e) => {
    e.preventDefault();
    toSteam({ connect: true, password: formData(st).password }).catch((err) => formError(st, err.message));
  });
  st?.querySelector('.disconnect')?.addEventListener('click', async () => {
    try { await api('DELETE', '/api/auth/steam'); await loadMe(); await renderAccount(); }
    catch (err) { formError(st, (err as Error).message); }
  });

  app.querySelector('.signout')!.addEventListener('click', async () => {
    await api('POST', '/api/auth/logout').catch(() => {});
    setMe(null);
    await loadLineups().catch(() => {});
    location.hash = '#/';
  });
  app.querySelector('.new-key')!.addEventListener('click', async () => {
    try {
      const { key } = await api<{ key: string }>('POST', '/api/auth/keys');
      await renderAccount();
      const out = app.querySelector('.new-key-out');
      if (!out) return;
      out.innerHTML = revealHtml(key, 'Your new app key. Copy it now: it is not shown again.');
      bindCopy(out);
    } catch (err) { showError((err as Error).message); }
  });
  app.querySelectorAll<HTMLButtonElement>('[data-key]').forEach((b) =>
    b.addEventListener('click', () =>
      confirmModal({
        title: 'Delete this app key?',
        text: 'A capture program using it can no longer send lineups.',
        confirm: 'Delete',
        onConfirm: async () => {
          try { await api('DELETE', `/api/auth/keys/${b.dataset.key}`); await renderAccount(); }
          catch (err) { showError((err as Error).message); }
        },
      }),
    ),
  );
  const f = app.querySelector<HTMLFormElement>('form.password');
  f?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const d = formData(f);
    if (d.password !== d.repeat) return formError(f, 'The two new passwords are not the same.');
    try {
      await api('POST', '/api/auth/password', { current: d.current, password: d.password, deleteKeys: !!d.deleteKeys });
      if (d.deleteKeys) await renderAccount();
      const now = app.querySelector<HTMLFormElement>('form.password');
      if (!now) return;
      now.reset();
      formError(now);
      now.querySelector('button')!.textContent = 'Password changed';
    } catch (err) { formError(f, (err as Error).message); }
  });
}

// ---------- users and invitations (admin) ----------
type UserRow = { id: string; name: string; role: Role; hasPassword: boolean; steam: string | null; linkPending: boolean; keys: number };
type InviteRow = { id: string; role: Role; name: string | null; note: string | null; expires: string | null };
const linkUrl = (token: string) => `${location.origin}/#/signup/${token}`;
const roleOptions = (cur: Role) =>
  (Object.keys(ROLE_LABEL) as Role[]).map((r) => `<option value="${r}" ${r === cur ? 'selected' : ''}>${ROLE_LABEL[r]}</option>`).join('');

export async function renderUsers(reveal?: { token: string; name?: string }) {
  if (me?.role !== 'admin') return void (location.hash = me ? '#/' : '#/signin');
  const here = location.hash;
  let users: UserRow[], invites: InviteRow[];
  try { ({ users, invites } = await api<{ users: UserRow[]; invites: InviteRow[] }>('GET', '/api/users')); }
  catch (err) { return showError((err as Error).message); }
  if (location.hash !== here) return; // moved on to another page while this one loaded
  page('Users', `
    <form class="card add-user">
      <h3>Invite someone</h3>
      <div class="row">
        <input name="note" placeholder="Note, only for admins" maxlength="60" />
        <select name="role">${roleOptions('contributor')}</select>
        <button class="btn primary">Create link</button>
      </div>
      <p class="muted small">Contributor: lineups are reviewed first. Publisher: lineups go live at once, and reviews others. Admin: everything.</p>
    </form>
    ${reveal ? revealHtml(linkUrl(reveal.token), `Send this link${reveal.name ? ` to ${reveal.name}` : ''}. It works once, for 7 days.`) : ''}
    ${invites.length ? `<section class="card">
      <h3>Invitations</h3>
      <table class="users"><tbody>${invites.map((i) => `
        <tr data-invite="${esc(i.id)}">
          <td>${esc(i.note ?? i.name ?? 'No note')}</td>
          <td class="muted">${ROLE_LABEL[i.role]}</td>
          <td class="muted">${i.expires ? `Until ${fmtDate(i.expires)}` : 'Expired'}</td>
          <td class="actions"><button class="btn subtle new-link">New link</button><button class="btn subtle danger-text remove">Remove</button></td>
        </tr>`).join('')}</tbody></table>
    </section>` : ''}
    <section class="card">
      <table class="users">
        <thead><tr><th>Name</th><th>Role</th><th>Signs in with</th><th></th></tr></thead>
        <tbody>${users.map((u) => `
          <tr data-user="${esc(u.id)}">
            <td class="name">${esc(u.name)}${u.name === me!.name ? ' <span class="muted">(you)</span>' : ''}</td>
            <td><select class="role">${roleOptions(u.role)}</select></td>
            <td class="muted">${[u.hasPassword ? 'Password' : '', u.steam ? `<a href="https://steamcommunity.com/profiles/${esc(u.steam)}" target="_blank" rel="noopener">Steam</a>` : ''].filter(Boolean).join(', ')}</td>
            <td class="actions">
              <button class="btn subtle rename">Rename</button>
              <button class="btn subtle new-link" title="A new sign-up link, e.g. for a forgotten password">New link</button>
              ${u.name === me!.name ? '' : '<button class="btn subtle danger-text remove">Remove</button>'}
            </td>
          </tr>`).join('')}</tbody>
      </table>
    </section>`);
  bindCopy(app);

  const f = app.querySelector<HTMLFormElement>('form.add-user')!;
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const d = formData(f);
    try { await renderUsers({ ...(await api<{ token: string }>('POST', '/api/invites', d)), name: d.note.trim() }); }
    catch (err) { formError(f, (err as Error).message); }
  });
  /** "New link" and "Remove" on a row. */
  const bindRow = (tr: HTMLTableRowElement, url: string, name: string, title: string, text: string) => {
    tr.querySelector('.new-link')!.addEventListener('click', async () => {
      try { await renderUsers({ ...(await api<{ token: string }>('POST', `${url}/link`)), name }); }
      catch (err) { showError((err as Error).message); }
    });
    tr.querySelector('.remove')?.addEventListener('click', () =>
      confirmModal({
        title, text, confirm: 'Remove',
        onConfirm: async () => {
          try { await api('DELETE', url); await renderUsers(); }
          catch (err) { showError((err as Error).message); }
        },
      }),
    );
  };
  app.querySelectorAll<HTMLTableRowElement>('tr[data-invite]').forEach((tr) => {
    const i = invites.find((x) => x.id === tr.dataset.invite)!;
    bindRow(tr, `/api/invites/${i.id}`, i.note ?? i.name ?? '', 'Remove this invitation?', 'Its link stops working.');
  });
  app.querySelectorAll<HTMLTableRowElement>('tr[data-user]').forEach((tr) => {
    const u = users.find((x) => x.id === tr.dataset.user)!;
    const url = `/api/users/${u.id}`;
    bindRow(tr, url, u.name, `Remove ${u.name}?`, 'They can no longer sign in, and their app keys stop working. Their lineups stay.');
    tr.querySelector('.rename')!.addEventListener('click', () => {
      const cell = tr.querySelector('td.name')!;
      cell.innerHTML = `<form class="row"><input name="name" value="${esc(u.name)}" maxlength="32" aria-label="Name" required /><button class="btn">Save</button></form>`;
      const f = cell.querySelector('form')!;
      f.querySelector('input')!.select();
      f.addEventListener('keydown', (e) => { if (e.key === 'Escape') void renderUsers(); });
      f.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await api('PATCH', url, { name: formData(f).name });
          if (u.name === me!.name) await loadMe();
          await loadLineups().catch(() => {});
          await renderUsers();
        } catch (err) { showError((err as Error).message); }
      });
    });
    const sel = tr.querySelector<HTMLSelectElement>('select.role')!;
    sel.addEventListener('change', async () => {
      try { await api('PATCH', url, { role: sel.value }); if (u.name === me!.name) { await loadMe(); await renderUsers(); } }
      catch (err) { sel.value = u.role; showError((err as Error).message); }
    });
  });
}

// ---------- review queue (admins and publishers) ----------
export function renderReview() {
  if (!canReview()) return void (location.hash = me ? '#/' : '#/signin');
  const waiting = lineups.filter((l) => l.status === 'pending').sort((a, b) => (a.created ?? '').localeCompare(b.created ?? ''));
  page('Review', waiting.length ? `
    <p class="muted">Suggestions from contributors. Open one to approve or reject it.</p>
    <ul class="review-list">${waiting.map((l) => `
      <li><a href="#/${esc(l.map)}/${esc(l.id)}">
        ${l.images.aim ? `<img src="${esc(l.images.aim)}" alt="" loading="lazy" />` : '<span class="no-img"></span>'}
        <span><b>${esc(l.title)}</b><span class="muted">${esc(mapById(l.map)?.name ?? l.map)}, ${esc(l.side)}, by ${esc(l.author ?? 'unknown')}${l.created ? `, ${fmtDate(l.created)}` : ''}</span></span>
      </a></li>`).join('')}</ul>` : '<div class="card"><p class="muted">Nothing waiting for review.</p></div>');
}
