// Builds the capture program's download: dist-app/Nadebook-<version>.zip plus dist-app/app.json
// ({ version, updates, file, size, sha256, built }), which the server reads to offer the download and to
// tell running programs about updates. The version is one whole number, shown as v1, v2, ...: it is
// tools/capture/app.json. Raise it by one whenever the program or its cfg files change, or running
// programs won't offer the update.
//
// "updates" in the same file is where the app gets its updates, and it is built in: a site can never
// change it. A GitHub repository (from its releases) or, for a site's own app, that site's address:
//
//   node tools/build-app.mjs                                            (part of `npm run build`)
//   NADEBOOK_APP_SOURCE=https://nades.example.com node tools/build-app.mjs
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT = path.resolve(import.meta.dirname, '..');
const CAP = path.join(ROOT, 'tools/capture');
const OUT = path.join(ROOT, 'dist-app');
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

/** The cfg files and their manifest.json (a SHA-256 per file, so the program can tell an outdated
 *  install in CS2 from one the player changed). Also used by tools/pc-dev.mjs. */
export async function cfgFiles() {
  const names = (await readdir(path.join(CAP, 'cfg'))).filter((f) => f.endsWith('.cfg')).sort();
  const files = {};
  const data = {};
  for (const n of names) { data[n] = await readFile(path.join(CAP, 'cfg', n)); files[n] = sha256(data[n]); }
  const version = sha256(JSON.stringify(files)).slice(0, 8);
  return { data, manifest: JSON.stringify({ version, files }, null, 2) + '\n' };
}

const INSTALL_CMD = `@echo off\r\nrem Installs the Nadebook capture program for this Windows user.\r\npowershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"\r\n`;
const README = (v) => `Nadebook capture v${v}\r\n\r\nRecords CS2 lineups in game and sends them to your Nadebook server.\r\n\r\n1. Unzip this folder anywhere.\r\n2. Double-click "Install Nadebook.cmd".\r\n3. In the Nadebook window, enter the server's address and an app key\r\n   (make one on the site: your name in the top right, then "New app key").\r\n\r\nIt installs to %LOCALAPPDATA%\\Nadebook with a Start menu shortcut (it does not\r\nstart with Windows), and updates itself with one click when a new version is out.\r\n`;

// A minimal zip writer (deflate), so the build needs nothing but Node.
function zip(entries) {
  const local = []; const central = []; let offset = 0;
  const dos = (() => { const d = new Date(); return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() }; })();
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const crc = zlib.crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0800, 6); head.writeUInt16LE(8, 8);
    head.writeUInt16LE(dos.time, 10); head.writeUInt16LE(dos.date, 12); head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(deflated.length, 18); head.writeUInt32LE(data.length, 22); head.writeUInt16LE(nameBuf.length, 26);
    local.push(head, nameBuf, deflated);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(8, 10);
    c.writeUInt16LE(dos.time, 12); c.writeUInt16LE(dos.date, 14); c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(deflated.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(nameBuf.length, 28);
    c.writeUInt32LE(offset, 42);
    central.push(c, nameBuf);
    offset += head.length + nameBuf.length + deflated.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, cd, end]);
}

export async function buildApp() {
  const app = JSON.parse(await readFile(path.join(CAP, 'app.json'), 'utf8'));
  const { version } = app;
  const updates = (process.env.NADEBOOK_APP_SOURCE || app.updates).replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s"]+$/.test(updates)) throw new Error('NADEBOOK_APP_SOURCE must be an address such as https://nades.example.com');
  if (!Number.isInteger(version) || version < 1) throw new Error('tools/capture/app.json: "version" must be a whole number (1, 2, 3, ...)');
  const cfg = await cfgFiles();
  const dir = 'Nadebook/';
  const entries = [
    { name: dir + 'Install Nadebook.cmd', data: Buffer.from(INSTALL_CMD) },
    { name: dir + 'README.txt', data: Buffer.from(README(version)) },
    ...await Promise.all(['install.ps1', 'nadebook.ps1', 'recorder.cs', 'nadebook.vbs', 'nadebook.ico', 'spawns.json'].map(async (f) => ({ name: dir + f, data: await readFile(path.join(CAP, f)) }))),
    { name: dir + 'app.json', data: Buffer.from(JSON.stringify({ version, updates }, null, 2) + '\n') },
    ...Object.entries(cfg.data).map(([n, data]) => ({ name: `${dir}cfg/${n}`, data })),
    { name: dir + 'cfg/manifest.json', data: Buffer.from(cfg.manifest) },
  ];
  const file = `Nadebook-v${version}.zip`;
  const buf = zip(entries);
  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });
  await writeFile(path.join(OUT, file), buf);
  const info = { version, updates, file, size: buf.length, sha256: sha256(buf), built: new Date().toISOString() };
  await writeFile(path.join(OUT, 'app.json'), JSON.stringify(info, null, 2) + '\n');
  return info;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const info = await buildApp();
  console.log(`capture program v${info.version}: dist-app/${info.file} (${Math.round(info.size / 1024)} KB), updates from ${info.updates}`);
}
