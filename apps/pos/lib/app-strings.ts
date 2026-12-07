import { useT, type Catalogues } from '@tallyui/components';
import { useCallback } from 'react';

// CHECKLIST 9.3: vendurepos. keeps app keys distinct from TallyUI's. English is our only catalogue, merged over TallyUI's bundled English.
export const APP_EN = {
  'vendurepos.sign_in.title': 'Sign in',
  'vendurepos.sign_in.heading': 'Sign in to Vendure',
  'vendurepos.sign_in.kind_password': 'Email and password',
  'vendurepos.sign_in.kind_device_key': 'Device key',
  'vendurepos.sign_in.barcode_field': 'Barcode field (optional)',
  'vendurepos.sign_in.submit': 'Sign in',
  'vendurepos.sign_in.submitting': 'Signing in…',
  'vendurepos.sign_in.try_demo': 'Try the demo',
} as const satisfies Record<string, string>;
export type AppStringKey = keyof typeof APP_EN;
export const APP_CATALOGUES: Catalogues = { en: APP_EN };

export function useAppT(): (key: AppStringKey) => string {
  const t = useT();
  return useCallback((key: AppStringKey) => t(key), [t]);
}
