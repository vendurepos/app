import type { AppT } from './app-strings';

export type TillNavId = 'pos' | 'products' | 'orders' | 'customers' | 'reports' | 'notifications' | 'health' | 'register' | 'settings' | 'support';

export interface TillNavEntry {
  id: TillNavId;
  label: string;
  badge?: number;
  group?: 'bottom';
}

/**
 * The frame's nav items: POS and Products always for the local catalogue; Orders, Customers and Reports where the orders store is open, Orders badged with those
 * needing attention; Customers where the role can read the store's customers; Register while the session is open; Notifications (badged with the notice count), Store health (badged with the unread errors), Settings and Support at the foot.
 */
export function tillNavEntries({ ordersShown, customersShown, registerShown, rejected, notices, unreadErrors }: {
  ordersShown: boolean; customersShown: boolean; registerShown: boolean; rejected: number; notices?: number; unreadErrors?: number;
}, t: AppT): TillNavEntry[] {
  const entries: TillNavEntry[] = [{ id: 'pos', label: t('vendurepos.till_nav.pos') }];
  entries.push({ id: 'products', label: t('vendurepos.till_nav.products') });
  if (ordersShown) entries.push({ id: 'orders', label: t('vendurepos.till_nav.orders'), ...(rejected > 0 ? { badge: rejected } : {}) },
    ...(customersShown ? [{ id: 'customers' as const, label: t('vendurepos.till_nav.customers') }] : []), { id: 'reports', label: t('vendurepos.till_nav.reports') });
  if (registerShown) entries.push({ id: 'register', label: t('vendurepos.till_nav.register') });
  entries.push({ id: 'notifications', label: t('vendurepos.till_nav.notifications'), group: 'bottom', ...(notices ? { badge: notices } : {}) });
  entries.push({ id: 'health', label: t('vendurepos.till_nav.health'), group: 'bottom', ...(unreadErrors ? { badge: unreadErrors } : {}) });
  entries.push({ id: 'settings', label: t('vendurepos.till_nav.settings'), group: 'bottom' });
  entries.push({ id: 'support', label: t('vendurepos.till_nav.support'), group: 'bottom' });
  return entries;
}

/** The lit item: Notifications, then Settings, then Orders, then Products, then Customers, then Reports, then Store health, then Register when open, else POS. */
export function activeTillNav({ ordersOpen, productsOpen, customersOpen, reportsOpen, healthOpen, registerOpen, notificationsOpen, settingsOpen }: { ordersOpen: boolean; productsOpen?: boolean; customersOpen: boolean; reportsOpen: boolean; healthOpen?: boolean; registerOpen: boolean; notificationsOpen?: boolean; settingsOpen?: boolean }): TillNavId {
  return notificationsOpen ? 'notifications' : settingsOpen ? 'settings' : ordersOpen ? 'orders' : productsOpen ? 'products' : customersOpen ? 'customers' : reportsOpen ? 'reports' : healthOpen ? 'health' : registerOpen ? 'register' : 'pos';
}
