import { useEffect, useState } from 'react';
import { ConnectorUnauthorizedError, CustomerServiceError, type Customer, type CustomerAddress, type CustomerInput, type CustomerPatch, type SyncContext } from '@tallyui/core';
import { createVendureCustomer, listVendureCustomers, updateVendureCustomer } from '@tallyui/connector-vendure';
import type { AddressEditorValue, AddressFieldsProps, CustomerFormValues } from '@tallyui/components';
import type { AppT } from './app-strings';
import type { CustomerRow } from './customer-list';
import { narrowToCashier, useCashierPermissions } from './cashier-permissions';
import { channelPermissions } from './channel-permissions';
import { sessionContext, type Session } from './session';
import { readWithTimeout } from './use-sale-settings';

export const CUSTOMER_CREATE_PERMISSION = 'CreateCustomer', CUSTOMER_UPDATE_PERMISSION = 'UpdateCustomer';
// Vendure gates deleteCustomerAddress on DeleteCustomer, not UpdateCustomer.
export const CUSTOMER_DELETE_PERMISSION = 'DeleteCustomer';
export type CustomerAccess = { create: boolean; update: boolean; remove: boolean };
const NO_ACCESS: CustomerAccess = { create: false, update: false, remove: false };

export async function customerAccess(context: SyncContext, cashier: readonly string[] | null = null): Promise<CustomerAccess> {
  const permissions = narrowToCashier(await channelPermissions(context), cashier);
  return permissions ? { create: permissions.includes(CUSTOMER_CREATE_PERMISSION), update: permissions.includes(CUSTOMER_UPDATE_PERMISSION),
    remove: permissions.includes(CUSTOMER_DELETE_PERMISSION) } : NO_ACCESS;
}
export function useCustomerAccess(session: Session): CustomerAccess {
  const cashier = useCashierPermissions();
  const [access, setAccess] = useState(NO_ACCESS);
  useEffect(() => {
    setAccess(NO_ACCESS);
    let cancelled = false;
    const controller = new AbortController();
    customerAccess({ ...sessionContext(session), signal: controller.signal }, cashier).then(result => { if (!cancelled) setAccess(result); });
    return () => { cancelled = true; controller.abort(); };
  }, [session, cashier]);
  return access;
}
export function customerFormValues(row: CustomerRow | null): CustomerFormValues {
  return { firstName: row?.firstName ?? '', lastName: row?.lastName ?? '', email: row?.email ?? '', phone: row?.phone ?? '', address: '' };
}
export function customerInput(values: CustomerFormValues, t: AppT): CustomerInput | { error: string } {
  const email = values.email.trim(), phone = values.phone.trim();
  if (!email) return { error: t('vendurepos.customer_edit.email_required') };
  return { firstName: values.firstName.trim(), lastName: values.lastName.trim(), email, ...(phone ? { phone } : {}) };
}
export function customerPatch(row: CustomerRow, values: CustomerFormValues, t: AppT): CustomerPatch | { error: string } {
  if (!values.email.trim()) return { error: t('vendurepos.customer_edit.email_required') };
  const patch: CustomerPatch = {};
  for (const field of ['firstName', 'lastName', 'email', 'phone'] as const) {
    const value = values[field].trim();
    if (value !== (row[field] ?? '')) patch[field] = value;
  }
  return patch;
}
const clearlyRefused = (error: unknown) => error instanceof CustomerServiceError && error.code === 'server' &&
  (error.message.startsWith('Vendure GraphQL error:') || (error.status !== undefined && error.status >= 400 && error.status < 500 && error.status !== 408));
export function customerSaveError(error: unknown, t: AppT, parts = 1): string {
  if (error instanceof ConnectorUnauthorizedError) return error.status === 403 ? t('vendurepos.customer_edit.save_forbidden') : t('vendurepos.catalogue_notice.session_ended');
  if (error instanceof CustomerServiceError) {
    if (error.code === 'invalid') return error.message;
    const message = error.message.replace(/^Vendure (?:GraphQL|API) error: /, '');
    if (clearlyRefused(error)) return parts > 1 ? t('vendurepos.customer_edit.save_failed_partly', { message }) : t('vendurepos.customer_edit.save_failed_detail', { message });
  }
  return t('vendurepos.customer_edit.save_unknown');
}
// The parts connector-vendure's toVendureAddressInput writes. Vendure keeps no address email, and its Address custom
// fields are not among them (a store that has any edits addresses in Vendure, see useCustomerAddresses).
export const ADDRESS_PARTS = ['firstName', 'lastName', 'company', 'address1', 'address2', 'city', 'state', 'postcode', 'country', 'phone'] as const;
type AddressPatch = Pick<CustomerPatch, 'billing' | 'shipping'>;
const sameAddress = (a?: CustomerAddress, b?: CustomerAddress) => ADDRESS_PARTS.every(part => (a?.[part] ?? '') === (b?.[part] ?? ''));
function sharesDefault(stored: AddressEditorValue | null | undefined): boolean {
  return Boolean(stored?.billing && stored.shipping && sameAddress(stored.billing, stored.shipping));
}
/** The editor's starting value: a stored shipping address equal to billing shows as "Same as billing". */
export function addressEditorValue(stored: AddressEditorValue): AddressEditorValue {
  return { billing: stored.billing, shipping: stored.billing && sameAddress(stored.shipping, stored.billing) ? undefined : stored.shipping };
}
/**
 * The address half of a save. connector-vendure writes a sent address whole and blanks any part it lacks, so a changed
 * address goes out complete: untouched parts as stored, a cleared part as ''. An unchanged address is left out, which
 * leaves it as stored. "Same as billing" follows billing only for a customer that has a shipping address; none creates none.
 */
export function addressPatch(stored: AddressEditorValue, edited: AddressEditorValue, t: AppT): AddressPatch | { error: string } {
  const patch: AddressPatch = {};
  for (const kind of ['billing', 'shipping'] as const) {
    const before = stored[kind];
    const next = kind === 'shipping' && !edited.shipping && before ? edited.billing : edited[kind];
    if (!next) { if (before) return { error: t('vendurepos.customer_edit.address_remove') }; continue; }
    if (sameAddress(next, before)) continue;
    const sent: CustomerAddress = {};
    for (const part of ADDRESS_PARTS) if (next[part] !== undefined || before?.[part] !== undefined) sent[part] = next[part] ?? '';
    if (!sent.address1?.trim() || !sent.country) return { error: t('vendurepos.customer_edit.address_required') };
    patch[kind] = sent;
  }
  return patch;
}
/** The customer's default addresses through the connector's own read, so they map back exactly through its write. */
export async function readCustomerAddresses(context: SyncContext, id: string): Promise<AddressEditorValue | null> {
  const [customer] = (await listVendureCustomers(context, { filter: { id: { eq: id } }, take: 1 })).customers;
  return customer ? { billing: customer.billing, shipping: customer.shipping } : null;
}
async function adminRead(context: SyncContext, query: string) {
  const response = await fetch(`${context.baseUrl}/admin-api`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers },
    signal: context.signal, body: JSON.stringify({ query }) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json(); if (body.errors?.length) throw new Error(body.errors[0].message);
  return body.data;
}
export const COUNTRIES_QUERY = 'query Countries { countries(options: { filter: { enabled: { eq: true } }, sort: { name: ASC }, take: 1000 }) { items { code name } } }';
export async function readCountries(context: SyncContext): Promise<NonNullable<AddressFieldsProps['countries']>> {
  return (await adminRead(context, COUNTRIES_QUERY)).countries.items.map((country: { code: string; name: string }) => ({ value: country.code, label: country.name }));
}
// CustomFieldConfig is a union, so the name comes through the CustomField interface (as barcode-field.ts reads it).
export const ADDRESS_FIELDS_QUERY = 'query AddressCustomFields { globalSettings { serverConfig { customFieldConfig { Address { ... on CustomField { name } } } } } }';
export async function readAddressCustomFields(context: SyncContext): Promise<string[]> {
  return (await adminRead(context, ADDRESS_FIELDS_QUERY)).globalSettings.serverConfig.customFieldConfig.Address.map((field: { name: string }) => field.name);
}
const addressFieldReads = new WeakMap<Session, Promise<string[]>>();
/** Read once per session; a failed read is dropped, so the next sheet asks again. Shared, so only the time limit ends it, never one sheet closing. */
function sessionAddressFields(session: Session, context: SyncContext): Promise<string[]> {
  let read = addressFieldReads.get(session);
  if (!read) {
    addressFieldReads.set(session, read = readWithTimeout(signal => readAddressCustomFields({ ...context, signal }), new AbortController().signal));
    read.catch(() => addressFieldReads.delete(session));
  }
  return read;
}
export type CustomerAddressSource = { stored: AddressEditorValue | null; countries?: AddressFieldsProps['countries']; inVendure?: boolean; unread?: boolean };
/** Read when the sheet opens: stored is null until the read answers and when it fails (unread), so no address is written unseen. */
export function useCustomerAddresses(session: Session, open: boolean, customerId: string | null, version = 0): CustomerAddressSource {
  const [source, setSource] = useState<CustomerAddressSource>({ stored: null });
  useEffect(() => {
    setSource({ stored: null }); if (!open) return;
    let cancelled = false; const context = sessionContext(session), controller = new AbortController();
    // Without the countries list the country is a text field.
    void Promise.all([customerId === null ? {} : readWithTimeout(signal => readCustomerAddresses({ ...context, signal }, customerId), controller.signal),
      readWithTimeout(signal => readCountries({ ...context, signal }), controller.signal).catch(() => undefined),
      sessionAddressFields(session, context)])
      // connector-vendure writes an address that is both default billing and shipping as a new address from its 9 inputs, so
      // the old address's custom fields would be lost: a store with any Address custom field, or whose config can't be read, gets no editor.
      .then(([stored, countries, fields]) => { if (!cancelled) setSource(fields.length === 0 ? { stored, countries } : { stored: null, inVendure: true }); },
        () => { if (!cancelled) setSource({ stored: null, unread: true }); });
    return () => { cancelled = true; controller.abort(); };
  }, [session, open, customerId, version]);
  return source;
}
/** The connector picks the address it writes at write time, so the addresses must still be the ones the sheet opened with. */
async function addressesUnchanged(context: SyncContext, id: string, stored: AddressEditorValue): Promise<boolean> {
  const fresh = await readCustomerAddresses(context, id).catch(error => { if (error instanceof ConnectorUnauthorizedError) throw error; return null; });
  return fresh !== null && sameAddress(fresh.billing, stored.billing) && sameAddress(fresh.shipping, stored.shipping);
}
export async function saveCustomer(context: SyncContext, row: CustomerRow | null, values: CustomerFormValues, t: AppT,
  addresses?: { stored: AddressEditorValue; edited: AddressEditorValue }): Promise<{ customer: Customer } | { error: string; unclear?: true }> {
  let parts = 1;
  try {
    const address = addresses ? addressPatch(addresses.stored, addresses.edited, t) : {};
    if ('error' in address) return address;
    if (!row) {
      const input = customerInput(values, t);
      if ('error' in input) return input;
      const customer = await createVendureCustomer(context, input);
      if (Object.keys(address).length === 0) return { customer };
      // createVendureCustomer writes no address, so the addresses follow through the connector's update.
      let shared = false;
      try {
        shared = sharesDefault(await readCustomerAddresses(context, customer.id));
        return { customer: await updateVendureCustomer(context, customer.id, address) };
      } catch (error) { return { unclear: true, error: Object.keys(address).length === 1 && !shared && (error instanceof ConnectorUnauthorizedError || clearlyRefused(error))
        ? `${t('vendurepos.customer_edit.address_after_create')} ${customerSaveError(error, t)}` : t('vendurepos.customer_edit.address_unknown') }; }
    }
    const patch = customerPatch(row, values, t);
    if ('error' in patch) return patch;
    parts = (Object.keys(patch).length ? 1 : 0) + Object.keys(address).length;
    // The connector creates a new address, then clears the default flag on the shared one.
    // Stored addresses have no id, so we count equal addresses as shared.
    if (Object.keys(address).length && sharesDefault(addresses?.stored)) parts++;
    if (Object.keys(patch).length + Object.keys(address).length === 0) return { error: t('vendurepos.customer_edit.nothing_to_save') };
    if (Object.keys(address).length && !(await addressesUnchanged(context, row.id, addresses!.stored))) return { error: t('vendurepos.customer_edit.address_stale') };
    return { customer: await updateVendureCustomer(context, row.id, { ...patch, ...address }) };
  } catch (error) {
    const message = customerSaveError(error, t, parts);
    const clear = (error instanceof CustomerServiceError && error.code === 'invalid') ||
      (parts === 1 && (error instanceof ConnectorUnauthorizedError || clearlyRefused(error)));
    return clear ? { error: message } : { error: message, unclear: true };
  }
}
