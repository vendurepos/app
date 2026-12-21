import { useMemo } from 'react';
import type { ServerCapabilities } from '@tallyui/core';
import type { Session } from './session';
import { useInfoList } from './use-info-list';

export const SHIPPING_METHODS_KEY = 'vendurepos.shipping_methods';
export function useShippingMethods(session: Session, capabilities?: ServerCapabilities): ReadonlyArray<{ id: string; label: string }> | undefined {
  const json = useInfoList(session, SHIPPING_METHODS_KEY, 'shippingMethods', capabilities, true);
  return useMemo(() => {
    let list: unknown;
    try { list = JSON.parse(json ?? 'null'); } catch { return undefined; }
    if (!Array.isArray(list)) return undefined;
    const methods = new Map<string, string>();
    for (const entry of list) {
      const { id, name } = entry ?? {};
      if (typeof id !== 'string' || !id || id.length > 64 || id.includes('\0') || methods.has(id)) continue;
      if (typeof name === 'string' && name) methods.set(id, name);
    }
    return methods.size ? Array.from(methods, ([id, label]) => ({ id, label })) : undefined;
  }, [json]);
}
