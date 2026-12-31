import { useEffect, useState } from 'react';
import type { SyncContext } from '@tallyui/core';
import { useCashierPermissions } from './cashier-permissions';
import { adminRead, CUSTOMER_FIELD_EMPTY, customerFieldValue, readFieldDefs, type CustomerFieldDef, type CustomerFieldRow } from './customer-fields';
import { sessionContext, type Session } from './session';
import { readWithTimeout } from './use-sale-settings';

export function orderFieldsQuery(defs: CustomerFieldDef[]): string {
  return `query OrderCustomFields($id: ID!) { order(id: $id) { id customFields { ${defs.map(d => d.name).join(' ')} } } }`;
}

export async function readOrderFields(context: SyncContext, orderId: string, locale: string, cashier: readonly string[] | null = null): Promise<CustomerFieldRow[]> {
  const defs = (await readFieldDefs(context, 'Order', cashier)).filter(def => !def.name.startsWith('tally'));
  if (defs.length === 0) return [];
  const { order } = await adminRead(context, orderFieldsQuery(defs), { id: orderId });
  if (order === null) return [];
  return defs.map(def => ({ name: def.name, label: def.label, value: customerFieldValue(def, order.customFields?.[def.name], locale) }))
    .filter(row => row.value !== CUSTOMER_FIELD_EMPTY);
}

export function useOrderFields(session: Session, orderId: string | null, locale: string, revision: number): CustomerFieldRow[] {
  const cashier = useCashierPermissions();
  const [fields, setFields] = useState<CustomerFieldRow[]>([]);
  useEffect(() => { setFields([]); }, [session, orderId, locale, cashier]);
  useEffect(() => {
    if (orderId === null) return;
    const unmount = new AbortController();
    void readWithTimeout(signal => readOrderFields({ ...sessionContext(session), signal }, orderId, locale, cashier), unmount.signal).then(found => {
      if (!unmount.signal.aborted) setFields(found);
    }, () => {});
    return () => unmount.abort();
  }, [session, orderId, locale, cashier, revision]);
  return fields;
}
