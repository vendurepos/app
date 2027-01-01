import { useEffect, useMemo, useRef, useState } from 'react';
import type { AddressEditorValue, AddressFieldsProps } from '@tallyui/components';
import type { CustomerAddress } from '@tallyui/core';
import { UNTAXED_ADDRESS_ORDER_CREATE_VERSION, type PosOrder, type useSale } from '@tallyui/pos';
import type { RxCollection } from 'rxdb';
import type { AppT } from './app-strings';
import { ADDRESS_PARTS, readCountries, readCustomerAddresses } from './customer-edit';
import { defaultStore, sessionContext, sessionKey, type Session } from './session';
import { adminRejected, canSendWithoutAddress } from './store-health';
import { readWithTimeout } from './use-sale-settings';

/** /info's taxZone: whether tax follows the address and the default zone's countries. Plugin #743 adds strategy and, for the stock address strategy, shippingOutside. */
export type TaxZone = { byAddress: boolean; countries: string[]; strategy?: 'default' | 'address' | 'custom'; shippingOutside?: string[] };
// Device storage for the store's last good /info taxZone (raw JSON), one per session key, as use-tender-methods.ts keeps its list.
export const TAX_ZONE_KEY = 'vendurepos.tax_zone';
/** Why Checkout is refused while the sale's address is outside the till's tax area. */
export const addressZoneBlockText = (t: AppT): string => t('vendurepos.sale_address.zone_block');
const ADDRESS_PART_MAX = 255; // Plugin order.create v11 refuses a longer address value, after payment (invalid_payload).
type Sale = ReturnType<typeof useSale>;
type Requeue = (orderIds: string[]) => Promise<number>;
/** Requires byAddress and countries; ignores malformed optional fields. */
export function parseTaxZone(value: unknown): TaxZone | undefined {
  const zone = value as Partial<TaxZone> | null | undefined;
  if (typeof zone?.byAddress !== 'boolean' || !Array.isArray(zone.countries) || !zone.countries.every(c => typeof c === 'string')) return undefined;
  const parsed: TaxZone = { byAddress: zone.byAddress, countries: [...zone.countries] };
  if (zone.strategy === 'default' || zone.strategy === 'address' || zone.strategy === 'custom') parsed.strategy = zone.strategy;
  if (Array.isArray(zone.shippingOutside) && zone.shippingOutside.every(code => typeof code === 'string')) parsed.shippingOutside = [...zone.shippingOutside];
  return parsed;
}
const stored = (key: string) => { try { return defaultStore().getItem(key); } catch { return null; } };
/** The store's /info taxZone, read on mount and per session; a failed read keeps the last good one, an answer without it clears it. */
export function useTaxZone(session: Session): TaxZone | undefined {
  const sessionRef = useRef(session); sessionRef.current = session;
  const key = `${TAX_ZONE_KEY}:${sessionKey(session)}`;
  const [entry, setEntry] = useState(() => ({ key, json: stored(key) }));
  const json = entry.key === key ? entry.json : stored(key);
  useEffect(() => {
    const unmount = new AbortController();
    void (async () => {
      const response = await fetch(`${sessionRef.current.url}/tally/v1/info`, { headers: sessionContext(sessionRef.current).headers, signal: unmount.signal });
      if (!response.ok) return;
      const zone = parseTaxZone(((await response.json()) as { taxZone?: unknown } | null)?.taxZone);
      if (unmount.signal.aborted) return;
      const next = zone ? JSON.stringify(zone) : null; setEntry({ key, json: next });
      if (next) defaultStore().setItem(key, next); else defaultStore().removeItem(key);
    })().catch(() => {}); // Offline, aborted or unreadable: the last good taxZone stands.
    return () => unmount.abort();
  }, [key]);
  return useMemo(() => { try { return parseTaxZone(JSON.parse(json ?? 'null')); } catch { return undefined; } }, [json]);
}
/** At v11+ for stores taxing by address, block only listed shipping countries under the stock address strategy; otherwise block either address outside the default zone. */
export function addressBlocked(taxZone: TaxZone | undefined, orderCreate: number | undefined, billing?: CustomerAddress, shipping?: CustomerAddress): boolean {
  if ((orderCreate ?? 0) < UNTAXED_ADDRESS_ORDER_CREATE_VERSION) return false;
  if (taxZone?.byAddress !== true) return false;
  if (taxZone.strategy === 'address' && taxZone.shippingOutside) return !!shipping?.country && taxZone.shippingOutside.includes(shipping.country);
  return [billing?.country, shipping?.country].some(country => !!country && !taxZone.countries.includes(country));
}
/** Settle the address prefill, then refuse a blocked sale before any tender starts. */
export async function beginCheckout({ settle, blocked, start, setError }: {
  settle(): void; blocked: string | null; start(): Promise<string | undefined>; setError(error: string | undefined): void;
}): Promise<void> {
  settle(); // From here a late customer read never pins an address: the sale keeps the one it has now.
  if (blocked !== null) return setError(blocked);
  setError(undefined);
  setError(await start());
}
/** The ten parts plugin v11 takes, empty ones dropped; never `email` (it would be refused after payment). */
export function addressCopy(address: CustomerAddress | undefined): CustomerAddress | undefined {
  const copy: CustomerAddress = {};
  for (const part of ADDRESS_PARTS) if (address?.[part]?.trim()) copy[part] = address[part];
  return Object.keys(copy).length ? copy : undefined;
}
/** The editor's value as the sale's addresses ("Same as billing" is shipping undefined), or why the store would refuse it. */
export function saleAddresses(value: AddressEditorValue, t: AppT): { billing?: CustomerAddress; shipping?: CustomerAddress } | { error: string } {
  const check = saleAddressCheck(value);
  if (!('problem' in check)) return check;
  return { error: check.problem === 'address_required' ? t('vendurepos.customer_edit.address_required') : t('vendurepos.sale_address.part_too_long') };
}
function saleAddressCheck(value: AddressEditorValue): { billing?: CustomerAddress; shipping?: CustomerAddress } | { problem: 'address_required' | 'part_too_long' } {
  const billing = addressCopy(value.billing), shipping = addressCopy(value.shipping);
  for (const address of [billing, shipping]) {
    if (address && (!address.address1 || !address.country)) return { problem: 'address_required' as const };
    if (address && ADDRESS_PARTS.some(part => (address[part]?.length ?? 0) > ADDRESS_PART_MAX)) return { problem: 'part_too_long' as const };
  }
  return { billing, shipping };
}
/** The live sale's addresses as TallyUI 6.18.0 reads them (its saleAddresses, which @tallyui/pos does not export): order.addresses when present, `{}` included, else the customer's own. */
export function liveSaleAddresses(order: Pick<Sale['order'], 'customer' | 'addresses'>): { billing?: CustomerAddress; shipping?: CustomerAddress } {
  const { billing, shipping } = order.customer ?? {};
  return order.addresses ?? { ...(billing ? { billing } : {}), ...(shipping ? { shipping } : {}) };
}
export const hasAddress = (sale: Pick<Sale, 'order'>): boolean => { const { billing, shipping } = liveSaleAddresses(sale.order); return !!(billing || shipping); };
/** Whether a picked customer's defaults are read into the sale: once per order and customer (so a Remove is never refilled). It claims the key on true, and on an address already on the sale. */
export function claimPrefill(seen: Set<string>, facts: { key: string | null; cart: boolean; hasAddress: boolean; orderCreate?: number; taxZone?: TaxZone }): boolean {
  if (facts.key === null || seen.has(facts.key) || !facts.cart || (facts.orderCreate ?? 0) < UNTAXED_ADDRESS_ORDER_CREATE_VERSION || facts.taxZone === undefined) return false;
  seen.add(facts.key); return !facts.hasAddress;
}
/** Whether a customer read that lands late still fills the sale: not once Checkout settled it, and only for the same untouched cart. */
export function lateReadApplies({ settled, key, now, orderId, customerId }: { settled: Set<string>; key: string; now: Pick<Sale, 'order' | 'stage'>; orderId: string; customerId: string }): boolean {
  return !settled.has(key) && now.order.id === orderId && now.order.customer?.id === customerId && now.stage.kind === 'cart' && !hasAddress(now);
}
// `${orderId}|${customerId}` keys, one set per JS runtime (order ids are unique): they outlive tab switches and remounts.
const prefillSeen = new Set<string>(), prefillSettled = new Set<string>();
/** Pins the picked customer's default addresses to the sale, from the picker and from the default customer alike; settle() at Checkout drops a late read. */
export function useSaleAddressPrefill(sale: Sale, session: Session, taxZone: TaxZone | undefined, orderCreate: number | undefined): { settle(): void } {
  const saleRef = useRef(sale); saleRef.current = sale;
  const orderId = sale.order.id, customerId = sale.order.customer?.id ?? null, cart = sale.stage.kind === 'cart', pinned = hasAddress(sale);
  useEffect(() => {
    const key = customerId === null ? null : `${orderId}|${customerId}`;
    if (!claimPrefill(prefillSeen, { key, cart, hasAddress: pinned, orderCreate, taxZone })) return;
    // Never ended with the screen: it is claimed once per sale and customer, and the address it pins decides the sale's tax.
    void readCustomerAddresses(sessionContext(session), customerId!).then(read => {
      const now = saleRef.current;
      if (!read || !lateReadApplies({ settled: prefillSettled, key: key!, now, orderId, customerId: customerId! })) return;
      const addresses = saleAddressCheck(read);
      if (!('problem' in addresses) && (addresses.billing || addresses.shipping)) now.setAddresses(addresses.billing, addresses.shipping);
    }, () => {});
  }, [orderId, customerId, cart, pinned, orderCreate, taxZone, session]);
  return { settle: () => { const now = saleRef.current.order; if (now.customer?.id) prefillSettled.add(`${now.id}|${now.customer.id}`); } };
}
const countryReads = new WeakMap<Session, Promise<NonNullable<AddressFieldsProps['countries']>>>();
/** The store's countries: a good read is made once per session; undefined until read and when the read fails (dropped, and asked again when `retryKey` changes: a new sale or customer). */
export function useSaleCountries(session: Session, wanted: boolean, retryKey: string): AddressFieldsProps['countries'] {
  const [countries, setCountries] = useState<AddressFieldsProps['countries']>();
  useEffect(() => {
    if (!wanted) return;
    let read = countryReads.get(session), live = true;
    if (!read) {
      // Shared by the session's screens, so only the time limit ends it, never one screen closing.
      countryReads.set(session, read = readWithTimeout(signal => readCountries({ ...sessionContext(session), signal }), new AbortController().signal));
      read.catch(() => countryReads.delete(session));
    }
    read.then(list => { if (live) setCountries(list); }, () => { if (live) setCountries(undefined); });
    return () => { live = false; };
  }, [session, wanted, retryKey]);
  return countries;
}
/** The tax_zone_mismatch rescue: deletes that one order's addresses in the till's own outbox (pos_orders, never replicated), then requeues it. */
export async function sendWithoutAddress(orders: RxCollection<PosOrder> | null, requeue: Requeue, orderId: string): Promise<boolean> {
  const doc = await orders?.findOne(orderId).exec(); let modified = false;
  await doc?.incrementalModify(data => {
    if (!canSendWithoutAddress(data) || !data.customer) return data;
    const { billing: _billing, shipping: _shipping, ...customer } = data.customer; modified = true;
    // A guest sale has nothing left: null, TallyUI's guest form (pos_orders requires the key), never `customer: {}`.
    return { ...data, customer: Object.keys(customer).length ? customer : null };
  });
  return modified && (await requeue([orderId])) > 0;
}
/** Retry for every till path: a tax_zone_mismatch order goes without its address, so no Retry loops on the same refusal. */
export const retryOrders = (orders: RxCollection<PosOrder> | null, requeue: Requeue) => async (orderIds: string[]): Promise<number> => {
  const rest: string[] = []; let sent = 0;
  for (const id of orderIds) {
    const doc = await orders?.findOne(id).exec();
    if (doc && adminRejected(doc)) continue;
    if (doc && canSendWithoutAddress(doc)) sent += Number(await sendWithoutAddress(orders, requeue, id)); else rest.push(id);
  }
  return sent + (rest.length ? await requeue(rest) : 0);
};
