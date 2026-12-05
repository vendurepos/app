import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';

const key = process.env.STRIPE_TEST_SECRET_KEY ?? '';
export const live = /^sk_test_[A-Za-z0-9_]+$/.test(key);
export const store = process.env.E2E_STORE_URL ?? 'http://127.0.0.1:3100';
export const channel = 'vendurepos-dev-pos';
const runId = randomUUID();
export const label = `vendurepos-app-e2e-${runId}`;
export const goneLabel = `vendurepos-app-e2e-gone-${runId}`;
export const intents = new Set<string>();
export let readerId: string, currency: string;
let token: string, locationId: string;
let goneReaderId: string | undefined;
const addresses: Record<string, Record<string, string>> = {
  AU: { line1: '1 George Street', city: 'Sydney', state: 'NSW', postal_code: '2000' },
  US: { line1: '1 Market Street', city: 'San Francisco', state: 'CA', postal_code: '94105' },
  GB: { line1: '10 Downing Street', city: 'London', postal_code: 'SW1A 2AA' },
  NZ: { line1: '1 Queen Street', city: 'Auckland', postal_code: '1010' },
  CA: { line1: '100 Queen Street West', city: 'Toronto', state: 'ON', postal_code: 'M5H 2N2' },
};

export async function stripe(method: 'GET' | 'POST' | 'DELETE', path: string, form?: Record<string, string>) {
  const response = await fetch(`https://api.stripe.com/v1${path}`, { method, signal: AbortSignal.timeout(20_000),
    // Stripe-Version from packages/vendure-plugin/src/service/stripe-terminal-client.ts.
    headers: { Authorization: `Bearer ${key}`, 'Stripe-Version': '2024-06-20' }, body: form && new URLSearchParams(form) });
  const text = (await response.text()).replaceAll(key, '[redacted]');
  if (!response.ok) throw new Error(`Stripe ${method} ${path}: ${response.status} ${text}`.replaceAll(key, '[redacted]'));
  return JSON.parse(text);
}
export const intent = (id: string) => stripe('GET', `/payment_intents/${id}`);
export const present = (decline = false) => stripe('POST', `/test_helpers/terminal/readers/${readerId}/present_payment_method`,
  decline ? { type: 'card_present', 'card_present[number]': '4000000000000002' } : {});

export async function registerGoneReader(): Promise<string> {
  const { id } = await stripe('POST', '/terminal/readers', { location: locationId, label: goneLabel, registration_code: 'simulated-wpe' });
  goneReaderId = id;
  return id;
}
export async function deleteGoneReader() {
  if (!goneReaderId) return;
  await stripe('DELETE', `/terminal/readers/${goneReaderId}`);
  goneReaderId = undefined;
}

async function admin(query: string, variables?: object, channelToken = channel) {
  const response = await fetch(`${store}/admin-api`, { method: 'POST', headers: { 'Content-Type': 'application/json',
    'vendure-token': channelToken, ...(token && { Authorization: `Bearer ${token}` }) }, body: JSON.stringify({ query, variables }) });
  token = response.headers.get('vendure-auth-token') ?? token;
  const text = await response.text();
  const body = JSON.parse(text.replaceAll(key, '[redacted]'));
  if (!response.ok || body.errors) throw new Error(`Vendure admin: ${response.status} ${JSON.stringify(body.errors)}`);
  return body.data;
}
const handler = (secretKey: string) => ({ code: 'tally-stripe-terminal', arguments: [
  { name: 'secretKey', value: secretKey }, { name: 'locationId', value: locationId },
] });

export async function setup() {
  delete process.env.STRIPE_TEST_SECRET_KEY;
  const account = await stripe('GET', '/account'), address = addresses[account.country];
  if (!address) throw new Error(`No Stripe test address for country ${account.country}`.replaceAll(key, '[redacted]'));
  currency = account.default_currency;
  locationId = (await stripe('POST', '/terminal/locations', { display_name: label, 'metadata[vendurepos_e2e]': runId,
    'address[country]': account.country, ...Object.fromEntries(Object.entries(address).map(([field, value]) => [`address[${field}]`, value])),
  })).id;
  readerId = (await stripe('POST', '/terminal/readers', { location: locationId, label, registration_code: 'simulated-wpe' })).id;
  await admin('mutation { login(username: "superadmin", password: "superadmin") { ... on CurrentUser { id } } }');
  if (!token) throw new Error('Vendure admin login did not return a bearer token');
  const variants: { id: string; price: number }[] = [];
  for (;;) {
    const { productVariants } = await admin(`query($skip: Int!) { productVariants(options: { skip: $skip, take: 100, sort: { id: ASC } }) {
      totalItems items { id price } } }`, { skip: variants.length });
    variants.push(...productVariants.items);
    if (variants.length >= productVariants.totalItems) break;
  }
  const { activeChannel } = await admin('{ activeChannel { id } }'), currencyCode = currency.toUpperCase();
  const { updateChannel } = await admin(`mutation($input: UpdateChannelInput!) { updateChannel(input: $input) {
    ... on Channel { defaultCurrencyCode } } }`, { input: { id: activeChannel.id, defaultCurrencyCode: currencyCode, availableCurrencyCodes: [currencyCode] } });
  expect(updateChannel.defaultCurrencyCode).toBe(currencyCode);
  await admin('mutation($input: [UpdateProductVariantInput!]!) { updateProductVariants(input: $input) { id } }', {
    input: variants.map(({ id, price }) => ({ id, prices: [{ currencyCode, price }] })),
  });
  for (const [code, name] of [['stripe-terminal', 'Card reader'], ['cash', 'Cash']]) {
    await admin('mutation($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }', { input: {
      code, enabled: true, translations: [{ languageCode: 'en', name, description: '' }], checker: { code: 'tally-pos', arguments: [] },
      handler: code === 'cash' ? { code: 'tally-pos', arguments: [{ name: 'tender', value: 'cash' }] } : handler(key),
    } });
  }
}

type Payment = { transactionId: string; method: string; state: string };
export async function ordersFor(id: string): Promise<Payment[][]> {
  const { orders } = await admin('{ orders(options: { take: 100 }) { items { payments { transactionId method state } } } }');
  return orders.items.map((order: { payments: Payment[] }) => order.payments).filter((payments: Payment[]) => payments.some(payment => payment.transactionId === id));
}

export async function cleanup() {
  let firstError: unknown;
  async function clean(step: () => Promise<unknown>) {
    try { await step(); } catch (error) { firstError ??= error; }
  }
  if (token) for (const code of ['stripe-terminal', 'cash']) await clean(async () => {
    const { paymentMethods } = await admin(`query($code: String!) { paymentMethods(options: { filter: { code: { eq: $code } } }) { items { id } } }`, { code });
    const id = paymentMethods.items[0]?.id;
    if (!id) return;
    if (code === 'stripe-terminal') await clean(() => admin('mutation($input: UpdatePaymentMethodInput!) { updatePaymentMethod(input: $input) { id } }',
      { input: { id, handler: handler('sk_test_removed') } }));
    const { deletePaymentMethod } = await admin('mutation($id: ID!) { deletePaymentMethod(id: $id, force: true) { result } }', { id }, 'vendurepos-dev-default');
    expect(deletePaymentMethod.result).toBe('DELETED');
  });
  for (const id of intents) await clean(async () => {
    if (['requires_capture', 'requires_payment_method', 'requires_confirmation', 'requires_action', 'processing'].includes((await intent(id)).status)) {
      await stripe('POST', `/payment_intents/${id}/cancel`);
    }
  });
  await clean(deleteGoneReader);
  if (readerId) await clean(() => stripe('DELETE', `/terminal/readers/${readerId}`));
  if (locationId) await clean(() => stripe('DELETE', `/terminal/locations/${locationId}`));
  if (firstError !== undefined) throw firstError;
}
