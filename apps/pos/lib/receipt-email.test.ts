import { afterEach, expect, it, vi } from 'vitest';
import type { ServerCapabilities, SyncContext } from '@tallyui/core';
import { englishT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import { RECEIPT_EMAIL_TIMEOUT_MS, canEmailReceipt, receiptEmailFailureText, sendReceiptEmail, type ReceiptEmailFailure } from './receipt-email';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const context = { baseUrl: 'https://store.test', headers: { Authorization: 'Bearer t' } } as unknown as SyncContext;
const respond = (status: number, body?: unknown) => vi.fn(async () =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body ?? {}), { status }));

it.each([[undefined, false], [{ receiptEmail: undefined }, false], [{ receiptEmail: 1 }, true], [{ receiptEmail: 2 }, true]])(
  'emails receipts for capabilities %j: %j', (capabilities, expected) => {
    expect(canEmailReceipt(capabilities as ServerCapabilities | undefined)).toBe(expected);
  });

it('posts the trimmed address to the encoded order code once, with the context headers', async () => {
  const fetch = respond(202, { queued: true, emailAddress: 'a@b.co' });
  vi.stubGlobal('fetch', fetch);
  expect(await sendReceiptEmail(context, 'AB/C 1', '  a@b.co ')).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe('https://store.test/tally/v1/orders/AB%2FC%201/receipt-email');
  expect(init.method).toBe('POST');
  expect(init.headers).toEqual({ 'Content-Type': 'application/json', Authorization: 'Bearer t' });
  expect(JSON.parse(init.body as string)).toEqual({ emailAddress: 'a@b.co' });
});

it.each([
  [202, { queued: true }, null],
  [200, { queued: true }, { code: 'failed' }],
  [202, {}, { code: 'unknown' }],
  [202, '<html>Proxy page</html>', { code: 'unknown' }],
  [404, { code: 'receipt_email_disabled' }, { code: 'disabled' }],
  [404, {}, { code: 'disabled' }],
  [403, { code: 'forbidden' }, { code: 'forbidden' }],
  [403, {}, { code: 'unauthorized' }],
  [401, {}, { code: 'unauthorized' }],
  [400, { code: 'invalid_payload' }, { code: 'invalid' }],
  [404, { code: 'order_not_found' }, { code: 'order_gone' }],
  [409, { code: 'not_till_order' }, { code: 'not_till_order' }],
  [422, { code: 'no_recipient' }, { code: 'invalid' }],
  [429, { code: 'rate_limited' }, { code: 'rate_limited' }],
  [429, { code: 'order_send_limit' }, { code: 'order_limit' }],
  [429, { code: 'channel_daily_limit' }, { code: 'daily_limit' }],
  [429, { code: 'something_new' }, { code: 'failed' }],
  [500, {}, { code: 'unknown' }],
  [500, '<html>Server error</html>', { code: 'unknown' }],
  [502, {}, { code: 'unknown' }],
  [503, '<html>Unavailable</html>', { code: 'unknown' }],
  [504, {}, { code: 'unknown' }],
])('reads a %i %j as %j', async (status, body, expected) => {
  vi.stubGlobal('fetch', respond(status, body));
  expect(await sendReceiptEmail(context, 'DEMO-000001', 'a@b.co')).toStrictEqual(expected);
});

it('adds the retry time to a daily limit that carries one', async () => {
  const retryAt = '2026-11-23T10:00:00.000Z';
  vi.stubGlobal('fetch', respond(429, { code: 'user_daily_limit', retryAt }));
  const failure = await sendReceiptEmail(context, 'DEMO-000001', 'a@b.co');
  expect(failure).toStrictEqual({ code: 'daily_limit', retryAt: Date.parse(retryAt) });
  const gbText = receiptEmailFailureText(failure!, englishT, 'en-GB');
  const usText = receiptEmailFailureText(failure!, englishT, 'en-US');
  expect(gbText).toBe(`The daily limit for emailed receipts has been reached. Try again after ${new Date(retryAt).toLocaleString('en-GB')}.`);
  expect(usText).toBe(`The daily limit for emailed receipts has been reached. Try again after ${new Date(retryAt).toLocaleString('en-US')}.`);
  expect(usText).not.toBe(gbText);
});

it('never retries a send whose request threw', async () => {
  const fetch = vi.fn(async () => { throw new TypeError('network'); });
  vi.stubGlobal('fetch', fetch);
  expect(await sendReceiptEmail(context, 'DEMO-000001', 'a@b.co')).toStrictEqual({ code: 'unknown' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([408, 524])('reads a %i as may or may not have been sent, and never retries it', async (status) => {
  const fetch = respond(status, '<html>Timed out</html>');
  vi.stubGlobal('fetch', fetch);
  expect(await sendReceiptEmail(context, 'DEMO-000001', 'a@b.co')).toStrictEqual({ code: 'unknown' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('ends a send that never answers when the timeout fires, as may or may not have been sent, and never retries it', async () => {
  vi.useFakeTimers();
  // A real fetch rejects with an AbortError when its signal aborts.
  const fetch = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init.signal!.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
  }));
  vi.stubGlobal('fetch', fetch);
  const sent = sendReceiptEmail(context, 'DEMO-000001', 'a@b.co');
  await vi.advanceTimersByTimeAsync(RECEIPT_EMAIL_TIMEOUT_MS - 1);
  expect(fetch.mock.calls[0][1].signal!.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await sent).toStrictEqual({ code: 'unknown' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('reads a 202 whose body never arrives before the timeout as may or may not have been sent, never as try again', async () => {
  vi.useFakeTimers();
  // The store accepted; its body read rejects only when the signal aborts, as a real stalled stream does.
  const fetch = vi.fn(async (_url: string, init: RequestInit) => Object.assign(new Response(null, { status: 202 }), {
    json: () => new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))),
  }));
  vi.stubGlobal('fetch', fetch);
  const sent = sendReceiptEmail(context, 'DEMO-000001', 'a@b.co');
  await vi.advanceTimersByTimeAsync(RECEIPT_EMAIL_TIMEOUT_MS);
  expect(await sent).toStrictEqual({ code: 'unknown' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('adds a retry time only to a daily limit, and only one that parses', async () => {
  vi.stubGlobal('fetch', respond(429, { code: 'rate_limited', retryAt: '2026-11-23T10:00:00.000Z' }));
  await expect(sendReceiptEmail(context, 'DEMO-000001', 'a@b.co')).resolves.toStrictEqual({ code: 'rate_limited' });
  vi.stubGlobal('fetch', respond(429, { code: 'channel_daily_limit', retryAt: 'soon' }));
  await expect(sendReceiptEmail(context, 'DEMO-000001', 'a@b.co')).resolves.toStrictEqual({ code: 'daily_limit' });
});

it.each<[ReceiptEmailFailure['code'], string]>([
  ['invalid', 'Enter one email address, such as name@example.com.'],
  ['disabled', "This store doesn't email receipts. The store's admin can turn it on in the VendurePOS plugin."],
  ['forbidden', "This account can't email receipts. Ask the store's admin to add the Read order permission to its role."],
  ['unauthorized', 'This till needs to sign in again. Sign in, then send the receipt again.'],
  ['order_gone', "This order isn't in the store any more."],
  ['not_till_order', 'Only sales made on a till can have their receipt emailed here.'],
  ['rate_limited', 'Too many receipts sent just now. Wait a minute, then try again.'],
  ['order_limit', "This order's receipt has been emailed as many times as the store allows."],
  ['daily_limit', 'The daily limit for emailed receipts has been reached.'],
  ['unknown', "The store didn't answer, so the receipt may or may not have been sent. Check with the customer before sending it again."],
  ['failed', "Can't send the receipt. Try again."],
])('words %s in English word for word', (code, expected) => {
  expect(receiptEmailFailureText({ code }, englishT, 'en-GB')).toBe(expected);
});

it('words every failure through the till translator', () => {
  const keyT = ((key: string, values?: Record<string, unknown>) => values ? `${key} ${JSON.stringify(values)}` : key) as AppT;
  expect(receiptEmailFailureText({ code: 'forbidden' }, keyT, 'en-GB')).toBe('vendurepos.receipt_email.forbidden');
  expect(receiptEmailFailureText({ code: 'unauthorized' }, keyT, 'en-GB')).toBe('vendurepos.receipt_email.unauthorized');
  expect(receiptEmailFailureText({ code: 'failed' }, keyT, 'en-GB')).toBe('vendurepos.receipt_email.failed');
  expect(receiptEmailFailureText({ code: 'daily_limit' }, keyT, 'en-GB')).toBe('vendurepos.receipt_email.daily_limit');
  const retryAt = Date.parse('2026-11-23T10:00:00.000Z');
  expect(receiptEmailFailureText({ code: 'daily_limit', retryAt }, keyT, 'en-GB'))
    .toBe(`vendurepos.receipt_email.daily_limit_retry ${JSON.stringify({ when: new Date(retryAt).toLocaleString('en-GB') })}`);
});
