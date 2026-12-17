import {
  vendureConnector,
  vendureSignIn, vendureStoreSettings, vendureGlobalStockSettings,
} from '@tallyui/connector-vendure';
import { minorUnitDigits, SignInError } from '@tallyui/core';
import { APP_EN, type AppT } from './app-strings';
import { checkBarcodeField, isFieldName } from './barcode-field';
import { logout } from './logout';
import { MERCHANT_TEXT_MAX, merchantTextProblem } from './merchant-text';
import { DEVICE_KEY_FALLBACK_NAME, sessionContext, type Session } from './session';
import { parseStoreEpoch } from './store-epoch';
import { checkStoreMoney, readStoreMoney, StorePrecisionError, type StoreMoney } from './store-money';
import { normalizeStoreUrl } from './store-url';

export type SignInOutcome = { ok: true; session: Session; storeEpoch?: string } | { ok: false; error: string };

// A password account the plugin answers 403: it has neither TallyPosSell nor CreateOrder (medusapos ADR 0023, "At sign-in").
export const POS_ACCESS_REFUSED_TEXT = APP_EN['vendurepos.sign_in_error.access_refused'];

// Provisional settings are used only to build the authenticated context.
const PROVISIONAL_SETTINGS: Session['settings'] = { currency: '', pricesIncludeTax: false, taxRatesPpm: { default: 0 } };
const PROVISIONAL_STOCK: Session['stock'] = { trackInventory: false, outOfStockThreshold: 0 };

/** Signs in with password or api-key credentials plus the app's barcode_field setting. */
export async function signIn(
  values: Record<string, string | undefined>,
  init: { t: AppT; signal?: AbortSignal },
): Promise<SignInOutcome> {
  if (values.kind === 'api-key') return signInWithDeviceKey(values, init);
  const { t } = init;
  const normalized = normalizeStoreUrl(values.url ?? '', t);
  if (!normalized.ok) return normalized;
  const email = values.email?.trim();
  const password = values.password ?? '';
  if (!email || !password) return { ok: false, error: t('vendurepos.sign_in_error.email_password_missing') };
  const { channelToken, barcodeField, error: fieldError } = signInFields(values, t);
  if (fieldError) return { ok: false, error: fieldError };
  let signedIn = false;
  let token = '';
  try {
    ({ token } = await vendureSignIn(normalized.url, { email, password }, { signal: init.signal }));
    signedIn = true;
    const session: Session = {
      url: normalized.url, channelToken, email, token, ...(barcodeField ? { barcodeField } : {}),
      settings: PROVISIONAL_SETTINGS, stock: PROVISIONAL_STOCK,
    };
    const context = { ...sessionContext(session), signal: init.signal };
    let storeEpoch: string | undefined;
    try {
      const response = await fetch(`${normalized.url}/tally/v1/info`, { headers: sessionContext(session).headers, signal: init.signal });
      if (response.status === 403) {
        void logout({ url: normalized.url, token });
        return { ok: false, error: t('vendurepos.sign_in_error.access_refused') };
      }
      if (response.ok) storeEpoch = parseStoreEpoch(await response.json());
    } catch (error) {
      if ((error as { name?: unknown })?.name === 'AbortError') throw error;
    }
    const store = await readStore(context, barcodeField, t);
    if (!store.ok) {
      void logout({ url: normalized.url, token });
      return { ok: false, error: store.error };
    }
    return { ok: true, session: { ...session, settings: store.settings, stock: store.stock, moneyPrecision: store.money.precision }, ...(storeEpoch ? { storeEpoch } : {}) };
  } catch (error) {
    if (signedIn) void logout({ url: normalized.url, token });
    rethrowAbort(error, init.signal);
    const message = error instanceof Error ? error.message : String(error);
    if (signedIn) return {
      ok: false,
      error: storeReadError(message, channelToken, t),
    };
    return {
      ok: false,
      error: error instanceof SignInError && error.code === 'invalid_credentials'
        ? t('vendurepos.sign_in_error.wrong_password') : message,
    };
  }
}

function signInFields(values: Record<string, string | undefined>, t: AppT) {
  const channelToken = values.channel_token?.trim() || undefined;
  const barcodeField = values.barcode_field?.trim() || undefined;
  const problem = barcodeField ? merchantTextProblem(barcodeField) : null;
  const error = (problem === 'too_long' ? t('vendurepos.sign_in_error.barcode_field_too_long', { max: MERCHANT_TEXT_MAX })
    : problem === 'nul' ? t('vendurepos.sign_in_error.barcode_field_nul') : null) ||
    (barcodeField && !isFieldName(barcodeField) ? t('vendurepos.sign_in_error.barcode_field_name') : null);
  return { channelToken, barcodeField, error };
}

async function readStore(
  context: ReturnType<typeof sessionContext> & { signal?: AbortSignal },
  barcodeField: string | undefined,
  t: AppT,
): Promise<{ ok: true; settings: Session['settings']; stock: Session['stock']; money: StoreMoney } | { ok: false; error: string }> {
  try {
    const [settings, stock, money] = await Promise.all([vendureStoreSettings(context), vendureGlobalStockSettings(context), readStoreMoney(context)]);
    if (money.precision !== minorUnitDigits(money.currency)) checkStoreMoney(money, await vendureConnector.capabilities!(context));
    if (barcodeField) {
      const check = await checkBarcodeField(context, barcodeField);
      if (check !== 'ok') return { ok: false, error: check === 'missing'
        ? t('vendurepos.sign_in_error.barcode_field_missing', { field: barcodeField })
        : check === 'wrong_type' ? t('vendurepos.sign_in_error.barcode_field_type', { field: barcodeField })
          : t('vendurepos.sign_in_error.barcode_field_check', { reason: check.error }) };
    }
    return { ok: true, settings, stock, money };
  } catch (error) {
    if (!(error instanceof StorePrecisionError)) throw error;
    const { currency, precision, digits } = error;
    return { ok: false, error: t('vendurepos.sign_in_error.store_precision', { currency, precision, digits }) };
  }
}

function rethrowAbort(error: unknown, signal: AbortSignal | undefined): void {
  if ((error as { name?: unknown })?.name === 'AbortError') throw error;
  // StoreSettingsError may wrap the signal's original AbortError.
  if (signal?.aborted && signal.reason?.name === 'AbortError') throw signal.reason;
}

function storeReadError(reason: string, channelToken: string | undefined, t: AppT): string {
  return channelToken ? t('vendurepos.sign_in_error.store_read_channel', { reason }) : t('vendurepos.sign_in_error.store_read', { reason });
}

async function signInWithDeviceKey(values: Record<string, string | undefined>, init: { t: AppT; signal?: AbortSignal }): Promise<SignInOutcome> {
  const { t } = init;
  const normalized = normalizeStoreUrl(values.url ?? '', t);
  if (!normalized.ok) return normalized;
  const apiKey = values.api_key?.trim();
  if (!apiKey) return { ok: false, error: t('vendurepos.sign_in_error.device_key_missing') };
  const { channelToken, barcodeField, error: fieldError } = signInFields(values, t);
  if (fieldError) return { ok: false, error: fieldError };
  const provisional: Session = {
    kind: 'api-key', url: normalized.url, channelToken, apiKey, email: '', token: '', ...(barcodeField ? { barcodeField } : {}),
    settings: PROVISIONAL_SETTINGS, stock: PROVISIONAL_STOCK,
  };
  let checkedKey = false;
  try {
    const response = await fetch(`${normalized.url}/tally/v1/info`, { headers: sessionContext(provisional).headers, signal: init.signal });
    if (response.status === 401 || response.status === 403) return { ok: false,
      error: t('vendurepos.sign_in_error.device_key_refused') };
    if (response.status === 404) return { ok: false, error: t('vendurepos.sign_in_error.plugin_missing') };
    if (!response.ok) return { ok: false, error: t('vendurepos.sign_in_error.device_key_http', { status: response.status }) };
    const body = await response.json().catch((error: unknown) => {
      if ((error as { name?: unknown })?.name === 'AbortError') throw error;
      return null;
    });
    const device = (typeof body?.device?.name === 'string' && body.device.name.trim()) || DEVICE_KEY_FALLBACK_NAME;
    const storeEpoch = parseStoreEpoch(body);
    checkedKey = true;
    const context = { ...sessionContext(provisional), signal: init.signal };
    const store = await readStore(context, barcodeField, t);
    if (!store.ok) return { ok: false, error: store.error };
    return { ok: true, session: { ...provisional, device, settings: store.settings, stock: store.stock, moneyPrecision: store.money.precision }, ...(storeEpoch ? { storeEpoch } : {}) };
  } catch (error) {
    rethrowAbort(error, init.signal);
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: checkedKey
      ? storeReadError(message, channelToken, t)
      : t('vendurepos.sign_in_error.unreachable', { url: normalized.url, reason: message }) };
  }
}
