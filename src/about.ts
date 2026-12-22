// About Nadebook, the project (#/about): the same on every instance, nothing here is about this one.
import { siteTitle } from './data';
import { accountHtml, brandHtml } from './ui';

const SOURCE = 'https://github.com/pakerfeldt/nadebook';

const link = (url: string, label: string) => `<a href="${url}" target="_blank" rel="noopener">${label}</a>`;

export function renderAbout() {
  document.title = `About | ${siteTitle()}`;
  document.getElementById('app')!.innerHTML = `
    <header class="top">${brandHtml()}<span class="top-sep"></span><h1>About</h1>${accountHtml()}</header>
    <main class="page about">
      <section class="card">
        <h2>Nadebook</h2>
        <p>An open source lineup book for Counter-Strike 2. Record grenades in the game with a small Windows app, and find them again on the map.</p>
      </section>
      <section class="card">
        <h3>Source code</h3>
        <p>${link(SOURCE, 'github.com/pakerfeldt/nadebook')}</p>
      </section>
      <section class="card">
        <h3>Run your own</h3>
        <p>You can host Nadebook yourself, for you and your team. ${link(`${SOURCE}#run-it`, 'See how on GitHub')}.</p>
      </section>
      <p class="muted small-print">Not affiliated with Valve. Counter-Strike is a trademark of Valve Corporation.</p>
    </main>`;
}
