import { useEffect, useState } from 'react';
import type { SyncContext } from '@tallyui/core';
import { narrowToCashier, useCashierPermissions } from './cashier-permissions';
import { channelPermissions } from './channel-permissions';
import { sessionContext, type Session } from './session';
// Vendure keeps a tax ID and other customer data as Customer custom fields, shown read-only as v2 shows a tax ID.
export type CustomerFieldDef = { name: string; label: string; type: string; list: boolean };
export type CustomerFieldRow = { name: string; label: string; value: string };
export const CUSTOMER_FIELD_CONFIG_QUERY = 'query CustomerCustomFieldConfig { globalSettings { serverConfig { entityCustomFields { entityName customFields { ... on CustomField { name type list internal requiresPermission label { languageCode value } } } } } } }';
export const CUSTOMER_FIELD_EMPTY = '—';
export function customerFieldDefs(entities: { entityName: string; customFields: { name: string; type: string; list: boolean; internal?: boolean | null; requiresPermission?: string[] | null; label?: { languageCode: string; value: string }[] | null }[] }[], permissions: readonly string[] | null, entityName = 'Customer'): CustomerFieldDef[] {
  return (entities.find(entity => entity.entityName === entityName)?.customFields ?? [])
    .filter(field => !field.internal && field.type !== 'relation' && field.type !== 'struct' && /^[_A-Za-z][_0-9A-Za-z]*$/.test(field.name))
    // Vendure answers null for a field the role may not read (any one listed permission reads it), so it would show as empty; null permissions are unknown and keep it.
    .filter(field => permissions === null || !field.requiresPermission?.length || field.requiresPermission.some(permission => permissions.includes(permission)))
    .map(field => ({ name: field.name, label: field.label?.find(label => label.languageCode === 'en')?.value ?? field.label?.[0]?.value ?? field.name, type: field.type, list: field.list }));
}
export function customerFieldsQuery(defs: CustomerFieldDef[]): string {
  return `query CustomerCustomFields($id: ID!) { customer(id: $id) { id customFields { ${defs.map(d => d.name).join(' ')} } } }`;
}
export function customerFieldValue(def: CustomerFieldDef, raw: unknown, locale: string): string {
  if (raw === null || raw === undefined || raw === '' || (Array.isArray(raw) && raw.length === 0)) return CUSTOMER_FIELD_EMPTY;
  const format = (v: unknown): string => def.type === 'boolean' ? (v ? 'Yes' : 'No')
    : def.type === 'datetime' ? new Date(v as string).toLocaleDateString(locale, { dateStyle: 'medium' }) : String(v);
  return def.list ? (raw as unknown[]).map(format).join(', ') : format(raw);
}
export async function adminRead(context: SyncContext, query: string, variables?: { id: string }) {
  const response = await fetch(`${context.baseUrl}/admin-api`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers },
    signal: context.signal, body: JSON.stringify({ query, variables }) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json(); if (body.errors?.length) throw new Error(body.errors[0].message);
  return body.data;
}
// null (unknown), not []: a device-key till now reads its permissions from /tally/v1/info (#487); null is left for a till on an older plugin, which can't read Admin `me` either.
async function tillPermissions(context: SyncContext, cashier: readonly string[] | null): Promise<string[] | null> {
  return narrowToCashier(await channelPermissions(context), cashier) ?? null;
}
export async function readFieldDefs(context: SyncContext, entityName: string, cashier: readonly string[] | null): Promise<CustomerFieldDef[]> {
  const config = await adminRead(context, CUSTOMER_FIELD_CONFIG_QUERY);
  const entities = config.globalSettings.serverConfig.entityCustomFields;
  // No permissions drop every gated field, so the counts differ only when some field is gated; only then are the permissions read.
  const gated = customerFieldDefs(entities, [], entityName).length < customerFieldDefs(entities, null, entityName).length;
  return customerFieldDefs(entities, gated ? await tillPermissions(context, cashier) : [], entityName);
}
export async function readCustomerFields(context: SyncContext, customerId: string, locale: string, cashier: readonly string[] | null = null): Promise<CustomerFieldRow[] | null> {
  const defs = await readFieldDefs(context, 'Customer', cashier);
  if (defs.length === 0) return [];
  const { customer } = await adminRead(context, customerFieldsQuery(defs), { id: customerId });
  return customer === null ? null : defs.map(def => ({ name: def.name, label: def.label, value: customerFieldValue(def, customer.customFields?.[def.name], locale) }));
}
export function useCustomerFields(session: Session, customerId: string | null, locale: string): CustomerFieldRow[] | null {
  const cashier = useCashierPermissions();
  const [fields, setFields] = useState<CustomerFieldRow[] | null>(null);
  useEffect(() => {
    setFields(null); if (customerId === null) return;
    let cancelled = false;
    const controller = new AbortController();
    void readCustomerFields({ ...sessionContext(session), signal: controller.signal }, customerId, locale, cashier).then(found => { if (!cancelled) setFields(found); }, () => {});
    return () => { cancelled = true; controller.abort(); };
  }, [session, customerId, locale, cashier]);
  return fields;
}
