import { describe, expect, it } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import { activeTillNav, tillNavEntries } from './till-nav';

describe('tillNavEntries', () => {
  it('badges Store health with the unread errors, and not at 0', () => {
    const input = { ordersShown: true, customersShown: true, registerShown: true, rejected: 0 };
    expect(tillNavEntries({ ...input, unreadErrors: 2 }, englishT).find(entry => entry.id === 'health'))
      .toEqual({ id: 'health', label: 'Store health', group: 'bottom', badge: 2 });
    expect(tillNavEntries({ ...input, unreadErrors: 0 }, englishT).find(entry => entry.id === 'health'))
      .toEqual({ id: 'health', label: 'Store health', group: 'bottom' });
    expect(tillNavEntries(input, englishT).find(entry => entry.id === 'health'))
      .toEqual({ id: 'health', label: 'Store health', group: 'bottom' });
  });

  it('shows POS and Settings alone before the orders store opens and with no open session', () => {
    expect(tillNavEntries({ ordersShown: false, customersShown: true, registerShown: false, rejected: 0 }, englishT)).toEqual([
      { id: 'pos', label: 'POS' },
      { id: 'products', label: 'Products' },
      { id: 'notifications', label: 'Notifications', group: 'bottom' },
      { id: 'health', label: 'Store health', group: 'bottom' },
      { id: 'settings', label: 'Settings', group: 'bottom' },
      { id: 'support', label: 'Support', group: 'bottom' },
    ]);
  });

  it('adds Orders, Customers and Reports, badges Orders only with rejected orders, and adds Register while the session is open', () => {
    expect(tillNavEntries({ ordersShown: true, customersShown: true, registerShown: true, rejected: 2 }, englishT)).toEqual([
      { id: 'pos', label: 'POS' },
      { id: 'products', label: 'Products' },
      { id: 'orders', label: 'Orders', badge: 2 },
      { id: 'customers', label: 'Customers' },
      { id: 'reports', label: 'Reports' },
      { id: 'register', label: 'Register' },
      { id: 'notifications', label: 'Notifications', group: 'bottom' },
      { id: 'health', label: 'Store health', group: 'bottom' },
      { id: 'settings', label: 'Settings', group: 'bottom' },
      { id: 'support', label: 'Support', group: 'bottom' },
    ]);
    expect(tillNavEntries({ ordersShown: true, customersShown: true, registerShown: false, rejected: 0 }, englishT)[2]).toEqual({ id: 'orders', label: 'Orders' });
  });

  it('leaves Customers out for a role that cannot read customers', () => {
    expect(tillNavEntries({ ordersShown: true, customersShown: false, registerShown: false, rejected: 0 }, englishT).map(entry => entry.id))
      .toEqual(['pos', 'products', 'orders', 'reports', 'notifications', 'health', 'settings', 'support']);
    expect(tillNavEntries({ ordersShown: true, customersShown: false, registerShown: false, rejected: 0, notices: 1 }, englishT).find(entry => entry.id === 'notifications'))
      .toEqual({ id: 'notifications', label: 'Notifications', group: 'bottom', badge: 1 });
  });

  it('labels every entry through the till translator', () => {
    const keyT = ((key: string) => key) as AppT;
    expect(tillNavEntries({ ordersShown: true, customersShown: true, registerShown: true, rejected: 0 }, keyT).map(entry => entry.label)).toEqual([
      'vendurepos.till_nav.pos',
      'vendurepos.till_nav.products',
      'vendurepos.till_nav.orders',
      'vendurepos.till_nav.customers',
      'vendurepos.till_nav.reports',
      'vendurepos.till_nav.register',
      'vendurepos.till_nav.notifications',
      'vendurepos.till_nav.health',
      'vendurepos.till_nav.settings',
      'vendurepos.till_nav.support',
    ]);
  });
});

describe('activeTillNav', () => {
  it('lights the open panel, Orders then Customers then Reports then Register, else POS', () => {
    expect(activeTillNav({ ordersOpen: false, customersOpen: false, reportsOpen: false, registerOpen: false })).toBe('pos');
    expect(activeTillNav({ ordersOpen: false, customersOpen: false, reportsOpen: false, registerOpen: true })).toBe('register');
    expect(activeTillNav({ ordersOpen: false, customersOpen: false, reportsOpen: false, registerOpen: true, healthOpen: true })).toBe('health');
    expect(activeTillNav({ ordersOpen: true, customersOpen: false, reportsOpen: false, registerOpen: true })).toBe('orders');
    expect(activeTillNav({ ordersOpen: true, customersOpen: false, reportsOpen: false, registerOpen: true, notificationsOpen: true })).toBe('notifications');
    expect(activeTillNav({ ordersOpen: false, customersOpen: false, reportsOpen: true, registerOpen: true })).toBe('reports');
    expect(activeTillNav({ ordersOpen: true, customersOpen: false, reportsOpen: true, registerOpen: true })).toBe('orders');
    expect(activeTillNav({ ordersOpen: false, productsOpen: true, customersOpen: true, reportsOpen: false, registerOpen: true })).toBe('products');
    expect(activeTillNav({ ordersOpen: false, customersOpen: true, reportsOpen: true, registerOpen: true })).toBe('customers');
    expect(activeTillNav({ ordersOpen: true, customersOpen: true, reportsOpen: false, registerOpen: false })).toBe('orders');
  });

  it('lights Settings while its panel is open, under Notifications only', () => {
    expect(activeTillNav({ ordersOpen: false, customersOpen: false, reportsOpen: false, registerOpen: true, settingsOpen: true })).toBe('settings');
    expect(activeTillNav({ ordersOpen: false, customersOpen: false, reportsOpen: false, registerOpen: false, settingsOpen: true, notificationsOpen: true })).toBe('notifications');
    expect(activeTillNav({ ordersOpen: true, customersOpen: false, reportsOpen: false, registerOpen: false, settingsOpen: false })).toBe('orders');
  });
});
