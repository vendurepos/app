import { useEffect, useState } from 'react';
import type { AddressEditorValue } from '@tallyui/components';
import type { SyncContext } from '@tallyui/core';
import type { AppT } from './app-strings';
import { sessionContext, type Session } from './session';
import { readWithTimeout } from './use-sale-settings';

export type SavedAddress = { id: string; street: string; city: string; billing: boolean; shipping: boolean };
export const SAVED_ADDRESSES_QUERY = 'query CustomerAddressIds($id: ID!) { customer(id: $id) { addresses { id streetLine1 city defaultBillingAddress defaultShippingAddress } } }';
export const DELETE_ADDRESS_MUTATION = 'mutation DeleteCustomerAddress($id: ID!) { deleteCustomerAddress(id: $id) { success } }';

type RawAddress = { id: string; streetLine1?: string | null; city?: string | null; defaultBillingAddress?: boolean; defaultShippingAddress?: boolean };

/** One Admin API read of the customer's saved addresses, in Vendure's order; throws on HTTP or GraphQL errors; [] for no customer. */
export async function readSavedAddresses(context: SyncContext, customerId: string): Promise<SavedAddress[]> {
  const response = await fetch(`${context.baseUrl}/admin-api`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers },
    signal: context.signal,
    body: JSON.stringify({ query: SAVED_ADDRESSES_QUERY, variables: { id: customerId } }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json();
  if (body.errors?.length) throw new Error(body.errors[0].message);
  if (!body.data?.customer) return [];
  return body.data.customer.addresses.map((address: RawAddress) => ({ id: address.id, street: address.streetLine1 ?? '', city: address.city ?? '',
    billing: address.defaultBillingAddress === true, shipping: address.defaultShippingAddress === true }));
}

/** The default billing and shipping addresses, billing first; one address that is both appears once. */
export function removableAddresses(all: SavedAddress[]): SavedAddress[] {
  const billing = all.find(address => address.billing), shipping = all.find(address => address.shipping);
  return [billing, shipping].filter((address, index, list): address is SavedAddress => address !== undefined && list.indexOf(address) === index);
}

/** What a change from TallyUI's address editor does on the customer sheet (#490, #491): its per-row Remove on a saved default opens our confirm, and nothing is taken while a remove is in flight, since the re-read after it would drop the edit. */
export function addressEditorChange(removable: SavedAddress[] | null, stored: AddressEditorValue, current: AddressEditorValue, next: AddressEditorValue, removing: boolean): 'ignore' | 'unread' | { confirm: string } | { apply: AddressEditorValue } {
  if (removing) return 'ignore';
  const clearsBilling = current.billing !== undefined && next.billing === undefined;
  const clearsShippingOnly = current.billing === undefined && next.billing === undefined && current.shipping !== undefined && next.shipping === undefined;
  if (clearsBilling && stored.billing === undefined) {
    const { shipping = stored.shipping, ...rest } = next;
    return { apply: { ...rest, ...(shipping === undefined ? {} : { shipping }) } };
  }
  if (removable === null && ((clearsBilling && stored.billing !== undefined) || (clearsShippingOnly && stored.shipping !== undefined))) return 'unread';
  const defaults = removable ?? [];
  const billing = defaults.find(address => address.billing), shipping = defaults.find(address => address.shipping);
  if (clearsBilling && billing) return { confirm: billing.id };
  if (clearsShippingOnly && shipping) return { confirm: shipping.id };
  return { apply: next };
}

export function savedAddressName(address: SavedAddress): string {
  return [address.street, address.city].filter(Boolean).join(', ');
}

export function savedAddressRole(address: SavedAddress, t: AppT): string {
  if (address.billing && address.shipping) return t('vendurepos.customer_address_remove.role_billing_shipping');
  return address.billing ? t('vendurepos.customer_address_remove.role_billing') : t('vendurepos.customer_address_remove.role_shipping');
}

/** The confirm step's two lines: what is removed, and which address Vendure makes the default in its place. */
export function removeConfirmText(address: SavedAddress, all: SavedAddress[], customerName: string, t: AppT): string[] {
  const question = t('vendurepos.customer_address_remove.confirm_question', { address: savedAddressName(address), name: customerName });
  const hasOther = all.some(other => other.id !== address.id);
  if (address.billing && address.shipping) return [question, hasOther ? t('vendurepos.customer_address_remove.next_billing_shipping') : t('vendurepos.customer_address_remove.last_billing_shipping')];
  if (address.billing) return [question, hasOther ? t('vendurepos.customer_address_remove.next_billing') : t('vendurepos.customer_address_remove.last_billing')];
  return [question, hasOther ? t('vendurepos.customer_address_remove.next_shipping') : t('vendurepos.customer_address_remove.last_shipping')];
}

/** Removes one saved address in Vendure; never throws and never queues. */
export async function removeCustomerAddress(context: SyncContext, addressId: string, t: AppT): Promise<{ ok: true } | { error: string; unclear?: true }> {
  try {
    const response = await fetch(`${context.baseUrl}/admin-api`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers },
      signal: context.signal,
      body: JSON.stringify({ query: DELETE_ADDRESS_MUTATION, variables: { id: addressId } }),
    });
    if (response.status === 401) return { error: t('vendurepos.catalogue_notice.session_ended') };
    if (response.status === 403) return { error: t('vendurepos.customer_address_remove.forbidden') };
    const body = await response.json().catch(() => ({}));
    const errors: { message: string; extensions?: { code?: string } }[] | undefined = body.errors;
    if (errors?.some(error => error.extensions?.code === 'FORBIDDEN')) return { error: t('vendurepos.customer_address_remove.forbidden') };
    // Vendure finds no such address: it is already gone, so the sheet re-reads as after a remove.
    if (errors?.some(error => error.extensions?.code === 'ENTITY_NOT_FOUND')) return { ok: true };
    if (errors?.length) return { error: t('vendurepos.customer_address_remove.failed_detail', { message: errors[0].message }) };
    if (response.ok && body.data?.deleteCustomerAddress?.success === true) return { ok: true };
    if (response.status >= 500 || response.status === 408 || (response.ok && body.data?.deleteCustomerAddress?.success === undefined))
      return { error: t('vendurepos.customer_address_remove.unreached'), unclear: true };
    return { error: t('vendurepos.customer_address_remove.failed_retry') };
  } catch {
    return { error: t('vendurepos.customer_address_remove.unreached'), unclear: true };
  }
}

/** The customer's saved addresses: null until the read answers, when it fails, and when customerId is null; a new version reads again. */
export function useSavedAddresses(session: Session, customerId: string | null, version: number): SavedAddress[] | null {
  const [saved, setSaved] = useState<SavedAddress[] | null>(null);
  useEffect(() => {
    setSaved(null);
    if (customerId === null) return;
    let cancelled = false;
    const controller = new AbortController();
    readWithTimeout(signal => readSavedAddresses({ ...sessionContext(session), signal }, customerId), controller.signal)
      .then(found => { if (!cancelled) setSaved(found); }, () => {});
    return () => { cancelled = true; controller.abort(); };
  }, [session, customerId, version]);
  return saved;
}
