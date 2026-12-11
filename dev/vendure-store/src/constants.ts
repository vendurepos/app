import { readStoreEnv } from './store-env';

// The dev store does not report telemetry.
process.env.VENDURE_DISABLE_TELEMETRY ??= 'true';
const storeEnv = readStoreEnv(process.env);

export const SUPERADMIN_USERNAME = storeEnv.superadminUsername; // default; overridable for the hosted demo store (store-env.ts)
export const SUPERADMIN_PASSWORD = storeEnv.superadminPassword; // default; overridable for the hosted demo store (store-env.ts)
export const COOKIE_SECRET = storeEnv.cookieSecret; // default; overridable for the hosted demo store (store-env.ts)
// Stable token for the default channel.
export const DEFAULT_CHANNEL_TOKEN = 'vendurepos-dev-default';
// Code of the POS channel the seed creates.
export const POS_CHANNEL_CODE = 'pos';
// vendure-token header value that selects the POS channel.
export const POS_CHANNEL_TOKEN = 'vendurepos-dev-pos';
export const SERVER_HOST = storeEnv.serverHost; // default; overridable for the hosted demo store (store-env.ts)
export const DB_HOST = storeEnv.dbHost; // default; overridable for the hosted demo store (store-env.ts)
export const DB_USERNAME = storeEnv.dbUsername; // default; overridable for the hosted demo store (store-env.ts)
export const DB_PASSWORD = storeEnv.dbPassword; // default; overridable for the hosted demo store (store-env.ts)
// Local Postgres database name; pnpm e2e (scripts/e2e.sh) uses its own, vendurepos_e2e.
export const DB_NAME = process.env.VENDURE_DB_NAME ?? 'vendure';
// Override the API port when another local server occupies port 3000.
export const SERVER_PORT = Number(process.env.VENDURE_PORT ?? 3000);
// Override the Postgres port; port 5432 is used by the host Postgres.
export const DB_PORT = Number(process.env.VENDURE_DB_PORT ?? 5442);
export const CORS_ORIGINS = storeEnv.corsOrigins; // default; overridable for the hosted demo store (store-env.ts)
export const API_DEBUG = storeEnv.apiDebug; // default; overridable for the hosted demo store (store-env.ts)
