// No HTML (or console command) from a user may get through the capture API.   npm test
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { addUser, PNG, startServer } from './server.mjs';

const EVIL = '<img src=x onerror=alert(1)>';
const good = () => ({
  id: '20261221-193445', map: 'de_mirage', title: 'New lineup 19:34', side: 'CT', type: 'molotov', throw: 'regular',
  from: { x: 2298.4, y: 2513.26, z: 194.79 }, angle: { pitch: 6.7758, yaw: 150.2041 }, to: { x: 1575, y: 2862, z: 126 },
  setpos: 'setpos 2298.404053 2513.263428 194.785812;setang 6.775835 150.204117 0.000000',
  throwCmd: 'sv_throw_molotov 2257.876 2535.302 198.756 0.000 0.000 0.000 -599.557 286.561 118.485 600.000 450.000 0.000 46',
  captured: '2026-12-21T19:34:54.0176269+01:00', game: { version: '1.42.0.2', build: '2000', date: 'Dec 18 2026' },
});

let dir, server, key;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'nadebook-test-'));
  const token = await addUser(dir, 'kid', 'contributor');
  server = await startServer(dir);
  const json = { 'content-type': 'application/json' };
  const r = await fetch(`${server.url}/api/auth/invite`, { method: 'POST', headers: json, body: JSON.stringify({ token, password: 'password1' }) });
  const cookie = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  key = (await (await fetch(`${server.url}/api/auth/keys`, { method: 'POST', headers: { cookie } })).json()).key;
});
after(async () => { await server.stop(); await rm(dir, { recursive: true, force: true }); });

const post = (lineup) => fetch(`${server.url}/api/capture/lineup`, {
  method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify({ name: 'x~1', lineup, images: { 'aim.png': PNG } }),
});

test('refuses HTML and wrong values in every checked field, and stores nothing', async () => {
  const cases = {
    side: EVIL, type: EVIL, throw: EVIL, captured: EVIL, setpos: EVIL, throwCmd: EVIL, title: { a: 1 },
    from: { x: EVIL, y: 1 }, to: EVIL, angle: { pitch: 1, yaw: EVIL }, game: { version: [EVIL] },
  };
  for (const [k, v] of Object.entries(cases)) assert.equal((await post({ ...good(), [k]: v })).status, 400, k);
  assert.equal((await post({ ...good(), side: undefined })).status, 400, 'missing side');
  assert.deepEqual(await readdir(path.join(dir, 'lineups')).catch(() => []), []);
});

test('refuses extra console commands', async () => {
  assert.equal((await post({ ...good(), throwCmd: 'sv_throw_smoke 1 2;quit' })).status, 400);
  assert.equal((await post({ ...good(), throwCmd: 'sv_throw_smoke 1 2\nquit' })).status, 400);
  assert.equal((await post({ ...good(), setpos: `${good().setpos};quit` })).status, 400);
});

test('accepts what the capture program sends, without unknown fields', async () => {
  const r = await post({ ...good(), evil: EVIL, status: 'published', approvedBy: 'boss' });
  assert.equal(r.status, 200);
  const { map, id, status } = await r.json();
  assert.equal(status, 'pending');
  const stored = JSON.parse(await readFile(path.join(dir, 'lineups', map, id, 'lineup.json'), 'utf8'));
  const { id: _i, map: _m, ...want } = good();
  const { author, authorId, created, status: s, ...rest } = stored;
  assert.match(authorId, /^[0-9a-f]{16}$/);
  assert.deepEqual(rest, want);
  assert.equal(author, 'kid');
});
