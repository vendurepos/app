import {
  vendureConnector, vendureSignIn, vendureStoreSettings, vendureGlobalStockSettings, vendureChannelCurrency, vendureMoneyPrecision,
} from '@tallyui/connector-vendure';
import { SignInError, StoreSettingsError } from '@tallyui/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { englishT as t } from './__fixtures__/app-t-en';
import { checkBarcodeField } from './barcode-field';
import { logout } from './logout';
import { POS_ACCESS_REFUSED_TEXT, signIn } from './sign-in';

vi.mock('./logout', () => ({ logout: vi.fn() }));
vi.mock('./barcode-field', async (importActual) => ({
  ...await importActual<typeof import('./barcode-field')>(), checkBarcodeField: vi.fn(),
}));

vi.mock('@tallyui/connector-vendure', async (importActual) => {
  const actual = await importActual<typeof import('@tallyui/connector-vendure')>();
  return {
    ...actual,
    vendureConnector: { ...actual.vendureConnector, capabilities: vi.fn() },
    vendureSignIn: vi.fn(),
    vendureStoreSettings: vi.fn(),
    vendureGlobalStockSettings: vi.fn(),
    vendureChannelCurrency: vi.fn(),
    vendureMoneyPrecision: vi.fn(),
  };
});

const values = {
  url: ' https://shop.example.com/admin-api/ ', email: ' cashier@example.com ',
  password: ' password with spaces ', channel_token: ' channel-1 ',
};
const settings = {
  currency: 'GBP', pricesIncludeTax: true, taxRatesPpm: { default: 200000 },
  pricingContext: { channel: 'channel-1' },
};
const stock = { trackInventory: true, outOfStockThreshold: 2 };
const jpyRefusal = "This store keeps JPY to 2 decimal places, but JPY uses 0. This till can't sell here yet: ask the store owner to set the store's money precision to 0.";
// A plugin at register 6 that does not advertise store units, and one that does.
const notAdvertising = { orderCreate: 15, register: 6 };
const advertising = { ...notAdvertising, moneyUnits: 'store' as const };
const capabilities = vi.mocked(vendureConnector.capabilities!);

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(logout).mockResolvedValue('failed');
  vi.mocked(vendureSignIn).mockResolvedValue({ token: 'test-token' });
  vi.mocked(vendureStoreSettings).mockResolvedValue(settings);
  vi.mocked(vendureGlobalStockSettings).mockResolvedValue(stock);
  vi.mocked(vendureChannelCurrency).mockResolvedValue('EUR');
  vi.mocked(vendureMoneyPrecision).mockResolvedValue(2);
  vi.mocked(checkBarcodeField).mockResolvedValue('ok');
  capabilities.mockResolvedValue(notAdvertising);
});

describe('a device key', () => {
  const keyValues = { ...values, kind: 'api-key', api_key: ' test-device-key ' };
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn()); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('returns the store epoch served for a device key', async () => {
    vi.mocked(fetch).mockResolvedValue(Response.json({ storeEpoch: 'device-epoch' }));
    expect(await signIn(keyValues, { t })).toMatchObject({ ok: true, storeEpoch: 'device-epoch' });
  });

  it('signs in with the trimmed key and device name and uses key headers throughout', async () => {
    vi.mocked(fetch).mockResolvedValue(Response.json({ device: { name: ' Front counter iPad ' } }));
    const signal = new AbortController().signal;
    expect(await signIn({ ...keyValues, barcode_field: ' barcode ' }, { t, signal })).toEqual({
      ok: true, session: {
        kind: 'api-key', url: 'https://shop.example.com', channelToken: 'channel-1', apiKey: 'test-device-key',
        device: 'Front counter iPad', email: '', token: '', barcodeField: 'barcode', settings, stock, moneyPrecision: 2,
      },
    });
    const headers = { 'vendure-api-key': 'test-device-key', 'vendure-token': 'channel-1' };
    expect(fetch).toHaveBeenCalledExactlyOnceWith('https://shop.example.com/tally/v1/info', { headers, signal });
    const context = { connectorId: 'vendure', baseUrl: 'https://shop.example.com', headers, signal };
    expect(vendureStoreSettings).toHaveBeenCalledExactlyOnceWith(context);
    expect(vendureGlobalStockSettings).toHaveBeenCalledExactlyOnceWith(context);
    expect(checkBarcodeField).toHaveBeenCalledExactlyOnceWith(context, 'barcode');
    expect(vendureChannelCurrency).toHaveBeenCalledExactlyOnceWith(context);
    expect(vendureMoneyPrecision).toHaveBeenCalledExactlyOnceWith(context);
    expect(vendureSignIn).not.toHaveBeenCalled();
    expect(logout).not.toHaveBeenCalled();
    expect(capabilities).not.toHaveBeenCalled();
  });

  it.each([{}, { device: { name: '  ' } }, { device: { name: 123 } }])('uses the fallback identity for %j', async (body) => {
    vi.mocked(fetch).mockResolvedValue(Response.json(body));
    const result = await signIn(keyValues, { t });
    expect(result.ok && result.session.device).toBe('Device key');
  });

  it('uses the fallback identity when JSON is unreadable', async () => {
    vi.mocked(fetch).mockResolvedValue(new Response('not JSON'));
    const result = await signIn(keyValues, { t });
    expect(result.ok && result.session.device).toBe('Device key');
  });

  it.each([
    [401, 'This device key was refused. Check the key, and that it was created in this channel: a key works only in the channel it was created in. Or create a new one on the Dashboard\'s API keys page.'],
    [403, 'This device key was refused. Check the key, and that it was created in this channel: a key works only in the channel it was created in. Or create a new one on the Dashboard\'s API keys page.'],
    [404, 'The VendurePOS plugin was not found on this store. Install @vendurepos/plugin, then sign in again.'],
    [500, 'The store answered HTTP 500 when checking the device key.'],
  ])('reports HTTP %i without reading settings', async (status, error) => {
    vi.mocked(fetch).mockResolvedValue(new Response(null, { status }));
    expect(await signIn(keyValues, { t })).toEqual({ ok: false, error });
    expect(vendureStoreSettings).not.toHaveBeenCalled();
    expect(logout).not.toHaveBeenCalled();
  });

  it.each([undefined, '', '  '])('rejects empty key %j without fetching', async (api_key) => {
    expect(await signIn({ ...keyValues, api_key }, { t })).toEqual({ ok: false, error: 'Enter the device key.' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('returns a settings failure without logout', async () => {
    vi.mocked(fetch).mockResolvedValue(Response.json({}));
    vi.mocked(vendureStoreSettings).mockRejectedValue(new StoreSettingsError('failed', 'Settings unavailable.'));
    expect(await signIn(keyValues, { t })).toEqual({
      ok: false, error: 'Could not read the store settings: Settings unavailable. Check the channel token.',
    });
    expect(logout).not.toHaveBeenCalled();
  });

  it('refuses a precision-2 JPY channel without a device-key session', async () => {
    vi.mocked(fetch).mockResolvedValue(Response.json({}));
    vi.mocked(vendureChannelCurrency).mockResolvedValue('JPY');
    expect(await signIn(keyValues, { t })).toEqual({ ok: false, error: jpyRefusal });
    expect(logout).not.toHaveBeenCalled();
  });

  it.each([
    ['signs in to a precision-2 JPY channel that advertises store units', advertising, { ok: true, session: { moneyPrecision: 2 } }],
    ['refuses a precision-2 JPY channel that does not advertise store units', notAdvertising, { ok: false, error: jpyRefusal }],
  ] as const)('%s, reading capabilities with the key context', async (_, answer, outcome) => {
    const signal = new AbortController().signal;
    vi.mocked(fetch).mockResolvedValue(Response.json({}));
    vi.mocked(vendureChannelCurrency).mockResolvedValue('JPY');
    capabilities.mockResolvedValue(answer);
    expect(await signIn(keyValues, { t, signal })).toMatchObject(outcome);
    const headers = { 'vendure-api-key': 'test-device-key', 'vendure-token': 'channel-1' };
    expect(capabilities).toHaveBeenCalledExactlyOnceWith({ connectorId: 'vendure', baseUrl: 'https://shop.example.com', headers, signal });
    expect(logout).not.toHaveBeenCalled();
  });

  it('reports a network error', async () => {
    vi.mocked(fetch).mockRejectedValue(new Error('Network unavailable.'));
    expect(await signIn(keyValues, { t })).toEqual({ ok: false, error: 'Could not reach Vendure at https://shop.example.com: Network unavailable.' });
  });

  it.each(['info', 'settings', 'stock', 'barcode'])('rethrows AbortError at %s without logout', async (stage) => {
    const controller = new AbortController();
    controller.abort();
    vi.mocked(fetch).mockResolvedValue(Response.json({}));
    const operation = stage === 'info' ? fetch : stage === 'settings' ? vendureStoreSettings
      : stage === 'stock' ? vendureGlobalStockSettings : checkBarcodeField;
    vi.mocked(operation).mockRejectedValue(controller.signal.reason);
    await expect(signIn({ ...keyValues, barcode_field: 'barcode' }, { t, signal: controller.signal })).rejects.toBe(controller.signal.reason);
    expect(logout).not.toHaveBeenCalled();
  });
});

describe('signIn', () => {
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ contracts: {} }))); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('returns the store epoch served for a password', async () => {
    vi.mocked(fetch).mockResolvedValue(Response.json({ storeEpoch: 'password-epoch' }));
    expect(await signIn(values, { t })).toMatchObject({ ok: true, storeEpoch: 'password-epoch' });
  });

  it('omits the storeEpoch key when the served epoch is empty', async () => {
    vi.mocked(fetch).mockResolvedValue(Response.json({ storeEpoch: '' }));
    const outcome = await signIn(values, { t });
    expect(outcome.ok).toBe(true);
    expect(outcome).not.toHaveProperty('storeEpoch');
  });

  it('refuses an account the plugin answers 403, logs its token out and reads no settings', async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 403 }));
    expect(await signIn(values, { t })).toEqual({ ok: false, error: POS_ACCESS_REFUSED_TEXT });
    expect(logout).toHaveBeenCalledExactlyOnceWith({ url: 'https://shop.example.com', token: 'test-token' });
    expect(vendureStoreSettings).not.toHaveBeenCalled();
    expect(vendureGlobalStockSettings).not.toHaveBeenCalled();
  });

  it.each([404, 500, new TypeError('Failed to fetch')])('signs in when /info is missing (404), fails (500) or is unreachable', async (response) => {
    if (response instanceof Error) vi.mocked(fetch).mockRejectedValue(response);
    else vi.mocked(fetch).mockResolvedValue(new Response(null, { status: response }));
    expect((await signIn(values, { t })).ok).toBe(true);
    expect(logout).not.toHaveBeenCalled();
  });

  it('rethrows an AbortError from the /info check', async () => {
    const error = new DOMException('aborted', 'AbortError');
    const signal = new AbortController().signal;
    vi.mocked(fetch).mockRejectedValue(error);
    await expect(signIn(values, { t, signal })).rejects.toBe(error);
  });

  it('rejects an invalid barcode field before signing in', async () => {
    expect(await signIn({ ...values, barcode_field: 'x{y}' }, { t })).toEqual({
      ok: false, error: 'Enter the custom field name, such as barcode.',
    });
    expect(vendureSignIn).not.toHaveBeenCalled();
    expect(checkBarcodeField).not.toHaveBeenCalled();
  });

  it.each([
    ['a 256-character value', 'a'.repeat(256), 'Barcode field is too long: use at most 255 characters.'],
    ['a NUL character', 'bar\u0000code', 'Barcode field contains a NUL character; remove it.'],
  ])('rejects a barcode field with %s before signing in', async (_label, barcode_field, error) => {
    expect(await signIn({ ...values, barcode_field }, { t })).toEqual({ ok: false, error });
    expect(vendureSignIn).not.toHaveBeenCalled();
    expect(checkBarcodeField).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', 'This store\'s product variants have no custom field named "barcode".'],
    ['wrong_type', 'The custom field "barcode" is not a single text field, so it cannot hold barcodes.'],
    [{ error: 'HTTP 403' }, 'Could not check the barcode field: HTTP 403'],
  ] as const)('reports barcode check %j and starts logout without waiting', async (check, error) => {
    vi.mocked(checkBarcodeField).mockResolvedValue(check);
    vi.mocked(logout).mockReturnValue(new Promise(() => {}));
    expect(await signIn({ ...values, barcode_field: 'barcode' }, { t })).toEqual({
      ok: false, error,
    });
    expect(logout).toHaveBeenCalledExactlyOnceWith({ url: 'https://shop.example.com', token: 'test-token' });
  }, 1_000);

  it('checks and stores the trimmed barcode field after reading settings and stock', async () => {
    const signal = new AbortController().signal;
    vi.mocked(checkBarcodeField).mockImplementation(async () => {
      expect(vendureStoreSettings).toHaveBeenCalledTimes(1);
      expect(vendureGlobalStockSettings).toHaveBeenCalledTimes(1);
      return 'ok';
    });
    const result = await signIn({ ...values, barcode_field: ' barcode ' }, { t, signal });
    expect(result.ok && result.session.barcodeField).toBe('barcode');
    expect(checkBarcodeField).toHaveBeenCalledExactlyOnceWith({
      connectorId: 'vendure', baseUrl: 'https://shop.example.com', signal,
      headers: { Authorization: 'Bearer test-token', 'vendure-token': 'channel-1' },
    }, 'barcode');
    expect(logout).not.toHaveBeenCalled();
  });

  it.each([undefined, '   '])('omits barcode field %j without checking it', async (barcode_field) => {
    const result = await signIn({ ...values, barcode_field }, { t });
    expect(result.ok && result.session.barcodeField).toBeUndefined();
    expect(checkBarcodeField).not.toHaveBeenCalled();
  });

  it('returns the full session and sends credentials and channel headers at the correct stages', async () => {
    const signal = new AbortController().signal;
    expect(await signIn(values, { t, signal })).toEqual({
      ok: true,
      session: {
        url: 'https://shop.example.com', email: 'cashier@example.com',
        channelToken: 'channel-1', token: 'test-token', settings, stock, moneyPrecision: 2,
      },
    });
    expect(vendureSignIn).toHaveBeenCalledExactlyOnceWith(
      'https://shop.example.com', { email: 'cashier@example.com', password: values.password }, { signal },
    );
    expect(fetch).toHaveBeenCalledExactlyOnceWith('https://shop.example.com/tally/v1/info', {
      headers: { Authorization: 'Bearer test-token', 'vendure-token': 'channel-1' }, signal,
    });
    const context = {
      connectorId: 'vendure', baseUrl: 'https://shop.example.com', signal,
      headers: { Authorization: 'Bearer test-token', 'vendure-token': 'channel-1' },
    };
    expect(vendureStoreSettings).toHaveBeenCalledExactlyOnceWith(context);
    expect(vendureGlobalStockSettings).toHaveBeenCalledExactlyOnceWith(context);
    expect(logout).not.toHaveBeenCalled();
    expect(vendureChannelCurrency).toHaveBeenCalledExactlyOnceWith(context);
    expect(vendureMoneyPrecision).toHaveBeenCalledExactlyOnceWith(context);
    expect(capabilities).not.toHaveBeenCalled();
  });

  it('signs in to a precision-0 JPY channel and keeps its precision, reading no capabilities', async () => {
    vi.mocked(vendureChannelCurrency).mockResolvedValue('JPY');
    vi.mocked(vendureMoneyPrecision).mockResolvedValue(0);
    expect(await signIn(values, { t })).toMatchObject({ ok: true, session: { moneyPrecision: 0 } });
    expect(capabilities).not.toHaveBeenCalled();
  });

  it('signs in to a precision-2 JPY channel that advertises store units at register 6, reading them with the token', async () => {
    const signal = new AbortController().signal;
    vi.mocked(vendureChannelCurrency).mockResolvedValue('JPY');
    capabilities.mockResolvedValue(advertising);
    expect(await signIn(values, { t, signal })).toMatchObject({ ok: true, session: { moneyPrecision: 2, token: 'test-token' } });
    expect(capabilities).toHaveBeenCalledExactlyOnceWith({
      connectorId: 'vendure', baseUrl: 'https://shop.example.com', signal,
      headers: { Authorization: 'Bearer test-token', 'vendure-token': 'channel-1' },
    });
    expect(logout).not.toHaveBeenCalled();
  });

  it.each([
    ['does not advertise store units', notAdvertising],
    ['answers inconclusively', undefined],
  ])('refuses a precision-2 JPY channel whose plugin %s and logs the token out', async (_, answer) => {
    vi.mocked(vendureChannelCurrency).mockResolvedValue('JPY');
    capabilities.mockResolvedValue(answer);
    expect(await signIn(values, { t })).toEqual({ ok: false, error: jpyRefusal });
    expect(logout).toHaveBeenCalledExactlyOnceWith({ url: 'https://shop.example.com', token: 'test-token' });
  });

  it.each([
    ['JPY', 2, jpyRefusal],
    ['EUR', 0, "This store keeps EUR to 0 decimal places, but EUR uses 2. This till can't sell here yet: ask the store owner to set the store's money precision to 2."],
  ] as const)('refuses %s at precision %i and logs the token out', async (currency, precision, error) => {
    vi.mocked(vendureChannelCurrency).mockResolvedValue(currency);
    vi.mocked(vendureMoneyPrecision).mockResolvedValue(precision);
    expect(await signIn(values, { t })).toEqual({ ok: false, error });
    expect(logout).toHaveBeenCalledExactlyOnceWith({ url: 'https://shop.example.com', token: 'test-token' });
  });

  it.each([vendureChannelCurrency, vendureMoneyPrecision])('reports a money read failure and logs the token out', async (read) => {
    vi.mocked(read).mockRejectedValue(new Error('GraphQL unavailable.'));
    expect(await signIn(values, { t })).toEqual({ ok: false, error: 'Could not read the store settings: GraphQL unavailable. Check the channel token.' });
    expect(logout).toHaveBeenCalledExactlyOnceWith({ url: 'https://shop.example.com', token: 'test-token' });
  });

  it.each([undefined, '   '])('uses the default channel for %j', async (channel_token) => {
    const result = await signIn({ ...values, channel_token }, { t });
    expect(result.ok && result.session.channelToken).toBeUndefined();
    expect(vendureStoreSettings).toHaveBeenCalledWith({
      connectorId: 'vendure', baseUrl: 'https://shop.example.com', signal: undefined,
      headers: { Authorization: 'Bearer test-token' },
    });
  });

  it.each([
    [new SignInError('invalid_credentials', 'Bad login'), 'Email or password is incorrect.'],
    [new SignInError('unsupported', 'Native auth is disabled.'), 'Native auth is disabled.'],
    [new SignInError('failed', 'Could not reach Vendure.'), 'Could not reach Vendure.'],
    [new SignInError('server_error', 'Server unavailable.'), 'Server unavailable.'],
    [new Error('Unexpected failure.'), 'Unexpected failure.'],
  ])('returns the sign-in failure message for %s', async (error, message) => {
    vi.mocked(vendureSignIn).mockRejectedValue(error);
    expect(await signIn(values, { t })).toEqual({ ok: false, error: message });
    expect(logout).not.toHaveBeenCalled();
    expect(vendureStoreSettings).not.toHaveBeenCalled();
    expect(vendureGlobalStockSettings).not.toHaveBeenCalled();
  });

  it.each([
    ['settings', values.channel_token, ' Check the channel token.'],
    ['stock', values.channel_token, ' Check the channel token.'],
    ['settings', undefined, ''],
    ['stock', undefined, ''],
  ])('reports a %s read failure with channel token %j', async (stage, channel_token, hint) => {
    const message = 'Vendure GraphQL error: No Channel with the token "x" could be found';
    vi.mocked(stage === 'settings' ? vendureStoreSettings : vendureGlobalStockSettings)
      .mockRejectedValue(new StoreSettingsError('failed', message));
    expect(await signIn({ ...values, channel_token }, { t })).toEqual({
      ok: false, error: `Could not read the store settings: ${message}${hint}`,
    });
    expect(logout).toHaveBeenCalledExactlyOnceWith({
      url: 'https://shop.example.com', token: 'test-token',
    });
  });

  it('returns the settings error promptly when logout never resolves', async () => {
    vi.mocked(logout).mockReturnValue(new Promise(() => {}));
    vi.mocked(vendureStoreSettings).mockRejectedValue(new StoreSettingsError('failed', 'Settings unavailable.'));
    expect(await signIn(values, { t })).toEqual({
      ok: false, error: 'Could not read the store settings: Settings unavailable. Check the channel token.',
    });
    expect(logout).toHaveBeenCalledExactlyOnceWith({
      url: 'https://shop.example.com', token: 'test-token',
    });
  }, 1_000);

  it.each([
    [{ url: 'shop.example.com' }, 'Enter the full server URL, starting with https://.'],
    [{ url: undefined }, 'Enter your Vendure server URL.'],
    [{ url: '', password: '' }, 'Enter your Vendure server URL.'],
    [{ password: '' }, 'Enter your email and password.'],
    [{ password: undefined }, 'Enter your email and password.'],
    [{ email: '   ' }, 'Enter your email and password.'],
    [{ email: undefined }, 'Enter your email and password.'],
  ])('rejects invalid fields %j before calling the connector', async (fields, error) => {
    expect(await signIn({ ...values, ...fields }, { t })).toEqual({ ok: false, error });
    expect(vendureSignIn).not.toHaveBeenCalled();
    expect(vendureStoreSettings).not.toHaveBeenCalled();
    expect(vendureGlobalStockSettings).not.toHaveBeenCalled();
  });

  it.each(['sign-in', 'settings', 'stock', 'barcode'])('rethrows AbortError at the %s stage', async (stage) => {
    const controller = new AbortController();
    controller.abort();
    const operation = stage === 'sign-in' ? vendureSignIn
      : stage === 'settings' ? vendureStoreSettings : stage === 'stock' ? vendureGlobalStockSettings : checkBarcodeField;
    vi.mocked(operation).mockRejectedValue(controller.signal.reason);
    await expect(signIn({ ...values, barcode_field: 'barcode' }, { t, signal: controller.signal })).rejects.toBe(controller.signal.reason);
    if (stage === 'sign-in') expect(logout).not.toHaveBeenCalled();
    else expect(logout).toHaveBeenCalledExactlyOnceWith({
      url: 'https://shop.example.com', token: 'test-token',
    });
  });

  it('rethrows the signal AbortError when store settings wraps it', async () => {
    const controller = new AbortController();
    const abortError = new DOMException('This operation was aborted', 'AbortError');
    vi.mocked(vendureStoreSettings).mockImplementation(async () => {
      controller.abort(abortError);
      throw new StoreSettingsError('failed', 'This operation was aborted');
    });
    await expect(signIn(values, { t, signal: controller.signal })).rejects.toBe(abortError);
    expect(logout).toHaveBeenCalledExactlyOnceWith({
      url: 'https://shop.example.com', token: 'test-token',
    });
  });
});
