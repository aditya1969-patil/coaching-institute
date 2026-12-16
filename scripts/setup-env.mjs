#!/usr/bin/env node
// Creates AND repairs apps/api/.env + apps/web/.env.local.
// Safe to re-run: valid existing values are kept; broken ones are fixed:
//   PORT=PORT=4000 (duplicated prefix), empty/non-numeric PORT,
//   missing/weak JWT secrets (strong ones generated, never printed),
//   missing VAPID keys, 127.0.0.1 -> canonical localhost URLs,
//   duplicate keys (last wins). A .bak copy is kept before any repair.
import { existsSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { randomBytes, generateKeyPairSync } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const secret = () => randomBytes(48).toString('hex');
const changes = [];

function vapidKeys() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pub = publicKey.export({ format: 'jwk' });
  const priv = privateKey.export({ format: 'jwk' });
  const raw = Buffer.concat([Buffer.from([0x04]), Buffer.from(pub.x, 'base64url'), Buffer.from(pub.y, 'base64url')]);
  return { publicKey: raw.toString('base64url'), privateKey: Buffer.from(priv.d, 'base64url').toString('base64url') };
}

/** Parse into ordered lines; returns Map key -> {value, lineIndex}. Repairs
 *  duplicated "KEY=KEY=value" prefixes while parsing. */
function parseEnv(content, label) {
  const lines = content.split(/\r?\n/);
  const entries = new Map();
  lines.forEach((line, i) => {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!m) return;
    let [, key, value] = m;
    value = value.trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
    while (value.startsWith(`${key}=`)) {
      value = value.slice(key.length + 1);
      changes.push(`${label}: fixed duplicated prefix ${key}=${key}=…`);
    }
    if (entries.has(key)) changes.push(`${label}: duplicate ${key} removed (kept last value)`);
    entries.set(key, { value, lineIndex: i });
  });
  return { lines, entries };
}

function applyEnv(examplePath, targetPath, label, repairs) {
  let content;
  if (existsSync(targetPath)) content = readFileSync(targetPath, 'utf8');
  else if (existsSync(examplePath)) { content = readFileSync(examplePath, 'utf8'); changes.push(`${label}: created from example`); }
  else { content = ''; changes.push(`${label}: created (no example found)`); }

  const { lines, entries } = parseEnv(content, label);
  const get = (k) => entries.get(k)?.value ?? '';
  const set = (k, v, why) => {
    if (get(k) === v) return;
    changes.push(`${label}: ${k} ${why}`);
    if (entries.has(k)) lines[entries.get(k).lineIndex] = `${k}=${v}`;
    else { lines.push(`${k}=${v}`); entries.set(k, { value: v, lineIndex: lines.length - 1 }); }
    entries.get(k).value = v;
  };
  // Drop earlier duplicate lines (keep the last occurrence's line).
  const seen = new Set();
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=/);
    if (!m) continue;
    if (seen.has(m[1])) lines[i] = '';
    seen.add(m[1]);
  }
  // Rewrite every kept line canonically (also fixes KEY=KEY= in place).
  for (const [k, e] of entries) lines[e.lineIndex] = `${k}=${e.value}`;

  repairs({ get, set });
  const out = lines.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n*$/, '\n');
  if (existsSync(targetPath) && readFileSync(targetPath, 'utf8') !== out) {
    copyFileSync(targetPath, `${targetPath}.bak`);
    changes.push(`${label}: backup saved as ${targetPath.split(/[\\/]/).pop()}.bak`);
  }
  writeFileSync(targetPath, out);
  return { get };
}

const weak = (v) => !v || v.length < 32 || /change|example|secret123|dev-/i.test(v);
const canonical = (v) => v.replaceAll('127.0.0.1', 'localhost');

const api = applyEnv(join(root, 'apps/api/.env.example'), join(root, 'apps/api/.env'), 'apps/api/.env', ({ get, set }) => {
  const port = Number(get('PORT'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) set('PORT', '4000', 'was empty/non-numeric -> 4000 (API port)');
  if (!get('NODE_ENV')) set('NODE_ENV', 'development', 'set to development');
  if (!get('DATABASE_URL')) {
    set('DATABASE_URL', 'postgresql://postgres:postgres@localhost:5432/coaching_institute?schema=public',
      'set to local PostgreSQL default (EDIT the password if yours differs)');
  } else if (get('DATABASE_URL').includes('127.0.0.1')) {
    set('DATABASE_URL', canonical(get('DATABASE_URL')), 'canonicalised to localhost');
  }
  for (const k of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET']) {
    if (weak(get(k))) set(k, secret(), 'was missing/weak -> strong secret generated (not printed)');
  }
  if (!get('CLIENT_URL')) set('CLIENT_URL', 'http://localhost:3000', 'set to web origin http://localhost:3000');
  else set('CLIENT_URL', canonical(get('CLIENT_URL')).replace(/\/$/, ''), 'canonicalised (localhost, no trailing slash)');
  if (!get('GOOGLE_CALLBACK_URL')) set('GOOGLE_CALLBACK_URL', 'http://localhost:4000/api/v1/auth/google/callback', 'set to local API callback');
  else set('GOOGLE_CALLBACK_URL', canonical(get('GOOGLE_CALLBACK_URL')), 'canonicalised to localhost');
  if (!get('VAPID_PUBLIC_KEY') || !get('VAPID_PRIVATE_KEY')) {
    const v = vapidKeys();
    set('VAPID_PUBLIC_KEY', v.publicKey, 'generated (web push)');
    set('VAPID_PRIVATE_KEY', v.privateKey, 'generated (web push, not printed)');
  }
  if (!get('VAPID_SUBJECT')) set('VAPID_SUBJECT', 'mailto:admin@example.com', 'set default');
  if (!get('PRO_PLAN_PRICE_INR') || Number.isNaN(Number(get('PRO_PLAN_PRICE_INR')))) set('PRO_PLAN_PRICE_INR', '1999', 'set to 1999');
  if (!get('COOKIE_SAMESITE')) set('COOKIE_SAMESITE', 'lax', 'set to lax for localhost');
});

const web = applyEnv(join(root, 'apps/web/.env.example'), join(root, 'apps/web/.env.local'), 'apps/web/.env.local', ({ get, set }) => {
  if (!get('NEXT_PUBLIC_API_URL')) set('NEXT_PUBLIC_API_URL', 'http://localhost:4000/api/v1', 'set to local API');
  else set('NEXT_PUBLIC_API_URL', canonical(get('NEXT_PUBLIC_API_URL')), 'canonicalised to localhost');
  if (!get('NEXT_PUBLIC_SOCKET_URL')) set('NEXT_PUBLIC_SOCKET_URL', 'http://localhost:4000', 'set to local API origin');
  else set('NEXT_PUBLIC_SOCKET_URL', canonical(get('NEXT_PUBLIC_SOCKET_URL')), 'canonicalised to localhost');
});

let dbInfo = 'not set';
try {
  const u = new URL(api.get('DATABASE_URL'));
  dbInfo = `${u.hostname}:${u.port || 5432}${u.pathname} (password hidden)`;
} catch { /* keep */ }

console.log(changes.length ? `Env setup:\n  - ${changes.join('\n  - ')}` : 'Env files already valid — nothing to repair.');
console.log('\nPorts by role (redacted summary, no secrets printed):');
console.log('  Web        http://localhost:3000');
console.log(`  API        http://localhost:${api.get('PORT') || 4000}  (health: /health)`);
console.log(`  PostgreSQL ${dbInfo}`);
console.log(`  JWT secrets: present (length ${api.get('JWT_ACCESS_SECRET').length}/${api.get('JWT_REFRESH_SECRET').length}, values hidden)`);
console.log(`  Web API URL: ${web.get('NEXT_PUBLIC_API_URL')}`);
console.log('\nNext: check DATABASE_URL password in apps/api/.env matches your local PostgreSQL,');
console.log('then: npm run db:push && npm run db:seed && npm run dev   (production: npm run build && npm start)');
