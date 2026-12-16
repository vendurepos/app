import { toIsoMinor, toVendureStoreOrder, type VendureOrder } from '@tallyui/connector-vendure';
import { minorUnitDigits } from '@tallyui/core';
import { buildReceiptDataFromStoreOrder, type ReceiptConfig, type ReceiptData } from '@tallyui/pos';

type Tender = { method: string; amountMinor: number; tenderedMinor?: number; changeMinor?: number; reference?: string };

const UNPAID_PAYMENT_STATES = ['Declined', 'Error', 'Cancelled'];

/** The till's own tenders from `customFields.tallyPayments`, or null when it is missing or unreadable. */
function storedTenders(raw: string | null | undefined): Tender[] | null {
  if (typeof raw !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const readable = parsed.every((item: unknown) => typeof item === 'object' && item !== null
    && typeof (item as Tender).method === 'string' && (item as Tender).method.length > 0 && Number.isSafeInteger((item as Tender).amountMinor)
    && (!('tenderedMinor' in item) || Number.isSafeInteger(item.tenderedMinor))
    && (!('changeMinor' in item) || Number.isSafeInteger(item.changeMinor)));
  return readable ? parsed as Tender[] : null;
}

/** The listed method's title for a stored payment (descriptor id === method), never for cash or external: TallyUI's live rule (G2). */
function withMethodTitle<P extends { method: string }>(payment: P, methods: ReceiptConfig['paymentMethods']): P & { methodTitle?: string } {
  if (payment.method === 'cash' || payment.method === 'external') return payment;
  const title = methods?.find(m => m.id === payment.method)?.title.trim();
  return title ? { ...payment, methodTitle: title } : payment;
}

/** A stored Vendure order's receipt, with the payments and change the till recorded for it, named by `config.paymentMethods`. */
export function storedReceiptData(order: VendureOrder, config: ReceiptConfig & { pricesIncludeTax: boolean; moneyPrecision: number }): ReceiptData {
  const { pricesIncludeTax, moneyPrecision, ...rest } = config;
  const receipt = buildReceiptDataFromStoreOrder(toVendureStoreOrder(order, pricesIncludeTax, moneyPrecision), rest);
  const iso = (amount: number) => !order.currencyCode || order.currencyCode === 'XXX' ? amount : toIsoMinor(amount, moneyPrecision, minorUnitDigits(order.currencyCode));
  // The plugin records each tender under its methodId, else the listed code equal to its method, else Vendure method
  // 'tally-pos', and under 'tally-pos' too when that method is unknown, shared, disabled or ineligible (R3,
  // payment-methods.service.ts / order-create.service.ts); the till's own payment stays in metadata.tender and the
  // whole list in tallyPayments.
  // The plugin stores the till's tenders and snapshot total in raw store units, the same units as Vendure's payment.amount.
  const tenders = storedTenders(order.customFields?.tallyPayments);
  if (tenders) {
    let snapshotTotal: unknown;
    try { snapshotTotal = JSON.parse(order.customFields?.tallySnapshot ?? '').totalMinor; } catch { /* unreadable: use the order total */ }
    const total = typeof snapshotTotal === 'number' && Number.isSafeInteger(snapshotTotal) && snapshotTotal >= 0 ? snapshotTotal : order.totalWithTax;
    const capped = Number.isSafeInteger(total);
    let remaining = capped ? iso(total) : total;
    let changeDueMinor = 0;
    const payments = tenders.map(tender => ({
      ...tender, amountMinor: iso(tender.amountMinor),
      tenderedMinor: tender.tenderedMinor === undefined ? undefined : iso(tender.tenderedMinor),
      changeMinor: tender.changeMinor === undefined ? undefined : iso(tender.changeMinor),
    })).flatMap(({ method, amountMinor, tenderedMinor, changeMinor, reference }) => {
      if (capped && remaining === 0) return [];
      const applied = capped ? Math.min(amountMinor, remaining) : amountMinor;
      remaining -= applied;
      changeDueMinor += changeMinor ?? 0;
      return [withMethodTitle({ method, amountMinor: tenderedMinor ?? (capped ? applied + (changeMinor ?? 0) : applied), ...(reference ? { reference } : {}) }, rest.paymentMethods)];
    });
    return {
      ...receipt,
      payments,
      changeDueMinor,
    };
  }
  const payments = (order.payments ?? []).filter(payment => !UNPAID_PAYMENT_STATES.includes(payment.state)).map((payment) => {
    const tender = (payment.metadata as { tender?: { method?: unknown } } | null | undefined)?.tender?.method;
    return withMethodTitle({ method: typeof tender === 'string' && tender.length > 0 ? tender : payment.method, amountMinor: iso(payment.amount) }, rest.paymentMethods);
  });
  return { ...receipt, payments, changeDueMinor: 0 };
}
