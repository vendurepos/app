import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const allowed = 'postgres\nvendurepos_demo\nvendurepos_demo_golden';
const listing = 'select datname from pg_database where not datistemplate';
const tables = "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind in ('r','p') and n.nspname not in ('pg_catalog','information_schema') and n.nspname not like 'pg_toast%'";
const drop = 'DROP DATABASE vendurepos_demo WITH (FORCE)';
const restore = 'CREATE DATABASE vendurepos_demo TEMPLATE vendurepos_demo_golden';
const epochDelete = "DELETE FROM settings_store_entry WHERE key = 'tallyPos.storeEpoch' AND scope = ''";

function runReset(overrides: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'demo-reset-'));
  try {
    const log = join(dir, 'psql.log');
    writeFileSync(log, '');
    writeFileSync(`${log}.count`, '0\n');
    writeFileSync(join(dir, 'psql'), `#!/bin/sh
printf '%s\\n' "$*" >> "$STUB_LOG"
case "$*" in
  *pg_class*) printf '%s\\n' "\${STUB_POSTGRES_TABLES:-0}" ;;
  *pg_database*) printf '%s\\n' "$STUB_DATABASES" ;;
  *'DROP DATABASE'*) if [ "\${STUB_DROP_FAILS:-0}" = 1 ]; then exit 1; fi ;;
  *'DELETE FROM'*) if [ "\${STUB_DELETE_FAILS:-0}" = 1 ]; then exit 1; fi ;;
  *'CREATE DATABASE'*)
    read -r count < "$STUB_LOG.count"
    printf '%s\\n' "$((count + 1))" > "$STUB_LOG.count"
    if [ "$count" -lt "\${STUB_CREATE_FAILS:-0}" ]; then exit 1; fi ;;
esac
`, { mode: 0o755 });
    writeFileSync(join(dir, 'pg_isready'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(dir, 'sleep'), `#!/bin/sh\nprintf 'sleep %s\\n' "$*" >> "$STUB_LOG"\nexit "\${STUB_SLEEP_STATUS:-0}"\n`, { mode: 0o755 });
    // The function shadows the builtin; the PATH stub catches /usr/bin/env kill.
    // Neither covers command -p kill or /bin/kill, so reset.sh must call plain kill.
    writeFileSync(join(dir, 'kill'), `#!/bin/sh\nprintf 'kill %s\\n' "$*" >> "$STUB_LOG"\n`, { mode: 0o755 });
    const bashEnv = join(dir, 'bash_env');
    writeFileSync(bashEnv, `kill() { printf 'kill %s\\n' "$*" >> "$STUB_LOG"; }\n`);
    const { status, stderr } = spawnSync('bash', ['deploy/demo-backend/reset.sh'], {
      encoding: 'utf8',
      env: {
        BASH_ENV: bashEnv,
        PATH: `${dir}:${process.env.PATH}`, STUB_LOG: log, STUB_DATABASES: allowed,
        VENDURE_DB_NAME: 'vendurepos_demo', VENDURE_DB_HOST: 'jo4egtgpi9ee9bp3eradpr9t', VENDURE_DB_PORT: '5432',
        VENDURE_DB_USERNAME: 'vendure', VENDURE_DB_PASSWORD: 'stub', DEMO_RESET_NO_RESTART: '1', ...overrides,
      },
    });
    const calls = readFileSync(log, 'utf8').trimEnd().split('\n').filter(Boolean);
    return { status, stderr, calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('hosted demo reset', () => {
  it('refuses the wrong database before connecting', () => {
    const result = runReset({ VENDURE_DB_NAME: 'vendure' });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('VENDURE_DB_NAME');
    expect(result.calls).toEqual([]);
  });

  it('refuses the wrong host before connecting', () => {
    const result = runReset({ VENDURE_DB_HOST: 'wcpos-postgres' });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('VENDURE_DB_HOST');
    expect(result.calls).toEqual([]);
  });

  it('lists but never changes a server holding a foreign database', () => {
    const result = runReset({ STUB_DATABASES: `${allowed}\nwcpos` });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('jo4egtgpi9ee9bp3eradpr9t holds wcpos; this is not the demo server');
    expect(result.calls).toEqual([expect.stringContaining(listing)]);
    expect(result.calls[0]).not.toMatch(/DROP|CREATE/i);
  });

  it('refuses to drop the demo without its golden copy', () => {
    const result = runReset({ STUB_DATABASES: 'postgres\nvendurepos_demo' });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('no golden copy');
    expect(result.calls.map(call => call.split(' -c ')[1])).toEqual([listing, tables]);
    expect(result.calls[0]).not.toMatch(/DROP/i);
  });

  it('refuses to change a server with tables in postgres', () => {
    const result = runReset({ STUB_POSTGRES_TABLES: '3' });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("reset: jo4egtgpi9ee9bp3eradpr9t's postgres database holds tables; this is not the demo server");
    expect(result.calls.join('\n')).not.toMatch(/DROP|CREATE/i);
  });

  it('only drops the demo and restores from its golden copy', () => {
    const result = runReset();
    expect(result.status).toBe(0);
    expect(result.calls.map(call => call.split(' -c ')[1])).toEqual([listing, tables, drop, restore, epochDelete]);
    for (const call of result.calls) {
      expect(call.match(/(?:^| )-d (\S+)/g)).toEqual([call.endsWith(epochDelete) ? ' -d vendurepos_demo' : ' -d postgres']);
    }
  });

  it('deletes the store epoch from the restored demo before restarting', () => {
    const result = runReset({ DEMO_RESET_NO_RESTART: '' });
    expect(result.status).toBe(0);
    expect(result.calls.slice(-3)).toEqual([
      expect.stringContaining(restore), `-X -v ON_ERROR_STOP=1 -d vendurepos_demo -c ${epochDelete}`, 'kill -TERM 1',
    ]);
  });

  it('restarts but exits 1 when the store epoch cannot be deleted', () => {
    const result = runReset({ STUB_DELETE_FAILS: '1', DEMO_RESET_NO_RESTART: '' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('reset: restored vendurepos_demo but could not delete its store epoch; tills will not refresh until it is deleted');
    expect(result.calls.slice(-2)).toEqual([expect.stringContaining(epochDelete), 'kill -TERM 1']);
  });

  it('ignores inherited PGDATABASE when dropping and restoring', () => {
    const result = runReset({ PGDATABASE: 'wcpos' });
    expect(result.status).toBe(0);
    expect(result.calls.map(call => call.split(' -c ')[1])).toEqual([listing, tables, drop, restore, epochDelete]);
    expect(result.calls.join('\n')).not.toContain('wcpos');
  });

  it('refuses DATABASE_URL before connecting', () => {
    const result = runReset({ DATABASE_URL: 'postgres://u:p@wcpos-postgres/wcpos' });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('reset: DATABASE_URL is set; this script reads only VENDURE_DB_*');
    expect(result.calls).toEqual([]);
  });

  it('retries a failed restore once and succeeds', () => {
    const result = runReset({ STUB_CREATE_FAILS: '1' });
    expect(result.status).toBe(0);
    expect(result.calls.filter(call => call.startsWith('sleep '))).toEqual(['sleep 2']);
    const psql = result.calls.filter(call => !call.startsWith('kill ') && !call.startsWith('sleep '));
    expect(psql.map(call => call.split(' -c ')[1])).toEqual([listing, tables, drop, restore, restore, epochDelete]);
  });

  it('retries the restore even when the pause is interrupted', () => {
    const result = runReset({ STUB_CREATE_FAILS: '1', STUB_SLEEP_STATUS: '130' });
    expect(result.status).toBe(0);
    const psql = result.calls.filter(call => !call.startsWith('kill ') && !call.startsWith('sleep '));
    expect(psql.map(call => call.split(' -c ')[1])).toEqual([listing, tables, drop, restore, restore, epochDelete]);
  });

  it('restarts with the demo missing when the restore fails twice', () => {
    const result = runReset({ STUB_CREATE_FAILS: '2', DEMO_RESET_NO_RESTART: '' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('could not restore vendurepos_demo from vendurepos_demo_golden');
    const psql = result.calls.filter(call => !call.startsWith('kill ') && !call.startsWith('sleep '));
    expect(psql.map(call => call.split(' -c ')[1])).toEqual([listing, tables, drop, restore, restore]);
    expect(result.calls).toEqual([...psql.slice(0, 4), 'sleep 2', psql[4], 'kill -TERM 1']);
  });

  it('does not restart on a double failure when restarts are off', () => {
    const result = runReset({ STUB_CREATE_FAILS: '2' });
    expect(result.status).toBe(1);
    expect(result.calls.filter(call => call.startsWith('kill '))).toEqual([]);
  });

  it('restarts once after a successful restore', () => {
    const result = runReset({ DEMO_RESET_NO_RESTART: '' });
    expect(result.status).toBe(0);
    const psql = result.calls.filter(call => !call.startsWith('kill ') && !call.startsWith('sleep '));
    expect(psql.map(call => call.split(' -c ')[1])).toEqual([listing, tables, drop, restore, epochDelete]);
    expect(result.calls).toEqual([...psql, 'kill -TERM 1']);
  });

  it('does not restore or restart when the drop fails', () => {
    const result = runReset({ STUB_DROP_FAILS: '1', DEMO_RESET_NO_RESTART: '' });
    expect(result.status).toBe(1);
    const psql = result.calls.filter(call => !call.startsWith('kill ') && !call.startsWith('sleep '));
    expect(psql.map(call => call.split(' -c ')[1])).toEqual([listing, tables, drop]);
    expect(result.calls).toEqual(psql);
  });
});
