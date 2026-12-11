export type StoreEnv = {
  serverHost: string; corsOrigins: string[]; superadminUsername: string; superadminPassword: string;
  cookieSecret: string; dbHost: string; dbUsername: string; dbPassword: string; apiDebug: boolean;
};
// Today's values; every one is dev-only (ADR-058: loopback, no real data).
export const DEV_DEFAULTS: StoreEnv = {
  serverHost: '127.0.0.1', superadminUsername: 'superadmin', superadminPassword: 'superadmin',
  corsOrigins: ['http://localhost:8081', 'http://127.0.0.1:8081',
    'http://localhost:8099', 'http://127.0.0.1:8099', 'http://localhost:8199', 'http://127.0.0.1:8199'],
  cookieSecret: 'vendurepos-dev-cookie-secret', dbHost: '127.0.0.1', dbUsername: 'vendure', dbPassword: 'vendure', apiDebug: true,
};

const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1'];

/** Reads the hosted-store overrides (demo store, docs proposal); throws when a non-loopback host keeps a dev secret or debug. */
export function readStoreEnv(env: Record<string, string | undefined>): StoreEnv {
  const origins = env.VENDURE_CORS_ORIGINS?.split(',').map(origin => origin.trim()).filter(Boolean);
  const debug = env.VENDURE_API_DEBUG?.trim() || String(DEV_DEFAULTS.apiDebug);
  if (debug !== 'true' && debug !== 'false') throw new Error('VENDURE_API_DEBUG must be true or false');
  const store = {
    serverHost: env.VENDURE_HOST?.trim() || DEV_DEFAULTS.serverHost,
    corsOrigins: origins?.length ? origins : [...DEV_DEFAULTS.corsOrigins],
    superadminUsername: env.VENDURE_SUPERADMIN_USERNAME?.trim() || DEV_DEFAULTS.superadminUsername,
    superadminPassword: env.VENDURE_SUPERADMIN_PASSWORD?.trim() || DEV_DEFAULTS.superadminPassword,
    cookieSecret: env.VENDURE_COOKIE_SECRET?.trim() || DEV_DEFAULTS.cookieSecret,
    dbHost: env.VENDURE_DB_HOST?.trim() || DEV_DEFAULTS.dbHost,
    dbUsername: env.VENDURE_DB_USERNAME?.trim() || DEV_DEFAULTS.dbUsername,
    dbPassword: env.VENDURE_DB_PASSWORD?.trim() || DEV_DEFAULTS.dbPassword,
    apiDebug: debug === 'true',
  };
  if (!LOOPBACK_HOSTS.includes(store.serverHost)) {
    const offenders: string[] = [];
    if (store.superadminPassword === DEV_DEFAULTS.superadminPassword) offenders.push('VENDURE_SUPERADMIN_PASSWORD');
    if (store.cookieSecret === DEV_DEFAULTS.cookieSecret) offenders.push('VENDURE_COOKIE_SECRET');
    if (store.apiDebug) offenders.push('VENDURE_API_DEBUG');
    if (store.dbPassword === DEV_DEFAULTS.dbPassword && !LOOPBACK_HOSTS.includes(store.dbHost)) offenders.push('VENDURE_DB_PASSWORD');
    if (store.corsOrigins.length === DEV_DEFAULTS.corsOrigins.length &&
      store.corsOrigins.every((origin, index) => origin === DEV_DEFAULTS.corsOrigins[index])) offenders.push('VENDURE_CORS_ORIGINS');
    if (offenders.length) throw new Error(`Hosted store (VENDURE_HOST=${store.serverHost}) refuses dev defaults: ${offenders.join(', ')}`);
  }
  return store;
}

export function readTesterEnv(env: NodeJS.ProcessEnv, superadminUsername: string): { username: string; password: string } {
  const username = env.VENDURE_DEMO_TESTER_USERNAME?.trim();
  const password = env.VENDURE_DEMO_TESTER_PASSWORD?.trim();
  if (!username) throw new Error('VENDURE_DEMO_TESTER_USERNAME must be set');
  if (username === superadminUsername || username === 'superadmin') throw new Error('VENDURE_DEMO_TESTER_USERNAME must not be the superadmin');
  if (!password) throw new Error('VENDURE_DEMO_TESTER_PASSWORD must be set');
  if (password.length < 12) throw new Error('VENDURE_DEMO_TESTER_PASSWORD must be at least 12 characters');
  if (password === username) throw new Error('VENDURE_DEMO_TESTER_PASSWORD must not equal the username');
  return { username, password };
}
