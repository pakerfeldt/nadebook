// Small pieces shared by every page: escaping, the header, dialogs and copy buttons.
import { appBuild, canReview, me } from './auth';
import { lineups, serverName, siteTitle } from './data';
import { LOGO } from './logo';

/** Every value put into HTML goes through this, also ones that should only ever be "T" or "smoke". */
export const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export const fmtDate = (iso?: string | null) =>
  iso ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '';

/** The site's title, on every page: links back to the map picker. */
export const brandHtml = () => `<a class="brand" href="#/" title="All maps" aria-label="${esc(siteTitle())}">${LOGO}${serverName ? `<span>${esc(serverName)}</span>` : ''}</a>`;

/** Right end of the header: sign in, or the review queue, users and your account. */
export function accountHtml() {
  const here = location.hash.split('/')[1] ?? '';
  const on = (page: string) => (here === page ? ' on' : '');
  if (!me) return here === 'signin' ? '' : `<nav class="account"><a href="#/signin">Sign in</a></nav>`;
  const waiting = canReview() ? lineups.filter((l) => l.status === 'pending').length : 0;
  return `<nav class="account">
    ${appBuild ? `<a href="${esc(appBuild.download)}" class="download" download title="The capture program for Windows: records lineups in CS2 and sends them here (${Math.round(appBuild.size / 1024)} KB)">Download app <small>v${esc(appBuild.version)}</small></a><span class="nav-sep"></span>` : ''}
    ${canReview() ? `<a href="#/review" class="${on('review')}">Review${waiting ? ` <b class="count">${waiting}</b>` : ''}</a>` : ''}
    ${me.role === 'admin' ? `<a href="#/users" class="${on('users')}">Users</a><a href="#/settings" class="${on('settings')}">Settings</a>` : ''}
    <a href="#/account" class="me${on('account')}">${esc(me.name)}</a>
  </nav>`;
}

// A small dialog of our own (not the browser's confirm()).
export function confirmModal(o: { title: string; text: string; confirm: string; danger?: boolean; onConfirm: () => void | Promise<void> }) {
  const back = document.createElement('div');
  back.className = 'modal-back';
  back.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true">
      <h3>${esc(o.title)}</h3>
      <p>${esc(o.text)}</p>
      <div class="modal-actions">${o.danger === false ? '' : '<button class="cancel">Cancel</button>'}<button class="${o.danger === false ? 'ok' : 'danger'}">${esc(o.confirm)}</button></div>
    </div>`;
  const close = () => { back.remove(); removeEventListener('keydown', onKey, true); };
  const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  back.addEventListener('click', (e) => { if (e.target === back) close(); });
  back.querySelector('.cancel')?.addEventListener('click', close);
  back.querySelector<HTMLButtonElement>('.danger, .ok')!.addEventListener('click', async () => { close(); await o.onConfirm(); });
  addEventListener('keydown', onKey, true);
  document.body.append(back);
  back.querySelector<HTMLButtonElement>('.cancel, .ok')!.focus();
}

export function showError(text: string) {
  confirmModal({ title: 'Something went wrong', text, confirm: 'OK', danger: false, onConfirm: () => {} });
}

/** Buttons with data-copy copy that text and say "Copied" for a moment. */
export function bindCopy(root: ParentNode) {
  root.querySelectorAll<HTMLButtonElement>('[data-copy]').forEach((b) =>
    b.addEventListener('click', () => {
      navigator.clipboard?.writeText(b.dataset.copy!).then(() => {
        const label = b.querySelector('span') ?? b;
        const was = label.textContent;
        label.textContent = 'Copied';
        setTimeout(() => (label.textContent = was), 1500);
      });
    }),
  );
}

/** A value shown once (an app key, a sign-up link) with a copy button. */
export const revealHtml = (value: string, note: string) => `
  <div class="reveal">
    <p>${esc(note)}</p>
    <div class="reveal-row"><code>${esc(value)}</code><button type="button" class="btn" data-copy="${esc(value)}">Copy</button></div>
  </div>`;
