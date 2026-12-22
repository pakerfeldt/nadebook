// Users, permissions and lineups, against the real server.   npm test
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { addUser, MP4, PNG, startServer } from './server.mjs';

let B, dir, srv, boss, kid, key;
let seq = 0;

async function call(method, url, { body, as, headers = {} } = {}) {
  const r = await fetch(B + url, {
    method, body: body && JSON.stringify(body),
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(as ? { cookie: as } : {}), ...headers },
  });
  const cookies = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  return { status: r.status, cookies, headers: r.headers, body: await r.json().catch(() => null) };
}
const login = (name, password, o) => call('POST', '/api/auth/login', { body: { name, password }, ...o });
const send = (id, o = {}, images = { 'aim.png': PNG }) => call('POST', '/api/capture/lineup', {
  headers: { authorization: `Bearer ${key}` },
  body: { name: `${id}~${++seq}`, images, lineup: { id, map: 'de_mirage', title: 'x', side: 'T', type: 'molotov', throw: 'regular', to: { x: 2, y: 2 }, ...o } },
});
const lineup = async (id) => (await call('GET', '/api/lineups', { as: boss })).body.lineups.find((l) => l.id === id);
const approve = async (id) => call('POST', `/api/lineup/mirage/${id}/approve`, { as: boss, body: { version: (await lineup(id)).version } });

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'nadebook-test-'));
  const a = await addUser(dir, 'boss', 'admin');
  const c = await addUser(dir, 'kid', 'contributor');
  srv = await startServer(dir);
  B = srv.url;
  boss = (await call('POST', '/api/auth/invite', { body: { token: a, password: 'password1' } })).cookies;
  kid = (await call('POST', '/api/auth/invite', { body: { token: c, password: 'password2' } })).cookies;
  key = (await call('POST', '/api/auth/keys', { as: kid })).body.key;
});
after(async () => { await srv.stop(); await rm(dir, { recursive: true, force: true }); });

test('an approved lineup goes back to review when its contributor changes it', async () => {
  const { id } = (await send('1')).body;
  assert.equal((await approve(id)).status, 200);
  assert.equal((await lineup(id)).status, undefined);
  assert.equal((await call('PATCH', `/api/lineup/mirage/${id}`, { as: kid, body: { title: 'n' } })).status, 403);
  assert.equal((await send('1', { to: { x: 9, y: 9 } })).body.status, 'pending');
  const l = await lineup(id);
  assert.equal(l.status, 'pending');
  assert.equal(l.approvedBy, undefined);
});

test('edits on the site survive an update from the game', async () => {
  const { id } = (await send('2')).body;
  await call('PATCH', `/api/lineup/mirage/${id}`, { as: boss, body: { type: 'incendiary', side: 'CT', throw: 'jump', title: 'mine' } });
  await send('2');
  const { type, side, throw: t, title } = await lineup(id);
  assert.deepEqual({ type, side, t, title }, { type: 'incendiary', side: 'CT', t: 'jump', title: 'mine' });
});

test('screenshots: stored, never cached by a CDN, and a broken one is refused', async () => {
  const { id } = (await send('3', {}, { 'aim.png': PNG })).body;
  const url = (await lineup(id)).images.aim;
  const r = await fetch(B + url, { headers: { cookie: boss } });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('cache-control'), /^private/);
  assert.equal((await fetch(B + url)).status, 401);
  assert.equal((await send('4', {}, { 'aim.jpg': Buffer.from('nope').toString('base64') })).status, 400);
});

test('publishers delete anyone\'s lineup, but only edit their own', async () => {
  const pub = (await call('POST', '/api/auth/invite', { body: { token: await addUser(dir, 'pub', 'publisher'), password: 'password3' } })).cookies;
  const { id } = (await send('30')).body;
  const url = `/api/lineup/mirage/${id}`;
  assert.equal((await approve(id)).status, 200);
  assert.equal((await call('DELETE', url, { as: kid })).status, 403, 'a contributor cannot delete a published one');
  assert.equal((await call('DELETE', url)).status, 401);
  assert.equal((await call('PATCH', url, { as: pub, body: { title: 'x' } })).status, 403);
  assert.equal((await call('DELETE', url, { as: pub })).status, 200);
  assert.equal(await lineup(id), undefined);
});

test('no lineup without an aim screenshot, also not after it was deleted', async () => {
  for (const images of [{}, { 'position.png': PNG, 'result.png': PNG }]) {
    const r = await send('5', {}, images);
    assert.equal(r.status, 400);
    assert.match(r.body.error, /aim screenshot/);
  }
  assert.equal(await lineup('5'), undefined);
  const { id } = (await send('5')).body;
  assert.equal((await send('5', {}, { 'result.png': PNG })).status, 200, 'an update can leave it out');
  assert.deepEqual(Object.keys((await lineup(id)).images).sort(), ['aim', 'result']);
  assert.equal((await call('DELETE', `/api/lineup/mirage/${id}`, { as: boss })).status, 200);
  assert.equal((await send('5', {}, { 'result.png': PNG })).status, 400);
  assert.equal(await lineup(id), undefined);
});

test('addresses do not show who made a lineup, and two people with the same id both keep theirs', async () => {
  const invite = await addUser(dir, 'Björn Ä', 'publisher');
  const other = (await call('POST', '/api/auth/invite', { body: { token: invite, password: 'password9' } })).cookies;
  const otherKey = (await call('POST', '/api/auth/keys', { as: other })).body.key;
  const as = (k, title, images = { 'aim.png': PNG }) => call('POST', '/api/capture/lineup', {
    headers: { authorization: `Bearer ${k}` },
    body: { name: `20261222-1~${++seq}`, images, lineup: { id: '20261222-1', map: 'de_mirage', title, side: 'T', type: 'smoke', throw: 'jump' } },
  });
  const a = (await as(key, 'a')).body, b = (await as(otherKey, 'b')).body;
  assert.deepEqual([a.id, b.id], ['20261222-1', '20261222-1-2']);
  assert.deepEqual([(await lineup(a.id)).author, (await lineup(b.id)).author], ['kid', 'Björn Ä']);
  assert.equal((await as(otherKey, 'b', {})).body.id, b.id, 'an update finds its own lineup');
  assert.equal((await call('DELETE', `/api/capture/lineup/mirage/${b.id}`, { headers: { authorization: `Bearer ${key}` } })).status, 403);
  assert.equal((await call('DELETE', `/api/capture/lineup/mirage/${a.id}`, { headers: { authorization: `Bearer ${key}` } })).status, 200);
  assert.equal((await as(otherKey, 'b', {})).body.id, b.id, 'also when the first one is gone');
  assert.equal((await as(key, 'a')).body.id, a.id);
});

const sendClip = async (id, body = MP4, k = key, map = 'de_mirage') => {
  const r = await fetch(`${B}/api/capture/clip/${map}/${id}`, { method: 'PUT', body, headers: { authorization: `Bearer ${k}`, 'content-type': 'video/mp4' } });
  return { status: r.status, body: await r.json() };
};

test('clips: stored for your own lineup, and removed on the site', async () => {
  const cmd = (n) => ({ throwCmd: `sv_throw_smokegrenade ${n} 2 3`, airTime: 4.82 });
  assert.equal((await sendClip('20')).status, 404, 'the lineup comes first');
  const { id } = (await send('20', cmd(1))).body;
  assert.equal((await lineup(id)).clip, undefined);
  assert.equal((await approve(id)).status, 200);
  assert.equal((await sendClip('20')).status, 200);
  let l = await lineup(id);
  assert.equal(l.airTime, 4.82);
  assert.equal(l.status, 'pending', 'a contributor cannot slip a clip into an approved lineup');
  assert.equal((await fetch(B + l.clip)).status, 401);
  const r = await fetch(B + l.clip, { headers: { cookie: boss } });
  assert.equal(r.headers.get('content-type'), 'video/mp4');
  assert.match(r.headers.get('cache-control'), /private/);
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), MP4);

  await send('20', cmd(1), {});
  assert.ok((await lineup(id)).clip, 'an update for the same throw keeps it');
  await call('PATCH', `/api/lineup/mirage/${id}`, { as: boss, body: { title: 'y' } });
  assert.ok((await lineup(id)).clip);
  await call('PATCH', `/api/lineup/mirage/${id}`, { as: boss, body: { removeClip: '1' } });
  l = await lineup(id);
  assert.deepEqual([l.clip, l.title], [undefined, 'y']);
});

test('a lineup is one throw: later ones change nothing', async () => {
  const first = { throwCmd: 'sv_throw_smokegrenade 1 2 3', type: 'smoke', throw: 'jump', click: 'left', to: { x: 1, y: 2, z: 3 }, airTime: 4.8 };
  const other = { throwCmd: 'sv_throw_molotov 7 8 9', type: 'molotov', throw: 'runjump', click: 'right', to: { x: 7, y: 8, z: 9 }, airTime: 1.2 };
  const { id } = (await send('25', first)).body;
  assert.equal((await sendClip('25')).status, 200);
  const before = await lineup(id);
  assert.equal((await send('25', other, {})).status, 200, 'accepted, so the program does not send it again');
  assert.deepEqual(await lineup(id), before);

  // F7 after other throws: the picture is added, the throw stays.
  assert.equal((await send('25', other, { 'aim.jpg': PNG, 'result.jpg': PNG })).status, 200);
  const l = await lineup(id);
  assert.ok(l.images.result && l.clip);
  for (const k of ['throwCmd', 'type', 'throw', 'click', 'to', 'airTime']) assert.deepEqual(l[k], before[k], k);

  // The same throw can still get another style (F8).
  await send('25', { ...first, throw: 'walkjump' }, {});
  assert.equal((await lineup(id)).throw, 'walkjump');
});

test('clips: only short, silent H.264 videos', async () => {
  await send('21');
  const changed = (from, to) => { const b = Buffer.from(MP4); b.write(to, b.lastIndexOf(from), 'latin1'); return b; };
  const long = Buffer.from(MP4); long.writeUInt32BE(36 * long.readUInt32BE(long.indexOf('mvhd') + 16), long.indexOf('mvhd') + 20);
  for (const [what, body] of Object.entries({
    empty: Buffer.alloc(0), html: Buffer.from('<script>alert(1)</script>'), picture: Buffer.from(PNG, 'base64'), 'cut off': MP4.subarray(0, -9),
    'not a video': changed('vide', 'soun'), 'another codec': changed('avc1', 'hvc1'), long,
  })) assert.equal((await sendClip('21', body)).status, 400, what);
  assert.equal((await sendClip('21', Buffer.alloc((60 << 20) + 1))).status, 413);
  assert.equal((await sendClip('21', MP4, 'wrong')).status, 401);
  assert.equal((await sendClip('..%2f21')).status, 404);
  assert.equal((await lineup('21')).clip, undefined);
  for (const airTime of ['4', -1, 61, {}]) assert.equal((await send('22', { airTime })).status, 400);
});

test('a malformed cookie or address breaks nothing', async () => {
  assert.equal((await call('GET', '/api/lineups', { as: `${boss}; other=100%` })).status, 200);
  assert.equal((await fetch(`${B}/%`)).status, 404);
});

test('changing the password signs out everywhere else', async () => {
  const other = (await login('kid', 'password2')).cookies;
  assert.equal((await call('POST', '/api/auth/password', { as: kid, body: { current: 'password2', password: 'password3' } })).status, 200);
  assert.equal((await call('GET', '/api/auth/me', { as: other })).body.user, null);
  assert.equal((await call('GET', '/api/auth/me', { as: kid })).body.user.name, 'kid');
});

test('no change is lost when many happen at once, also from the command line', async () => {
  await Promise.all([...Array(40)].map((_, i) => (i % 2
    ? call('POST', '/api/invites', { as: boss, body: { note: `site${i}`, role: 'contributor' } })
    : addUser(dir, `cli${i}`, 'contributor'))));
  await Promise.all([...Array(8)].map(() => call('POST', '/api/auth/keys', { as: boss })));
  const s = JSON.parse(await readFile(path.join(dir, 'users.json'), 'utf8'));
  assert.equal(s.invites.filter((i) => i.note?.startsWith('site')).length, 20);
  assert.equal(s.invites.filter((i) => i.name?.startsWith('cli')).length, 20);
  assert.equal(s.users.find((u) => u.name === 'boss').keys.length, 8);
});

test('when users.json cannot be written the server goes on, and recovers', { skip: process.getuid?.() === 0 }, async () => {
  const file = path.join(dir, 'users.json');
  const stored = JSON.parse(await readFile(file, 'utf8'));
  stored.users.find((u) => u.name === 'kid').keys[0].lastUsed = null;
  await writeFile(file, JSON.stringify(stored));
  await chmod(dir, 0o555);
  try {
    assert.equal((await call('GET', '/api/capture/ping', { headers: { authorization: `Bearer ${key}` } })).status, 200);
    assert.equal((await call('POST', '/api/invites', { as: boss, body: { note: 'ghost', role: 'contributor' } })).status, 500);
  } finally { await chmod(dir, 0o755); }
  const names = (await call('GET', '/api/users', { as: boss })).body.invites.map((i) => i.note);
  assert.ok(!names.includes('ghost'));
  assert.equal((await call('POST', '/api/invites', { as: boss, body: { note: 'later', role: 'contributor' } })).status, 200);
});

// Last: it uses up this address's attempts.
test('guessing is limited, also all at once and with made-up addresses, without locking the user out', async () => {
  const tries = await Promise.all([...Array(40)].map((_, i) => login('boss', 'bad', { headers: { 'x-forwarded-for': `9.9.9.${i}`, 'cf-connecting-ip': `8.8.8.${i}` } })));
  assert.ok(tries.filter((r) => r.status === 401).length <= 10);
  assert.equal((await login('boss', 'password1')).status, 429);
  assert.equal((await login('boss', 'password1', { as: boss })).status, 200, 'a browser used before still works');
});

test('the practice crosshair: admins set it, the capture program gets it, only checked values', async () => {
  const url = '/api/settings/crosshair';
  const ping = async () => (await call('GET', '/api/capture/ping', { headers: { authorization: `Bearer ${key}` } })).body.crosshair;
  const { standard } = (await call('GET', url, { as: boss })).body;
  assert.equal(standard.gap, 14);
  // The capture program has the same one, for when it hasn't reached a server yet.
  const look = await readFile(new URL('../tools/capture/cfg/nade_capture_look.cfg', import.meta.url), 'utf8');
  for (const [k, name] of [['r', 'cl_crosshaircolor_r'], ['g', 'cl_crosshaircolor_g'], ['b', 'cl_crosshaircolor_b'], ['outline', 'cl_crosshair_drawoutline'], ['length', 'cl_crosshair_length']]) assert.match(look, new RegExp(`^${name} ${standard[k]}$`, 'm'));
  const mine = { ...standard, r: 0, g: 255, b: 0, gap: -3, length: 8, thickness: 1, dot: true, outline: 2, style: 5, splitInner: 45 };
  assert.deepEqual(await ping(), standard);
  assert.equal((await call('GET', url)).status, 401);
  assert.equal((await call('PUT', url, { as: kid, body: mine })).status, 403);
  assert.equal((await call('DELETE', url, { as: kid })).status, 403);
  assert.equal((await call('PUT', url, { as: boss, body: { ...mine, extra: 'quit' } })).status, 200);
  assert.deepEqual(await ping(), mine);
  const code = 'CSvbPubOq37zTGqtsPTP5QTrp5CB4xFXiKRLfzJsm49ZRe';
  assert.equal((await call('PUT', url, { as: boss, body: { ...mine, code: `${code};quit` } })).status, 400);
  assert.equal((await call('PUT', url, { as: boss, body: { ...mine, code } })).body.code, code);
  assert.deepEqual(await ping(), mine);
  assert.equal((await call('PUT', url, { as: boss, body: mine })).body.code, null);
  for (const bad of [{ gap: '5; quit' }, { gap: 4000 }, { style: 10 }, { outline: true }, { splitOuter: 0.3 }, { gap: 1.5 }, { r: -1 }, { thickness: 33 }, { dot: 1 }, { length: null }, { length: 0, dot: false }]) {
    assert.equal((await call('PUT', url, { as: boss, body: { ...mine, ...bad } })).status, 400, JSON.stringify(bad));
  }
  assert.deepEqual(await ping(), mine);
  assert.deepEqual((await call('DELETE', url, { as: boss })).body.crosshair, standard);
  assert.deepEqual(await ping(), standard);
});

test('the mouse button: from the game, edited on the site, and kept', async () => {
  const { id } = (await send('click', { click: 'right' })).body;
  assert.equal((await lineup(id)).click, 'right');
  await call('PATCH', `/api/lineup/mirage/${id}`, { as: boss, body: { click: 'both' } });
  await send('click', { click: 'right' });
  assert.equal((await lineup(id)).click, 'both');
  await call('PATCH', `/api/lineup/mirage/${id}`, { as: boss, body: { click: '' } });
  assert.equal((await lineup(id)).click, undefined);
  assert.equal((await send('click2', { click: '<b>' })).status, 400);
});
