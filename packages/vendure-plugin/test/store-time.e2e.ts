import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TallyInfoController } from '../src/api/info.controller';
import { createPluginTestEnvironment } from './env';

describe('GET /tally/v1/info storeTime', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient } = environment;
  beforeAll(() => environment.init());
  afterAll(() => server.destroy());

  async function read(headers: Record<string, string> = {}) {
    const response = await fetch(`${await server.app.getUrl()}/tally/v1/info`, {
      headers: { Authorization: `Bearer ${adminClient.getAuthToken()}`, ...headers },
    });
    expect(response.status).toBe(200);
    return { headers: response.headers, storeTime: (await response.json()).storeTime as string };
  }

  it('t1. is the server\'s time in UTC with milliseconds', async () => {
    const before = Date.now();
    const { storeTime } = await read();
    const after = Date.now();
    expect(storeTime).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(Date.parse(storeTime)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(storeTime)).toBeLessThanOrEqual(after);
  });

  it('t2. is taken after the last read, not when the request came in', async () => {
    type LastRead = { deviceName: TallyInfoController['deviceName'] };
    const controller = server.app.get(TallyInfoController);
    const real = controller['deviceName'].bind(controller);
    let began = Number.NaN;
    const spy = vi.spyOn<LastRead, 'deviceName'>(controller as never, 'deviceName').mockImplementation(async ctx => {
      began = Date.now();
      await new Promise(resolve => setTimeout(resolve, 310)); // A timer can fire a millisecond early.
      return real(ctx);
    });
    try {
      const { storeTime } = await read();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(Date.parse(storeTime)).toBeGreaterThanOrEqual(began + 300);
    } finally {
      spy.mockRestore();
    }
  });

  it('t3. a second read with the first answer\'s ETag is a full answer with a later time', async () => {
    const first = await read();
    const etag = first.headers.get('etag');
    expect(etag).toBeTruthy();
    // Without its own Cache-Control, fetch adds `no-cache` beside If-None-Match, and Express then never answers 304.
    const second = await read({ 'If-None-Match': etag!, 'Cache-Control': 'max-age=0' });
    expect(Date.parse(second.storeTime)).toBeGreaterThan(Date.parse(first.storeTime));
  });

  it('t4. is never kept by a cache', async () => {
    expect((await read()).headers.get('cache-control')).toBe('no-store');
  });
});
