// The pages around the maps: signing in, choosing a password from a sign-up link, your account and
// app keys, managing users (admins) and the review queue (admins and publishers).
import { api, canReview, loadMe, me, ROLE_LABEL, setMe, type Me, type Role } from './auth';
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

// ---------- sign in ----------
export function renderSignin(returnTo: string, required = false) {
  page('Sign in', `
    <form class="card narrow signin">
      ${required ? '<p class="muted">Sign in to see the lineups on this site.</p>' : ''}
      <label>Name <input name="name" autocomplete="username" required /></label>
      <label>Password <input name="password" type="password" autocomplete="current-password" required /></label>
      <button class="btn primary">Sign in</button>
      <p class="muted small">No account? Ask an admin of this site for a sign-up link.</p>
    </form>`);
  const f = app.querySelector<HTMLFormElement>('form')!;
  f.querySelector<HTMLInputElement>('input')!.focus();
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    formError(f);
    try {
      const { user } = await api('POST', '/api/auth/login', formData(f));
      await afterSignIn(user, returnTo);
    } catch (err) { formError(f, (err as Error).message); }
  });
}

// ---------- sign-up link: choose a password ----------
export async function renderSignup(token: string) {
  const here = location.hash;
  page('Sign up', '<div class="card narrow"><p class="muted">Checking the link...</p></div>');
  let info: { name: string; hasPassword: boolean };
  try { info = await api('POST', '/api/auth/invite/check', { token }); }
  catch (err) { if (location.hash === here) page('Sign up', `<div class="card narrow"><p>${esc((err as Error).message)}</p></div>`); return; }
  if (location.hash !== here) return; // moved on to another page while this one loaded
  page(info.hasPassword ? 'New password' : 'Sign up', `
    <form class="card narrow">
      <p>${info.hasPassword ? 'Choose a new password for' : 'Welcome. Choose a password for'} <b>${esc(info.name)}</b>.</p>
      ${info.hasPassword ? '<p class="muted small">Your app keys are deleted too. Make a new one for the Nadebook app afterwards.</p>' : ''}
      <input type="text" name="username" value="${esc(info.name)}" autocomplete="username" hidden />
      <label>Password <input name="password" type="password" autocomplete="new-password" minlength="8" required /></label>
      <label>Repeat it <input name="repeat" type="password" autocomplete="new-password" minlength="8" required /></label>
      <button class="btn primary">Save and sign in</button>
    </form>`);
  const f = app.querySelector<HTMLFormElement>('form')!;
  f.querySelector<HTMLInputElement>('input[name=password]')!.focus();
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const d = formData(f);
    if (d.password !== d.repeat) return formError(f, 'The two passwords are not the same.');
    try {
      const { user } = await api('POST', '/api/auth/invite', { token, password: d.password });
      // Drop the token from the address bar and history.
      history.replaceState(null, '', '#/account');
      await afterSignIn(user, '#/account');
    } catch (err) { formError(f, (err as Error).message); }
  });
}

// ---------- your account ----------
type Key = { id: string; hint: string | null; created: string; lastUsed: string | null };

export async function renderAccount() {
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
    <form class="card password">
      <h3>Change password</h3>
      <input type="text" name="username" value="${esc(me.name)}" autocomplete="username" hidden />
      <label>Current password <input name="current" type="password" autocomplete="current-password" required /></label>
      <label>New password <input name="password" type="password" autocomplete="new-password" minlength="8" required /></label>
      <label>Repeat it <input name="repeat" type="password" autocomplete="new-password" minlength="8" required /></label>
      <label class="check"><input name="deleteKeys" type="checkbox" /> Delete my app keys too</label>
      <button class="btn">Change password</button>
    </form>`);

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
  const f = app.querySelector<HTMLFormElement>('form.password')!;
  f.addEventListener('submit', async (e) => {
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

// ---------- users (admin) ----------
type UserRow = { name: string; role: Role; hasPassword: boolean; linkPending: boolean; keys: number; created: string };
const linkUrl = (token: string) => `${location.origin}/#/signup/${token}`;
const roleOptions = (cur: Role) =>
  (Object.keys(ROLE_LABEL) as Role[]).map((r) => `<option value="${r}" ${r === cur ? 'selected' : ''}>${ROLE_LABEL[r]}</option>`).join('');

export async function renderUsers(reveal?: { name: string; token: string }) {
  if (me?.role !== 'admin') return void (location.hash = me ? '#/' : '#/signin');
  const here = location.hash;
  let users: UserRow[];
  try { ({ users } = await api<{ users: UserRow[] }>('GET', '/api/users')); }
  catch (err) { return showError((err as Error).message); }
  if (location.hash !== here) return; // moved on to another page while this one loaded
  const linkNote = (name: string) => `Send this link to ${name}. It works once and expires in 7 days.`;
  page('Users', `
    <form class="card add-user">
      <h3>Add someone</h3>
      <div class="row">
        <input name="name" placeholder="Name" maxlength="32" required />
        <select name="role">${roleOptions('contributor')}</select>
        <button class="btn primary">Add</button>
      </div>
      <p class="muted small">Admin: everything, including users. Publisher: lineups go live at once, and reviews suggestions. Contributor: lineups are suggestions until reviewed. Everyone gets a link to choose their own password.</p>
    </form>
    ${reveal ? revealHtml(linkUrl(reveal.token), linkNote(reveal.name)) : ''}
    <section class="card">
      <table class="users">
        <thead><tr><th>Name</th><th>Role</th><th>Status</th><th></th></tr></thead>
        <tbody>${users.map((u) => `
          <tr data-name="${esc(u.name)}">
            <td>${esc(u.name)}${u.name === me!.name ? ' <span class="muted">(you)</span>' : ''}</td>
            <td><select class="role">${roleOptions(u.role)}</select></td>
            <td class="muted">${u.hasPassword ? `Signed up${u.keys ? `, ${u.keys} app key${u.keys === 1 ? '' : 's'}` : ''}` : u.linkPending ? 'Link not used yet' : 'No password yet'}</td>
            <td class="actions">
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
    try {
      const r = await api<{ name: string; token: string }>('POST', '/api/users', formData(f));
      await renderUsers(r);
    } catch (err) { formError(f, (err as Error).message); }
  });
  app.querySelectorAll<HTMLTableRowElement>('tr[data-name]').forEach((tr) => {
    const name = tr.dataset.name!;
    const url = `/api/users/${encodeURIComponent(name)}`;
    const sel = tr.querySelector<HTMLSelectElement>('select.role')!;
    const was = sel.value;
    sel.addEventListener('change', async () => {
      try { await api('PATCH', url, { role: sel.value }); if (name === me!.name) { await loadMe(); await renderUsers(); } }
      catch (err) { sel.value = was; showError((err as Error).message); }
    });
    tr.querySelector('.new-link')!.addEventListener('click', async () => {
      try { await renderUsers(await api('POST', `${url}/link`)); }
      catch (err) { showError((err as Error).message); }
    });
    tr.querySelector('.remove')?.addEventListener('click', () =>
      confirmModal({
        title: `Remove ${name}?`,
        text: 'They can no longer sign in, and their app keys stop working. Their lineups stay.',
        confirm: 'Remove',
        onConfirm: async () => {
          try { await api('DELETE', url); await renderUsers(); }
          catch (err) { showError((err as Error).message); }
        },
      }),
    );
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
