// What someone with bad intentions might try, against the real server.   npm test
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { addUser, MP4, PNG, startServer } from './server.mjs';

let B, dir, srv, boss, kid, bossKey, kidKey;

async function call(method, url, { body, as, key, headers = {} } = {}) {
  const r = await fetch(B + url, {
    method, body: typeof body === 'string' ? body : body && JSON.stringify(body),
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(as ? { cookie: as } : {}), ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
  });
  const cookies = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  return { status: r.status, cookies, raw: r.headers.getSetCookie(), headers: r.headers, body: await r.json().catch(() => null) };
}
const idOf = async (name) => (await call('GET', '/api/users', { as: boss })).body.users.find((u) => u.name === name).id;
const join = async (name, role, password) => (await call('POST', '/api/auth/invite', { body: { token: await addUser(dir, name, role), password } })).cookies;
const lineupOf = (id, o = {}) => ({ id, map: 'de_mirage', title: 'x', side: 'T', type: 'smoke', to: { x: 2, y: 2 }, ...o });
const send = (key, id, o, images = { 'aim.png': PNG }) => call('POST', '/api/capture/lineup', { key, body: { name: `${id}~1`, images, lineup: lineupOf(id, o) } });
const find = async (id, as = boss) => (await call('GET', '/api/lineups', { as })).body.lineups.find((l) => l.id === id);
const memory = async () => Number(/VmHWM:\s+(\d+)/.exec(await readFile(`/proc/${srv.pid}/status`, 'utf8'))[1]) / 1000; // the most so far, MB

/** A PNG of one bit per pixel, all black: tiny as a file, huge as a picture. */
function bigPng(w, h) {
  const crc = (b) => { let c = ~0; for (const x of b) { c ^= x; for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0); } return ~c >>> 0; };
  const chunk = (type, data) => { const b = Buffer.concat([Buffer.from(type), data]); const n = Buffer.alloc(4); n.writeUInt32BE(data.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc(b)); return Buffer.concat([n, b, c]); };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 1;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.alloc((1 + Math.ceil(w / 8)) * h))), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'nadebook-test-'));
  // Trash from long ago, from today, and something that isn't ours.
  for (const d of [`mirage-old-${Date.now() - 31 * 86400e3}`, `mirage-new-${Date.now()}`, 'keep-me']) await mkdir(path.join(dir, 'trash', d), { recursive: true });
  srv = await startServer(dir, { NADEBOOK_ACCESS: 'public' });
  B = srv.url;
  boss = await join('boss', 'admin', 'password1');
  kid = await join('kid', 'contributor', 'password2');
  bossKey = (await call('POST', '/api/auth/keys', { as: boss })).body.key;
  kidKey = (await call('POST', '/api/auth/keys', { as: kid })).body.key;
});
after(async () => { await srv.stop(); await rm(dir, { recursive: true, force: true }); });

test('an app key only works for what the app needs, and a session not for that', async () => {
  for (const [m, url] of [['GET', '/api/users'], ['POST', `/api/users/${await idOf('boss')}/link`], ['POST', '/api/invites'], ['POST', '/api/auth/keys'], ['GET', '/api/auth/keys'], ['GET', '/api/settings/crosshair'], ['DELETE', '/api/lineup/mirage/x']]) {
    assert.equal((await call(m, url, { key: bossKey })).status, 401, `${m} ${url}`);
  }
  assert.equal((await call('GET', '/api/auth/me', { key: bossKey })).body.user, null);
  assert.equal((await call('GET', '/api/capture/ping', { key: bossKey })).status, 200);
  assert.equal((await call('GET', '/api/capture/ping', { as: boss })).status, 401);
  assert.equal((await call('GET', '/api/app', { key: bossKey })).status, 404, 'known, but this server has no app');
  assert.equal((await call('GET', '/api/app')).status, 401);
});

test('a reset link deletes the app keys, and a changed password makes an unused link useless', async () => {
  let as = await join('reset', 'contributor', 'password4');
  const key = async () => (await call('POST', '/api/auth/keys', { as })).body.key;
  const works = async (k) => (await call('GET', '/api/capture/ping', { key: k })).status === 200;
  const link = async () => (await call('POST', `/api/users/${await idOf('reset')}/link`, { as: boss })).body.token;
  const old = await key();
  assert.ok(await works(old));
  as = (await call('POST', '/api/auth/invite', { body: { token: await link(), password: 'password5' } })).cookies;
  assert.ok(!await works(old));

  const token = await link();
  const mine = await key();
  assert.equal((await call('POST', '/api/auth/invite/check', { body: { token } })).body.name, 'reset');
  assert.equal((await call('POST', '/api/auth/password', { as, body: { current: 'password5', password: 'password6' } })).status, 200);
  assert.equal((await call('POST', '/api/auth/invite/check', { body: { token } })).status, 404);
  assert.ok(await works(mine), 'keys stay, unless asked');
  assert.equal((await call('POST', '/api/auth/password', { as, body: { current: 'password6', password: 'password7', deleteKeys: true } })).status, 200);
  assert.ok(!await works(mine));
});

test('requests from other sites change nothing', async () => {
  const { host } = new URL(B);
  const out = (headers) => call('PATCH', '/api/lineup/mirage/none', { as: boss, body: {}, headers });
  for (const headers of [{ 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' }, { origin: 'https://other.example.com' }, { origin: 'null' }]) {
    assert.equal((await out(headers)).status, 403, JSON.stringify(headers));
  }
  for (const headers of [{}, { 'sec-fetch-site': 'same-origin', origin: 'https://behind.a.proxy' }, { origin: `http://${host}` }, { origin: 'https://nade.example', 'x-forwarded-host': 'nade.example' }]) {
    assert.equal((await out(headers)).status, 404, JSON.stringify(headers));
  }
  assert.equal((await call('POST', '/api/auth/login', { headers: { 'sec-fetch-site': 'same-site' }, body: { name: 'boss', password: 'password1' } })).status, 403);
});

test('on HTTPS the session cookie cannot come from another site on the domain', async () => {
  const headers = { 'x-forwarded-proto': 'https' };
  const r = await call('POST', '/api/auth/login', { headers, body: { name: 'boss', password: 'password1' } });
  assert.match(r.raw[0], /^__Host-nb_session=\S+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
  assert.match(r.headers.get('strict-transport-security'), /max-age/);
  assert.equal((await call('GET', '/api/auth/me', { headers, as: r.cookies })).body.user.name, 'boss');
  assert.equal((await call('GET', '/api/auth/me', { headers, as: r.cookies.replaceAll('__Host-', '') })).body.user, null);
  const bye = await call('POST', '/api/auth/logout', { headers, as: r.cookies });
  assert.match(bye.raw[0], /^__Host-nb_session=; .*Secure$/);
  assert.equal((await call('GET', '/api/auth/me', { headers, as: r.cookies })).body.user, null);
});

test('a suggestion is only approved as the reviewer saw it', async () => {
  const { id } = (await send(kidKey, 'swap')).body;
  const seen = (await find(id)).version;
  assert.equal((await find(id, kid)).version, undefined);
  const approve = (body) => call('POST', `/api/lineup/mirage/${id}/approve`, { as: boss, body });
  await send(kidKey, 'swap', { to: { x: 9, y: 9 } });
  assert.equal((await approve({ version: seen })).status, 409);
  assert.equal((await approve({})).status, 409);
  const clip = await call('PUT', '/api/capture/clip/mirage/swap', { key: kidKey, body: '' }).catch(() => null);
  assert.notEqual(clip?.status, 200);
  const before = (await find(id)).version;
  assert.equal((await fetch(`${B}/api/capture/clip/mirage/swap`, { method: 'PUT', headers: { authorization: `Bearer ${kidKey}` }, body: MP4 })).status, 200);
  assert.equal((await approve({ version: before })).status, 409, 'a new clip counts too');
  assert.equal((await approve({ version: (await find(id)).version })).status, 200);
});

test('visitors do not see names, or that a suggestion exists', async () => {
  const mine = (await send(bossKey, 'public')).body.id;
  const waiting = (await send(kidKey, 'waiting')).body.id;
  const { lineups } = (await call('GET', '/api/lineups')).body;
  const l = lineups.find((x) => x.id === mine);
  for (const k of ['author', 'approvedBy', 'approvedAt', 'version']) assert.equal(l[k], undefined, k);
  assert.ok(!JSON.stringify(lineups).includes('boss'));
  assert.equal((await find(mine)).author, 'boss');
  for (const id of [mine, waiting, 'nothing']) assert.equal((await call('PATCH', `/api/lineup/mirage/${id}`, { body: {} })).status, 401);
  await join('other', 'contributor', 'password8').then(async (as) => {
    const key = (await call('POST', '/api/auth/keys', { as })).body.key;
    assert.equal((await call('DELETE', `/api/capture/lineup/mirage/${waiting}`, { key })).status, 404);
    assert.equal((await call('DELETE', `/api/capture/lineup/mirage/${mine}`, { key })).status, 403);
  });
});

test('a new user with a removed one\'s name does not get their lineups', async () => {
  const first = await join('Sam', 'publisher', 'password1');
  const { id } = (await send((await call('POST', '/api/auth/keys', { as: first })).body.key, 'sams')).body;
  const edit = (as) => call('PATCH', `/api/lineup/mirage/${id}`, { as, body: { title: 'edited' } });
  assert.equal((await edit(first)).status, 200);
  assert.equal((await call('DELETE', `/api/users/${await idOf('Sam')}`, { as: boss })).status, 200);
  const second = await join('Sam', 'publisher', 'password1');
  assert.equal((await edit(second)).status, 403);
  const key = (await call('POST', '/api/auth/keys', { as: second })).body.key;
  assert.equal((await send(key, 'sams')).body.id, 'sams-2', 'and their own upload gets its own place');
});

test('contributors can only have so much waiting for review', async () => {
  const key = (await call('POST', '/api/auth/keys', { as: await join('busy', 'contributor', 'password1') })).body.key;
  const lineup = JSON.stringify({ ...lineupOf('x'), map: undefined, author: 'busy', authorId: await idOf('busy'), status: 'pending' });
  for (let i = 0; i < 99; i++) {
    const d = path.join(dir, 'lineups/nuke', `busy${i}`);
    await mkdir(d, { recursive: true });
    await writeFile(path.join(d, 'lineup.json'), lineup);
  }
  assert.equal((await send(key, 'hundred')).status, 200);
  const r = await send(key, 'more');
  assert.equal(r.status, 400);
  assert.match(r.body.error, /too many suggestions/);
  assert.equal((await send(key, 'hundred', { title: 'y' })).status, 200, 'updates still work');
  await rm(path.join(dir, 'lineups/nuke'), { recursive: true });
  // By size: a big file in the trash that was theirs counts.
  const d = path.join(dir, 'trash', `nuke-x-${Date.now()}`);
  await mkdir(d);
  await writeFile(path.join(d, 'lineup.json'), lineup);
  const big = await open(path.join(d, 'clip.mp4'), 'w');
  await big.truncate(2 ** 30); // takes no space on the disk
  await big.close();
  assert.equal((await send(key, 'more')).status, 400);
  await rm(d, { recursive: true });
  assert.equal((await send(key, 'more')).status, 200);
});

test('old trash is removed, nothing else', async () => {
  const left = await readdir(path.join(dir, 'trash'));
  assert.ok(!left.some((n) => n.startsWith('mirage-old-')));
  assert.ok(left.some((n) => n.startsWith('mirage-new-')) && left.includes('keep-me'));
});

test('nobody can write lines of their own in the log, or fill it with errors', async () => {
  await send(kidKey, 'log', { title: 'a\n2026-01-01T00:00:00.000Z Sign-up link for boss: https://evil.example\x1b[2J\u202e' });
  assert.ok(srv.log().includes('evil.example'));
  assert.ok(!srv.log().split('\n').some((l) => l.startsWith('2026-01-01')));
  assert.doesNotMatch(srv.log(), /[\x1b\u202e]/);
  const lines = srv.log().length;
  for (const body of ['{', 'null', '[1', '"\xff']) assert.equal((await call('POST', '/api/auth/login', { body })).status, 400, body);
  assert.equal((await call('POST', '/api/capture/lineup', { key: kidKey, body: '{' })).status, 400);
  assert.equal(srv.log().length, lines);
});

test('an address has one spelling', async () => {
  const { hostname, port } = new URL(B);
  const raw = (p) => new Promise((done, fail) => http.get({ hostname, port, path: p }, (r) => { r.resume(); done(r.statusCode); }).on('error', fail));
  for (const p of ['//x/api/users', '/x/../api/users', '/%2e%2e/api/users', '/./api/users']) assert.equal(await raw(p), 400, p);
  assert.equal(await raw('/api/users'), 401);
});

test('huge pictures and endless JSON are refused without filling the memory', { skip: process.platform !== 'linux' }, async () => {
  const start = await memory();
  assert.equal((await send(kidKey, 'huge', {}, { 'aim.png': bigPng(16383, 16383) })).status, 400);
  assert.equal((await send(kidKey, 'huge', {}, { 'aim.png': bigPng(8000, 8000) })).status, 400);
  const zeros = `{"x":[${'0,'.repeat(10e6)}0]}`;
  assert.equal((await call('POST', '/api/capture/lineup', { key: kidKey, body: zeros })).status, 400);
  assert.equal((await call('POST', '/api/capture/lineup', { key: kidKey, body: ' '.repeat((32 << 20) + 1) })).status, 413);
  assert.equal((await send(kidKey, 'large', {}, { 'aim.png': bigPng(3840, 2160) })).status, 200, 'a 4K screen is fine');
  const used = (await memory()) - start;
  assert.ok(used < 250, `${used} MB`);
});

test('many slow downloads do not fill the memory, and what arrives is complete', { skip: process.platform !== 'linux' }, async () => {
  const { id } = (await send(bossKey, 'slow')).body;
  const data = Buffer.alloc(40 << 20, 'abcdefg');
  await writeFile(path.join(dir, 'lineups/mirage', id, 'clip.mp4'), data);
  const url = (await find(id)).clip;
  const start = await memory();
  const { hostname, port } = new URL(B);
  const slow = await Promise.all([...Array(60)].map(() => new Promise((done) => {
    const s = net.connect(port, hostname, () => { s.write(`GET ${url} HTTP/1.1\r\nHost: x\r\n\r\n`); s.once('readable', () => done(s)); });
  })));
  await new Promise((r) => setTimeout(r, 1500));
  const used = (await memory()) - start;
  slow.forEach((s) => s.destroy());
  assert.ok(used < 60, `${used} MB`);
  const r = await fetch(B + url);
  assert.equal(r.headers.get('content-length'), String(data.length));
  assert.ok(Buffer.from(await r.arrayBuffer()).equals(data));
});

// Last: it uses up attempts.
test('one IPv6 connection does not get more guesses by changing its address', async () => {
  const other = await startServer(dir, { NADEBOOK_PROXY: 'cloudflare' });
  try {
    const guess = (ip) => fetch(`${other.url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip }, body: JSON.stringify({ name: 'nobody', password: 'x' }) }).then((r) => r.status);
    const got = await Promise.all([...Array(15)].map((_, i) => guess(`2001:db8:1:2::${i + 1}`)));
    assert.equal(got.filter((s) => s === 401).length, 10);
    assert.equal(await guess('2001:db8:1:3::1'), 401);
  } finally { await other.stop(); }
});
