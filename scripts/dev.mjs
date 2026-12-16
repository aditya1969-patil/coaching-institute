#!/usr/bin/env node
// Runs API + Web together with plain Node (Windows-friendly, no extra deps).
import { spawn, spawnSync } from 'node:child_process';

const procs = [
  spawn('npm', ['run', 'start:dev', '--workspace=@coaching/api'], { stdio: 'inherit', shell: true }),
  spawn('npm', ['run', 'dev', '--workspace=@coaching/web'], { stdio: 'inherit', shell: true }),
];

let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  for (const p of procs) {
    if (!p.pid || p.exitCode !== null) continue;
    if (process.platform === 'win32') {
      // p.kill() only kills the cmd.exe shell on Windows and leaves the
      // Nest/Next child holding ports 4000/3000. Kill the whole tree.
      spawnSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      p.kill('SIGTERM');
    }
  }
};
process.on('SIGINT', () => { stop(); process.exit(0); });
process.on('SIGTERM', () => { stop(); process.exit(0); });
procs.forEach((p) => p.on('exit', (code) => { if (code && !stopping) { stop(); process.exit(code); } }));
