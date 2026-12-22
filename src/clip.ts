// The clip of a throw. The page shows the aim picture; the clip only plays after a click on Play, in the
// picture's place, over and over. Click it, or press Esc, to go back to the picture.
import type { Lineup } from './data';
import { esc } from './ui';

const icon = (d: string) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}" /></svg>`;
const PLAY = icon('M7 4l13 8-13 8z');
const PAUSE = icon('M6 4h4v16H6zM14 4h4v16h-4z');
export const LARGE = icon('M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5');

/** The aim picture with its middle enlarged, as in the clip, and a Play button if there is a clip. */
export const aimBoxHtml = (l: Lineup, picture: string, more = '') =>
  `<div class="aim-box">${picture}${l.images.aim ? `<div class="aim-zoom" style="background-image: url('${esc(l.images.aim)}')"></div>` : ''}${l.clip ? `<button type="button" class="play-clip" data-clip="${esc(l.clip)}">${PLAY}Play</button>` : ''}${more}</div>`;

// Fetched whole first, so repeating, enlarging and playing it again never load it again. Only the last one is kept.
let last: { src: string; url: Promise<string> } | null = null;
function clipUrl(src: string) {
  if (last?.src === src) return last.url;
  void last?.url.then(URL.revokeObjectURL, () => {});
  const url = fetch(src).then(async (r) => {
    if (!r.ok) throw new Error(String(r.status));
    return URL.createObjectURL(await r.blob());
  });
  last = { src, url };
  url.catch(() => { if (last?.url === url) last = null; });
  return url;
}

let player: HTMLElement | null = null;
const video = () => player!.querySelector('video')!;
export const clipIsOpen = () => !!player?.isConnected;

function showPaused(paused: boolean) {
  const b = player!.querySelector<HTMLButtonElement>('.clip-pause')!;
  player!.classList.toggle('paused', paused);
  b.innerHTML = paused ? PLAY : PAUSE;
  b.title = paused ? 'Play' : 'Pause';
  b.setAttribute('aria-label', b.title);
}
function setPaused(paused: boolean) {
  if (paused) video().pause(); else void video().play().catch(() => {});
  showPaused(paused);
}

function close() {
  if (!player) return;
  const lb = player.closest<HTMLElement>('.lightbox');
  if (lb) { lb.hidden = true; lb.classList.remove('clip'); }
  player.remove();
  player = null;
  document.querySelector('.aim-box.playing')?.classList.remove('playing');
}

// What the crosshair points at, three times as large, in the corner.
const ZOOM_WIDTH = 0.3, ZOOM = 3;      // of the video's width; the CSS has the same numbers
function zoom(of: HTMLElement) {
  const v = of.querySelector('video')!;
  const c = of.querySelector('canvas')!;
  const w = v.videoWidth * ZOOM_WIDTH / ZOOM, h = w * 9 / 16;
  c.width = 960;
  c.height = 540;
  const g = c.getContext('2d')!;
  g.imageSmoothingQuality = 'high';
  const draw = () => {
    if (player !== of) return;
    g.drawImage(v, (v.videoWidth - w) / 2, (v.videoHeight - h) / 2, w, h, 0, 0, c.width, c.height);
    requestAnimationFrame(draw);
  };
  draw();
}

// The same player moves, so it carries on where it was.
function enlarge() {
  const lb = document.querySelector<HTMLElement>('.lightbox');
  if (!lb || !player) return;
  const paused = video().paused;
  lb.classList.add('clip');
  lb.hidden = false;
  lb.append(player);
  setPaused(paused);
}

async function open(b: HTMLButtonElement) {
  const box = b.closest('.aim-box')!;
  b.disabled = true;
  try {
    const src = await clipUrl(b.dataset.clip!);
    if (!box.isConnected) return;
    close();
    player = document.createElement('div');
    player.className = 'clip-player';
    player.innerHTML = `<video muted loop playsinline></video>
      <canvas class="clip-zoom"></canvas>
      <button type="button" class="clip-pause"></button>
      <button type="button" class="clip-large" title="Large" aria-label="Large">${LARGE}</button>`;
    const v = video();
    v.muted = true;
    v.src = src;
    box.append(player);
    showPaused(false);
    await v.play();
    player.style.setProperty('--ar', String(v.videoWidth / v.videoHeight || 16 / 9));
    box.classList.add('playing');
    zoom(player);
  } catch {
    close();
  } finally {
    b.disabled = false;
  }
}

document.addEventListener('click', (e) => {
  const t = e.target as HTMLElement;
  const start = t.closest<HTMLButtonElement>('.play-clip');
  if (start) return void open(start);
  if (!clipIsOpen()) return;
  if (t.closest('.clip-pause')) return setPaused(!video().paused);
  if (t.closest('.clip-large')) return enlarge();
  if (t.closest('.clip-player, .lightbox.clip')) close();
});

// Before the page's own Esc, which closes the lineup.
document.addEventListener('keydown', (e) => {
  if (!clipIsOpen()) return;
  if (e.key === 'Escape') close();
  else if (e.key === ' ' && !(e.target as HTMLElement).closest?.('button, a, input, select, textarea')) setPaused(!video().paused);
  else return;
  e.preventDefault();
  e.stopImmediatePropagation();
}, true);
