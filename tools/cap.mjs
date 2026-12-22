#!/usr/bin/env node
// Capture lineups from CS2 running on the gaming PC.
//
//   npm run cap -- new  <map>/<id> --side T --title "A main smoke" [--throw jump] [--click left] [--type smoke]
//        --throw: regular | crouch | walk | run | jump | crouchjump | walkjump | runjump
//   npm run cap -- shot <map>/<id> <position|aim|result>   screenshot the CS2 window into the lineup
//   npm run cap -- pos  <map>/<id> <from|to>               read the last getpos from console.log
//
// The PC must run CS2 with the -condebug launch option for `pos` to work.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// The PC's address and key: .env.local (see .env.example).
try { process.loadEnvFile(join(ROOT, '.env.local')); } catch { /* no such file: from the environment, or not set */ }
const HOST = process.env.CS_PC;
const KEY = process.env.CS_PC_KEY;
if (!HOST || !KEY) die('set CS_PC and CS_PC_KEY in .env.local (see .env.example)');
const CONSOLE_LOG =
  'C:\\Program Files (x86)\\Steam\\steamapps\\common\\Counter-Strike Global Offensive\\game\\csgo\\console.log';
const SSH_OPTS = ['-i', KEY, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'LogLevel=ERROR', '-o', 'ConnectTimeout=5'];

const ssh = (ps) => execFileSync('ssh', [...SSH_OPTS, HOST, ps], { encoding: 'utf8', timeout: 90_000 });
const scp = (...args) => execFileSync('scp', [...SSH_OPTS, ...args], { stdio: 'inherit', timeout: 90_000 });

function die(msg) {
  console.error(`error: ${msg}`);
  process.exit(1);
}

function parseArgs(argv) {
  const pos = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) flags[argv[i].slice(2)] = argv[++i];
    else pos.push(argv[i]);
  }
  return { pos, flags };
}

function lineupPaths(ref) {
  const m = /^([a-z0-9]+)\/([a-z0-9][a-z0-9-]*)$/.exec(ref ?? '');
  if (!m) die(`expected <map>/<id> like cache/a-main-smoke, got "${ref}"`);
  const dir = join(ROOT, 'content', 'lineups', m[1], m[2]);
  return { map: m[1], id: m[2], dir, json: join(dir, 'lineup.json') };
}

const readLineup = (p) => (existsSync(p.json) ? JSON.parse(readFileSync(p.json, 'utf8')) : null);
const writeLineup = (p, data) => {
  mkdirSync(p.dir, { recursive: true });
  writeFileSync(p.json, JSON.stringify(data, null, 2) + '\n');
};

function cmdNew(ref, flags) {
  const p = lineupPaths(ref);
  const maps = JSON.parse(readFileSync(join(ROOT, 'src', 'maps.json'), 'utf8'));
  if (!maps.some((m) => m.id === p.map)) die(`unknown map "${p.map}" (have: ${maps.map((m) => m.id).join(', ')})`);
  const side = (flags.side ?? '').toUpperCase();
  if (side !== 'T' && side !== 'CT') die('--side T or --side CT is required');
  if (!flags.title) die('--title is required');
  const existing = readLineup(p) ?? {};
  const data = { ...existing, title: flags.title, side, type: flags.type ?? existing.type ?? 'smoke' };
  const THROWS = ['regular', 'crouch', 'walk', 'run', 'jump', 'crouchjump', 'walkjump', 'runjump'];
  if (flags.throw && !THROWS.includes(flags.throw)) die(`--throw must be one of: ${THROWS.join(', ')}`);
  if (flags.throw) data.throw = flags.throw;
  if (flags.click) data.click = flags.click;
  writeLineup(p, data);
  console.log(`saved ${p.json}`);
}

function cmdShot(ref, kind) {
  if (!['position', 'aim', 'result'].includes(kind)) die('shot kind must be position, aim or result');
  const p = lineupPaths(ref);
  if (!readLineup(p)) die(`no lineup at ${p.json}; create it first with "cap new"`);

  // Make sure the capture scripts are on the PC, then run them inside the desktop session.
  scp(join(ROOT, 'tools', 'capture', 'cs2cap.ps1'), join(ROOT, 'tools', 'capture', 'cs2cap.vbs'), `${HOST}:AppData/Local/Temp/`);
  const out = ssh(`
    $vbs = "$env:LOCALAPPDATA\\Temp\\cs2cap.vbs"
    Remove-Item "$env:LOCALAPPDATA\\Temp\\cs2cap" -Recurse -Force -ErrorAction SilentlyContinue
    $a = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "\`"$vbs\`""
    $pr = New-ScheduledTaskPrincipal -UserId "$env:USERNAME" -LogonType Interactive
    Register-ScheduledTask -TaskName "ClaudeCS2Cap" -Action $a -Principal $pr -Force | Out-Null
    Start-ScheduledTask -TaskName "ClaudeCS2Cap"
    $t = 0; do { Start-Sleep -Milliseconds 500; $t++ } while ((Get-ScheduledTask -TaskName ClaudeCS2Cap).State -eq "Running" -and $t -lt 60)
    Unregister-ScheduledTask -TaskName "ClaudeCS2Cap" -Confirm:$false
    if (Test-Path "$env:LOCALAPPDATA\\Temp\\cs2cap\\cs2_0_printwindow.png") { "OK" } else { Get-Content "$env:LOCALAPPDATA\\Temp\\cs2cap\\log.txt" -ErrorAction SilentlyContinue }`);
  if (!out.includes('OK')) die(`capture failed. Is CS2 running?\n${out}`);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const rawDir = join(ROOT, 'screenshots', p.map);
  mkdirSync(rawDir, { recursive: true });
  const raw = join(rawDir, `${p.id}_${kind}_${stamp}.png`);
  scp(`${HOST}:AppData/Local/Temp/cs2cap/cs2_0_printwindow.png`, raw);
  execFileSync('vips', ['copy', raw, `${join(p.dir, `${kind}.webp`)}[Q=82]`], { stdio: ['ignore', 'ignore', 'ignore'] });
  console.log(`saved ${join(p.dir, `${kind}.webp`)} (raw: ${raw})`);
}

function cmdPos(ref, which) {
  if (!['from', 'to'].includes(which)) die('pos target must be "from" (where you stand) or "to" (where it lands)');
  const p = lineupPaths(ref);
  const data = readLineup(p) ?? die(`no lineup at ${p.json}; create it first with "cap new"`);
  const tail = ssh(`if (Test-Path "${CONSOLE_LOG}") { Get-Content "${CONSOLE_LOG}" -Tail 400 } else { "NO_LOG" }`);
  if (tail.includes('NO_LOG')) die('console.log not found. Add -condebug to the CS2 launch options and restart CS2.');
  const re = /setpos\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s*;\s*setang\s+(-?[\d.]+)\s+(-?[\d.]+)/;
  const line = tail.split(/\r?\n/).filter((l) => re.test(l)).at(-1);
  if (!line) die('no getpos output in the last 400 console lines. Type getpos in the CS2 console first.');
  const [, x, y, z, pitch, yaw] = re.exec(line).map(Number);
  const round = (n) => Math.round(n * 100) / 100;
  data[which] = { x: round(x), y: round(y), z: round(z) };
  if (which === 'from') data.angle = { pitch: round(pitch), yaw: round(yaw) };
  delete data.approx;
  writeLineup(p, data);
  console.log(`${which} = ${JSON.stringify(data[which])}${which === 'from' ? ` angle = ${JSON.stringify(data.angle)}` : ''}\n  (from: ${line.trim()})`);
}

const { pos, flags } = parseArgs(process.argv.slice(2));
const [cmd, ref, arg] = pos;
if (cmd === 'new') cmdNew(ref, flags);
else if (cmd === 'shot') cmdShot(ref, arg);
else if (cmd === 'pos') cmdPos(ref, arg);
else {
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 9).join('\n').replace(/^\/\/ ?/gm, ''));
  process.exit(cmd ? 1 : 0);
}
