import { useMemo } from 'react';
import type { ServerCapabilities } from '@tallyui/core';
import type { Session } from './session';
import { storeLabel } from './store-label';
import { useInfoList } from './use-info-list';

export const RECEIPT_STORE_KEY = 'vendurepos.receipt_store';
/** The top of a receipt, as TallyUI's ReceiptConfig names it; the address's lines, then the phone's, joined with \n. */
export interface ReceiptStore { storeName: string; storeAddress?: string }

const isObject = (value: unknown) => typeof value === 'object' && value !== null;
const lines = (value: unknown) => typeof value === 'string' ? value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : [];

/** The store's receipt name, address and phone from /info's `receiptStore` (CHECKLIST 9.5); without a name, `storeLabel`. */
export function useReceiptStore(session: Session, capabilities?: ServerCapabilities): ReceiptStore {
  const json = useInfoList(session, RECEIPT_STORE_KEY, 'receiptStore', capabilities, true, isObject);
  const { url } = session;
  return useMemo(() => {
    let sent: { v?: unknown; name?: unknown; address?: unknown; phone?: unknown } | null = null;
    try { sent = JSON.parse(json ?? 'null'); } catch { /* Unreadable: as nothing sent. */ }
    const { name, address, phone } = sent?.v === 1 ? sent : {};
    const storeAddress = [...lines(address), ...lines(phone)].join('\n');
    return { storeName: (typeof name === 'string' && name.trim()) || storeLabel({ url }), ...(storeAddress ? { storeAddress } : {}) };
  }, [json, url]);
}
