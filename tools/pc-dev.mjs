// Developer helper for the gaming PC (not part of the server, and not needed once the capture
// program is installed on a PC some other way):
//
//   npm run pc    copy the capture program and its cfg files to the PC over SSH, start it there,
//                 and keep a reverse tunnel open so the PC reaches this computer's dev server at
//                 http://localhost:5280 (enter that as the server URL in the capture program).
//
// The capture program itself connects to the server you give it (URL + secret); nothing here
// reads from the PC.
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { cfgFiles } from './build-app.mjs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
// Project root. The dev server passes it in, because Vite bundles this file next to its config.
let ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The PC's address and key: .env.local (see .env.example).
try { process.loadEnvFile(path.join(ROOT, '.env.local')); } catch { /* no such file: from the environment, or not set */ }
const HOST = process.env.CS_PC;
const KEY = process.env.CS_PC_KEY;
if (!HOST || !KEY) {
  console.error('Set CS_PC and CS_PC_KEY in .env.local (see .env.example).');
  process.exit(1);
}
const SSH_OPTS = [
  '-i', KEY, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'LogLevel=ERROR',
  '-o', 'ConnectTimeout=5', '-o', 'ServerAliveInterval=5',
  '-o', 'ControlMaster=auto', '-o', `ControlPath=${path.join(os.tmpdir(), 'csn-ssh-%C')}`, '-o', 'ControlPersist=120',
];
const REMOTE = 'AppData/Local/Nadebook';

const ssh = (cmd, timeout = 20000) => run('ssh', [...SSH_OPTS, HOST, cmd], { timeout, maxBuffer: 1 << 24 });
const scp = (args, timeout = 60000) => run('scp', [...SSH_OPTS, ...args], { timeout });

// Stops any running copy (also one from before the rename to Nadebook) and starts it again.
const STOP = `Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.ProcessId -ne $PID -and ($_.CommandLine -like '*-File*nadebook.ps1*' -or $_.CommandLine -like '*-File*nades-watch.ps1*') } | ForEach-Object { Invoke-CimMethod -InputObject $_ -MethodName Terminate | Out-Null }`;
const WATCH_START = `
$t = "$env:LOCALAPPDATA\\Nadebook\\nadebook.vbs"
${STOP}
$a = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "\`"$t\`""
$p = New-ScheduledTaskPrincipal -UserId "$env:USERNAME" -LogonType Interactive
$s = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName "NadebookWatch" -Action $a -Principal $p -Settings $s -Force | Out-Null
Start-ScheduledTask -TaskName "NadebookWatch"
"started"`;

async function deploy() {
  const cap = path.join(ROOT, 'tools/capture');
  // One-off move from the old name: the program's state (server login, window position, outbox)
  // lives in %LOCALAPPDATA%\\csnades before the rename.
  await ssh(`$old = "$env:LOCALAPPDATA\\csnades"; $new = "$env:LOCALAPPDATA\\Nadebook"
if ((Test-Path $old) -and -not (Test-Path $new)) {
  ${STOP}
  Unregister-ScheduledTask -TaskName "CsnadesWatch" -Confirm:$false -ErrorAction SilentlyContinue
  Start-Sleep 1
  Rename-Item $old 'Nadebook'
  Remove-Item "$new\\nades-watch.ps1", "$new\\nades-watch.vbs" -ErrorAction SilentlyContinue
}`, 30000);
  await ssh(`New-Item -ItemType Directory -Force "$env:LOCALAPPDATA\\Nadebook\\cfg" | Out-Null`);
  await scp([path.join(cap, 'nadebook.ps1'), path.join(cap, 'recorder.cs'), path.join(cap, 'nadebook.vbs'), path.join(cap, 'nadebook.ico'), path.join(cap, 'app.json'), path.join(cap, 'spawns.json'), `${HOST}:${REMOTE}/`]);
  // The cfg files go next to the capture program, which installs them into CS2 itself
  // (it finds CS2 through Steam, or asks where it is).
  // manifest.json: a SHA-256 hash per file, so the program can tell an outdated install from
  // one the player changed. It never installs by itself: the player clicks Install/Update.
  const cfg = await cfgFiles();
  const names = Object.keys(cfg.data);
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'csn-cfg-'));
  const manifest = path.join(tmp, 'manifest.json');
  await writeFile(manifest, cfg.manifest);
  await ssh(`Remove-Item "$env:LOCALAPPDATA\\Nadebook\\cfg\\*" -Force -ErrorAction SilentlyContinue`);
  await scp([...names.map((n) => path.join(cap, 'cfg', n)), manifest, `${HOST}:${REMOTE}/cfg/`]);
  await rm(tmp, { recursive: true, force: true });
  await ssh(WATCH_START, 30000);
}

const state = { tunnel: false };
// Reverse tunnel: the PC reaches the site at http://localhost:5280 through the SSH connection,
// so this computer's firewall does not need a rule for it. Reconnects whenever it drops.
function startTunnel(log, port = 5280) {
  let child = null;
  const open = () => {
    child = spawn('ssh', [
      '-i', KEY, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'LogLevel=ERROR',
      '-o', 'ConnectTimeout=5', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2',
      '-o', 'ExitOnForwardFailure=yes', '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
      '-N', '-R', `127.0.0.1:${port}:127.0.0.1:${port}`, HOST,
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => { state.tunnel = true; }, 3000);
    child.on('exit', () => {
      clearTimeout(t);
      if (state.tunnel || err) log(`[nadebook] tunnel to the PC closed${err ? ': ' + err.trim().split('\n')[0] : ''}, reconnecting`);
      state.tunnel = false;
      setTimeout(open, 5000);
    });
  };
  open();
  const stop = () => child?.kill();
  process.once('exit', stop);
}

export async function main({ port = 5280 } = {}) {
  console.log(`[pc] deploying the capture program to ${HOST} ...`);
  await deploy();
  console.log('[pc] capture program started on the PC');
  startTunnel(console.log, port);
  console.log(`[pc] tunnel open: on the PC the server URL is http://localhost:${port}  (Ctrl+C to stop)`);
}

// `npm run pc -- deploy`: copy the current program and cfg files to the PC and restart it, no tunnel.
const job = process.argv.includes('deploy')
  ? deploy().then(() => console.log('[pc] deployed and restarted on the PC'))
  : main();
job.catch((e) => { console.error(`[pc] ${String(e.stderr || e.message || e).trim()}`); process.exit(1); });
