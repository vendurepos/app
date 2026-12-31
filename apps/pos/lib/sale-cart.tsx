import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useWindowDimensions, View } from 'react-native';
import {
  Button, CartColumnHeads, CartLine, type CartLineProps, CartLineStrip, CartLineStripGroup, CartPanel, ChargeForm,
  DiscountChips, DiscountForm, HStack, LinePopover, PickStepper, PriceForm, Text, VStack,
  saleErrorText, useShortcut, useT, type TenderPicker,
} from '@tallyui/components';
import { capturedMinor, SALE_SETTLE_ONLY, SALE_SETTLE_ONLY_PARK, settleOnlySentence, TAX_EXEMPT_REASON_LOCKED, TAX_EXEMPT_REASON_NEEDS_TEXT, TAX_EXEMPT_REASON_NOT_EXEMPT,
  TAX_EXEMPT_REASON_UNAVAILABLE, useCurrencyFormatter, type useSale } from '@tallyui/pos';
import { AddDiscountSheet } from './add-discount-sheet';
import { lineActionIds } from './cart-line-actions';
import { cartShowsPrice } from './cart-price-column';
import { removeFromStrip, type StripKind } from './cart-strip-remove';
import { cartTotals, discountRows } from './cart-totals';
import { applyToBoundSale, chargeFormOnSaleChange, type BoundSale } from './charge-form-binding';
import { feeRefusedByCoupon } from './coupon-fee';
import { CouponRows } from './coupon-rows';
import { EnteredPaymentAlert, withoutEnteredSentence } from './entered-payment';
import { OrderDetailsSheet } from './order-details-sheet';
import { goneLineText } from './reopen-refused';
import { useSaleBillPrint } from './sale-receipt';
import { SaleRestoreNotices } from './sale-restore-notices';
import { useAppT } from './use-app-t';
import type { ReceiptStore } from './use-receipt-store';
import { MIN_ORDER_CREATE_CHARGES, MIN_ORDER_CREATE_NOTE } from './use-sale-settings';
import { loadQuickDiscounts } from './quick-discounts-setting';
import { loadCartColumns } from './cart-columns-setting';
import { loadCartSort, sortCartLines } from './cart-sort-setting';

// Vendure keeps one ShippingLine per order, and the plugin refuses a second as `shipping_single` (docs/adr/0005-order-create-v5.md).
const MAX_SHIPPING_LINES = 1;
// useSale requires order.create v6 or later to apply coupons.
const MIN_ORDER_CREATE_COUPONS = 6;

/** A label and its amount on one line, as the cart, tender and receipt show their figures. */
export function MoneyRow({ label, amount, testID, strong = false }: { label: string; amount: string; testID: string; strong?: boolean }) {
  return (
    <HStack space="none" className="justify-between">
      <Text className={strong ? 'font-bold' : 'text-sm text-muted-foreground'}>{label}</Text>
      <Text testID={testID} className={strong ? 'font-bold' : 'text-sm'}>{amount}</Text>
    </HStack>
  );
}

/**
 * The Tax row, then each rate's share of it under it, indented, small and muted, "incl. {rate}": a breakdown of the Tax,
 * not addends (vendurepos #70). A rate's testID is `${testID}-${key}`.
 */
export function TaxRows({ label, amount, testID, rates }: {
  label: string; amount: string; testID: string; rates: { key: string; name: string; amount: string }[];
}) {
  const t = useAppT();
  return (
    <>
      <MoneyRow label={label} amount={amount} testID={testID} />
      {rates.map((rate) => (
        <HStack key={rate.key} space="none" className="-mt-1 justify-between pl-4">
          <Text className="text-xs text-muted-foreground">{t('vendurepos.cart.tax_incl', { name: rate.name })}</Text>
          <Text testID={`${testID}-${rate.key}`} className="text-xs text-muted-foreground">{rate.amount}</Text>
        </HStack>
      ))}
    </>
  );
}

/**
 * The cart and its Checkout button. `onCheckout` starts the tender (through the register's gate); `payGate`, when given,
 * replaces Checkout, and `payError` says why checkout was refused. `locked` shows the cart beside a tender without edits or checkout.
 * `highlightSku` lights up that line, as an add confirms in place.
 * `shortcuts` false keeps its keyboard chords off, for a cart that is mounted but hidden.
 * `onOpenParked` opens Parked from the notice about unfinished sales.
 */
export function SaleCart({ sale, onCheckout, onOpenParked, payGate, payError, highlightSku, canEditPrice, taxClasses, shippingMethods, locked, shortcuts, store, picker: pickerProp }: {
  sale: ReturnType<typeof useSale>; onCheckout(): void; payGate?: ReactNode; payError?: string; locked?: boolean;
  onOpenParked?: () => void;
  shortcuts?: boolean;
  highlightSku?: string; canEditPrice: boolean; store?: ReceiptStore;
  taxClasses: { id: string; label: string }[];
  shippingMethods?: ReadonlyArray<{ id: string; label: string }>;
  /** useTender's per-unit picker: a locked cart draws TallyUI's PickStepper in each pickable line, as TallyUI's Cart does. */
  picker?: TenderPicker;
}) {
  const t = useAppT();
  const tc = useT();
  const format = useCurrencyFormatter();
  const { order } = sale;
  const shippingLabels = order.shipping?.map(line => shippingMethods?.find(method => method.id === line.methodId)?.label);
  const printBill = useSaleBillPrint(sale.order, store);
  // No hint while a gate replaces Checkout: it would point at a button that is not there.
  const discard = locked || payGate ? null : sale.discardPayBack();
  const amount = (minor: number) => ({ amount: minor, currency: order.currency });
  const money = (minor: number) => format(amount(minor));
  // The Price column folds on a narrow cart or a phone window (v2's rule), in the heads and every line alike.
  const [cartWidth, setCartWidth] = useState<number>();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const showPrice = cartShowsPrice({ cartWidth, windowWidth, windowHeight });
  const totals = cartTotals(order, t);
  const { coupons, discountMinor } = discountRows(order.display);
  const row = (label: string, amount: number, testID: string, strong = false) =>
    <MoneyRow key={testID} label={label} amount={money(amount)} testID={testID} strong={strong} />;
  const empty = !order.lineItems.length; // Checkout stays disabled: the plugin refuses a fees-only order (ADR 0005).
  const cartBare = !order.lineItems.length && !order.fees?.length && !order.shipping?.length;
  const quickDiscounts = loadQuickDiscounts();
  const columns = loadCartColumns();
  const sort = loadCartSort();
  const chargesOffered = (sale.capabilities?.orderCreate ?? 0) >= MIN_ORDER_CREATE_CHARGES;
  const couponsOffered = sale.capabilities?.coupons === true && (sale.capabilities.orderCreate ?? 0) >= MIN_ORDER_CREATE_COUPONS;
  const noteOffered = (sale.capabilities?.orderCreate ?? 0) >= MIN_ORDER_CREATE_NOTE;
  const [refused, setRefused] = useState<{ text: string } | null>(null);
  const setRemoveError = (text: string | null) => setRefused(text === null ? null : { text });
  const committed = useRef({ order, refused });
  useEffect(() => {
    const last = committed.current;
    committed.current = { order, refused };
    // Compare the object, not its words: a refusal made in the same commit as the change is the newer of the two and stays.
    if (last.order !== order) setRefused((now) => now === last.refused ? null : now);
  });
  const finishedElsewhere = sale.stage.kind === 'cart' ? sale.finishedElsewhere : null;
  const settleOnly = sale.settleOnly && !sale.finishedElsewhere && sale.stage.kind === 'cart' ? settleOnlySentence(order) : null;
  const sentence = sale.enteredPayment?.sentence;
  // Strip local refusals before storing them so answering the question cannot bring it back.
  // sale.error can still hold the settle-only sentence from before the payment was cancelled, so both are dropped.
  const cartError = [refused?.text, withoutEnteredSentence(sale.error, sentence)]
    .find(message => message && message !== finishedElsewhere
      && !(settleOnly && (message === SALE_SETTLE_ONLY || message === SALE_SETTLE_ONLY_PARK)));
  const cartErrorText = cartError ? saleErrorText(tc, cartError) : null;
  const stripRemove = (kind: StripKind, id: string) => {
    const refusal = removeFromStrip(sale, kind, id);
    setRemoveError(kind === 'line' ? null : withoutEnteredSentence(refusal, sentence));
    return refusal;
  };
  const removeLine = (id: string) => {
    setRemoveError(null);
    sale.remove(id);
  };
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [taxExemptRefused, setTaxExemptRefused] = useState(false);
  const [reasonDraft, setReasonDraft] = useState({ text: '', certificateId: '' });
  const [taxExemptReasonRefused, setTaxExemptReasonRefused] = useState(false);
  const [reasonAlert, setReasonAlert] = useState(false);
  useEffect(() => {
    if (!sale.taxExempt) {
      setReasonDraft({ text: '', certificateId: '' });
      setTaxExemptReasonRefused(false);
    }
  }, [sale.taxExempt]);
  useEffect(() => { if (!sale.taxExemptReasonMissing) setReasonAlert(false); }, [sale.taxExemptReasonMissing]);
  const openDetails = (open: boolean) => {
    if (open) setReasonDraft({ text: sale.taxExemptReason?.text ?? '', certificateId: sale.taxExemptReason?.certificateId ?? '' });
    setTaxExemptReasonRefused(false);
    setTaxExemptRefused(false);
    setDetailsOpen(open);
  };
  // v2's cart chords (AUDIT §21). TallyUI's own Cart registers these; this app's cart is its own, so it does too.
  const checkoutNow = () => { setRemoveError(null); if (sale.taxExemptReasonMissing) setReasonAlert(true); else onCheckout(); };
  useShortcut('sale.checkout', checkoutNow, { enabled: shortcuts !== false && !locked && !empty && !payGate });
  useShortcut('cart.discount', () => setForm({ lineId: null, autoFocus: true }), { enabled: shortcuts !== false && !locked && !empty });
  useShortcut('cart.void', () => setRemoveError(withoutEnteredSentence(sale.closeSale(), sentence)), { enabled: shortcuts !== false && !locked && !empty });
  const display = (lineId: string) => order.display.lines.find((line) => line.lineId === lineId)!;
  // TallyUI's own Cart rules for its picker: whole, unpaid units of a line that is not a refund.
  const picker = locked ? pickerProp : undefined;
  type Line = (typeof order.lineItems)[number];
  const unpaid = (line: Line) => line.quantity - (picker?.paid[line.id] ?? 0);
  const pickable = (line: Line) => Number.isInteger(line.quantity) && line.quantity > 0 && display(line.id).amountMinor >= 0 && unpaid(line) > 0;
  // As TallyUI's own Cart: the open discount form, a line's or the order's (lineId null); useSale applies it or says
  // why not. The order discounts are one display figure, so only a single one's chip carries an amount.
  const [form, setForm] = useState<{ lineId: string | null; kind?: 'price' | 'charge'; saleId?: string; autoFocus?: boolean } | null>(null);
  // Never apply a form filled for one sale to another. Only Add charge rebinds from empty to empty (desk ruling 2026-12-21).
  const lastSale = useRef<BoundSale>({ saleId: order.id, empty: cartBare });
  useEffect(() => {
    const previous = lastSale.current;
    const current = { saleId: order.id, empty: cartBare };
    lastSale.current = current;
    if (previous.saleId === current.saleId) return;
    setForm((open) => open?.kind === 'charge' && chargeFormOnSaleChange(previous, current) === 'rebind'
      ? { ...open, saleId: order.id } : null);
  }, [order.id, cartBare]);
  const discountForm = (lineId: string | null, title: string) => form?.lineId === lineId && form.kind === undefined
    ? <DiscountForm key={lineId ?? 'order'} title={title} currency={order.currency} onClose={() => setForm(null)}
      onApply={(discount) => sale.applyDiscount(lineId, discount)} /> : null;
  const orderAmounts = order.discounts.length === 1
    ? [{ discountId: order.discounts[0].id, amountMinor: order.display.orderDiscountMinor }] : [];
  return (
    <View className="flex-1 min-h-0" onLayout={(event) => setCartWidth(event.nativeEvent.layout.width)}>
    <CartColumnHeads showPrice={showPrice} columns={columns} picking={picker !== undefined} />
    <CartLineStripGroup>{(closeOpen) =>
    <CartPanel testID="cart" items={sortCartLines(order.lineItems, sort)} onLinesScroll={closeOpen}
      emptyState={<Text className="p-3 text-sm text-muted-foreground">{t('vendurepos.cart.empty')}</Text>}
      afterItems={empty && !chargesOffered ? undefined : (
        <VStack space="none" className="gap-2 py-2">
          {(['fees', 'shipping'] as const).map((kind) => order[kind]?.map((charge, index) => {
            const stripKind = kind === 'fees' ? 'fee' : 'shipping';
            const testID = `cart-${stripKind}-${index}`;
            const chargeAmount = <Text testID={`${testID}-amount`} className="text-sm">
              {money(order.display[kind]!.find((row) => row.id === charge.id)!.amountMinor)}
            </Text>;
            const renderCharge = (wrapTotal?: CartLineProps['wrapTotal']) => <HStack space="sm" className="items-center px-3 py-2">
              {kind === 'shipping' && shippingLabels?.[index] && shippingLabels[index] !== charge.name ? (
                <View className="flex-1"><Text className="text-sm">{charge.name}</Text>
                  <Text testID={`cart-shipping-${index}-method`} className="text-xs text-muted-foreground">{shippingLabels[index]}</Text>
                </View>
              ) : <Text className="flex-1 text-sm">{charge.name}</Text>}
              {wrapTotal ? wrapTotal(chargeAmount) : chargeAmount}
            </HStack>;
            return <View key={charge.id} testID={testID}>
              {locked ? renderCharge() : <CartLineStrip name={charge.name} onRemove={() => stripRemove(stripKind, charge.id)}>
                {renderCharge}
              </CartLineStrip>}
            </View>;
          }))}
          {!empty && <>
            {order.discounts.length ? (
              <View testID="order-discounts" pointerEvents={locked ? 'none' : undefined}>
                <DiscountChips discounts={order.discounts} amounts={orderAmounts} currency={order.currency} onRemove={sale.removeDiscount}
                  prefix={t('vendurepos.cart.order_discount')} />
              </View>
            ) : null}
            {!locked && ((couponsOffered ? null : discountForm(null, t('vendurepos.cart.order_discount'))) ?? (
              <Button testID="order-discount" variant="outline" size="sm" className="mx-3 self-start" onPress={() => setForm({ lineId: null })}>
                <Text>{couponsOffered ? t('vendurepos.cart.add_discount') : t('vendurepos.cart.order_discount')}</Text>
              </Button>
            ))}
          </>}
          {!locked && chargesOffered && (form?.kind === 'charge' ? (
            // v2's Add Fee "%" and "Amount Includes Tax" switch (docs/v2-parity/demo-pairs/04-cart-3-items-wcpos.webp).
            // The switch shows in a tax-inclusive store, and in an exclusive one only when /info advertises chargeTaxMode (2.10b): without it the
            // till converts the charge to the store's mode and Vendure re-taxes the net, drifting a cent (PR #422 review).
            <ChargeForm currency={order.currency} lineTax={sale.capabilities?.lineTax} taxClasses={taxClasses} shippingTaxFromStore={false}
              shippingMethods={shippingMethods}
              allowPercent pricesIncludeTax={order.pricesIncludeTax || sale.capabilities?.chargeTaxMode ? order.pricesIncludeTax : undefined}
              onClose={() => setForm(null)} onApply={(input) => applyToBoundSale(sale.registerView().saleId, form.saleId!, () => {
                const { kind, name, amountMinor, taxStatus, taxClass, percent, amountIncludesTax, methodId } = input;
                if (kind === 'fee') {
                  const refusal = feeRefusedByCoupon(order, t);
                  if (refusal !== null) return refusal;
                }
                if (kind === 'shipping' && (order.shipping?.length ?? 0) >= MAX_SHIPPING_LINES) return t('vendurepos.cart.shipping_single');
                const result = kind === 'custom' ? sale.addCustomLine({ name, priceMinor: amountMinor, taxStatus, taxClass })
                  : kind === 'fee' ? sale.addFee({ name, amountMinor, taxStatus, taxClass, percent, amountIncludesTax })
                  : sale.addShipping({ name, amountMinor, taxStatus, taxClass, amountIncludesTax, ...(methodId ? { methodId } : {}) });
                return typeof result === 'string' ? result : null;
              })} />
          ) : (
            <Button testID="add-charge" variant="outline" size="sm" className="mx-3 self-start" onPress={() => { setRemoveError(null); setForm({ lineId: null, kind: 'charge', saleId: order.id }); }}>
              <Text>{t('vendurepos.cart.add_charge')}</Text>
            </Button>
          ))}
        </VStack>
      )}
      renderItem={(line) => {
        const renderLine = (wrapTotal?: CartLineProps['wrapTotal']) => (
          /* The quantity keypad carries the line's Discount and Remove, because the keypad writes nothing for 0.
              The total is before any discount: the line's own discounts are its chips, as TallyUI ADR-063 shows them.
              It is v2's grow keypad, so its steppers write at once, any close writes and Escape discards. */
          <CartLine wrapTotal={wrapTotal} name={line.name} attributes={line.attributes} quantity={line.quantity} unitPrice={amount(line.unitPriceMinor)}
            regularUnitPrice={line.regularUnitPriceMinor === undefined ? undefined : amount(line.regularUnitPriceMinor)}
            lineTotal={amount(display(line.id).amountMinor)} showPrice={showPrice}
            columns={columns} sku={line.sku || undefined} imageUrl={line.imageUrl}
            onSplit={locked ? undefined : () => setRemoveError(withoutEnteredSentence(sale.splitLine(line.id), sentence))} picking={picker !== undefined}
            quantitySlot={picker ? (pickable(line) ? <PickStepper picker={picker} id={line.id} name={line.name} unpaid={unpaid(line)}
              currency={order.currency} /> : undefined) : locked ? undefined : <LinePopover kind="quantity" lineName={line.name} currency={order.currency} value={line.quantity}
              commit="close" onRemove={() => removeLine(line.id)}
              onCloseRefused={setRemoveError} onApply={(quantity) => { setRemoveError(null); sale.setQuantity(line.id, quantity); return null; }}
              actions={lineActionIds({ canEditPrice, priceShown: showPrice }).map((id) => {
                switch (id) {
                  case 'discount': return { id, label: t('vendurepos.cart.discount'), onPress: () => setForm({ lineId: line.id }) };
                  case 'price': return { id, label: t('vendurepos.cart.price'), onPress: () => setForm({ lineId: line.id, kind: 'price' }) };
                  case 'remove': return { id, label: t('vendurepos.cart.remove'), destructive: true, onPress: () => removeLine(line.id) };
                }
              })} />}
            priceSlot={!locked && canEditPrice ? <LinePopover kind="price" lineName={line.name} currency={order.currency} value={line.unitPriceMinor}
              regularValue={line.regularUnitPriceMinor} quickDiscounts={quickDiscounts} textClassName="text-right text-muted-foreground"
              onCloseRefused={setRemoveError} onApply={(minor) => { setRemoveError(null); return sale.setUnitPrice(line.id, minor); }} /> : undefined} />
        );
        return <VStack testID={`cart-line-${line.sku || line.id}`} space="none" className="border-b border-border">
          {locked ? renderLine() : <CartLineStrip name={line.name} onRemove={() => stripRemove('line', line.id)}>
            {renderLine}
          </CartLineStrip>}
          {highlightSku && line.sku && line.sku === highlightSku ? (
            <View testID={`cart-line-highlight-${line.sku || line.id}`} pointerEvents="none" className="absolute inset-0 border border-primary bg-primary/10" />
          ) : null}
          {line.unavailable && !sale.finishedElsewhere ? (
            <Text testID={`cart-line-${line.id}-unavailable`} className="px-3 pb-2 text-sm text-destructive">{saleErrorText(tc, goneLineText(order))}</Text>
          ) : null}
          {line.discounts.length ? (
            <View testID={`line-discounts-${line.sku || line.id}`} className="pb-2" pointerEvents={locked ? 'none' : undefined}>
              <DiscountChips discounts={line.discounts} amounts={display(line.id).discounts} currency={order.currency}
                onRemove={sale.removeDiscount} />
            </View>
          ) : null}
          {!locked && discountForm(line.id, t('vendurepos.cart.line_discount', { name: line.name }))}
          {!locked && canEditPrice && form?.lineId === line.id && form.kind === 'price' && (
            <PriceForm lineName={line.name} currency={order.currency} currentMinor={line.unitPriceMinor}
              onApply={(minor) => { const refusal = sale.setUnitPrice(line.id, minor); if (!refusal) setForm(null); return refusal; }}
              onClose={() => setForm(null)} />
          )}
        </VStack>;
      }}
      footer={
        <VStack space="none" className="gap-1.5 py-1">
          <SaleRestoreNotices sale={sale} onOpenParked={onOpenParked} />
          {discard && ('refusal' in discard
            ? discard.refusal !== sentence && <Text testID="cart-discard-pay-back-refused" className="px-3 text-sm text-destructive">{saleErrorText(tc, discard.refusal)}</Text>
            // This app has its own cart; the discard-and-pay-back button belongs to TallyUI's TenderPane.
            : <Text testID="cart-discard-pay-back-hint" className="px-3 text-sm text-muted-foreground">{t('vendurepos.reopen.discard_pay_back_hint')}</Text>)}
          {finishedElsewhere ? <Text accessibilityRole="alert" testID="cart-finished-elsewhere" className="text-sm text-destructive">{saleErrorText(tc, finishedElsewhere)}</Text> : null}
          {settleOnly ? <Text accessibilityRole="alert" testID="cart-settle-only" className="text-sm text-destructive">{saleErrorText(tc, settleOnly)}</Text> : null}
          <EnteredPaymentAlert sale={sale} />
          {cartErrorText ? <Text accessibilityRole="alert" className="text-sm text-destructive">{cartErrorText}</Text> : null}
          {payError && payError !== cartErrorText ? <Text accessibilityRole="alert" className="text-sm text-destructive">{payError}</Text> : null}
          {!locked && order.couponPricesStale && !sale.couponsRepricing && sale.error && !order.coupons?.some((coupon) => coupon.carried) ? (
            <Button testID="coupons-retry" variant="outline" size="sm" className="self-start" onPress={() => {
              setRemoveError(null);
              void sale.repriceCoupons();
            }}><Text>{tc('common.retry')}</Text></Button>
          ) : null}
          {reasonAlert && sale.taxExemptReasonMissing ? <>
            <Text accessibilityRole="alert" testID="cart-tax-exempt-reason-alert" className="text-sm text-destructive">{t('vendurepos.cart.tax_exempt_reason_alert')}</Text>
            <Button testID="cart-tax-exempt-reason-open" variant="outline" size="sm" className="self-start" onPress={() => openDetails(true)}><Text>{t('vendurepos.cart.order_details')}</Text></Button>
          </> : null}
          {row(t('vendurepos.cart.subtotal'), totals.subtotalMinor, 'cart-subtotal')}
          {/* TallyUI's display figures (ADR-063), exclusive: subtotal − discount + tax = total. */}
          <CouponRows coupons={coupons} money={money} testID="cart-coupon"
            onRemove={locked ? undefined : (code) => setRemoveError(withoutEnteredSentence(sale.removeCoupon(code), sentence))} />
          {discountMinor > 0
            ? <MoneyRow label={t('vendurepos.cart.discount')} amount={`−${money(discountMinor)}`} testID="cart-discount" /> : null}
          <TaxRows label={totals.taxLabel} amount={money(totals.taxMinor)} testID="cart-tax"
            rates={totals.taxRows.map((tax) => ({ key: tax.label, name: tax.name, amount: money(tax.amountMinor) }))} />
          <HStack space="none" className="mt-1 border-t border-border pt-2" />
          {row(t('vendurepos.cart.total'), totals.totalMinor, 'cart-total', true)}
          {/* v2's checkout summary ends Total / Paid / Remaining (CHECKLIST 3.1); captured legs only, as v2's countsTowardPaid. */}
          {locked && row(t('vendurepos.cart.paid'), capturedMinor(order.payments), 'cart-paid')}
          {locked && row(t('vendurepos.cart.remaining'), Math.max(0, totals.totalMinor - capturedMinor(order.payments)), 'cart-remaining', true)}
          {!locked && (
            <HStack space="sm" className="mt-2 items-center">
              <Button testID="order-details-open" variant="outline" accessibilityLabel={t('vendurepos.cart.order_details')} onPress={() => openDetails(true)}>
                <Text>⋮</Text>
              </Button>
              <View className="flex-1">{payGate ?? (
                <Button testID="checkout" disabled={empty} onPress={checkoutNow}>
                  <Text>{t('vendurepos.cart.checkout', { amount: money(totals.totalMinor) })}</Text>
                </Button>
              )}</View>
            </HStack>
          )}
        </VStack>
      }
    />}</CartLineStripGroup>
    {couponsOffered && (
      <AddDiscountSheet open={!locked && !empty && form?.lineId === null && form.kind === undefined}
        autoFocus={form?.autoFocus === true} currency={order.currency} onClose={() => setForm(null)}
        onApply={(discount) => sale.applyDiscount(null, discount)} onApplyCoupon={sale.applyCouponDetailed} />
    )}
    <OrderDetailsSheet open={detailsOpen} onOpenChange={openDetails} onVoid={() => {
      const refusal = sale.closeSale();
      return refusal ? saleErrorText(tc, refusal) : null;
    }}
      taxExempt={sale.taxExemptAvailable || sale.taxExempt ? {
        checked: sale.taxExempt, onCheckedChange: (on) => setTaxExemptRefused(sale.setTaxExempt(on) === false),
        error: taxExemptRefused && sale.error ? saleErrorText(tc, sale.error) : null,
      } : undefined} taxExemptReason={sale.taxExemptReasonMode !== null ? {
        ...reasonDraft,
        error: taxExemptReasonRefused && sale.error && [TAX_EXEMPT_REASON_LOCKED, TAX_EXEMPT_REASON_NEEDS_TEXT,
          TAX_EXEMPT_REASON_NOT_EXEMPT, TAX_EXEMPT_REASON_UNAVAILABLE].includes(sale.error) ? saleErrorText(tc, sale.error) : null,
        onChange: (next) => {
          setReasonDraft(next);
          sale.setTaxExemptReason(null);
          const ok = sale.setTaxExemptReason(next);
          setTaxExemptReasonRefused(ok === false);
        },
      } : undefined}
      onPrint={printBill}
      note={order.note} onNote={noteOffered ? (note) => sale.setNote(note) : undefined} />
    </View>
  );
}
