/**
 * Fail-fast environment validation (AUTH-20).
 *
 * There is NO fallback JWT secret anywhere in this codebase. If a required
 * secret is missing or weak the process refuses to boot and names the exact
 * variable, instead of silently signing tokens with a known string.
 */

const WEAK_MARKERS = [
  'change-me',
  'changeme',
  'dev-access',
  'dev-refresh',
  'dev-secret',
  'placeholder',
  'example',
  'your-secret',
  'your_secret',
  'supersecret',
  'secret123',
  'password123',
];

export function secretProblem(name: string, value: string | undefined): string | null {
  if (!value || !value.trim()) return `${name} is missing`;
  const v = value.trim();
  if (v.length < 32) return `${name} is too weak (must be at least 32 characters)`;
  const lower = v.toLowerCase();
  if (WEAK_MARKERS.some((m) => lower.includes(m))) {
    return `${name} is too weak (looks like a placeholder/dev value)`;
  }
  return null;
}

/** Read a required secret or throw an error naming the variable. */
export function requireSecret(name: 'JWT_ACCESS_SECRET' | 'JWT_REFRESH_SECRET'): string {
  const value = process.env[name];
  const problem = secretProblem(name, value);
  if (problem) {
    throw new Error(
      `Refusing to start: ${problem}. Set a strong random value (32+ chars) in the API environment.`,
    );
  }
  return value as string;
}

export interface ValidatedEnv {
  port: number;
}

/**
 * Validate every required variable at boot and report ALL problems at once,
 * each naming its variable. Called from main.ts before NestFactory.create.
 */
export function validateEnv(): ValidatedEnv {
  const problems: string[] = [];

  for (const name of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET'] as const) {
    const p = secretProblem(name, process.env[name]);
    if (p) problems.push(p);
  }
  if (
    process.env.JWT_ACCESS_SECRET &&
    process.env.JWT_ACCESS_SECRET === process.env.JWT_REFRESH_SECRET
  ) {
    problems.push('JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be different values');
  }

  const db = process.env.DATABASE_URL;
  if (!db || !db.trim()) {
    problems.push('DATABASE_URL is missing');
  } else {
    try {
      const url = new URL(db);
      if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
        problems.push('DATABASE_URL must be a postgres:// or postgresql:// connection string');
      }
    } catch {
      problems.push('DATABASE_URL is not a valid URL');
    }
  }

  let port = 4000;
  const rawPort = process.env.PORT;
  if (rawPort !== undefined && rawPort.trim() !== '') {
    if (!/^\d+$/.test(rawPort.trim())) {
      problems.push(`PORT must be a number (got "${rawPort}")`);
    } else {
      port = Number(rawPort);
      if (port < 1 || port > 65535) problems.push(`PORT must be between 1 and 65535 (got ${port})`);
    }
  }

  if (problems.length) {
    throw new Error(
      `Refusing to start, invalid environment:\n  - ${problems.join('\n  - ')}\n` +
        'Fix these variables in apps/api/.env (see .env.example) and restart.',
    );
  }
  return { port };
}
