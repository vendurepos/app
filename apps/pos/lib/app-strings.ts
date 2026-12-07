import type { Catalogues } from '@tallyui/components';

// CHECKLIST 9.3: vendurepos. keeps app keys distinct from TallyUI's. English is our only catalogue, merged over TallyUI's bundled English.
// Keys are grouped by prefix; each prefix belongs to one source file, listed in the test.
export const APP_EN = {
  'vendurepos.sign_in.title': 'Sign in',
  'vendurepos.sign_in.heading': 'Sign in to Vendure',
  'vendurepos.sign_in.kind_password': 'Email and password',
  'vendurepos.sign_in.kind_device_key': 'Device key',
  'vendurepos.sign_in.barcode_field': 'Barcode field (optional)',
  'vendurepos.sign_in.submit': 'Sign in',
  'vendurepos.sign_in.submitting': 'Signing in…',
  'vendurepos.sign_in.try_demo': 'Try the demo',
  'vendurepos.sign_in_error.email_password_missing': 'Enter your email and password.',
  'vendurepos.sign_in_error.wrong_password': 'Email or password is incorrect.',
  'vendurepos.sign_in_error.access_refused': "This account can't use the POS on this store. Ask the store's admin for POS access (the TallyPosSell permission).",
  'vendurepos.sign_in_error.barcode_field_name': 'Enter the custom field name, such as barcode.',
  'vendurepos.sign_in_error.barcode_field_missing': `This store's product variants have no custom field named "{field}".`,
  'vendurepos.sign_in_error.barcode_field_type': 'The custom field "{field}" is not a single text field, so it cannot hold barcodes.',
  'vendurepos.sign_in_error.barcode_field_check': 'Could not check the barcode field: {reason}',
  'vendurepos.sign_in_error.store_read': 'Could not read the store settings: {reason}',
  'vendurepos.sign_in_error.store_read_channel': 'Could not read the store settings: {reason} Check the channel token.',
  'vendurepos.sign_in_error.device_key_missing': 'Enter the device key.',
  'vendurepos.sign_in_error.device_key_refused': 'This device key was refused. Check the key, and that it was created in this channel: a key works only in the channel it was created in. Or create a new one on the Dashboard\'s API keys page.',
  'vendurepos.sign_in_error.plugin_missing': 'The VendurePOS plugin was not found on this store. Install @vendurepos/plugin, then sign in again.',
  'vendurepos.sign_in_error.device_key_http': 'The store answered HTTP {status} when checking the device key.',
  'vendurepos.sign_in_error.unreachable': 'Could not reach Vendure at {url}: {reason}',
} as const satisfies Record<string, string>;
export type AppStringKey = keyof typeof APP_EN;
export type AppT = (key: AppStringKey, values?: Record<string, string | number>) => string;
export const APP_CATALOGUES: Catalogues = { en: APP_EN };
