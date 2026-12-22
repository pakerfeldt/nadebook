// The step-by-step guide for newcomers (#/guide), and the banner that points new users to it once.
import { api, appBuild, me } from './auth';
import { siteTitle } from './data';
import { accountHtml, brandHtml, esc } from './ui';

const app = document.getElementById('app')!;

const step = (n: number, title: string, body: string) => `
  <section class="card guide-step">
    <div class="guide-num">${n}</div>
    <div class="guide-body"><h3>${title}</h3>${body}</div>
  </section>`;

const keys = (rows: [string, string][]) =>
  `<dl class="guide-keys">${rows.map(([k, v]) => `<dt><kbd>${k}</kbd></dt><dd>${v}</dd>`).join('')}</dl>`;

/** Opening the guide counts as having seen the banner. */
async function markSeen() {
  if (!me || me.guideSeen) return;
  me.guideSeen = true;
  await api('POST', '/api/auth/guide-seen').catch(() => {});
}

export function renderGuide() {
  void markSeen();
  removeGuideBanner();
  document.title = `Getting started | ${siteTitle()}`;
  const download = appBuild
    ? `<a href="${esc(appBuild.download)}" download>Download app</a>`
    : '<b>Download app</b>';
  app.innerHTML = `
    <header class="top">${brandHtml()}<span class="top-sep"></span><h1>Getting started</h1>${accountHtml()}</header>
    <main class="page guide">
      ${step(1, 'Set up the app', `
        <ol>
          <li>${download}${me ? '' : ' (sign in first)'}, unzip it and run <b>Install Nadebook.cmd</b>.</li>
          <li>Enter <code>${esc(location.origin)}</code> and an app key from your <a href="#/account">account page</a>.</li>
          <li>Click <b>Install</b> to add the CS2 scripts.</li>
        </ol>
        <p class="muted small">Does Windows warn you? Click <b>More info</b>, then <b>Run anyway</b>.</p>`)}

      ${step(2, 'Start CS2', `
        <ol>
          <li>Close CS2 if it's running, and click <b>Start CS2</b> in the app.</li>
          <li>Start a practice match and type <code>nade_capture_on</code> in the console.</li>
        </ol>`)}

      ${step(3, 'Record a lineup', `
        ${keys([
          ['F5', 'Stand on the spot and look at something that shows where it is.'],
          ['F6', 'Aim at the exact point.'],
          ['Throw', 'The lineup is saved here when the grenade lands.'],
          ['F7', 'Look at where it landed (optional).'],
        ])}
        <p class="muted small">Stand still for half a second after each key. <kbd>F8</kbd> corrects the throw style, <kbd>F9</kbd> cancels, <kbd>F10</kbd> throws again.</p>
        <p>Then click <b>Open in browser</b> in the app and give it a title.${me?.role === 'contributor' ? ' Others see it once it\'s approved.' : ''}</p>
        <p>Type <code>nade_capture_off</code> when you're done, to get your own settings back.</p>`)}
    </main>`;
}

// ---------- the banner for new users ----------
// Shown to a signed-in user until they open the guide or close the banner; the server remembers it.
const BANNER_ID = 'guide-banner';

export function removeGuideBanner() { document.getElementById(BANNER_ID)?.remove(); }

export function updateGuideBanner() {
  const show = !!me && !me.guideSeen && !location.hash.startsWith('#/guide') && !location.hash.startsWith('#/signup');
  if (!show) return removeGuideBanner();
  if (document.getElementById(BANNER_ID)) return;
  const b = document.createElement('div');
  b.id = BANNER_ID;
  b.className = 'guide-banner';
  b.innerHTML = `
    <span><b>New here?</b> Record your first lineup in three steps.</span>
    <a class="btn primary" href="#/guide">Open the guide</a>
    <button class="close" title="Don't show again" aria-label="Close">×</button>`;
  b.querySelector('.close')!.addEventListener('click', () => { void markSeen(); removeGuideBanner(); });
  document.body.append(b);
}
