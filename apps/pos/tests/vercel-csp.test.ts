import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { describe, it, expect } from 'vitest';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const meta = html.match(/<meta\s[^>]*?http-equiv="Content-Security-Policy"[^>]*?\scontent="([^"]*)"/i);
type Route = {
  handle?: string; src?: string; dest?: string; status?: number;
  headers?: Record<string, string>; continue?: boolean; important?: boolean;
};
const config = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')) as {
  cleanUrls?: boolean;
  routes: Route[];
};
const policy = config.routes.find(({ src }) => src === '/(.*)')?.headers?.['Content-Security-Policy'];
const siteHeaders = {
  'Content-Security-Policy': `${meta?.[1]}; frame-ancestors 'none'`,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};
const IMMUTABLE = 'public, max-age=31536000, immutable';

/** Walks the routes as Vercel does; `exists` says whether the deployment has a file at `path`. */
function answer(path: string, exists: boolean) {
  const headers: Record<string, string> = {};
  let phase = '';
  let served = false;
  for (const route of config.routes) {
    if (route.handle) {
      phase = route.handle;
      if (phase === 'filesystem') served = exists;
      continue;
    }
    // Once a file is served only the hit routes still run, and they run for nothing else.
    if (served !== (phase === 'hit') || !new RegExp(`^${route.src}$`).test(path)) continue;
    Object.assign(headers, route.headers);
    if (!route.continue) return { status: route.status ?? 200, dest: route.dest, headers };
  }
  return { status: served ? 200 : 404, dest: undefined, headers };
}

describe('Vercel Content-Security-Policy', () => {
  it('serves the meta policy plus frame-ancestors on every path, including the SQLite worker', () => {
    expect(meta).not.toBeNull();
    expect(policy).toBe(`${meta?.[1]}; frame-ancestors 'none'`);
  });

  it('permits WebAssembly compilation without JavaScript eval', () => {
    expect(policy).toContain("'wasm-unsafe-eval'");
    expect(policy).not.toContain("'unsafe-eval'");
  });

  it('does not enable cleanUrls for the SPA export', () => {
    expect(config.cleanUrls).not.toBe(true);
  });

  it('caches only the content-hashed Expo bundles as immutable', () => {
    expect(config.routes.filter(({ headers }) =>
      Object.entries(headers ?? {}).some(([key, value]) => /^cache-control$/i.test(key) && value !== 'no-store'),
    )).toEqual([
      { src: '/_expo/static/(.*)', headers: { 'Cache-Control': IMMUTABLE }, continue: true, important: true },
    ]);
    // The hit phase runs only after a file was found, so a missing file can never get this header.
    expect(config.routes.slice(-2)).toEqual([
      { handle: 'hit' }, config.routes.find(({ src }) => src === '/_expo/static/(.*)'),
    ]);
    const root = html.match(/<div id="root">([\s\S]*?)<\/div>\s*<\/body>/i);
    expect(root).not.toBeNull();
    expect(root?.[1]).toContain('class="boot-splash"');
    expect(root?.[1]).not.toMatch(/<script/i);
  });

  it.each([
    '/_expo/static/js/web/later-screens-gone.js', '/_expo/static/css/gone.css', '/assets/gone.png',
    '/gone-worker.js', '/sqlite3-gone.wasm',
  ])('answers 404 without caching for the missing file %s', (path) => {
    expect(answer(path, false)).toStrictEqual({
      status: 404, dest: undefined, headers: { ...siteHeaders, 'Cache-Control': 'no-store' },
    });
  });

  it('serves an existing hashed bundle as immutable', () => {
    expect(answer('/_expo/static/js/web/entry-1.js', true)).toStrictEqual({
      status: 200, dest: undefined, headers: { ...siteHeaders, 'Cache-Control': IMMUTABLE },
    });
  });

  it.each(['/tallyui-sqlite-worker.js', '/assets/a.png', '/version.json', '/index.html'])(
    'serves the existing file %s with no Cache-Control of ours', (path) => {
      expect(answer(path, true)).toStrictEqual({ status: 200, dest: undefined, headers: siteHeaders });
    },
  );

  it.each(['/', '/demo', '/display', '/settings', '/sign-in', '/settings/printing'])('serves the app for the screen %s', (path) => {
    expect(answer(path, false)).toStrictEqual({ status: 200, dest: '/index.html', headers: siteHeaders });
  });

  it('has none of the keys Vercel refuses next to routes', () => {
    for (const key of ['headers', 'rewrites', 'redirects']) expect(config).not.toHaveProperty(key);
  });
});
