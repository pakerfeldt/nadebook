// Executes, against the real server.   npm test
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { addUser, PNG, startServer } from './server.mjs';

let B, dir, srv, boss, pub, kid, one, two, waiting;

async function call(method, url, { body, as } = {}) {
  const r = await fetch(B + url, { method, body: body && JSON.stringify(body), headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(as?.startsWith('Bearer') ? { authorization: as } : as ? { cookie: as } : {}) } });
  return { status: r.status, cookies: r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; '), body: await r.json().catch(() => null) };
}
const join = async (name, role) => (await call('POST', '/api/auth/invite', { body: { token: await addUser(dir, name, role), password: 'password1' } })).cookies;
const record = async (as, id) => {
  const { key } = (await call('POST', '/api/auth/keys', { as })).body;
  return (await call('POST', '/api/capture/lineup', { as: `Bearer ${key}`, body: { name: `${id}~1`, images: { 'aim.png': PNG }, lineup: { id, map: 'de_mirage', title: id, side: 'T', type: 'smoke', to: { x: 2, y: 2 } } } })).body.id;
};
const executes = async (as) => (await call('GET', '/api/lineups', { as })).body.executes;
const step = (lineup, player, at) => ({ lineup, player, at });
const make = (steps, o = {}) => call('POST', '/api/execute/mirage', { as: pub, body: { title: 'A split', side: 'T', steps, ...o } });

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'nadebook-test-'));
  srv = await startServer(dir, { NADEBOOK_ACCESS: 'public' });
  B = srv.url;
  boss = await join('boss', 'admin'); pub = await join('pub', 'publisher'); kid = await join('kid', 'contributor');
  one = await record(pub, 'one'); two = await record(pub, 'two'); waiting = await record(kid, 'three');
});
after(async () => { await srv.stop(); await rm(dir, { recursive: true, force: true }); });

test('made, shown to everyone, changed and deleted', async () => {
  const { id } = (await make([step(one, 1, 1), step(two, 2, 1), step(one, 1, 7)])).body;
  const [e] = await executes();
  assert.deepEqual(e.steps, [step(one, 1, 1), step(two, 2, 1), step(one, 1, 2)]); // numbers without gaps
  assert.deepEqual([e.id, e.map, e.title, e.side, e.authorId], [id, 'mirage', 'A split', 'T', undefined]);
  assert.equal((await call('PUT', `/api/execute/mirage/${id}`, { as: boss, body: { title: 'Retake', side: 'CT', steps: [step(two, 5, 1)] } })).status, 200);
  const [c] = await executes();
  assert.deepEqual([c.title, c.side, c.steps], ['Retake', 'CT', [step(two, 5, 1)]]);
  assert.equal((await call('DELETE', `/api/execute/mirage/${id}`, { as: pub })).status, 200);
  assert.deepEqual(await executes(), []);
  assert.ok((await readdir(path.join(dir, 'trash'))).some((f) => f.startsWith(`execute-mirage-${id}-`)));
  assert.equal((await call('DELETE', `/api/execute/mirage/${id}`, { as: pub })).status, 404);
});

test('only admins and publishers may', async () => {
  const { id } = (await make([step(one, 1, 1)])).body;
  const body = { title: 'x', side: 'T', steps: [step(one, 1, 1)] };
  for (const [as, status] of [[kid, 403], [undefined, 401]]) {
    assert.equal((await call('POST', '/api/execute/mirage', { as, body })).status, status);
    assert.equal((await call('PUT', `/api/execute/mirage/${id}`, { as, body })).status, status);
    assert.equal((await call('DELETE', `/api/execute/mirage/${id}`, { as })).status, status);
  }
  await call('DELETE', `/api/execute/mirage/${id}`, { as: pub });
});

test('wrong ones are refused', async () => {
  for (const steps of [[], 'x', [step(one, 0, 1)], [step(one, 6, 1)], [step(one, 1.5, 1)], [step(one, 1, 0)], [step(one, 1, 1), step(two, 1, 1)], [step(one, 1, 2), step(two, 1, 1)], [step('../x', 1, 1)], [step('nope', 1, 1)],
    [step(waiting, 1, 1)], Array(51).fill(step(one, 1, 1))]) assert.equal((await make(steps)).status, 400, JSON.stringify(steps).slice(0, 80));
  assert.equal((await make([step(one, 1, 1)], { title: '  ' })).status, 400);
  assert.equal((await make([step(one, 1, 1)], { side: 'X' })).status, 400);
  assert.equal((await call('POST', '/api/execute/inferno', { as: pub, body: { title: 'x', side: 'T', steps: [step(one, 1, 1)] } })).status, 400); // another map's lineup
  assert.deepEqual(await executes(), []);
});

test('a deleted lineup leaves its executes, and the others keep their timing', async () => {
  const x = await record(pub, 'four');
  const { id } = (await make([step(one, 1, 1), step(x, 1, 2), step(two, 2, 2)])).body;
  await call('DELETE', `/api/lineup/mirage/${x}`, { as: pub });
  assert.deepEqual((await executes()).find((e) => e.id === id).steps, [step(one, 1, 1), step(two, 2, 2)]);
});
