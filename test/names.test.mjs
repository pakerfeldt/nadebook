// Names: people choose their own, and can change it. And data from before users had ids.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { addUser, PNG, startServer } from './server.mjs';

async function withServer(prepare, check) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nadebook-names-'));
  const start = async () => {
    const srv = await startServer(dir);
    const call = async (method, url, { body, as, key } = {}) => {
      const r = await fetch(srv.url + url, { method, body: body && JSON.stringify(body), headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(as ? { cookie: as } : {}), ...(key ? { authorization: `Bearer ${key}` } : {}) } });
      return { status: r.status, cookies: r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; '), body: await r.json().catch(() => null) };
    };
    return { srv, call };
  };
  try { await prepare(dir); await check(dir, start); } finally { await rm(dir, { recursive: true, force: true }); }
}
const up = (call, key, id) => call('POST', '/api/capture/lineup', { key, body: { name: `${id}~1`, images: { 'aim.png': PNG }, lineup: { id, map: 'de_mirage', title: id, side: 'T', type: 'smoke', throw: 'jump' } } });

test('an invitation has no name: whoever accepts it chooses one, and can change it later', () => withServer(async () => {}, async (dir, start) => {
  const a = await addUser(dir, 'boss', 'admin');
  const { srv, call } = await start();
  try {
    const boss = (await call('POST', '/api/auth/invite', { body: { token: a, password: 'password1' } })).cookies; // the suggested name
    assert.equal((await call('GET', '/api/auth/me', { as: boss })).body.user.name, 'boss');
    const { token, id } = (await call('POST', '/api/invites', { as: boss, body: { role: 'contributor', note: 'from work' } })).body;
    assert.deepEqual((await call('POST', '/api/auth/invite/check', { body: { token } })).body, { name: null, reset: false }, 'the note is for admins');
    for (const name of [undefined, '', '<b>', 'Boss', 'x'.repeat(33)]) assert.equal((await call('POST', '/api/auth/invite', { body: { token, name, password: 'password2' } })).status, 400, name);
    const kid = (await call('POST', '/api/auth/invite', { body: { token, name: 'Kid', password: 'password2' } })).cookies;
    assert.equal((await call('POST', '/api/auth/invite/check', { body: { token } })).status, 404, 'a link works once');
    assert.equal((await call('POST', `/api/invites/${id}/link`, { as: boss })).status, 404);

    const { key } = (await call('POST', '/api/auth/keys', { as: kid })).body;
    await up(call, key, 'one');
    assert.equal((await call('POST', '/api/auth/name', { as: kid, body: { name: 'BOSS' } })).status, 400);
    assert.equal((await call('POST', '/api/auth/name', { body: { name: 'x' } })).status, 401);
    const { rev } = (await call('GET', '/api/lineups/rev', { as: boss })).body;
    assert.equal((await call('POST', '/api/auth/name', { as: kid, body: { name: 'Björn' } })).body.user.name, 'Björn');
    const all = async (as) => (await call('GET', '/api/lineups', { as })).body;
    const now = await all(boss);
    assert.notEqual(now.rev, rev, 'others are told');
    const l = now.lineups[0];
    assert.deepEqual([l.author, l.mine, l.authorId], ['Björn', undefined, undefined]);
    assert.equal((await all(kid)).lineups[0].mine, true);
    assert.equal((await up(call, key, 'one')).body.created, false, 'still theirs in the game');
    assert.equal((await call('POST', '/api/auth/login', { body: { name: 'Kid', password: 'password2' } })).status, 401);
    assert.equal((await call('POST', '/api/auth/login', { body: { name: 'björn', password: 'password2' } })).status, 200);

    // Someone else takes the old name: not their lineups. And a removed user's lineups keep the last name.
    await call('POST', '/api/auth/invite', { body: { token: await addUser(dir, 'Kid', 'admin'), password: 'password3' } });
    const him = (await call('GET', '/api/users', { as: boss })).body.users.find((u) => u.name === 'Björn');
    assert.equal((await call('DELETE', `/api/users/${him.id}`, { as: boss })).status, 200);
    assert.equal((await all(boss)).lineups[0].author, 'Björn');

    // Removing an invitation ends its link.
    const other = (await call('POST', '/api/invites', { as: boss, body: { role: 'admin', note: '' } })).body;
    const fresh = (await call('POST', `/api/invites/${other.id}/link`, { as: boss })).body.token;
    assert.equal((await call('POST', '/api/auth/invite/check', { body: { token: other.token } })).status, 404);
    assert.equal((await call('DELETE', `/api/invites/${other.id}`, { as: boss })).status, 200);
    assert.equal((await call('POST', '/api/auth/invite/check', { body: { token: fresh } })).status, 404);
  } finally { await srv.stop(); }
}));

test('a name can change once in 30 days, freely on the first day, and by an admin at any time', () => withServer(async () => {}, async (dir, start) => {
  const file = path.join(dir, 'users.json');
  const a = await addUser(dir, 'boss', 'admin'), k = await addUser(dir, 'kid', 'contributor');
  const { srv, call } = await start();
  try {
    const join = async (token) => (await call('POST', '/api/auth/invite', { body: { token, password: 'password1' } })).cookies;
    const boss = await join(a), kid = await join(k);
    const rename = async (name, as = kid) => (await call('POST', '/api/auth/name', { as, body: { name } })).status;
    const me = async () => (await call('GET', '/api/auth/me', { as: kid })).body.user;
    const ago = (days) => new Date(Date.now() - days * 86400e3).toISOString();
    const set = async (name, change) => {
      const s = JSON.parse(await readFile(file, 'utf8'));
      Object.assign(s.users.find((u) => u.name === name), change);
      await writeFile(file, JSON.stringify(s));
    };
    for (const n of ['one', 'two', 'three']) assert.equal(await rename(n), 200);
    assert.equal((await me()).renameFrom, null);

    await set('three', { created: ago(2) });
    assert.equal(await rename('four'), 200);
    assert.equal(await rename('five'), 400);
    assert.equal(await rename('FOUR'), 200, 'only upper and lower case');
    const days = (Date.parse((await me()).renameFrom) - Date.now()) / 86400e3;
    assert.ok(days > 29.9 && days <= 30, days);
    await set('FOUR', { renamed: ago(29) });
    assert.equal(await rename('five'), 400);
    await set('FOUR', { renamed: ago(31) });
    assert.equal(await rename('five'), 200);

    const { users } = (await call('GET', '/api/users', { as: boss })).body;
    const url = `/api/users/${users.find((u) => u.name === 'five').id}`;
    const patch = async (body, as = boss) => (await call('PATCH', url, { as, body })).status;
    assert.equal(await patch({ name: 'six' }, kid), 403);
    assert.equal(await patch({ name: 'BOSS' }), 400);
    assert.equal(await patch({ name: '<b>' }), 400);
    assert.equal(await patch({ name: 'six' }), 200);
    assert.deepEqual([(await me()).name, (await me()).role], ['six', 'contributor']);
    await set('six', { created: ago(0) });
    assert.equal(await rename('five'), 400, 'not back again, even on the first day');
    assert.equal(await patch({ role: 'publisher' }), 200);
    assert.deepEqual([(await me()).name, (await me()).role], ['six', 'publisher']);
    await set('boss', { created: ago(9) });
    for (const n of ['chief', 'boss']) assert.equal(await rename(n, boss), 200, 'an admin');
  } finally { await srv.stop(); }
}));

test('data from before: sessions, links, keys and lineups go on working', () => withServer(async (dir) => {
  const salted = (t) => ({ salt: 'ab', hash: createHash('sha256').update(`ab${t}`).digest('hex') });
  const later = '2099-01-01T00:00:00.000Z';
  await writeFile(path.join(dir, 'users.json'), JSON.stringify({
    users: [
      { name: 'Old', role: 'admin', password: 'scrypt:1:1:1:x:x', link: null, created: '2026-01-01T00:00:00.000Z', keys: [{ id: '1', ...salted('the-key'), hint: 'key' }] },
      { name: 'New', role: 'contributor', password: null, link: { ...salted('the-link'), expires: later }, keys: [], created: later },
      { name: 'Late', role: 'contributor', password: null, link: { ...salted('late'), expires: '2020-01-01T00:00:00.000Z' }, keys: [] },
    ],
    sessions: [{ ...salted('the-session'), name: 'Old', expires: later }],
  }));
  for (const [id, more] of [['mine', { author: 'Old' }], ['gone', { author: 'Old', authorGone: true }], ['other', { author: 'Removed' }]]) {
    await mkdir(path.join(dir, 'lineups/mirage', id), { recursive: true });
    await writeFile(path.join(dir, 'lineups/mirage', id, 'lineup.json'), JSON.stringify({ title: id, side: 'T', type: 'smoke', ...more }));
    await writeFile(path.join(dir, 'lineups/mirage', id, 'aim.png'), Buffer.from(PNG, 'base64'));
  }
}, async (dir, start) => {
  let ids;
  for (const round of [1, 2]) { // and again after a restart
    const { srv, call } = await start();
    try {
      const as = 'nb_session=the-session';
      assert.equal((await call('GET', '/api/auth/me', { as })).body.user.name, 'Old');
      const { lineups } = (await call('GET', '/api/lineups', { as })).body;
      assert.deepEqual(lineups.map((l) => [l.id, l.author, !!l.mine]).sort(), [['gone', 'Old', false], ['mine', 'Old', true], ['other', 'Removed', false]]);
      assert.equal((await call('GET', '/api/capture/ping', { key: 'the-key' })).status, 200);
      assert.deepEqual((await call('POST', '/api/auth/invite/check', { body: { token: 'the-link' } })).body, { name: 'New', reset: false });
      const { users, invites } = (await call('GET', '/api/users', { as })).body;
      assert.deepEqual([users.length, invites.map((i) => [i.name, !!i.expires])], [1, [['New', true], ['Late', false]]]);
      if (round === 1) ids = users[0].id; else assert.equal(users[0].id, ids);
      if (round === 1) { // a new user with a removed one's name, before the restart
        await call('POST', '/api/auth/invite', { body: { token: await addUser(dir, 'Removed', 'contributor'), password: 'password1' } });
        const again = JSON.parse(await readFile(path.join(dir, 'users.json'), 'utf8'));
        assert.equal(again.users.length, 2);
        await call('DELETE', `/api/users/${again.users[1].id}`, { as });
      } else {
        assert.equal((await call('POST', '/api/auth/invite', { body: { token: 'the-link', password: 'password1' } })).body.user.name, 'New');
      }
    } finally { await srv.stop(); }
  }
}));
