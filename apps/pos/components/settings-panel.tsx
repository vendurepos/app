import { useEffect, useRef, useState } from 'react';
import { Platform, Pressable, ScrollView, View } from 'react-native';
import {
  Button, Card, CardContent, CardHeader, CardTitle, CustomerDisplaySettings, CustomerPicker, Dialog, DialogContent, DialogDescription, DialogTitle, HStack, Input, InputField, Label, SettingsLayout, SettingsRow, Switch, Text, ToggleGroup, ToggleGroupItem, VStack,
} from '@tallyui/components';
import { useTillDisplays, useTillPairing } from '@tallyui/pos';
import { minorUnitDigits } from '@tallyui/core';
import { loadAutoPrint, saveAutoPrint } from '../lib/auto-print-setting';
import { loadAutoShowReceipt, saveAutoShowReceipt } from '../lib/auto-show-receipt-setting';
import { CartSideSettings } from '../lib/cart-side-settings';
import { CardReaderSettings } from '../lib/card-reader-settings';
import { resetCartSettings } from '../lib/cart-settings-reset';
import { loadCompleteWhenPaid, saveCompleteWhenPaid } from '../lib/complete-when-paid-setting';
import type { TillCustomerDisplay } from '../lib/customer-display';
import { displayPageUrl } from '../lib/display-url';
import { loadDefaultCustomer, saveDefaultCustomer } from '../lib/default-customer';
import { LanguageSettings } from '../lib/language-settings';
import { loadOpenOrdersPosition, saveOpenOrdersPosition } from '../lib/open-orders-position-setting';
import { loadScannerKeyGapMs, loadScannerMinLength, saveScannerKeyGapMs, saveScannerMinLength, SCANNER_KEY_GAP_RANGE, SCANNER_MIN_LENGTH_RANGE } from '../lib/scanner-settings';
import { WEDGE_KEY_GAP_MS } from '../lib/use-wedge-scanner';
import { ScannerExtraSettings } from '../lib/scanner-extra-settings';
import { loadPriceEditAllowed, savePriceEditAllowed } from '../lib/price-edit-setting';
import { PrinterSettings } from '../lib/printer-settings';
import { formatQuickDiscounts, loadQuickDiscounts, parseQuickDiscounts, saveQuickDiscounts } from '../lib/quick-discounts-setting';
import { formatVarianceLimit, loadVarianceLimitMinor, parseVarianceLimit, saveVarianceLimitMinor } from '../lib/register-approval';
import { RegisterChoiceSettings } from '../lib/register-choice-settings';
import { SavedCashierSettings } from '../lib/saved-cashier-settings';
import { loadCloseBy, parseCloseBy, saveCloseBy } from '../lib/register-close-by';
import { formatOpeningFloat, loadOpeningFloatMinor, parseOpeningFloat, saveOpeningFloatMinor } from '../lib/register-float';
import { defaultStore, sessionContext, type Session } from '../lib/session';
import { settingsSections, type SettingsSectionId } from '../lib/settings-sections';
import { SyncLogCard } from '../lib/sync-log-card';
import { TaxSettings } from '../lib/tax-settings-card';
import { ThemeSettings } from '../lib/theme-settings';
import { boundRegisterId } from '../lib/till-ids';
import { TileSizeSettings } from '../lib/tile-size-settings';
import { SearchFieldsSettings } from '../lib/search-fields-settings';
import { useCatalogueConnector } from '../lib/use-catalogue';
import { useAppT } from '../lib/use-app-t';

/** Web only: the display page's URL for this store, to copy or open (native has no hosted origin). */
function DisplayUrlRow({ storeUrl }: { storeUrl: string }) {
  const t = useAppT();
  const [copied, setCopied] = useState<boolean | null>(null);
  const url = displayPageUrl(window.location.origin, storeUrl);
  return (
    <Card testID="display-url-row" className="w-full max-w-[420px]">
      <CardContent className="pt-6">
        <VStack space="sm">
          <Text className="font-medium">{t('vendurepos.settings_display.url')}</Text>
          <Text testID="display-url" selectable className="text-sm">{url}</Text>
          <HStack space="sm">
            {typeof navigator !== 'undefined' && !!navigator.clipboard && (
              <Button testID="display-url-copy" size="sm" variant="secondary"
                onPress={() => navigator.clipboard.writeText(url).then(() => setCopied(true), () => setCopied(false))}><Text>{t('vendurepos.settings_display.copy_url')}</Text></Button>
            )}
            <Button testID="display-url-open" size="sm" variant="secondary"
              onPress={() => { window.open(url, '_blank', 'noopener'); }}><Text>{t('vendurepos.settings_display.open_url')}</Text></Button>
          </HStack>
          {copied === true && <Text testID="display-url-copied">{t('vendurepos.settings_display.copied')}</Text>}
          {copied === false && <Text testID="display-url-copy-error">{t('vendurepos.settings_display.copy_error')}</Text>}
          <Text className="text-sm text-muted-foreground">{t('vendurepos.settings_display.url_help')}</Text>
        </VStack>
      </CardContent>
    </Card>
  );
}

/** Settings › Customer display over the till's handles; leaving it cancels a pairing, so no code stays showing. */
function CustomerDisplaySection({ handles, storeUrl }: { handles: TillCustomerDisplay; storeUrl: string }) {
  const t = useAppT();
  const { pairing, service } = handles;
  useEffect(() => () => pairing.cancel(), [pairing]);
  return (
    <>
      {Platform.OS === 'web' && <DisplayUrlRow storeUrl={storeUrl} />}
      <CustomerDisplaySettings className="w-full max-w-[420px]" pairing={useTillPairing(pairing)} displays={useTillDisplays(service)}
        onStartPairing={() => void pairing.start()} onConfirm={(id) => void pairing.confirm(id)} onDecline={(id) => void pairing.decline(id)}
        onCancelPairing={() => pairing.cancel()} onForget={(id) => void pairing.forget(id)} />
      <Card testID="display-device-id-row" className="w-full max-w-[420px]">
        <CardContent className="pt-6">
          <VStack space="sm">
            <Text className="font-medium">{t('vendurepos.settings_display.device_id')}</Text>
            <Text testID="display-device-id" selectable className="text-sm">{handles.deviceId}</Text>
            <Text className="text-sm text-muted-foreground">{t('vendurepos.settings_display.device_id_help')}</Text>
          </VStack>
        </CardContent>
      </Card>
    </>
  );
}

export type SettingsCardId = 'cart' | 'products';
/** Settings' sections and cards: a covering panel of the till (CHECKLIST 9.1, the rail stays beside it), and the /settings route. */
export function SettingsPanel({ session, onClose, tillUpdatesPending, customerDisplay, cardReaderMethodIds, initialSection, initialCard }: {
  session: Session; onClose(): void; tillUpdatesPending?: number; customerDisplay?: TillCustomerDisplay | null;
  /** The store's server-capture (card reader) method codes; Card readers is listed only when there is one. */
  cardReaderMethodIds?: readonly string[];
  initialSection?: SettingsSectionId;
  initialCard?: SettingsCardId;
}) {
  const t = useAppT();
  const scroll = useRef<ScrollView>(null);
  const pendingCard = useRef<SettingsCardId | null>(initialCard ?? null);
  const [gapText, setGapText] = useState(() => String(loadScannerKeyGapMs()));
  const [text, setText] = useState(() => String(loadScannerMinLength()));
  const [saved, setSaved] = useState<true | 'gap' | 'length' | null>(null);
  const [varianceText, setVarianceText] = useState(() => formatVarianceLimit(loadVarianceLimitMinor()));
  const [varianceSaved, setVarianceSaved] = useState<boolean | null>(null);
  const [closeByText, setCloseByText] = useState(() => loadCloseBy(boundRegisterId(defaultStore())) ?? '');
  const [closeBySaved, setCloseBySaved] = useState<boolean | null>(null);
  const digits = minorUnitDigits(session.settings.currency);
  const [openingFloatText, setOpeningFloatText] = useState(() => formatOpeningFloat(loadOpeningFloatMinor(boundRegisterId(defaultStore())), digits));
  const [openingFloatSaved, setOpeningFloatSaved] = useState<boolean | null>(null);
  const [quickText, setQuickText] = useState(() => formatQuickDiscounts(loadQuickDiscounts()));
  const [quickSaved, setQuickSaved] = useState<boolean | null>(null);
  const [canEditPrice, setCanEditPrice] = useState(() => loadPriceEditAllowed());
  const [defaultCustomer, setDefaultCustomer] = useState(() => loadDefaultCustomer(session));
  const [pickingCustomer, setPickingCustomer] = useState(false);
  const [autoPrint, setAutoPrint] = useState(() => loadAutoPrint());
  const [completeWhenPaid, setCompleteWhenPaid] = useState(() => loadCompleteWhenPaid());
  const [autoShowReceipt, setAutoShowReceipt] = useState(() => loadAutoShowReceipt());
  const [openOrdersPosition, setOpenOrdersPosition] = useState(() => loadOpenOrdersPosition());
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [cartKey, setCartKey] = useState(0);
  const connector = useCatalogueConnector(session);
  const sections = settingsSections({ printing: Platform.OS === 'web', customerDisplay: !!customerDisplay, cardReaders: !!cardReaderMethodIds?.length });
  // Opens on the section asked for (Store health's View log asks for the sync log) when this till lists it.
  const [section, setSection] = useState<SettingsSectionId>(() =>
    initialSection && sections.some(({ id }) => id === initialSection) ? initialSection : 'general');
  // The store stopped advertising a display (or the session changed) while its section showed.
  useEffect(() => { if (!customerDisplay && section === 'customer-display') setSection('general'); }, [customerDisplay, section]);
  useEffect(() => { if (!cardReaderMethodIds?.length && section === 'card-readers') setSection('general'); }, [cardReaderMethodIds, section]);

  return (
    <SettingsLayout testID="settings-layout" navSlot={({ closeNav }) => (
      <View className="gap-1 p-2">
        {sections.map(({ id, labelKey }) => {
          const selected = section === id;
          return (
            <Pressable key={id} testID={`settings-section-${id}`} accessibilityRole="tab"
              aria-selected={selected} className={`rounded-md px-3 py-2${selected ? ' bg-muted' : ''}`}
              onPress={() => { pendingCard.current = null; setSection(id); closeNav(); }}>
              <Text className={`text-sm text-foreground${selected ? ' font-medium' : ''}`}>{t(labelKey)}</Text>
            </Pressable>
          );
        })}
      </View>
    )} contentSlot={
    <ScrollView className="flex-1 bg-background"
      ref={scroll}
      onStartShouldSetResponderCapture={() => { pendingCard.current = null; return false; }}
      // The chosen section's cards; the sections are v2's Settings tabs (parity 9.1).
      contentContainerStyle={{ flexGrow: 1 }}>
    <VStack className="flex-1 items-center bg-background p-6" space="lg">
      {section === 'barcode' && <>
      <Card className="w-full max-w-[420px]">
        <CardHeader>
          <CardTitle aria-level={2}>{t('vendurepos.settings_barcode.title')}</CardTitle>
        </CardHeader>
        <CardContent>
          <VStack space="lg">
            <Label nativeID="scanner-key-gap-label">{t('vendurepos.settings_barcode.key_gap')}</Label>
            <Input><InputField testID="scanner-key-gap" keyboardType="number-pad" value={gapText} onChangeText={setGapText}
              accessibilityLabel={t('vendurepos.settings_barcode.key_gap')} accessibilityLabelledBy="scanner-key-gap-label" /></Input>
            <Text>{t('vendurepos.settings_barcode.key_gap_help', { ...SCANNER_KEY_GAP_RANGE, usual: WEDGE_KEY_GAP_MS })}</Text>
            <Label nativeID="scanner-min-length-label">{t('vendurepos.settings_barcode.min_length')}</Label>
            <Input>
              <InputField
                testID="scanner-min-length"
                accessibilityLabel={t('vendurepos.settings_barcode.min_length')}
                accessibilityLabelledBy="scanner-min-length-label"
                keyboardType="number-pad"
                value={text}
                onChangeText={setText}
              />
            </Input>
            <Text>{t('vendurepos.settings_barcode.min_length_help', { min: SCANNER_MIN_LENGTH_RANGE.min, max: SCANNER_MIN_LENGTH_RANGE.max })}</Text>
            <Button testID="settings-save" onPress={() => {
              const gap = Number(gapText);
              const length = Number(text);
              if (!/^\d+$/.test(gapText) || gap < SCANNER_KEY_GAP_RANGE.min || gap > SCANNER_KEY_GAP_RANGE.max) return setSaved('gap');
              if (!/^\d+$/.test(text) || length < SCANNER_MIN_LENGTH_RANGE.min || length > SCANNER_MIN_LENGTH_RANGE.max) return setSaved('length');
              saveScannerKeyGapMs(gap);
              saveScannerMinLength(length);
              setSaved(true);
            }}>
              <Text>{t('vendurepos.settings_common.save')}</Text>
            </Button>
            {saved === true && <Text testID="settings-saved">{t('vendurepos.settings_common.saved')}</Text>}
            {saved === 'gap' && <Text testID="settings-error">{t('vendurepos.settings_barcode.key_gap_error', SCANNER_KEY_GAP_RANGE)}</Text>}
            {saved === 'length' && <Text testID="settings-error">{t('vendurepos.settings_barcode.min_length_error', SCANNER_MIN_LENGTH_RANGE)}</Text>}
            <ScannerExtraSettings />
          </VStack>
        </CardContent>
      </Card>
      <Text testID="settings-barcode-field">{t('vendurepos.settings_barcode.barcode_field', { field: session.barcodeField ?? t('vendurepos.settings_barcode.barcode_field_none') })}</Text>
      </>}
      {section === 'register' && <>
      <Card className="w-full max-w-[420px]">
        <CardHeader><CardTitle aria-level={2}>{t('vendurepos.settings_register.title')}</CardTitle></CardHeader>
        <CardContent>
          <VStack space="lg">
            <Label nativeID="variance-limit-label">{t('vendurepos.settings_register.variance_limit')}</Label>
            <Input><InputField testID="variance-limit" keyboardType="decimal-pad" value={varianceText} onChangeText={setVarianceText}
              accessibilityLabel={t('vendurepos.settings_register.variance_limit')} accessibilityLabelledBy="variance-limit-label" /></Input>
            <Text>{t('vendurepos.settings_register.variance_limit_help')}</Text>
            <Button testID="variance-save" onPress={() => {
              const result = parseVarianceLimit(varianceText);
              if (result.ok) saveVarianceLimitMinor(result.minor);
              setVarianceSaved(result.ok);
            }}><Text>{t('vendurepos.settings_common.save')}</Text></Button>
            {varianceSaved === true && <Text testID="variance-saved">{t('vendurepos.settings_common.saved')}</Text>}
            {varianceSaved === false && <Text testID="variance-error">{t('vendurepos.settings_register.variance_limit_error')}</Text>}
            <Label nativeID="close-by-label">{t('vendurepos.settings_register.close_by')}</Label>
            <Input><InputField testID="close-by-time" placeholder="21:30" value={closeByText} onChangeText={setCloseByText}
              accessibilityLabel={t('vendurepos.settings_register.close_by')} accessibilityLabelledBy="close-by-label" /></Input>
            <Text>{t('vendurepos.settings_register.close_by_help')}</Text>
            <Button testID="close-by-save" onPress={() => {
              const result = parseCloseBy(closeByText);
              if (result.ok) {
                saveCloseBy(boundRegisterId(defaultStore()), result.time);
                setCloseByText(result.time ?? '');
              }
              setCloseBySaved(result.ok);
            }}><Text>{t('vendurepos.settings_common.save')}</Text></Button>
            {closeBySaved === true && <Text testID="close-by-saved">{t('vendurepos.settings_common.saved')}</Text>}
            {closeBySaved === false && <Text testID="close-by-error">{t('vendurepos.settings_register.close_by_error')}</Text>}
            <Label nativeID="opening-float-label">{t('vendurepos.settings_register.opening_float')}</Label>
            <Input><InputField testID="opening-float" keyboardType="decimal-pad" placeholder={formatOpeningFloat(10000, digits)} value={openingFloatText} onChangeText={setOpeningFloatText}
              accessibilityLabel={t('vendurepos.settings_register.opening_float')} accessibilityLabelledBy="opening-float-label" /></Input>
            <Text>{t('vendurepos.settings_register.opening_float_help')}</Text>
            <Button testID="opening-float-save" onPress={() => {
              const result = parseOpeningFloat(openingFloatText, digits);
              if (result.ok) {
                saveOpeningFloatMinor(boundRegisterId(defaultStore()), result.minor);
                setOpeningFloatText(formatOpeningFloat(result.minor, digits));
              }
              setOpeningFloatSaved(result.ok);
            }}><Text>{t('vendurepos.settings_common.save')}</Text></Button>
            {openingFloatSaved === true && <Text testID="opening-float-saved">{t('vendurepos.settings_common.saved')}</Text>}
            {openingFloatSaved === false && <Text testID="opening-float-error">{t('vendurepos.settings_register.opening_float_error')}</Text>}
          </VStack>
        </CardContent>
      </Card>
      <SavedCashierSettings session={session} />
      </>}
      {section === 'general' && <>
      <RegisterChoiceSettings session={session} tillUpdatesPending={tillUpdatesPending} />
      <LanguageSettings />
      <Card className="w-full max-w-[420px]">
        <CardHeader><CardTitle aria-level={2}>{t('vendurepos.settings_general.prices_title')}</CardTitle></CardHeader>
        <CardContent>
          <SettingsRow label={t('vendurepos.settings_general.price_changes')} description={t('vendurepos.settings_general.price_changes_help')}
            action={<Switch testID="price-edit-toggle" accessibilityLabel={t('vendurepos.settings_general.price_changes')} checked={canEditPrice}
              onCheckedChange={(on) => { savePriceEditAllowed(on); setCanEditPrice(on); }} />} />
          <VStack space="sm" className="mt-4">
            <Label nativeID="quick-discounts-label">{t('vendurepos.settings_general.quick_discounts')}</Label>
            <Input><InputField testID="quick-discounts" value={quickText} onChangeText={setQuickText}
              accessibilityLabel={t('vendurepos.settings_general.quick_discounts')} accessibilityLabelledBy="quick-discounts-label" /></Input>
            <Text className="text-sm text-muted-foreground">{t('vendurepos.settings_general.quick_discounts_help')}</Text>
            <Button testID="quick-discounts-save" onPress={() => {
              const result = parseQuickDiscounts(quickText);
              if (result.ok) { saveQuickDiscounts(result.values); setQuickText(formatQuickDiscounts(result.values)); }
              setQuickSaved(result.ok);
            }}><Text>{t('vendurepos.settings_common.save')}</Text></Button>
            {quickSaved === true && <Text testID="quick-discounts-saved">{t('vendurepos.settings_common.saved')}</Text>}
            {quickSaved === false && <Text testID="quick-discounts-error">{t('vendurepos.settings_general.quick_discounts_error')}</Text>}
          </VStack>
        </CardContent>
      </Card>
      <View testID="settings-products-card" className="w-full items-center"
        onLayout={(event) => { if (pendingCard.current === 'products') scroll.current?.scrollTo({ y: event.nativeEvent.layout.y, animated: false }); }}>
        <TileSizeSettings />
        <SearchFieldsSettings session={session} />
      </View>
      <View testID="settings-cart-card" className="w-full items-center"
        onLayout={(event) => { if (pendingCard.current === 'cart') scroll.current?.scrollTo({ y: event.nativeEvent.layout.y, animated: false }); }}>
        <CartSideSettings key={cartKey} />
      </View>
      <Card className="w-full max-w-[420px]">
        <CardHeader><CardTitle aria-level={2}>{t('vendurepos.settings_general.open_orders_title')}</CardTitle></CardHeader>
        <CardContent>
          <ToggleGroup type="single" accessibilityLabel={t('vendurepos.settings_general.open_orders_position')} testID="open-orders-position" value={openOrdersPosition}
            onValueChange={(value) => { if (value === 'top' || value === 'bottom') { saveOpenOrdersPosition(value); setOpenOrdersPosition(value); } }}>
            {(['top', 'bottom'] as const).map((item) => (
              <ToggleGroupItem key={item} value={item} testID={`open-orders-${item}`} className={item === openOrdersPosition ? 'flex-1 bg-secondary' : 'flex-1'}>
                <Text>{item === 'top' ? t('vendurepos.settings_general.open_orders_top') : t('vendurepos.settings_general.open_orders_bottom')}</Text>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </CardContent>
      </Card>
      <Button testID="cart-settings-restore" variant="outline" onPress={() => setRestoreOpen(true)}><Text>{t('vendurepos.settings_general.restore_button')}</Text></Button>
      <Dialog open={restoreOpen} onOpenChange={setRestoreOpen}>
        <DialogContent testID="cart-settings-restore-confirm" className="max-w-md">
          <DialogTitle>{t('vendurepos.settings_general.restore_title')}</DialogTitle>
          <DialogDescription>{t('vendurepos.settings_general.restore_description')}</DialogDescription>
          <HStack space="sm" className="justify-end">
            <Button testID="cart-settings-restore-cancel" variant="outline" onPress={() => setRestoreOpen(false)}><Text>{t('vendurepos.settings_general.restore_cancel')}</Text></Button>
            <Button testID="cart-settings-restore-yes" variant="destructive" onPress={() => {
              resetCartSettings();
              setOpenOrdersPosition(loadOpenOrdersPosition());
              setQuickText(formatQuickDiscounts(loadQuickDiscounts()));
              setQuickSaved(null);
              setCompleteWhenPaid(loadCompleteWhenPaid());
              setAutoShowReceipt(loadAutoShowReceipt());
              setAutoPrint(loadAutoPrint());
              setCartKey(k => k + 1);
              setRestoreOpen(false);
            }}><Text>{t('vendurepos.settings_general.restore_confirm')}</Text></Button>
          </HStack>
        </DialogContent>
      </Dialog>
      {connector?.searchCustomers ? (
        <Card className="w-full max-w-[420px]">
          <CardHeader><CardTitle aria-level={2}>{t('vendurepos.settings_general.customers_title')}</CardTitle></CardHeader>
          <CardContent>
            <VStack space="lg">
              <Text testID="default-customer">{t('vendurepos.settings_general.default_customer', { customer: defaultCustomer ? `${defaultCustomer.name}${defaultCustomer.email ? ` (${defaultCustomer.email})` : ''}` : t('vendurepos.settings_general.default_customer_none') })}</Text>
              <Text>{t('vendurepos.settings_general.default_customer_help')}</Text>
              {pickingCustomer ? (
                <View testID="default-customer-picker">
                  <CustomerPicker
                    search={(q) => connector.searchCustomers!(sessionContext(session), q, { limit: 20 })}
                    selected={null}
                    onSelect={(customer) => {
                      if (customer !== null) {
                        const selected = { id: customer.id, name: customer.name, email: customer.email };
                        saveDefaultCustomer(session, selected);
                        setDefaultCustomer(selected);
                      }
                      setPickingCustomer(false);
                    }}
                    onError={(e) => console.warn('Customer lookup failed', e)}
                    online={typeof navigator === 'undefined' || navigator.onLine !== false}
                  />
                </View>
              ) : (
                <Button testID="default-customer-choose" onPress={() => setPickingCustomer(true)}><Text>{t('vendurepos.settings_general.default_customer_choose')}</Text></Button>
              )}
              {defaultCustomer ? (
                <Button testID="default-customer-clear" variant="secondary" onPress={() => {
                  saveDefaultCustomer(session, null);
                  setDefaultCustomer(null);
                }}><Text>{t('vendurepos.settings_general.default_customer_clear')}</Text></Button>
              ) : null}
            </VStack>
          </CardContent>
        </Card>
      ) : null}
      </>}
      {section === 'tax' && <TaxSettings settings={session.settings} />}
      {section === 'printing' ? (
        <Card className="w-full max-w-[420px]">
          <CardHeader><CardTitle aria-level={2}>{t('vendurepos.settings_printing.title')}</CardTitle></CardHeader>
          <CardContent>
            <VStack space="lg">
              <PrinterSettings />
              <SettingsRow label={t('vendurepos.settings_printing.complete_when_paid')} description={t('vendurepos.settings_printing.complete_when_paid_help')}
                action={<Switch testID="complete-when-paid-toggle" accessibilityLabel={t('vendurepos.settings_printing.complete_when_paid')} checked={completeWhenPaid}
                  onCheckedChange={(on) => { saveCompleteWhenPaid(on); setCompleteWhenPaid(on); }} />} />
              <SettingsRow label={t('vendurepos.settings_printing.show_receipt')} description={t('vendurepos.settings_printing.show_receipt_help')}
                action={<Switch testID="auto-show-receipt-toggle" accessibilityLabel={t('vendurepos.settings_printing.show_receipt')} checked={autoShowReceipt}
                  onCheckedChange={(on) => { saveAutoShowReceipt(on); setAutoShowReceipt(on); }} />} />
              <SettingsRow label={t('vendurepos.settings_printing.auto_print')} description={t('vendurepos.settings_printing.auto_print_help')}
                action={<Switch testID="auto-print-toggle" accessibilityLabel={t('vendurepos.settings_printing.auto_print')} checked={autoPrint}
                  onCheckedChange={(on) => { saveAutoPrint(on); setAutoPrint(on); }} />} />
            </VStack>
          </CardContent>
        </Card>
      ) : null}
      {section === 'customer-display' && customerDisplay ? <CustomerDisplaySection handles={customerDisplay} storeUrl={session.url} /> : null}
      {section === 'card-readers' && cardReaderMethodIds?.length ? <CardReaderSettings session={session} methodIds={cardReaderMethodIds} /> : null}
      {section === 'theme' && <ThemeSettings />}
      {section === 'sync-log' && <SyncLogCard />}
      {/* The till's panel closes; the /settings route goes back (app/settings.tsx). */}
      <Button testID="settings-back" variant="secondary" onPress={onClose}>
        <Text>{t('vendurepos.settings_common.back')}</Text>
      </Button>
    </VStack>
    </ScrollView>
    } />
  );
}
