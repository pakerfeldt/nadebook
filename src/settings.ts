// Settings for this server (#/settings, admins): the practice crosshair of everyone who records for it.
import { api, me } from './auth';
import { readCrosshairCode, type Crosshair } from './crosshair-code';
import { siteTitle } from './data';
import { accountHtml, brandHtml, showError } from './ui';

const app = document.getElementById('app')!;

const hex = (c: Crosshair) => `#${[c.r, c.g, c.b].map((n) => n.toString(16).padStart(2, '0')).join('')}`;

/** Draws the crosses made with the sliders, as CS2 does on a 1920x1080 screen: one unit is one pixel. */
function draw(canvas: HTMLCanvasElement, c: Crosshair, zoom: number, background: HTMLImageElement) {
  const g = canvas.getContext('2d')!;
  g.imageSmoothingEnabled = false;
  g.fillStyle = '#5b6470';
  g.fillRect(0, 0, canvas.width, canvas.height);
  if (background.complete && background.naturalWidth) {
    const w = canvas.width / zoom; const h = canvas.height / zoom;
    g.drawImage(background, (background.naturalWidth - w) / 2, (background.naturalHeight - h) / 2, w, h, 0, 0, canvas.width, canvas.height);
  }
  const cx = Math.floor(canvas.width / zoom / 2); const cy = Math.floor(canvas.height / zoom / 2);
  const t = c.thickness; const half = Math.floor(t / 2); const near = c.gap - 2 * half + t;
  const rects: [number, number, number, number][] = [];
  if (c.length) {
    rects.push([cx - c.gap - c.length, cy - half, c.length, t], [cx + near, cy - half, c.length, t],
      [cx - half, cy - c.gap - c.length, t, c.length], [cx - half, cy + near, t, c.length]);
  }
  if (c.dot) rects.push([cx - half, cy - half, t, t]);
  const fill = (before: number, after: number, colour: string) => {
    g.fillStyle = colour;
    for (const [x, y, w, h] of rects) g.fillRect((x - before) * zoom, (y - before) * zoom, (w + before + after) * zoom, (h + before + after) * zoom);
  };
  // 1 = all around, 2 = only at the top and left: it isn't a thickness.
  if (c.outline) fill(1, c.outline === 1 ? 1 : 0, '#000');
  fill(0, 0, hex(c));
}

interface Saved { crosshair: Crosshair; code: string | null; standard: Crosshair }

export async function renderSettings() {
  if (me?.role !== 'admin') return void (location.hash = me ? '#/' : '#/signin');
  const here = location.hash;
  let saved: Saved;
  try { saved = await api('GET', '/api/settings/crosshair'); }
  catch (err) { return showError((err as Error).message); }
  if (location.hash !== here) return;
  document.title = `Settings | ${siteTitle()}`;
  const range = (name: string, label: string, min: number, max: number) =>
    `<label>${label} <span class="range"><input type="range" name="${name}" min="${min}" max="${max}" step="1" /><output></output></span></label>`;
  app.innerHTML = `
    <header class="top">${brandHtml()}<span class="top-sep"></span><h1>Settings</h1>${accountHtml()}</header>
    <main class="page">
      <form class="card crosshair">
        <h3>Practice crosshair</h3>
        <p class="muted">Used by everyone recording lineups for this site.</p>
        <div class="mode">
          <label><input type="radio" name="mode" value="standard" /> Standard</label>
          <label><input type="radio" name="mode" value="code" /> Code</label>
          <label><input type="radio" name="mode" value="manual" /> Manual</label>
        </div>
        <div class="crosshair-preview">
          <figure><canvas width="440" height="300"></canvas><figcaption class="muted small">4x</figcaption></figure>
          <figure><canvas width="180" height="300"></canvas><figcaption class="muted small">Actual size</figcaption></figure>
        </div>
        <div class="manual">
          <label>Colour <input type="color" name="colour" /></label>
          ${range('gap', 'Gap', 0, 40)}
          ${range('length', 'Length', 0, 60)}
          ${range('thickness', 'Thickness', 1, 8)}
          <label class="check"><input type="checkbox" name="dot" /> Dot</label>
          <label class="check"><input type="checkbox" name="outline" /> Outline</label>
        </div>
        <div class="code">
          <label>Crosshair code <input type="text" name="code" placeholder="Paste from CS2" autocomplete="off" spellcheck="false" /></label>
          <span class="code-error" role="alert"></span>
        </div>
        <div class="row"><button class="btn primary">Save</button></div>
      </form>
    </main>`;

  const f = app.querySelector<HTMLFormElement>('form')!;
  const field = (name: string) => f.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  const mode = () => f.querySelector<HTMLInputElement>('input[name=mode]:checked')!.value;
  const save = f.querySelector<HTMLButtonElement>('.primary')!;
  const error = f.querySelector<HTMLElement>('.code-error')!;
  const [big, small] = f.querySelectorAll('canvas');
  const background = new Image();
  const adjusted = (): Crosshair => {
    const c = parseInt(field('colour').value.slice(1), 16);
    return {
      ...saved.standard,
      r: c >> 16, g: (c >> 8) & 255, b: c & 255,
      gap: +field('gap').value, length: +field('length').value, thickness: +field('thickness').value,
      dot: field('dot').checked, outline: Number(field('outline').checked),
    };
  };
  const same = (a: Crosshair, b: Crosshair) => (Object.keys(a) as (keyof Crosshair)[]).every((k) => a[k] === b[k]);
  const update = () => {
    const byCode = mode() === 'code';
    f.querySelector<HTMLElement>('.manual')!.hidden = mode() !== 'manual';
    f.querySelector<HTMLElement>('.crosshair-preview')!.hidden = byCode;
    f.querySelector<HTMLElement>('.code')!.hidden = !byCode;
    error.textContent = '';
    let unchanged: boolean;
    if (byCode) {
      const code = field('code').value.trim();
      unchanged = code === (saved.code ?? '');
      let ok = false;
      if (code) try { readCrosshairCode(code); ok = true; } catch (err) { error.textContent = (err as Error).message; }
      save.disabled = unchanged || !ok;
    } else {
      const c = mode() === 'standard' ? saved.standard : adjusted();
      f.querySelectorAll<HTMLInputElement>('input[type=range]').forEach((i) => { i.nextElementSibling!.textContent = i.value; });
      draw(big, c, 4, background);
      draw(small, c, 1, background);
      unchanged = !saved.code && same(c, saved.crosshair);
      save.disabled = unchanged;
    }
    save.textContent = unchanged && !(byCode && !saved.code) ? 'Saved' : 'Save';
  };
  const show = () => {
    // The sliders can't show what a code can do, so they start from the standard crosshair then.
    const c = saved.code ? saved.standard : saved.crosshair;
    field('colour').value = hex(c);
    for (const k of ['gap', 'length', 'thickness'] as const) field(k).value = String(c[k]);
    field('dot').checked = c.dot;
    field('outline').checked = c.outline > 0;
    field('code').value = saved.code ?? '';
    update();
  };
  background.addEventListener('load', update);
  background.src = '/maps/inferno/cover.webp';
  f.addEventListener('input', update);
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (save.disabled) return;
    try {
      const code = field('code').value.trim();
      saved = mode() === 'standard' ? await api('DELETE', '/api/settings/crosshair')
        : await api('PUT', '/api/settings/crosshair', mode() === 'code' ? { ...readCrosshairCode(code), code } : adjusted());
      show();
    } catch (err) { showError((err as Error).message); }
  });
  // Open on what this server uses now.
  const inUse = () => (saved.code ? 'code' : same(saved.crosshair, saved.standard) ? 'standard' : 'manual');
  f.querySelector<HTMLInputElement>(`input[name=mode][value=${inUse()}]`)!.checked = true;
  show();
}
