import type { OrderHistoryRow } from '@tallyui/components';
import { ConnectorUnauthorizedError } from '@tallyui/core';
import { listVendureOrders, type VendureOrderSummary } from '@tallyui/connector-vendure';
import { sessionContext, type Session } from './session';
import type { AppT } from './app-strings';

// One page, newest first; the panel lists recent sales, not the store's whole history.
const ORDER_HISTORY_TAKE = 25;
export type OrderHistoryNotice = { text: string; retry: boolean };

/** A state code as PascalCase words (PaymentSettled to Payment settled), untranslated: the fallback for a state the catalogue does not name. */
export function orderStateWords(state: string): string {
  const words = state.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  return words.slice(0, 1) + words.slice(1).toLowerCase();
}

/** Vendure's default order, payment, refund and fulfilment state codes read the catalogue; any other (custom) state falls back to orderStateWords. */
export function orderStateLabel(state: string, t: AppT): string {
  switch (state.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()) {
    case 'created': return t('vendurepos.order_state.created');
    case 'draft': return t('vendurepos.order_state.draft');
    case 'adding_items': return t('vendurepos.order_state.adding_items');
    case 'arranging_payment': return t('vendurepos.order_state.arranging_payment');
    case 'payment_authorized': return t('vendurepos.order_state.payment_authorized');
    case 'payment_settled': return t('vendurepos.order_state.payment_settled');
    case 'partially_shipped': return t('vendurepos.order_state.partially_shipped');
    case 'shipped': return t('vendurepos.order_state.shipped');
    case 'partially_delivered': return t('vendurepos.order_state.partially_delivered');
    case 'delivered': return t('vendurepos.order_state.delivered');
    case 'modifying': return t('vendurepos.order_state.modifying');
    case 'arranging_additional_payment': return t('vendurepos.order_state.arranging_additional_payment');
    case 'cancelled': return t('vendurepos.order_state.cancelled');
    case 'authorized': return t('vendurepos.order_state.authorized');
    case 'settled': return t('vendurepos.order_state.settled');
    case 'declined': return t('vendurepos.order_state.declined');
    case 'error': return t('vendurepos.order_state.error');
    case 'pending': return t('vendurepos.order_state.pending');
    case 'failed': return t('vendurepos.order_state.failed');
    default: return orderStateWords(state);
  }
}

/** One store order as an OrdersList history row; a POS sale keeps its client id so the till's own row replaces it. */
export function toOrderHistoryRow(order: VendureOrderSummary, t: AppT): OrderHistoryRow {
  return {
    id: order.id, reference: order.code, placedAt: order.orderPlacedAt ?? order.updatedAt,
    totalMinor: order.totalWithTax, currency: order.currencyCode, itemCount: order.totalQuantity,
    stateLabel: orderStateLabel(order.state, t),
    ...(order.customFields?.tallyClientOrderId ? { clientOrderId: order.customFields.tallyClientOrderId } : {}),
  };
}

export function ordersUnreadableNotice(t: AppT): OrderHistoryNotice {
  return { text: t('vendurepos.order_history.unreadable'), retry: false };
}

export function orderHistoryNotice(error: unknown, t: AppT): OrderHistoryNotice {
  if (error instanceof ConnectorUnauthorizedError) {
    return { text: error.status === 403 ? t('vendurepos.order_history.forbidden') : t('vendurepos.catalogue_notice.session_ended'), retry: false };
  }
  return { text: t('vendurepos.order_history.failed'), retry: true };
}

export async function loadOrderHistory(session: Session, t: AppT): Promise<{ orders: VendureOrderSummary[] } | { notice: OrderHistoryNotice }> {
  try {
    const { items } = await listVendureOrders(sessionContext(session), { take: ORDER_HISTORY_TAKE });
    return { orders: items };
  } catch (error) {
    return { notice: orderHistoryNotice(error, t) };
  }
}

