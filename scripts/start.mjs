#!/usr/bin/env node
// Production runner: API (port 4000) + Web (port 3000) together.
// Windows-safe: spawns via npm with shell, kills the whole process tree on
// Ctrl+C (taskkill /T) so no orphan Nest/Next keeps holding the ports.
// Prerequisite: `npm run build` once. Database: PostgreSQL on port 5432.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const API_PORT = Number(process.env.PORT || 4000);
const WEB_PORT = Number(process.env.WEB_PORT || 3000);

function portInUse(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(true));
    s.once('listening', () => s.close(() => resolve(false)));
    s.listen(port, '127.0.0.1');
  });
}

if (!existsSync(join(root, 'apps/api/dist/main.js')) || !existsSync(join(root, 'apps/web/.next/BUILD_ID'))) {
  console.error('Production build not found. Run this first (in the project folder):\n  npm run build\nThen:  npm start');
  process.exit(1);
}
for (const [name, port] of [['Web', WEB_PORT], ['API', API_PORT]]) {
  if (await portInUse(port)) {
    console.error(`${name} port ${port} is already in use. Stop the other process (an old dev/start server?) and run npm start again.`);
    console.error(process.platform === 'win32'
      ? `Windows tip: netstat -ano | findstr :${port}   then   taskkill /PID <pid> /T /F`
      : `Tip: lsof -i :${port}`);
    process.exit(1);
  }
}

console.log('Starting Coaching Institute (production):');
console.log(`  Web  http://localhost:${WEB_PORT}`);
console.log(`  API  http://localhost:${API_PORT}/health   (docs: http://localhost:${API_PORT}/api/docs)`);
console.log('  DB   PostgreSQL expected on localhost:5432 (from DATABASE_URL in apps/api/.env)');
console.log('Press Ctrl+C to stop both.\n');

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const procs = [
  spawn(npm, ['run', 'start', '--workspace=@coaching/api'], { stdio: 'inherit', shell: process.platform === 'win32', cwd: root, env: { ...process.env, PORT: String(API_PORT), NODE_ENV: 'production' } }),
  spawn(npm, ['run', 'start', '--workspace=@coaching/web'], { stdio: 'inherit', shell: process.platform === 'win32', cwd: root, env: { ...process.env, PORT: String(WEB_PORT), NODE_ENV: 'production' } }),
];

let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const p of procs) {
    if (!p.pid || p.exitCode !== null) continue;
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { stdio: 'ignore' });
    else p.kill('SIGTERM');
  }
  setTimeout(() => process.exit(code), 300).unref();
}
process.on('SIGINT', () => { console.log('\nStopping web + API…'); stop(0); });
process.on('SIGTERM', () => stop(0));
procs.forEach((p, i) => p.on('exit', (code) => {
  if (!stopping) {
    console.error(`\n${i === 0 ? 'API' : 'Web'} exited (code ${code ?? 'unknown'}). Stopping the other process. Check the error above (common: PostgreSQL not running on 5432, or DATABASE_URL wrong in apps/api/.env).`);
    stop(code || 1);
  }
}));
