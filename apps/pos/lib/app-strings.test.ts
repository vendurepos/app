import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { APP_CATALOGUES, APP_EN } from './app-strings';
import { englishT } from './__fixtures__/app-t-en';
import { productEditText } from './product-edit';
import { stockStatusText } from './product-rows';

const SOURCES = {
  'vendurepos.sign_in.': '../app/sign-in.tsx',
  'vendurepos.sign_in_error.': './sign-in.ts',
  'vendurepos.settings_language.': './language-settings.tsx',
  'vendurepos.settings_general.': '../components/settings-panel.tsx',
  'vendurepos.settings_sections.': './settings-sections.ts',
  'vendurepos.settings_register.': '../components/settings-panel.tsx',
  'vendurepos.settings_saved_cashiers.': './saved-cashier-settings.tsx',
  'vendurepos.settings_common.': '../components/settings-panel.tsx',
  'vendurepos.settings_barcode.': '../components/settings-panel.tsx',
  'vendurepos.settings_printing.': '../components/settings-panel.tsx',
  'vendurepos.settings_display.': '../components/settings-panel.tsx',
  'vendurepos.settings_cart.': './cart-side-settings.tsx',
  'vendurepos.settings_register_choice.': './register-choice-settings.tsx',
  'vendurepos.settings_products.': './tile-size-settings.tsx',
  'vendurepos.settings_search_fields.': './search-fields-settings.tsx',
  'vendurepos.settings_scanner_extras.': './scanner-extra-settings.tsx',
  'vendurepos.settings_direct_scanner.': './direct-scanner-settings.tsx',
  'vendurepos.settings_scanner_test.': './scanner-test-area.tsx',
  'vendurepos.settings_card_readers.': './card-reader-settings.tsx',
  'vendurepos.settings_printers.': './printer-settings.tsx',
  'vendurepos.settings_receipt_templates.': './printer-settings.tsx',
  'vendurepos.settings_tax.': ['./tax-settings-card.tsx', './tax-settings.ts'],
  'vendurepos.settings_appearance.': './theme-settings.tsx',
  'vendurepos.settings_sync_log.': './sync-log-card.tsx',
  'vendurepos.store_epoch.': './store-epoch-sign-in.ts',
  'vendurepos.store_health.': './store-health-panel.tsx',
  'vendurepos.sync_now.': './sync-now-control.tsx',
  'vendurepos.sync_cadence.': ['./sync-cadence-card.tsx', './sync-cadence.ts'],
  'vendurepos.store_health_status.': './store-health.ts',
  'vendurepos.reopen.': ['./reopen-refused.ts', './sale-cart.tsx'],
  'vendurepos.orders.': './orders-panel.tsx',
  'vendurepos.order_details.': './order-details-sheet.tsx',
  'vendurepos.order_receipt.': './order-receipt.tsx',
  'vendurepos.order_list.': './order-list.ts',
  'vendurepos.order_sheet.': './order-sheet.tsx',
  'vendurepos.parked_discard.': ['./discard-parked.ts', './parked-discard-sheet.tsx'],
  'vendurepos.register_drop.': ['../components/till-screen.tsx', './drop-commands-sheet.tsx'],
  'vendurepos.pay_gate.': './pay-gate.ts',
  'vendurepos.products.': './products-panel.tsx',
  'vendurepos.product_edit.': './product-edit.ts',
  'vendurepos.stock_status.': './product-rows.ts',
  'vendurepos.cart.': ['./sale-cart.tsx', './coupon-rows.tsx'],
  'vendurepos.sale_customer.': './sale-customer.tsx',
  'vendurepos.reports.': './reports-panel.tsx',
  'vendurepos.reports_drawer.': './reports-drawer-card.tsx',
  'vendurepos.count_heading.': './count-heading.ts',
  'vendurepos.customers.': './customers-panel.tsx',
  'vendurepos.customer_sheet.': './customer-sheet.tsx',
  'vendurepos.customer_notes.': './customer-notes.ts',
  'vendurepos.customer_list.': './customer-list.ts',
  'vendurepos.customer_account.': './customer-account.ts',
  'vendurepos.customer_edit.': ['./customer-edit.ts', './customer-sheet.tsx', './sale-address.ts'],
  'vendurepos.customer_address_remove.': ['./customer-address-remove.ts', './customer-sheet.tsx'],
  'vendurepos.register_choice.': ['./register-choice.ts', './register-switch.tsx', './closure-history.ts', './closure-history-sheet.tsx'],
  'vendurepos.search_fields.': './search-fields.ts',
  'vendurepos.card_readers.': './card-readers.ts',
  'vendurepos.reader_unknown.': './reader-unknown-notice.tsx',
  'vendurepos.waiting_card.': './waiting-card-notice.tsx',
  'vendurepos.receipt_hold.': './receipt-hold.ts',
  'vendurepos.receipt_templates.': './receipt-templates.ts',
  'vendurepos.receipt_print.': './receipt-print-sheet.tsx',
  'vendurepos.receipt_preview.': './standard-receipt-preview.tsx',
  'vendurepos.printer_profiles.': './printer-profiles.ts',
  'vendurepos.receipt_printer.': './receipt-printer.ts',
  'vendurepos.coupon_fee.': './coupon-fee.ts',
  'vendurepos.coupon_pricing.': './coupon-pricing.ts',
  'vendurepos.receipt_email.': ['./receipt-email.ts', './receipt-email-action.tsx', './sale-receipt.tsx'],
  'vendurepos.font_setting.': './font-setting.ts',
  'vendurepos.icon_setting.': './icon-setting.ts',
  'vendurepos.order_history.': './order-history.ts',
  'vendurepos.order_detail.': './order-detail.ts',
  'vendurepos.order_state.': './order-history.ts',
  'vendurepos.till_refund.': './till-refund.ts',
  'vendurepos.refund_sheet.': './refund-sheet.tsx',
  'vendurepos.refund_end.': ['./refund-end.ts', './refund-end-sheet.tsx'],
  'vendurepos.order_notes.': './order-notes.ts',
  'vendurepos.tender.': './tender-label.ts',
  'vendurepos.tender_methods.': './tender-methods.ts',
  'vendurepos.cart_totals.': './cart-totals.ts',
  'vendurepos.receipt.': ['./receipt-view.tsx', './sale-receipt.tsx'],
  'vendurepos.sale_address.': './sale-address.ts',
  'vendurepos.sales_summary.': './sales-summary-lines.ts',
  'vendurepos.store_sales.': './store-sales.ts',
  'vendurepos.till_reports.': './till-reports.ts',
  'vendurepos.handover_slip.': './handover-slip.ts',
  'vendurepos.hand_over.': './hand-over.tsx',
  'vendurepos.x_report.': './x-report.ts',
  'vendurepos.z_report.': './z-report.ts',
  'vendurepos.closure_copy.': './closure-history.ts',
  'vendurepos.closure_list.': './closure-history.ts',
  'vendurepos.approval_sheet.': './approval-sheet.tsx',
  'vendurepos.parked_takeover.': ['./other-parked-sheet.tsx', '../components/till-screen.tsx'],
  'vendurepos.manager_approval.': './manager-approval.ts',
  'vendurepos.sales_csv.': './sales-csv.ts',
  'vendurepos.closure_words.': './z-report.ts',
  'vendurepos.closure_print.': '../components/till-screen.tsx',
  'vendurepos.x_report_notice.': ['./remote-x-report.ts', './print-x-report.ts'],
  'vendurepos.print_title.': ['./print-x-report.ts', './closure-history-sheet.tsx', '../components/till-screen.tsx'],
  'vendurepos.closure_history.': './closure-history-sheet.tsx',
  'vendurepos.catalogue_notice.': './catalogue-notice.ts',
  'vendurepos.cashier_check.': './cashier-check-sheet.tsx',
  'vendurepos.till_frame.': ['./till-frame.tsx', './on-till.ts', './switch-cashier.ts', './saved-cashier-settings.tsx'],
  'vendurepos.till_nav.': './till-nav.ts',
  'vendurepos.till_sales_hero.': './till-sales-hero.tsx',
  'vendurepos.notifications.': './notifications-sheet.tsx',
  'vendurepos.notices.': './notices.ts',
  'vendurepos.sign_in_again.': './sign-in-again.tsx',
  'vendurepos.sign_out_lock.': './sign-out-lock.ts',
  'vendurepos.register_blind.': './register-blind.ts',
  'vendurepos.register_sync.': './register-sync.ts',
  'vendurepos.register_conflict.': './register-conflict.ts',
  'vendurepos.register_conflict_card.': './register-conflict-card.tsx',
  'vendurepos.refused_close.': './refused-close-card.tsx',
  'vendurepos.sale_receipt.': ['./sale-receipt.tsx', './line-discount-label.ts'],
  'vendurepos.later_screen.': '../components/later-screen.tsx',
  'vendurepos.till_screen.': ['../components/till-screen.tsx', './refusal-line.ts', './phone-tab-bar.tsx'],
  'vendurepos.store_url.': './store-url.ts',
  'vendurepos.demo.': '../app/demo.tsx',
  'vendurepos.display_page.': ['./display-page.tsx', '../app/display.tsx'],
  'vendurepos.close_warnings.': ['./close-warnings.ts', './close-warnings-card.tsx'],
  'vendurepos.storage_start.': './storage-start-failure.ts',
} as const;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A segment of English as a pattern that does not match inside an identifier, so `setVariationsStyle` holds no `Variations`. A testID's kebab-case (`product-variations-1`) and a key's dots (`vendurepos.products.variations`) count as identifier too. */
function segmentPattern(segment: string): RegExp {
  const escaped = escapeRegExp(segment);
  return new RegExp('(?<![\\w$.-])' + escaped + '(?![\\w-])');
}

/** Matches a catalogue value with template literal expressions in place of its placeholders. */
function templatePattern(value: string): RegExp {
  return new RegExp(value.split(/\{\w+\}/).map(escapeRegExp).join('\\$\\{[^\\n]*?\\}'));
}

it('every app key sits under vendurepos. and has non-empty English', () => {
  for (const [key, value] of Object.entries(APP_EN)) {
    expect(key).toMatch(/^vendurepos\.[a-z_]+\.[a-z_]+$/);
    expect(typeof value).toBe('string');
    expect(value.length).toBeGreaterThan(0);
    expect(value).toBe(value.trim());
  }
});

it('plural pairs come whole and carry their count', () => {
  for (const [key, value] of Object.entries(APP_EN)) {
    if (!/_(one|other)$/.test(key)) continue;
    const partner = key.replace(/_(one|other)$/, key.endsWith('_one') ? '_other' : '_one');
    expect(partner in APP_EN, key).toBe(true);
    expect(value, key).toContain('{count}');
  }
});

it('the root catalogue is the English one, and English only', () => {
  expect(Object.keys(APP_CATALOGUES)).toEqual(['en']);
  expect(APP_CATALOGUES.en).toBe(APP_EN);
});

it('each screen reads its own keys and hard-codes none of their English', () => {
  for (const key of Object.keys(APP_EN)) {
    expect(Object.keys(SOURCES).filter(prefix => key.startsWith(prefix)), key).toHaveLength(1);
  }
  for (const [prefix, paths] of Object.entries(SOURCES)) {
    const files = typeof paths === 'string' ? [paths] : paths;
    const source = files.map(path => readFileSync(resolve(__dirname, path), 'utf8')).join('\n');
    // Comments removed (a // after a colon stays, so https:// survives).
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    // JSX text split over lines: newline runs become one space, then no space hugs a tag edge.
    const flat = code.replace(/\s*\n\s*/g, ' ').replace(/>\s+/g, '>').replace(/\s+</g, '<');
    for (const [key, value] of Object.entries(APP_EN)) {
      if (!key.startsWith(prefix)) continue;
      const read = key.replace(/_(one|other)$/, '');
      // Section labels are data read by the panel; every other key is read through t(.
      if (prefix === 'vendurepos.settings_sections.') expect(source, key).toContain(`labelKey: '${key}'`);
      else expect(code, key).toMatch(new RegExp(`\\bt\\(\\s*'${read.replace(/\./g, '\\.')}'`));
      for (const literal of [`'${value}'`, `"${value}"`, `\`${value}\``, `>${value}<`, `'${value.replace(/'/g, "\\'")}'`]) expect(source, key).not.toContain(literal);
      const forms = new Set([value, value.replace(/'/g, '&apos;'), value.replace(/'/g, '&#39;'), value.replace(/'/g, `{"'"}`)]);
      for (const form of forms) {
        expect(flat, key).not.toContain(`>${form}<`);
        for (const segment of form.split(/\{\w+\}/).map(part => part.trim())) {
          if (segment.length < 10) continue;
          const re = segmentPattern(segment);
          expect(code, key).not.toMatch(re);
          expect(flat, key).not.toMatch(re);
        }
      }
      if (/\{\w+\}/.test(value) && value.replace(/\{\w+\}/g, '').trim() !== '') expect(code, key).not.toMatch(templatePattern(value));
    }
  }
});

it('the sign-in-again sheet words access refused through t', () => {
  const source = readFileSync(resolve(__dirname, './sign-in-again.tsx'), 'utf8');
  expect(source).toMatch(/\bt\(\s*'vendurepos\.sign_in_error\.access_refused'/);
  expect(source).not.toContain('POS_ACCESS_REFUSED_TEXT');
});

it('the approval sheet words its error through approvalFailureText', () => {
  const source = readFileSync(resolve(__dirname, './approval-sheet.tsx'), 'utf8');
  expect(source).toMatch(/testID="approver-error"[^>]*>\{approvalFailureText\(error, t\)\}<\/Text>/);
});

it('a segment inside an identifier is not hard-coded English, but the same words as text are', () => {
  expect('setVariationsStyle(x)').not.toMatch(segmentPattern('Variations'));
  expect('<Text>Variations</Text>').toMatch(segmentPattern('Variations'));
  expect("'Sort products by'").toMatch(segmentPattern('Sort products by'));
  expect('Sort products by${x}').toMatch(segmentPattern('Sort products by'));
  expect('`${template.title} printer`').toMatch(templatePattern('{title} printer'));
  expect('`${f({ a })} printer`').toMatch(templatePattern('{title} printer'));
  expect('`Tax category ${key}`').toMatch(templatePattern('Tax category {id}'));
  expect("t('vendurepos.settings_receipt_templates.printer', { title: template.title })").not.toMatch(templatePattern('{title} printer'));
});

it('a plural pair reads its English form by count', () => {
  expect(englishT('vendurepos.store_health.attention', { count: 1 })).toBe('1 record needs attention');
  expect(englishT('vendurepos.store_health.attention', { count: 2 })).toBe('2 records need attention');
  expect(englishT('vendurepos.store_health.attention', { count: 0 })).toBe('0 records need attention');
  expect(englishT('vendurepos.store_health.stuck', { count: 3 })).toBe('3 stuck');
  expect(englishT('vendurepos.store_health.retry')).toBe('Retry');
});

it('a plural base key needs a numeric count', () => {
  expect(englishT('vendurepos.store_health.attention', { count: 2 })).toBe('2 records need attention');
  // @ts-expect-error A plural base key requires a count.
  expect(() => englishT('vendurepos.store_health.attention')).toThrow();
  // @ts-expect-error A string is not a numeric count.
  expect(() => englishT('vendurepos.store_health.attention', { count: '2' })).toThrow();
  expect(englishT('vendurepos.sync_cadence.title')).toBe('Sync cadence');
});

it('the Orders count reads its English form by count', () => {
  expect(englishT('vendurepos.orders.count', { count: 3, shown: 3 })).toBe('Showing 3 of 3 orders');
  expect(englishT('vendurepos.orders.count', { count: 1, shown: 1 })).toBe('Showing 1 of 1 order');
  expect(englishT('vendurepos.orders.count', { count: 40, shown: 20 })).toBe('Showing 20 of 40 orders');
});

it('the Products count and variation count read their English form by count', () => {
  expect(englishT('vendurepos.products.count', { count: 25, shown: 25 })).toBe('Showing 25 of 25 products');
  expect(englishT('vendurepos.products.count', { count: 1, shown: 1 })).toBe('Showing 1 of 1 product');
  expect(englishT('vendurepos.products.variations', { count: 3 })).toBe('3 variations');
});

it('each product-edit refusal and stock status reads its English', () => {
  expect(productEditText('price_invalid', englishT)).toBe('Enter a price such as 9.50.');
  expect(productEditText('stock_invalid', englishT)).toBe('Enter stock as a whole number, 0 or more.');
  expect(productEditText('forbidden', englishT)).toBe("This till's role can't change the store's products. Ask the store's admin to add the Update catalog permission.");
  expect(productEditText('failed', englishT)).toBe("Can't save this change to the store. Try again.");
  expect(productEditText('stock_changed', englishT)).toBe('Stock changed in the store. Check the new figure and try again.');
  expect(stockStatusText('in_stock', englishT)).toBe('In stock');
  expect(stockStatusText('out_of_stock', englishT)).toBe('Out of stock');
  expect(stockStatusText('backorder', englishT)).toBe('On backorder');
  expect(stockStatusText('unknown', englishT)).toBe('—');
});

it("the cart's placeholder strings read their English", () => {
  expect(englishT('vendurepos.cart.checkout', { amount: '$12.50' })).toBe('Checkout $12.50');
  expect(englishT('vendurepos.cart.line_discount', { name: 'Blue mug' })).toBe('Discount on Blue mug');
  expect(englishT('vendurepos.cart.tax_incl', { name: 'Standard VAT' })).toBe('incl. Standard VAT');
});

it("the Reports drawer card's placeholder strings read their English", () => {
  expect(englishT('vendurepos.reports_drawer.status', { since: '09:30', cashier: 'Sam' })).toBe('Register · Open since 09:30 · Sam');
  expect(englishT('vendurepos.reports_drawer.float', { amount: '€100.00' })).toBe('Opening float €100.00');
  expect(englishT('vendurepos.reports_drawer.cash_sales', { sales: 2, amount: '€9.52' })).toBe('Cash sales · 2 €9.52');
  expect(englishT('vendurepos.reports_drawer.expected', { amount: '€109.52' })).toBe('Expected in drawer €109.52');
  expect(englishT('vendurepos.reports_drawer.cash_refunds', { refunds: 1, amount: '€9.52' })).toBe('Cash refunds · 1 €9.52');
  expect(englishT('vendurepos.reports_drawer.late_refunds', { refunds: 2, amount: '€9.52' })).toBe('Late refunds · 2 €9.52');
  expect(englishT('vendurepos.reports_drawer.paid_in', { amount: '€5.00' })).toBe('Paid in €5.00');
  expect(englishT('vendurepos.reports_drawer.paid_out', { amount: '€5.00' })).toBe('Paid out €5.00');
});

it("the close count's heading reads its English", () => {
  expect(englishT('vendurepos.count_heading.open_since', { store: 'Shop', since: '09:05', cashier: 'ana' })).toBe('Shop · Open since 09:05 · ana');
});

it("the Z report's late refund lines read their English", () => {
  expect(englishT('vendurepos.z_report.late_refund', { name: 'Late refund', amount: '€9.52' })).toBe('Late refund €9.52');
  expect(englishT('vendurepos.z_report.late_refund_cash', { amount: '€9.52' })).toBe('In cash €9.52');
  expect(englishT('vendurepos.z_report.late_refund_tax', { amount: '€1.52' })).toBe('Tax €1.52');
  expect(englishT('vendurepos.z_report.noted_late_refund_closure', { number: 2 })).toBe('Made in closure #2');
  expect(englishT('vendurepos.z_report.noted_late_refund_note')).toBe('These refunds were made in an earlier session and are in no figure of this report.');
  expect(englishT('vendurepos.z_report.noted_late_refund_cash_note')).toBe('Cash paid out before this session opened can show as a shortage where the drawer was next counted: at an earlier close, or at this opening.');
});

it("the till frame's and Reports comparison's placeholder strings read their English", () => {
  expect(englishT('vendurepos.till_frame.open_since', { register: 'Till 1', time: '09:30' })).toBe('Till 1 · open since 09:30');
  expect(englishT('vendurepos.till_frame.on_till_since', { time: '14:38' })).toBe('since 14:38');
  expect(englishT('vendurepos.till_frame.on_till_minutes', { minutes: 5 })).toBe('5 m');
  expect(englishT('vendurepos.till_frame.on_till_hours', { hours: 1, minutes: 5 })).toBe('1 h 5 m');
  expect(englishT('vendurepos.till_frame.version', { version: '0.1.0' })).toBe('VendurePOS 0.1.0');
  expect(englishT('vendurepos.till_reports.compare_weekday', { weekday: 'Monday' })).toBe('vs last Monday');
});

it("the Customers screen's placeholder strings read their English", () => {
  expect(englishT('vendurepos.customers.sort_by', { label: 'Last name' })).toBe('Sort by Last name');
  expect(englishT('vendurepos.customers.edit_name', { name: 'Ada Lovelace' })).toBe('Edit Ada Lovelace');
  expect(englishT('vendurepos.customers.showing', { shown: 8, total: 10 })).toBe('Showing 8 of 10 customers');
  expect(englishT('vendurepos.customer_sheet.title_edit', { name: 'Ada Lovelace' })).toBe('Edit Ada Lovelace');
  expect(englishT('vendurepos.customer_sheet.remove_named', { name: '12 Engine Row' })).toBe('Remove 12 Engine Row');
  expect(englishT('vendurepos.customer_sheet.order', { reference: 'DEMO-000004' })).toBe('Order DEMO-000004');
});

it('the register names and statuses read their English', () => {
  expect(englishT('vendurepos.register_choice.unnamed', { id: '0193abcd' })).toBe('Register 0193abcd');
  expect(englishT('vendurepos.register_choice.open_since', { time: '14:38' })).toBe('Open since 14:38');
  expect(englishT('vendurepos.register_choice.open_since_on', { time: '14:38', device: 'Till two' })).toBe('Open since 14:38 on Till two');
});

it("the closures list's placeholder strings read their English", () => {
  expect(englishT('vendurepos.closure_history.detail_title', { register: 'Front counter', number: 1 })).toBe('Front counter · Closure #1');
  expect(englishT('vendurepos.closure_history.row', { register: 'This device', number: 2, closed: '12 Dec 2026, 09:30' })).toBe('This device · Closure #2 · 12 Dec 2026, 09:30');
  expect(englishT('vendurepos.closure_history.open_since', { register: 'Till two', since: '09:30' })).toBe('Till two · Open since 09:30');
  expect(englishT('vendurepos.closure_history.counting_since', { register: 'Till two', since: '09:30' })).toBe('Till two · Counting since 09:30');
  expect(englishT('vendurepos.closure_history.print_x_label', { register: 'Till two' })).toBe('Print X-report for Till two');
  expect(englishT('vendurepos.closure_history.list_sales', { amount: '€245.50' })).toBe('Sales €245.50');
  expect(englishT('vendurepos.closure_history.list_cash_at_open', { amount: '€120.00' })).toBe('Cash at open €120.00');
  expect(englishT('vendurepos.closure_history.list_cash_at_close', { amount: '€150.00' })).toBe('Cash at close €150.00');
  expect(englishT('vendurepos.closure_print.failed')).toBe("The Z report didn't print. Use Print the Z report to try again.");
});

it('the Product search check messages read their English', () => {
  expect(englishT('vendurepos.search_fields.no_product_field', { name: 'supplierCode' })).toBe(`This store's products have no custom field named "supplierCode".`);
  expect(englishT('vendurepos.search_fields.no_variant_field', { name: 'material' })).toBe(`This store's product variants have no custom field named "material".`);
  expect(englishT('vendurepos.search_fields.not_searchable', { name: 'material' })).toBe('The custom field "material" is not a single text or number field, so it cannot be searched.');
  expect(englishT('vendurepos.search_fields.check_failed', { reason: 'offline' })).toBe('Could not check the fields with the store (offline). Try again when online.');
});

it('the card reader rows and scanner key names read their English', () => {
  expect(englishT('vendurepos.card_readers.none')).toBe('No card reader');
  expect(englishT('vendurepos.card_readers.online')).toBe('Online');
  expect(englishT('vendurepos.card_readers.offline')).toBe('Offline');
  expect(englishT('vendurepos.card_readers.not_listed')).toBe('Not listed by the store');
  expect(englishT('vendurepos.settings_scanner_test.key_enter')).toBe('Enter');
  expect(englishT('vendurepos.settings_scanner_test.key_space')).toBe('Space');
  expect(englishT('vendurepos.settings_scanner_test.key_char', { char: 'T' })).toBe('"T"');
  expect(englishT('vendurepos.settings_scanner_test.key_gap', { label: '"T"', ms: '3' })).toBe('"T" · 3 ms');
});

it('the printing labels read their English', () => {
  expect(englishT('vendurepos.receipt_templates.standard')).toBe('Standard receipt');
  expect(englishT('vendurepos.receipt_templates.thermal_wide')).toBe('Thermal receipt (80 mm)');
  expect(englishT('vendurepos.receipt_templates.thermal_narrow')).toBe('Thermal receipt (58 mm)');
  expect(englishT('vendurepos.receipt_templates.print_dialog')).toBe('Print dialog');
  expect(englishT('vendurepos.receipt_templates.auto_printer', { name: 'Front counter' })).toBe('Auto — Front counter');
  expect(englishT('vendurepos.printer_profiles.network')).toBe('Network');
  expect(englishT('vendurepos.printer_profiles.bluetooth')).toBe('Bluetooth');
  expect(englishT('vendurepos.printer_profiles.usb')).toBe('USB');
  expect(englishT('vendurepos.printer_profiles.epson')).toBe('Epson');
  expect(englishT('vendurepos.printer_profiles.star')).toBe('Star');
  expect(englishT('vendurepos.printer_profiles.other')).toBe('Other');
  expect(englishT('vendurepos.printer_profiles.paper_narrow')).toBe('58 mm');
  expect(englishT('vendurepos.printer_profiles.paper_wide')).toBe('80 mm');
});

it('the USB printer chooser and network make help read their English', () => {
  expect(englishT('vendurepos.settings_printers.usb_find')).toBe('Find printer');
  expect(englishT('vendurepos.settings_printers.usb_chosen', { name: 'TM-T20II' })).toBe('Chosen: TM-T20II');
  expect(englishT('vendurepos.settings_printers.usb_unnamed')).toBe('USB printer');
  expect(englishT('vendurepos.settings_printers.usb_saved')).toBe('A printer is chosen.');
  expect(englishT('vendurepos.settings_printers.usb_none')).toBe('Without a chosen printer, receipts print through the print dialog.');
  expect(englishT('vendurepos.settings_printers.usb_unsupported')).toBe("This browser can't print to a USB printer directly. Use Chrome or Edge on a computer or an Android device; here, receipts print through the print dialog.");
  expect(englishT('vendurepos.settings_printers.bluetooth_unnamed')).toBe('Bluetooth printer');
  expect(englishT('vendurepos.settings_printers.bluetooth_help')).toBe('After this page reloads, the first print asks you to choose this printer again.');
  expect(englishT('vendurepos.settings_printers.bluetooth_unsupported')).toBe("This browser can't print to a Bluetooth printer directly. Use Chrome or Edge on a computer or an Android device; here, receipts print through the print dialog.");
  expect(englishT('vendurepos.settings_printers.vendor_help')).toBe('Receipts go to Epson and Star network printers directly. Other network printers print through the print dialog.');
});

it('the print status lines read their English', () => {
  expect(englishT('vendurepos.receipt_printer.sent_to', { name: 'Front counter' })).toBe('Sent to Front counter.');
  expect(englishT('vendurepos.receipt_printer.failed', { name: 'Front counter' })).toBe("Can't print on Front counter. Check that it is on and on this network, then try again, or print with the dialog.");
  expect(englishT('vendurepos.receipt_printer.failed_after_close', { name: 'Front counter' })).toBe("Can't print on Front counter. Check that it is on and on this network, then reprint it from Orders.");
  expect(englishT('vendurepos.receipt_printer.failed_usb', { name: 'Front counter' })).toBe("Can't print on Front counter. Check that it is on and plugged in, then try again, or print with the dialog. If that doesn't help, choose the printer again in Settings.");
  expect(englishT('vendurepos.receipt_printer.failed_after_close_usb', { name: 'Front counter' })).toBe("Can't print on Front counter. Check that it is on and plugged in, then reprint it from Orders.");
  expect(englishT('vendurepos.receipt_printer.failed_bluetooth', { name: 'Front counter' })).toBe("Can't print on Front counter. Check that it is on and nearby, then try again and choose it if the browser asks, or print with the dialog. If that doesn't help, choose the printer again in Settings.");
  expect(englishT('vendurepos.receipt_printer.failed_after_close_bluetooth', { name: 'Front counter' })).toBe("Can't print on Front counter. Check that it is on and nearby, then reprint it from Orders.");
});

it("the till screen's count sentences read their English form by count", () => {
  expect(englishT('vendurepos.till_screen.closing_waiting', { count: 1 })).toBe('Closing — waiting for 1 order');
  expect(englishT('vendurepos.till_screen.closing_waiting', { count: 2 })).toBe('Closing — waiting for 2 orders');
  expect(englishT('vendurepos.till_screen.orders_attention', { count: 1 })).toBe('1 order needs attention');
  expect(englishT('vendurepos.till_screen.orders_attention', { count: 3 })).toBe('3 orders need attention');
});

it('#1008: the till store-precision refusal tells the cashier to sign in again', () => {
  expect(englishT('vendurepos.till_screen.store_precision', { currency: 'JPY', precision: 2, digits: 0 }))
    .toBe("This store keeps JPY to 2 decimal places, but JPY uses 0. No sales until the store's money precision is set to 0. Then sign out and sign in again.");
});

it('b18 a refund given up on a split sale never says that its whole amount is on the card', () => {
  const values = { amount: '€30.00', total: '€30.00' };
  expect(englishT('vendurepos.till_refund.approval_required', values))
    .toBe("Nothing was refunded. The store can't check this sale's card payment in Stripe, and €30.00 of refunds on this sale was ended without knowing whether any of it was paid to the card. A manager must look in the Stripe account that took the payment, and approve this refund.");
  expect(englishT('vendurepos.refund_sheet.ended_unread', values))
    .toBe('A manager ended this refund without a full check at Stripe. The customer may already have part or all of €30.00 by card. The next refund for this order may need a manager.');
  expect(englishT('vendurepos.refund_end.unread_warning', values))
    .toBe("The store can't check this sale's card payment in Stripe, so it can't tell whether any of this €30.00 refund was paid back to the card. The customer may already have part or all of it. Look in the Stripe account that took the payment before you end this refund, and before anyone gives back cash. If the store has changed accounts, that may be the old one.");
  expect(englishT('vendurepos.refund_end.doubt_intro', values))
    .toBe("The store can't check this sale's card payment in Stripe. The customer may already have part or all of €30.00 by card. Look in the Stripe account that took the payment before you hand over cash. If the store has changed accounts, that may be the old one. Signing in here lets the store make one refund of €30.00 for this order in the next 15 minutes.");
});
