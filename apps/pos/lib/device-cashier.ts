import { cleanCheckId, type CheckedCashier } from './cashier-check';
import { cashierEmailIdentity, defaultStore, type KeyValueStore, type Session } from './session';

// localStorage key of the cashier chosen on this device-key till; identifier, name, permissions, time and the id of
// the store's password check (absent when the store gave none) only, never a password.
export const DEVICE_CASHIER_KEY = 'vendurepos.device-cashier';
export interface DeviceCashier { identifier: string; name: string; permissions: string[]; since: string; checkId?: string }

export function deviceCashierPlace(session: Session): string {
  return JSON.stringify([session.url, session.channelToken ?? '', session.device ?? '']);
}

export function loadDeviceCashier(session: Session, store: KeyValueStore = defaultStore()): DeviceCashier | null {
  if (session.kind !== 'api-key') return null;
  try {
    const saved = JSON.parse(store.getItem(DEVICE_CASHIER_KEY) ?? 'null');
    if (saved?.place !== deviceCashierPlace(session)) return null;
    const { identifier, name, permissions, since } = saved;
    if (typeof identifier !== 'string' || !identifier || typeof name !== 'string' || typeof since !== 'string' ||
      !Array.isArray(permissions) || !permissions.every(permission => typeof permission === 'string')) return null;
    const checkId = cleanCheckId(saved.checkId);
    return { identifier, name, permissions, since, ...(checkId ? { checkId } : {}) };
  } catch { return null; }
}

export function saveDeviceCashier(session: Session, cashier: CheckedCashier, now: Date, store: KeyValueStore = defaultStore()): DeviceCashier | null {
  if (session.kind !== 'api-key') return null;
  const chosen: DeviceCashier = { identifier: cashierEmailIdentity(cashier.identifier), name: cashier.name.trim(), permissions: cashier.permissions, since: now.toISOString(),
    ...(cashier.checkId ? { checkId: cashier.checkId } : {}) };
  try { store.setItem(DEVICE_CASHIER_KEY, JSON.stringify({ place: deviceCashierPlace(session), ...chosen })); } catch { return chosen; }
  return chosen;
}

export function clearDeviceCashier(store: KeyValueStore = defaultStore()): void {
  try { store.removeItem(DEVICE_CASHIER_KEY); } catch { return; }
}
