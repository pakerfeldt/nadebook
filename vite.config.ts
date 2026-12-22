import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';

const at = (p: string) => path.resolve(import.meta.dirname, p);

// The dev server serves files from the project folder. Never these: users, lineups and raw screenshots
// (the API checks who may see them). The first four are Vite's own defaults.
const PRIVATE = ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', ...['data', 'content', 'screenshots', 'local'].map((d) => `${at(d)}/**`)];

// While developing, the Rust server runs next to Vite and answers the API. It is built and started here;
// restart `npm run dev` after changing it.
const API = 5281;
const server: Plugin = {
  name: 'nadebook-server',
  apply: 'serve',
  configureServer(vite) {
    const p = spawn('cargo', ['run', '--quiet', '--manifest-path', at('server/Cargo.toml')], { cwd: at('.'), env: { ...process.env, PORT: String(API) }, stdio: 'inherit' });
    p.on('error', (e) => vite.config.logger.error(`cannot start the server (is Rust installed?): ${e.message}`));
    const stop = () => { p.kill(); };
    process.on('exit', stop);
    vite.httpServer?.on('close', stop);
  },
};

/** Nadebook's version (package.json), shown in the corner of every page. */
const { version } = JSON.parse(readFileSync(at('package.json'), 'utf8'));
const versionInPage: Plugin = { name: 'nadebook-version', transformIndexHtml: (html) => html.replace('%APP_VERSION%', version) };

const proxy = Object.fromEntries(['/api', '/lineup-images'].map((p) => [p, `http://127.0.0.1:${API}`]));

export default defineConfig({
  plugins: [server, versionInPage],
  // Fixed port, so bookmarks on other computers keep working.
  server: { host: true, port: 5280, strictPort: true, proxy, fs: { deny: PRIVATE }, watch: { ignored: ['**/content/**', '**/data/**', '**/target/**'] } },
  preview: { host: true, port: 5280, strictPort: true, proxy },
});
