import { useCallback, useEffect, useRef, useState } from 'react';
import { ConnectorUnauthorizedError, type SyncContext } from '@tallyui/core';
import type { AppT } from './app-strings';
import type { OrderHistoryNotice } from './order-history';
import { sessionContext, type Session } from './session';
import { readWithTimeout } from './use-sale-settings';
import { useStableT } from './use-stable-t';

// v2's table shows 20–25 rows before "load more"; the same page as the Orders table.
export const CUSTOMER_PAGE_SIZE = 25;
// Wait for typing to pause so each key press is not a request.
export const CUSTOMER_SEARCH_DEBOUNCE_MS = 300;
// The vendurepos plugin's walk-in customer (packages/vendure-plugin/src/service/constants.ts; connector-vendure's own constant reads .local), never listed and shown as Guest.
export const WALK_IN_EMAIL = 'walk-in@vendurepos.invalid';
export function isWalkIn(customer: { email?: string | null; emailAddress?: string | null } | null | undefined): boolean {
  return customer?.email === WALK_IN_EMAIL || customer?.emailAddress === WALK_IN_EMAIL;
}

export type VendureCustomerAddress = {
  fullName?: string | null; company?: string | null; streetLine1?: string | null; streetLine2?: string | null;
  city?: string | null; province?: string | null; postalCode?: string | null; country?: { code: string } | null;
  defaultBillingAddress?: boolean | null;
};
export type VendureCustomerListItem = {
  id: string; firstName?: string | null; lastName?: string | null; emailAddress?: string | null;
  phoneNumber?: string | null; createdAt: string; addresses?: VendureCustomerAddress[] | null;
  groups?: { id: string; name: string }[] | null;
};
export type CustomerRow = {
  id: string; firstName: string; lastName: string; email: string; phone: string | null;
  /** The default billing address as display lines; [] when the customer has none. */
  billingAddress: string[];
  /** The customer's Vendure customer group names, sorted by name; [] when it has none. */
  groups: string[];
  createdAt: string;
};

export function customerGroupsText(row: CustomerRow | null): string | null {
  return row?.groups.length ? row.groups.join(', ') : null;
}

export type CustomerSortField = 'firstName' | 'lastName' | 'emailAddress' | 'createdAt';
export type CustomerSort = { field: CustomerSortField; dir: 'ASC' | 'DESC' };
// v2's customers table opens sorted by last name, ascending ("LAST NAME ^").
export const DEFAULT_CUSTOMER_SORT: CustomerSort = { field: 'lastName', dir: 'ASC' };
/** A press on the sorted column flips it; a press on another column sorts that one ascending. */
export function nextCustomerSort(current: CustomerSort, field: CustomerSortField): CustomerSort {
  return { field, dir: current.field === field && current.dir === 'ASC' ? 'DESC' : 'ASC' };
}
export function customerListOptions(search: string, skip: number, sort = DEFAULT_CUSTOMER_SORT) {
  const q = search.trim();
  return { skip, take: CUSTOMER_PAGE_SIZE, sort: { [sort.field]: sort.dir }, filter: {
    emailAddress: { notEq: WALK_IN_EMAIL },
    ...(q ? { _or: [{ firstName: { contains: q } }, { lastName: { contains: q } },
      { emailAddress: { contains: q } }, { phoneNumber: { contains: q } }] } : {}),
  } };
}
export function toCustomerRow(item: VendureCustomerListItem): CustomerRow {
  const address = item.addresses?.find(address => address.defaultBillingAddress === true);
  // Two lines, as v2's customer table (Front desk, #245 polish): the street, then the town and postcode with the country.
  const billingAddress = address ? [
    [address.streetLine1, address.streetLine2].filter(Boolean).join(', '),
    [[address.city, address.province, address.postalCode].filter(Boolean).join(' '), address.country?.code].filter(Boolean).join(', '),
  ].filter((line): line is string => !!line) : [];
  return { id: item.id, firstName: item.firstName ?? '', lastName: item.lastName ?? '', email: item.emailAddress ?? '',
    phone: item.phoneNumber ?? null, billingAddress, createdAt: item.createdAt,
    groups: (item.groups ?? []).map(group => group.name).sort((a, b) => a.localeCompare(b)) };
}
export async function listVendureCustomerPage(context: SyncContext, options: ReturnType<typeof customerListOptions>): Promise<{ items: VendureCustomerListItem[]; totalItems: number }> {
  const query = `query CustomerList($options: CustomerListOptions) {
    customers(options: $options) {
      totalItems
      items {
        id firstName lastName emailAddress phoneNumber createdAt
        groups { id name }
        addresses { fullName company streetLine1 streetLine2 city province postalCode country { code } defaultBillingAddress }
      }
    }
  }`;
  const response = await fetch(`${context.baseUrl}/admin-api`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers }, signal: context.signal,
    body: JSON.stringify({ query, variables: { options } }),
  });
  if (response.status === 401 || response.status === 403) throw new ConnectorUnauthorizedError(`Vendure API error: ${response.status}`, response.status);
  if (!response.ok) throw new Error(`Vendure API error: ${response.status}`);
  const body = await response.json();
  if (body.errors?.length) {
    const error = body.errors[0];
    // Vendure answers a missing permission with HTTP 200 and FORBIDDEN. An ended session answers the same; the catalogue's own sync signs the till out then.
    if (error.extensions?.code === 'FORBIDDEN') throw new ConnectorUnauthorizedError(error.message, 403);
    throw new Error(error.message);
  }
  return body.data.customers;
}
/**
 * Whether this till's role may read the store's customers (Front desk ruling on #245: a role without Read customer
 * sees no Customers door). Asks for an empty page through the panel's own query: only Vendure's FORBIDDEN hides the
 * door. A 401 is an ended session the catalogue sync signs out, and a failure is the panel's notice to show.
 * No answer within READ_TIMEOUT_MS is a failure too, so the door shows.
 */
export async function customersReadable(context: SyncContext): Promise<boolean> {
  try {
    await readWithTimeout((signal) => listVendureCustomerPage({ ...context, signal }, { ...customerListOptions('', 0), take: 0 }),
      context.signal ?? new AbortController().signal);
    return true;
  } catch (error) {
    return !(error instanceof ConnectorUnauthorizedError && error.status === 403);
  }
}

/** `customersReadable` for the signed-in session: false until it answers, so a refused role never sees the door. */
export function useCustomersReadable(session: Session): boolean {
  const [readable, setReadable] = useState(false);
  useEffect(() => {
    setReadable(false);
    let cancelled = false;
    const controller = new AbortController();
    customersReadable({ ...sessionContext(session), signal: controller.signal }).then(result => { if (!cancelled) setReadable(result); });
    return () => { cancelled = true; controller.abort(); };
  }, [session]);
  return readable;
}
export function customerListNotice(error: unknown, t: AppT): OrderHistoryNotice {
  if (error instanceof ConnectorUnauthorizedError) {
    return { text: error.status === 403 ? t('vendurepos.customer_list.forbidden') : t('vendurepos.catalogue_notice.session_ended'), retry: false };
  }
  return { text: t('vendurepos.customer_list.failed'), retry: true };
}
/** One page, or the notice after READ_TIMEOUT_MS or at `unmount`; never throws. */
export async function loadCustomerPage(session: Session, search: string, skip: number, t: AppT, sort = DEFAULT_CUSTOMER_SORT, unmount = new AbortController().signal): Promise<{ customers: CustomerRow[]; totalItems: number } | { notice: OrderHistoryNotice }> {
  try {
    const { items, totalItems } = await readWithTimeout(signal => listVendureCustomerPage({ ...sessionContext(session), signal }, customerListOptions(search, skip, sort)), unmount);
    return { customers: items.map(toCustomerRow), totalItems };
  } catch (error) { return { notice: customerListNotice(error, t) }; }
}

export function useCustomerList(session: Session, open: boolean, search: string, t: AppT, sort = DEFAULT_CUSTOMER_SORT): {
  customers: CustomerRow[]; totalItems: number; notice: OrderHistoryNotice | null; loading: boolean; hasMore: boolean; loadMore(): void; reload(): void;
} {
  const stableT = useStableT(t);
  const [customers, setCustomers] = useState<CustomerRow[]>([]);
  const [totalItems, setTotalItems] = useState(0);
  const [notice, setNotice] = useState<OrderHistoryNotice | null>(null);
  const [loading, setLoading] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // The rows on screen may belong to the search before, so the next page would be added under the wrong list; Retry reads the first page again.
  const [firstFailed, setFirstFailed] = useState(false);
  const counter = useRef(0), previous = useRef<unknown[]>([]), reading = useRef(new AbortController());
  const request = useCallback((skip: number) => {
    counter.current += 1;
    const id = counter.current;
    // Only the newest request's answer is wanted, so it ends the one before.
    reading.current.abort();
    reading.current = new AbortController();
    setLoading(true);
    void loadCustomerPage(session, search, skip, stableT, sort, reading.current.signal).then(result => {
      if (id !== counter.current) return;
      if ('customers' in result) {
        setCustomers(rows => skip === 0 ? result.customers : [...rows, ...result.customers.filter(customer => !rows.some(row => row.id === customer.id))]);
        setTotalItems(result.totalItems);
        setNotice(null);
        if (skip === 0) setFirstFailed(false);
      } else {
        setNotice(result.notice);
        if (skip === 0) setFirstFailed(true);
      }
      setLoading(false);
    });
  }, [session, search, stableT, sort]);
  useEffect(() => {
    // Only a search-only change waits; opening and reloads run immediately.
    const inputs = [open, session, attempt, sort, search];
    const debounce = search !== previous.current[4] && inputs.slice(0, 4).every((value, index) => value === previous.current[index]);
    previous.current = inputs;
    if (!open) return;
    setLoading(true);
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (debounce) timer = setTimeout(() => request(0), CUSTOMER_SEARCH_DEBOUNCE_MS);
    else request(0);
    return () => { clearTimeout(timer); counter.current += 1; reading.current.abort(); };
  }, [open, session, attempt, sort, search, request]);
  const hasMore = !firstFailed && customers.length < totalItems;
  return { customers, totalItems, notice, loading, hasMore,
    loadMore: () => { if (open && !loading && hasMore) request(customers.length); },
    reload: () => { if (open) setAttempt(value => value + 1); },
  };
}
