// Starts the real server for the tests, on a free port and with its own data folder. NADEBOOK_BIN picks
// another build of it.
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';

const ROOT = path.resolve(import.meta.dirname, '..');
const BIN = path.resolve(process.env.NADEBOOK_BIN ?? path.join(ROOT, 'server/target/release/nadebook'));
const env = (dir, more) => ({ PATH: process.env.PATH, NADEBOOK_DATA: dir, ...more });

/** `nadebook user add`: returns the sign-up link's token. */
export async function addUser(dir, name, role) {
  const args = ['user', 'add', name, role];
  const { stdout } = await promisify(execFile)(BIN, args, { cwd: ROOT, env: env(dir) });
  return /signup\/(\S+)/.exec(stdout)[1];
}

export async function startServer(dir, more = {}, tries = 5) {
  const probe = net.createServer().listen(0);
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  const p = spawn(BIN, [], { cwd: ROOT, env: env(dir, { PORT: port, NADEBOOK_APP: 'off', ...more }), stdio: ['ignore', 'pipe', 'inherit'] });
  let log = '';
  p.stdout.on('data', (d) => { log += d; if (process.env.SHOW_LOG) process.stdout.write(d); });
  const url = `http://127.0.0.1:${port}`;
  // Another test may have taken the port just now: its server would answer here, so wait for this one's own word.
  for (let i = 0; i < 200 && p.exitCode === null && !log.includes(`on port ${port}`); i++) await new Promise((r) => setTimeout(r, 25));
  if (p.exitCode !== null && tries > 1) return startServer(dir, more, tries - 1);
  for (let i = 0; i < 100 && !(await fetch(`${url}/healthz`).catch(() => null)); i++) await new Promise((r) => setTimeout(r, 50));
  return { url, pid: p.pid, log: () => log, stop: async () => { p.kill(); if (p.exitCode === null) await once(p, 'exit'); } };
}

/** A tiny picture, base64: lineups need an aim screenshot. */
export const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** A tiny H.264 video, 0.3 seconds. */
export const MP4 = Buffer.from('AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAAD5tZGF0AAAAGmWIhAA///7mdfgU0wgaSTL8Q84/MVbZ4BnxAAAACEGaImxDf/6rAAAACAGeQXkN/0xBAAADOG1vb3YAAABsbXZoZAAAAAAAAAAAAAAAAAAAA+gAAAEsAAEAAAEAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAKHdHJhawAAAFx0a2hkAAAAAwAAAAAAAAAAAAAAAQAAAAAAAAEsAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAQAAAAAAgAAAAIAAAAAAAJGVkdHMAAAAcZWxzdAAAAAAAAAABAAABLAAACAAAAQAAAAAB/21kaWEAAAAgbWRoZAAAAAAAAAAAAAAAAAAAKAAAAAwAVcQAAAAAAC1oZGxyAAAAAAAAAAB2aWRlAAAAAAAAAAAAAAAAVmlkZW9IYW5kbGVyAAAAAaptaW5mAAAAFHZtaGQAAAABAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAAFqc3RibAAAAL5zdHNkAAAAAAAAAAEAAACuYXZjMQAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAgACAASAAAAEgAAAAAAAAAAQxMYXZjIGxpYngyNjQAAAAAAAAAAAAAAAAAAAAAAAAAABj//wAAADRhdmNDAWQACv/hABdnZAAKrNlJbARAAAADAEAAAAUDxIllgAEABmjr48siwP34+AAAAAAQcGFzcAAAAAEAAAABAAAAFGJ0cnQAAAAAAAAFoAAAAAAAAAAYc3R0cwAAAAAAAAABAAAAAwAABAAAAAAUc3RzcwAAAAAAAAABAAAAAQAAAChjdHRzAAAAAAAAAAMAAAABAAAIAAAAAAEAAAwAAAAAAQAABAAAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAMAAAABAAAAIHN0c3oAAAAAAAAAAAAAAAMAAAAeAAAADAAAAAwAAAAUc3RjbwAAAAAAAAABAAAAMAAAAD11ZHRhAAAANW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAACGlsc3Q=', 'base64');
