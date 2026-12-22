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
      <section class="card">
        <p>Lineups are recorded in CS2 with the Nadebook app on your Windows PC. You stand on the spot, aim, throw, and the app sends the lineup here with its screenshots. Setting it up takes about five minutes.</p>
      </section>

      ${step(1, 'Install the Nadebook app', `
        <p>Click ${download} in the top bar${me ? '' : ' (sign in first)'}. Unzip the file and double-click <b>Install Nadebook.cmd</b>.</p>
        <p class="muted">Windows may say "Windows protected your PC". Click <b>More info</b>, then <b>Run anyway</b>. The app is plain PowerShell: you can open <code>nadebook.ps1</code> and read it first. It installs for your Windows user only, adds Nadebook to the Start menu, and does not start with Windows.</p>`)}

      ${step(2, 'Connect it to this site', `
        <p>Go to your <a href="#/account">account page</a>, click <b>New app key</b> and copy the key. In the Nadebook window, enter</p>
        <ul><li>Server: <code>${esc(location.origin)}</code></li><li>App key: the key you copied</li></ul>
        <p>and click <b>Connect</b>. The top right of the window turns green: <b>Connected to server</b>.</p>`)}

      ${step(3, 'Install the CS2 scripts', `
        <p>Nadebook finds CS2 by itself and offers to install its scripts into CS2's cfg folder. Click <b>Install</b> at the bottom of the window.</p>
        <p class="muted">If it can't find CS2, click <b>Choose</b> and pick the folder where CS2 is installed.</p>`)}

      ${step(4, 'Start CS2 from Nadebook', `
        <p>Click <b>Start CS2</b> in the Nadebook window. If CS2 is already running, close it first: Nadebook can only follow the game when it started it.</p>`)}

      ${step(5, 'Load a map and turn capture on', `
        <p>Open the console (enable it under Settings, Game, Enable Developer Console) and load a map on your own server, for example <code>map de_inferno</code>. Then type:</p>
        <pre><code>nade_capture_on</code></pre>
        <p>You get every grenade with infinite ammo, a long round without warmup, and a crosshair that is easy to see in screenshots. Nadebook shows the steps to follow.</p>`)}

      ${step(6, 'Record a lineup', `
        ${keys([
          ['F5', '<b>Position.</b> Stand on the spot and aim at something that shows where you stand. A video starts, and ends just after your throw.'],
          ['F6', '<b>Aim.</b> Aim at what you line the throw up on.'],
          ['Throw', 'Throw the grenade. When it lands, the lineup is saved and sent.'],
          ['F7', '<b>Result</b> (optional). Move to where you can see the grenade and press F7 for a screenshot of it.'],
          ['F8', 'Correct the throw style, if the Nadebook window shows the wrong one.'],
          ['F9', 'Cancel the lineup you are recording.'],
          ['F10', 'Throw the last grenade again, to check the lineup.'],
        ])}
        <p class="muted">Hold still for half a second after F5, F6 and F7 while the screenshot is taken. A bad throw is fine: throw again and the new landing replaces it.</p>`)}

      ${step(7, 'Name it on the site', `
        <p>Click <b>Open in browser</b> in the Nadebook window. New lineups are called "New lineup" and the time: click the pen to give it a title, and check the side, type and throw style. Made a mistake? <b>Delete</b> in the Nadebook window removes it straight away.</p>
        ${me?.role === 'contributor' ? '<p class="muted">Your lineups are suggestions: an admin or publisher approves them before everyone can see them.</p>' : ''}`)}

      ${step(8, 'When you are done', `
        <p>Type <code>nade_capture_off</code> in the console to get your own crosshair and settings back. Close Nadebook with its close button. It tells you when a new version is out and updates itself with one click.</p>`)}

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
    <span><b>New here?</b> Follow the step-by-step guide to record your first lineup.</span>
    <a class="btn primary" href="#/guide">Open the guide</a>
    <button class="close" title="Don't show again" aria-label="Close">×</button>`;
  b.querySelector('.close')!.addEventListener('click', () => { void markSeen(); removeGuideBanner(); });
  document.body.append(b);
}
