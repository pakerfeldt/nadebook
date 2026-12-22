// Signing in through Steam, against a stand-in for Steam that confirms what we tell it to.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { addUser, startServer } from './server.mjs';

const SITE = 'http://nades.test';
const ANNA = '76561197960265729', BEN = '76561197960265730', EVE = '76561197960265731';
const ID = 'https://steamcommunity.com/openid/id/';
let persona = 'x', steam, endpoint, dir, srv, asked = [], confirm = true;

/** A browser: keeps its cookies, and has its own address (attempts are counted per address). */
let visitors = 0;
class Browser {
  jar = new Map();
  ip = `10.0.0.${++visitors}`;
  async call(method, url, body) {
    const r = await fetch(srv.url + url, {
      method, redirect: 'manual', body: body && JSON.stringify(body),
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), 'x-forwarded-for': this.ip, cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ') },
    });
    for (const c of r.headers.getSetCookie()) { const [, k, v] = /^([^=]+)=([^;]*)/.exec(c); if (v) this.jar.set(k, v); else this.jar.delete(k); }
    return { status: r.status, to: r.headers.get('location'), body: await r.json().catch(() => null) };
  }
  me = async () => (await this.call('GET', '/api/auth/me')).body.user;
  /** Off to Steam: what our server asked it. */
  start = async (body = {}) => {
    const r = await this.call('POST', '/api/auth/steam', body);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return new URL(r.body.url).searchParams;
  };
  back = async (q) => (await this.call('GET', `/api/auth/steam/return?${q}`)).to;
  steam = async (id, body) => this.back(answer(await this.start(body), id));
}
/** Steam's answer, as in the address it sends the browser back to. */
function answer(asked, id, change = {}) {
  const to = asked.get('openid.return_to');
  return new URLSearchParams({
    ...Object.fromEntries(new URL(to).searchParams),
    'openid.ns': 'http://specs.openid.net/auth/2.0', 'openid.mode': 'id_res', 'openid.op_endpoint': endpoint,
    'openid.claimed_id': ID + id, 'openid.identity': ID + id, 'openid.return_to': to, 'openid.response_nonce': `2026-01-01T00:00:00Z${Math.random()}`,
    'openid.assoc_handle': '1', 'openid.signed': 'signed,op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle', 'openid.sig': 'x', ...change,
  });
}

before(async () => {
  steam = http.createServer(async (req, res) => {
    if (req.method === 'GET') return void res.end(persona && `<profile><steamID64>1</steamID64><steamID><![CDATA[${persona}]]></steamID>${'x'.repeat(9000)}</profile>`);
    let b = ''; for await (const c of req) b += c;
    asked.push(new URLSearchParams(b));
    res.end(`ns:http://specs.openid.net/auth/2.0\nis_valid:${confirm}\n`);
  }).listen(0, '127.0.0.1');
  await once(steam, 'listening');
  endpoint = `http://127.0.0.1:${steam.address().port}/openid/login`;
  dir = await mkdtemp(path.join(os.tmpdir(), 'nadebook-steam-'));
  srv = await startServer(dir, { NADEBOOK_STEAM: 'invited', NADEBOOK_URL: SITE, NADEBOOK_STEAM_TEST: endpoint, NADEBOOK_PROXY: 'forwarded' });
});
after(async () => { await srv.stop(); steam.close(); await rm(dir, { recursive: true, force: true }); });

const anna = new Browser();
const idOf = async (name) => (await anna.call('GET', '/api/users')).body.users.find((u) => u.name === name).id;

test('a sign-up link, accepted with Steam', async () => {
  const token = await addUser(dir, 'Anna', 'admin');
  const q = await anna.start({ token });
  assert.equal(q.get('openid.realm'), SITE);
  assert.ok(q.get('openid.return_to').startsWith(`${SITE}/api/auth/steam/return?trip=`));
  assert.ok(!q.toString().includes(token), 'the link stays here');
  assert.equal(await anna.back(answer(q, ANNA)), '/#/welcome');
  assert.equal(asked.at(-1).get('openid.mode'), 'check_authentication');
  const me = await anna.me();
  assert.deepEqual([me.name, me.role, me.hasPassword, me.hasSteam], ['Anna', 'admin', false, true]);
  assert.equal((await new Browser().call('POST', '/api/auth/steam', { token })).status, 404, 'a link works once');
  assert.equal((await anna.call('DELETE', '/api/auth/steam')).status, 400, 'the only way in');
});

test('signing in: known accounts only', async () => {
  const b = new Browser();
  assert.equal(await b.steam(ANNA), '/#/');
  assert.equal((await b.me()).name, 'Anna');
  const c = new Browser();
  assert.equal(await c.steam(EVE), '/#/signin/steam-unknown');
  assert.equal(await c.me(), null);
  assert.equal((await new Browser().call('POST', '/api/auth/login', { name: 'Anna', password: '' })).status, 401);
});

test('answers that are not from Steam, or for something else, are refused', async () => {
  const bad = {
    'another provider': { 'openid.op_endpoint': 'https://evil.example/openid' },
    'another return address': { 'openid.return_to': 'https://evil.example/' },
    'an unsigned id': { 'openid.signed': 'op_endpoint,return_to,response_nonce' },
    'two ids': { 'openid.identity': ID + EVE },
    'an id that only starts right': { 'openid.claimed_id': `${ID}${ANNA}/x`, 'openid.identity': `${ID}${ANNA}/x` },
    'an id somewhere else': { 'openid.claimed_id': `https://evil.example/openid/id/${ANNA}`, 'openid.identity': `https://evil.example/openid/id/${ANNA}` },
    'another mode': { 'openid.mode': 'setup_needed' },
  };
  for (const [what, change] of Object.entries(bad)) {
    const b = new Browser(), n = asked.length;
    assert.equal(await b.back(answer(await b.start(), ANNA, change)), '/#/signin/steam-failed', what);
    assert.equal(asked.length, n, `${what}: Steam isn't even asked`);
    assert.equal(await b.me(), null, what);
  }
});

test('Steam has the last word, and an answer works once, in one browser', async () => {
  const b = new Browser();
  confirm = false;
  assert.equal(await b.steam(ANNA), '/#/signin/steam-failed');
  confirm = true;
  const q = answer(await b.start(), ANNA);
  const cookie = b.jar.get('nb_steam');
  const thief = new Browser();
  assert.equal(await thief.back(q), '/#/signin/steam-failed', 'without the cookie');
  await thief.start();
  assert.equal(await thief.back(q), '/#/signin/steam-failed', 'with their own cookie');
  assert.equal(await b.back(`${q}&openid.claimed_id=${encodeURIComponent(ID + EVE)}`), '/#/signin/steam-failed', 'a value twice');
  b.jar.set('nb_steam', cookie);
  assert.equal(await b.back(q), '/#/');
  thief.jar.set('nb_steam', cookie);
  assert.equal(await thief.back(q), '/#/signin/steam-failed', 'a second time');
  assert.equal(await thief.me(), null);
});

test('adding Steam to an account takes the password, and one Steam account is one user', async () => {
  const ben = new Browser();
  await ben.call('POST', '/api/auth/invite', { token: await addUser(dir, 'Ben', 'contributor'), password: 'password1' });
  assert.equal((await ben.call('POST', '/api/auth/steam', { connect: true, password: 'wrong' })).status, 400);
  assert.equal((await new Browser().call('POST', '/api/auth/steam', { connect: true, password: 'password1' })).status, 401);
  const connect = { connect: true, password: 'password1' };
  assert.equal(await ben.steam(ANNA, connect), '/#/account/steam-taken');
  // Someone else signed in there in the meantime.
  const q = await ben.start(connect);
  const mine = ben.jar.get('nb_session');
  ben.jar.set('nb_session', anna.jar.get('nb_session'));
  assert.equal(await ben.back(answer(q, BEN)), '/#/signin/steam-failed');
  ben.jar.set('nb_session', mine);
  assert.equal(await ben.steam(BEN, connect), '/#/account');
  assert.equal((await ben.me()).hasSteam, true);
  const again = new Browser();
  assert.equal(await again.steam(BEN), '/#/');
  assert.equal((await again.me()).name, 'Ben');
  // Someone else can't take it over with their own link either.
  assert.equal(await new Browser().steam(BEN, { token: await addUser(dir, 'Cat', 'contributor') }), '/#/signin/steam-taken');
});

test('what someone wants can not be changed on the way', async () => {
  const eve = new Browser();
  const q = await eve.start();
  const [text, sign] = eve.jar.get('nb_steam').split('.');
  const trip = JSON.parse(Buffer.from(text, 'base64url'));
  trip.want = { connect: { user: await idOf('Anna') } };
  eve.jar.set('nb_steam', `${Buffer.from(JSON.stringify(trip)).toString('base64url')}.${sign}`);
  assert.equal(await eve.back(answer(q, EVE)), '/#/signin/steam-failed');
});

test('a reset ends the old ways in', async () => {
  const url = `/api/users/${await idOf('Ben')}/link`;
  const { token } = (await anna.call('POST', url, {})).body;
  const ben = new Browser();
  assert.equal((await ben.call('POST', '/api/auth/invite/check', { token })).body.reset, true);
  assert.equal((await ben.call('POST', '/api/auth/invite', { token, password: 'password2' })).status, 200);
  assert.equal(await new Browser().steam(BEN), '/#/signin/steam-unknown');
  // And with Steam: the password is gone.
  const second = (await anna.call('POST', url, {})).body.token;
  const q = await new Browser().start({ token: second });
  assert.ok(q);
  assert.equal(await new Browser().steam(BEN, { token: second }), '/#/account');
  assert.equal((await new Browser().call('POST', '/api/auth/login', { name: 'Ben', password: 'password2' })).status, 401);
});

test('a new user starts with their Steam name, made to fit', async () => {
  const names = [['  <b>N1ko</b> \u2605 ', 'b N1ko b'], ['Anna', 'Anna 2'], ['\u2605\u2605', 'Player'], ['', 'Player 2'], ['x'.repeat(200), 'x'.repeat(28)]];
  for (const [i, [there, here]] of names.entries()) {
    persona = there;
    const b = new Browser();
    const { token } = (await anna.call('POST', '/api/invites', { role: 'contributor', note: 'someone' })).body;
    assert.equal(await b.steam(`7656119796027000${i}`, { token }), '/#/welcome');
    assert.equal((await b.me()).name, here);
  }
});

test('cancelling is fine, and guessing is slowed down', async () => {
  const b = new Browser();
  const q = await b.start();
  assert.equal(await b.back(`${new URL(q.get('openid.return_to')).search.slice(1)}&openid.mode=cancel`), '/#/signin');
  for (let i = 0; i < 10; i++) assert.equal(await b.back('x=1'), '/#/signin/steam-failed');
  assert.equal(await b.back('x=1'), '/#/signin/steam-busy');
});

test('off unless a site turns it on, and only with its address', async () => {
  for (const env of [{}, { NADEBOOK_STEAM: 'off', NADEBOOK_URL: SITE }, { NADEBOOK_STEAM: 'invited' }, { NADEBOOK_STEAM: 'open', NADEBOOK_URL: SITE }]) {
    const d = await mkdtemp(path.join(os.tmpdir(), 'nadebook-steam-')), s = await startServer(d, env);
    try {
      assert.equal((await (await fetch(`${s.url}/api/auth/me`)).json()).steam, false);
      assert.equal((await fetch(`${s.url}/api/auth/steam`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 404);
      assert.equal((await fetch(`${s.url}/api/auth/steam/return?x=1`, { redirect: 'manual' })).status, 404);
    } finally { await s.stop(); await rm(d, { recursive: true, force: true }); }
  }
});
