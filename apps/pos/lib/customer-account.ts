import { useEffect, useState } from 'react';
import type { SyncContext } from '@tallyui/core';
import type { AppT } from './app-strings';
import { sessionContext, type Session } from './session';
export const CUSTOMER_ACCOUNT_QUERY = `query CustomerAccount($id: ID!) { customer(id: $id) { id user { id verified } } }`;
// Vendure's counterpart of v2's read-only Username row: the customer's User, or none for a guest.
export type CustomerAccount = 'guest' | 'verified' | 'unverified';
export function customerAccountStatus(user: { verified: boolean } | null): CustomerAccount {
  return user === null ? 'guest' : user.verified ? 'verified' : 'unverified';
}
export function customerAccountText(account: CustomerAccount, t: AppT): string {
  return account === 'guest' ? t('vendurepos.customer_account.guest') : account === 'verified' ? t('vendurepos.customer_account.verified') : t('vendurepos.customer_account.unverified');
}
/** One Admin API read of the customer's account; throws on HTTP or GraphQL errors; null when the customer is not found. */
export async function readCustomerAccount(context: SyncContext, customerId: string): Promise<CustomerAccount | null> {
  const response = await fetch(`${context.baseUrl}/admin-api`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers },
    signal: context.signal, body: JSON.stringify({ query: CUSTOMER_ACCOUNT_QUERY, variables: { id: customerId } }) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json(); if (body.errors?.length) throw new Error(body.errors[0].message);
  return body.data.customer === null ? null : customerAccountStatus(body.data.customer.user);
}
/** The account status: null when customerId is null, until the read answers, and when it fails or is refused. */
export function useCustomerAccount(session: Session, customerId: string | null): CustomerAccount | null {
  const [account, setAccount] = useState<CustomerAccount | null>(null);
  useEffect(() => {
    setAccount(null); if (customerId === null) return;
    let cancelled = false;
    const controller = new AbortController();
    void readCustomerAccount({ ...sessionContext(session), signal: controller.signal }, customerId).then(found => { if (!cancelled) setAccount(found); }, () => {});
    return () => { cancelled = true; controller.abort(); };
  }, [session, customerId]);
  return account;
}
