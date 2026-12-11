import { describe, expect, it } from 'vitest';
import { DEV_DEFAULTS, readStoreEnv, readTesterEnv } from '../src/store-env';

describe('readStoreEnv', () => {
  it('keeps the existing local store settings when nothing is set', () => {
    expect(DEV_DEFAULTS).toEqual({
      serverHost: '127.0.0.1',
      corsOrigins: [
        'http://localhost:8081', 'http://127.0.0.1:8081',
        'http://localhost:8099', 'http://127.0.0.1:8099',
        'http://localhost:8199', 'http://127.0.0.1:8199',
      ],
      superadminUsername: 'superadmin', superadminPassword: 'superadmin',
      cookieSecret: 'vendurepos-dev-cookie-secret',
      dbHost: '127.0.0.1', dbUsername: 'vendure', dbPassword: 'vendure', apiDebug: true,
    });
    expect(readStoreEnv({})).toEqual(DEV_DEFAULTS);
  });

  it.each([
    ['VENDURE_HOST', 'localhost', 'serverHost', 'localhost'],
    ['VENDURE_CORS_ORIGINS', 'https://a.example', 'corsOrigins', ['https://a.example']],
    ['VENDURE_SUPERADMIN_USERNAME', 'demo', 'superadminUsername', 'demo'],
    ['VENDURE_SUPERADMIN_PASSWORD', 'demo-password', 'superadminPassword', 'demo-password'],
    ['VENDURE_COOKIE_SECRET', 'demo-secret', 'cookieSecret', 'demo-secret'],
    ['VENDURE_DB_HOST', 'postgres', 'dbHost', 'postgres'],
    ['VENDURE_DB_USERNAME', 'db-user', 'dbUsername', 'db-user'],
    ['VENDURE_DB_PASSWORD', 'db-password', 'dbPassword', 'db-password'],
  ] as const)('%s overrides only its own field', (variable, value, field, expected) => {
    expect(readStoreEnv({ [variable]: value })).toEqual({ ...DEV_DEFAULTS, [field]: expected });
    expect(readStoreEnv({ [variable]: '  ' })).toEqual(DEV_DEFAULTS);
  });

  it('replaces CORS origins, ignoring whitespace and empty entries', () => {
    expect(readStoreEnv({ VENDURE_CORS_ORIGINS: ' https://app.vendurepos.com , ,https://b.example ' }).corsOrigins)
      .toEqual(['https://app.vendurepos.com', 'https://b.example']);
    expect(readStoreEnv({ VENDURE_CORS_ORIGINS: ' , ' }).corsOrigins).toEqual(DEV_DEFAULTS.corsOrigins);
  });

  it('accepts only true or false for a nonempty debug override', () => {
    expect(readStoreEnv({ VENDURE_API_DEBUG: 'false' }).apiDebug).toBe(false);
    expect(readStoreEnv({ VENDURE_API_DEBUG: 'true' }).apiDebug).toBe(true);
    expect(readStoreEnv({ VENDURE_API_DEBUG: ' ' }).apiDebug).toBe(true);
    expect(() => readStoreEnv({ VENDURE_API_DEBUG: 'yes' })).toThrow(new Error('VENDURE_API_DEBUG must be true or false'));
  });

  const hosted = { VENDURE_HOST: '0.0.0.0' };
  const newSecrets = { VENDURE_SUPERADMIN_PASSWORD: 'demo-password', VENDURE_COOKIE_SECRET: 'demo-secret', VENDURE_API_DEBUG: 'false' };
  const refusal = 'Hosted store (VENDURE_HOST=0.0.0.0) refuses dev defaults: ';

  it('reports all unsafe hosted settings in order', () => {
    expect(() => readStoreEnv({ ...hosted, VENDURE_DB_HOST: 'db' }))
      .toThrow(new Error(refusal + 'VENDURE_SUPERADMIN_PASSWORD, VENDURE_COOKIE_SECRET, VENDURE_API_DEBUG, VENDURE_DB_PASSWORD, VENDURE_CORS_ORIGINS'));
    expect(() => readStoreEnv({ ...hosted, VENDURE_SUPERADMIN_PASSWORD: 'demo-password' }))
      .toThrow(new Error(refusal + 'VENDURE_COOKIE_SECRET, VENDURE_API_DEBUG, VENDURE_CORS_ORIGINS'));
  });

  it('accepts a hosted bind with new secrets and debug disabled', () => {
    expect(readStoreEnv({
      ...hosted, ...newSecrets, VENDURE_CORS_ORIGINS: 'https://app.vendurepos.com', VENDURE_DB_HOST: 'db', VENDURE_DB_PASSWORD: 'demo-db',
    }).serverHost).toBe('0.0.0.0');
  });

  it('refuses the dev DB password only for a non-loopback DB host', () => {
    const env = { ...hosted, ...newSecrets, VENDURE_CORS_ORIGINS: 'https://app.vendurepos.com' };
    expect(() => readStoreEnv({ ...env, VENDURE_DB_HOST: 'db' })).toThrow(new Error(refusal + 'VENDURE_DB_PASSWORD'));
    expect(() => readStoreEnv({ ...env, VENDURE_DB_HOST: '127.0.0.1' })).not.toThrow();
  });

  it('refuses the dev CORS list on a hosted bind', () => {
    expect(() => readStoreEnv({ ...hosted, ...newSecrets })).toThrow(new Error(refusal + 'VENDURE_CORS_ORIGINS'));
  });

  it('guards the IPv6 wildcard bind and recognizes a padded dev password', () => {
    expect(() => readStoreEnv({ VENDURE_HOST: '::' })).toThrow(/^Hosted store \(VENDURE_HOST=::\) refuses dev defaults: VENDURE_SUPERADMIN_PASSWORD,/);
    expect(() => readStoreEnv({ ...hosted, VENDURE_SUPERADMIN_PASSWORD: ' superadmin ' })).toThrow(refusal + 'VENDURE_SUPERADMIN_PASSWORD');
  });

  it.each(['localhost', '::1'])('allows dev settings on %s', host => {
    expect(() => readStoreEnv({ VENDURE_HOST: host })).not.toThrow();
  });
});

describe('readTesterEnv', () => {
  const env = { VENDURE_DEMO_TESTER_USERNAME: ' tester@example.invalid ', VENDURE_DEMO_TESTER_PASSWORD: ' 123456789012 ' };

  it('returns trimmed credentials', () => {
    expect(readTesterEnv(env, 'demo-admin')).toEqual({ username: 'tester@example.invalid', password: '123456789012' });
  });

  it.each([
    ['VENDURE_DEMO_TESTER_USERNAME', undefined], ['VENDURE_DEMO_TESTER_USERNAME', '  '],
    ['VENDURE_DEMO_TESTER_USERNAME', ' demo-admin '], ['VENDURE_DEMO_TESTER_USERNAME', 'superadmin'],
    ['VENDURE_DEMO_TESTER_PASSWORD', undefined], ['VENDURE_DEMO_TESTER_PASSWORD', '\t'],
    ['VENDURE_DEMO_TESTER_PASSWORD', ' 12345678901 '], ['VENDURE_DEMO_TESTER_PASSWORD', 'tester@example.invalid'],
  ] as const)('rejects invalid %s (case %#)', (variable, value) => {
    expect(() => readTesterEnv({ ...env, [variable]: value }, 'demo-admin')).toThrow(variable);
  });

  it('names the username first when both are missing', () => {
    expect(() => readTesterEnv({}, 'demo-admin')).toThrow('VENDURE_DEMO_TESTER_USERNAME');
  });
});
