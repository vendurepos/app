// @vitest-environment happy-dom
import { UNTAXED_ADDRESS_ORDER_CREATE_VERSION } from '@tallyui/pos';
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readCustomerAddresses } from './customer-edit';
import { useSaleAddressPrefill, type TaxZone } from './sale-address';
import type { Session } from './session';

vi.mock('./customer-edit', async () => ({
  ...await vi.importActual<typeof import('./customer-edit')>('./customer-edit'),
  readCustomerAddresses: vi.fn(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sale = Parameters<typeof useSaleAddressPrefill>[0];
const session = { url: 'https://store.test', token: 'token' } as Session;
const zone = { byAddress: true, countries: ['PT'] };
const billing = { firstName: 'Ana', address1: '1 Main St', city: 'Lisbon', country: 'PT' };
const read = vi.mocked(readCustomerAddresses);

function Prefill({ sale, taxZone }: { sale: Sale; taxZone: TaxZone | undefined }) {
  useSaleAddressPrefill(sale, session, taxZone, UNTAXED_ADDRESS_ORDER_CREATE_VERSION);
  return null;
}

let root: { render(node: unknown): void; unmount(): void };
beforeEach(() => {
  read.mockReset();
  root = createRoot(document.createElement('div'));
});
afterEach(() => act(() => root.unmount()));

async function renderPrefill(id: string, taxZone: TaxZone | undefined) {
  const setAddresses = vi.fn();
  const sale = { order: { id, customer: { id: 'customer' }, addresses: undefined }, stage: { kind: 'cart' }, setAddresses } as unknown as Sale;
  act(() => root.render(createElement(Prefill, { sale, taxZone })));
  await act(async () => {});
  return setAddresses;
}

it('prefills the sale with valid billing and no shipping address', async () => {
  read.mockResolvedValue({ billing });
  const setAddresses = await renderPrefill('valid-billing', zone);
  expect(setAddresses).toHaveBeenCalledTimes(1);
  expect(setAddresses).toHaveBeenCalledWith(billing, undefined);
});

it('skips billing without a first address line', async () => {
  read.mockResolvedValue({ billing: { firstName: 'Ana', city: 'Lisbon', country: 'PT' } });
  const setAddresses = await renderPrefill('no-address-line', zone);
  expect(read).toHaveBeenCalledTimes(1);
  expect(setAddresses).not.toHaveBeenCalled();
});

it('skips both addresses when shipping lacks a country, even with valid billing', async () => {
  read.mockResolvedValue({ billing, shipping: { address1: '2 Main St', city: 'Lisbon' } });
  const setAddresses = await renderPrefill('no-shipping-country', zone);
  expect(read).toHaveBeenCalledTimes(1);
  expect(setAddresses).not.toHaveBeenCalled();
});

it('does not read or prefill addresses without a tax zone', async () => {
  read.mockResolvedValue({ billing });
  const setAddresses = await renderPrefill('no-tax-zone', undefined);
  expect(read).not.toHaveBeenCalled();
  expect(setAddresses).not.toHaveBeenCalled();
});

it('a read under way outlives its screen and still fills the sale', async () => {
  let answer!: (found: { billing: typeof billing }) => void;
  read.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
  const setAddresses = await renderPrefill('screen-closed', zone);
  act(() => root.unmount());
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0][0].signal?.aborted ?? false).toBe(false);
  await act(async () => answer({ billing }));
  expect(setAddresses).toHaveBeenCalledWith(billing, undefined);
});
