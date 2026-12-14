import { createContext, useContext } from 'react';

/** M7 d3 (ADR 0014 §4): a cashier with SuperAdmin narrows nothing. */
export const SUPER_ADMIN_PERMISSION = 'SuperAdmin';

/** The permissions the screens use on a device-key till with a cashier chosen: those both the till and the cashier hold.
 * Screen only: the store still enforces the till's own permissions, and the cashier's list comes from localStorage, so it may only hide what the till would show (desk, 2026-12-14).
 * `till` undefined (unknown) stays undefined; `cashier` null (no cashier chosen, or a password till) or holding SuperAdmin returns `till` unchanged. */
export function narrowToCashier(till: readonly string[] | undefined, cashier: readonly string[] | null): string[] | undefined {
  if (till === undefined) return undefined;
  return cashier === null || cashier.includes(SUPER_ADMIN_PERMISSION) ? [...till] : till.filter(permission => cashier.includes(permission));
}

/** Whether the chosen cashier may see a screen gated by `permission` (screen only, desk 2026-12-14): true with no cashier chosen (null) or a SuperAdmin cashier.
 * Goes through narrowToCashier so the door and the panels narrow the same way. */
export function cashierHolds(cashier: readonly string[] | null, permission: string): boolean {
  return narrowToCashier([permission], cashier)?.length === 1;
}

/** The chosen device cashier's permissions for the screens below SignedInCatalogue; null when none is chosen or on a password till. */
export const CashierPermissionsContext = createContext<readonly string[] | null>(null);
export function useCashierPermissions(): readonly string[] | null { return useContext(CashierPermissionsContext); }
