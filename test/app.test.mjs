// Where people get the capture program: from GitHub, from this server (its own build), or nowhere.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { addUser, startServer } from './server.mjs';

const REPO = 'https://github.com/someone/nadebook';
const SITE = 'https://nades.example.com';

/** A server with a build of the program that updates from `updates`. */
async function withApp(mode, updates, check) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nadebook-app-'));
  const build = path.join(dir, 'build');
  await mkdir(build);
  await writeFile(path.join(build, 'Nadebook-v7.zip'), 'the zip');
  await writeFile(path.join(build, 'app.json'), JSON.stringify({ version: 7, updates, file: 'Nadebook-v7.zip', size: 7, sha256: 'abc', built: 'now' }));
  const srv = await startServer(dir, { NADEBOOK_APP: mode, NADEBOOK_APP_DIR: build, NADEBOOK_ACCESS: 'protected' });
  try {
    const token = await addUser(dir, 'boss', 'admin');
    const res = await fetch(`${srv.url}/api/auth/invite`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, password: 'password1' }) });
    const cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const { key } = await (await fetch(`${srv.url}/api/auth/keys`, { method: 'POST', headers: { cookie } })).json();
    const get = (url, headers = { authorization: `Bearer ${key}` }) => fetch(srv.url + url, { headers });
    await check({ get, app: async () => { const r = await get('/api/app'); return { status: r.status, ...(await r.json()) }; }, ping: async () => (await (await get('/api/capture/ping')).json()).app });
  } finally {
    await srv.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

test('github, the default: this server only says which version it needs', async () => {
  for (const mode of ['', 'github']) {
    await withApp(mode, REPO, async ({ get, app, ping }) => {
      const a = await app();
      assert.equal(a.version, 7);
      assert.equal(a.updates, REPO);
      assert.equal(a.download, `${REPO}/releases/download/app-v7/Nadebook-v7.zip`);
      assert.equal(await ping(), 7);
      assert.equal((await get('/api/app/download')).status, 404);
      assert.equal((await get('/api/app', {})).status, 401);
    });
  }
});

test('own: this server hands out its build', async () => {
  await withApp('own', SITE, async ({ get, app }) => {
    const a = await app();
    assert.deepEqual([a.version, a.updates, a.download], [7, SITE, '/api/app/download']);
    // The program fetches its updates without its app key.
    assert.equal(await (await get('/api/app/download', {})).text(), 'the zip');
  });
});

test('a build of its own is not offered by accident, and off is off', async () => {
  await withApp('github', SITE, async ({ app, ping }) => {
    assert.equal((await app()).status, 404);
    assert.equal(await ping(), null);
  });
  await withApp('off', REPO, async ({ get, app }) => {
    assert.equal((await app()).status, 404);
    assert.equal((await get('/api/app/download')).status, 404);
  });
});
