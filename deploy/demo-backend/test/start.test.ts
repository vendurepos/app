import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const withoutGolden = 'postgres\nvendurepos_demo';
const allowed = `${withoutGolden}\nvendurepos_demo_golden`;
const superadmin = 'demo-admin@vendurepos.invalid';
const tester = 'demo-tester@vendurepos.invalid';

function runStart(overrides: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'demo-start-'));
  try {
    const log = join(dir, 'calls.log');
    writeFileSync(log, '');
    writeFileSync(join(dir, 'psql'), `#!/bin/sh
printf '%s\\n' "$*" >> "$STUB_LOG"
case "$*" in
  *pg_class*) printf '%s\\n' "\${STUB_POSTGRES_TABLES:-0}" ;;
  *pg_database*) printf '%s\\n' "$STUB_DATABASES" ;;
  *to_regclass*) printf '%s\\n' "\${STUB_CHANNEL:-}" ;;
  *deletedAt*) printf '%s\\n' "\${STUB_STALE:-}" ;;
esac
`, { mode: 0o755 });
    writeFileSync(join(dir, 'pg_isready'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    for (const command of ['npm', 'node']) {
      writeFileSync(join(dir, command), `#!/bin/sh\nprintf '%s\\n' "${command} $*" >> "$STUB_LOG"\nexit 0\n`, { mode: 0o755 });
    }
    const { status, stderr } = spawnSync('bash', ['deploy/demo-backend/start.sh'], {
      encoding: 'utf8',
      env: {
        PATH: `${dir}:${process.env.PATH}`, STUB_LOG: log, STUB_DATABASES: allowed,
        VENDURE_DB_NAME: 'vendurepos_demo', VENDURE_DB_HOST: 'jo4egtgpi9ee9bp3eradpr9t', VENDURE_DB_PORT: '5432',
        VENDURE_DB_USERNAME: 'vendure', VENDURE_DB_PASSWORD: 'dbpassword-test',
        VENDURE_SUPERADMIN_USERNAME: superadmin, VENDURE_DEMO_TESTER_USERNAME: tester,
        VENDURE_DEMO_TESTER_PASSWORD: 'tester-password-1', ...overrides,
      },
    });
    const calls = readFileSync(log, 'utf8').trimEnd().split('\n').filter(Boolean);
    return { status, stderr, calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('hosted demo start', () => {
  it.each<[string, Record<string, string>, string]>([
    ['a short password', { VENDURE_DEMO_TESTER_PASSWORD: 'short-pass1' }, 'at least 12 characters'],
    ['the configured superadmin', { VENDURE_DEMO_TESTER_USERNAME: superadmin }, 'must not be the superadmin'],
    ['the dev superadmin', { VENDURE_DEMO_TESTER_USERNAME: 'superadmin' }, 'must not be the superadmin'],
    ['a password equal to the username', { VENDURE_DEMO_TESTER_PASSWORD: tester }, 'must not equal the username'],
    ['a blank username', { VENDURE_DEMO_TESTER_USERNAME: '  ' }, 'VENDURE_DEMO_TESTER_USERNAME must be set'],
  ])('refuses %s before connecting', (_name, overrides, message) => {
    const result = runStart(overrides);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(message);
    expect(result.calls).toEqual([]);
  });

  it.each<[string, Record<string, string>, string]>([
    ['tables in postgres', { STUB_POSTGRES_TABLES: '3' }, 'postgres database holds tables'],
    ['a foreign database', { STUB_DATABASES: `${withoutGolden}\nwcpos` }, 'holds wcpos'],
    ['a stale superadmin', { STUB_CHANNEL: 'channel', STUB_STALE: '1' }, 'still has the dev superadmin'],
  ])('refuses %s without changing or starting the store', (_name, overrides, message) => {
    const result = runStart(overrides);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(message);
    expect(result.calls.join('\n')).not.toMatch(/CREATE|DROP|npm|node/i);
  });

  it('refuses a seeded store without its golden copy before checking the superadmin', () => {
    const result = runStart({ STUB_CHANNEL: 'channel', STUB_DATABASES: withoutGolden });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('seeded but has no golden copy');
    expect(result.calls.join('\n')).not.toMatch(/deletedAt|CREATE|DROP|npm|node/i);
  });

  it('starts a seeded store with its golden copy without reseeding', () => {
    const result = runStart({ STUB_CHANNEL: 'channel' });
    expect(result.status).toBe(0);
    expect(result.calls.at(-1)).toBe('node --import tsx src/index.ts');
    expect(result.calls.join('\n')).not.toMatch(/npm|CREATE|DROP/i);
  });

  it('restores a missing demo from its golden copy without seeding', () => {
    const result = runStart({ STUB_DATABASES: 'postgres\nvendurepos_demo_golden', STUB_CHANNEL: 'channel' });
    expect(result.status).toBe(0);
    expect(result.calls.filter(call => /CREATE DATABASE|DELETE FROM|^npm /.test(call))).toEqual([
      expect.stringContaining('CREATE DATABASE vendurepos_demo TEMPLATE vendurepos_demo_golden'),
      "-X -v ON_ERROR_STOP=1 -d vendurepos_demo -c DELETE FROM settings_store_entry WHERE key = 'tallyPos.storeEpoch' AND scope = ''",
    ]);
    expect(result.calls.at(-1)).toBe('node --import tsx src/index.ts');
  });

  it('seeds a fresh store and creates its golden copy before starting', () => {
    const result = runStart({ STUB_DATABASES: withoutGolden });
    expect(result.status).toBe(0);
    expect(result.calls.filter(call => /npm|CREATE|node/i.test(call))).toEqual([
      'npm run --silent seed',
      'npm run --silent seed:hosted',
      expect.stringContaining('CREATE DATABASE vendurepos_demo_golden TEMPLATE vendurepos_demo'),
      'node --import tsx src/index.ts',
    ]);
    expect(result.calls.join('\n')).not.toMatch(/DROP|DELETE FROM/i);
  });
});
