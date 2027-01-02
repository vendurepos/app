import { Notice, Text, useT } from '@tallyui/components';
import { useCurrencyFormatter, type useSale } from '@tallyui/pos';

/** TallyUI Cart's restore notices for the app's own cart. */
export function SaleRestoreNotices({ sale, onOpenParked }: { sale: ReturnType<typeof useSale>; onOpenParked?: () => void }) {
  const t = useT();
  const format = useCurrencyFormatter();
  const { order, restartLegs } = sale;
  const restartAmounts = order.payments.flatMap((leg) => {
    const over = sale.restartRelease(leg.id) === 'server_amount_differs';
    const change = sale.restartAmountChange(leg.id);
    if (!over && !change) return [];
    const server = format({ amount: change?.serverMinor ?? leg.amountMinor, currency: order.currency }) ?? '';
    return <Text key={leg.id} testID={`cart-restart-${over ? 'over' : 'amount'}-${leg.id}`}>
      {change
        ? t(over ? 'pos_cart.restart_amount_over_line_from' : 'pos_cart.restart_amount_changed_line', {
          till: format({ amount: change.tillMinor, currency: order.currency }) ?? '', server,
        })
        : t('pos_cart.restart_amount_over_line', { server })}
    </Text>;
  });
  const hasRestartLegs = restartLegs.unknown.length || restartLegs.recheck.length || restartAmounts.length;
  if (!sale.restored && !hasRestartLegs && sale.demoted.length === 0 && !sale.discountsRemoved) return null;
  const count = sale.demoted.length;
  const reason = sale.demoted.every((entry) => entry.reason === sale.demoted[0]?.reason) ? sale.demoted[0]?.reason : undefined;
  const dismissDemoted = { label: t('pos_cart.demoted_dismiss'), onPress: () => sale.dismissDemoted(), testID: 'cart-demoted-dismiss' };
  const gone = sale.discountsRemoved, codes = gone?.coupons.join(', ') ?? '';
  return (
    <>
      {count > 0 ? <Notice tone="info" testID="cart-demoted" title={reason === 'other-register' ? t('pos_cart.demoted_other_register', { count })
        : reason === 'other-session' ? t('pos_cart.demoted_other_session', { count })
        : reason === 'card-payment' ? t('pos_cart.demoted_card_payment', { count }) : t('pos_cart.demoted_unfinished', { count })}
        actions={onOpenParked ? [{ label: t('pos_cart.demoted_open'), onPress: onOpenParked, testID: 'cart-demoted-open' }, dismissDemoted] : [dismissDemoted]} /> : null}
      {sale.restored ? <Notice tone="info" testID="cart-restored" title={t('pos_cart.restored_title')}
        actions={[{ label: t('pos_cart.restored_dismiss'), testID: 'cart-restored-dismiss', onPress: () => sale.dismissRestored() }]}>
        <Text>{t('pos_cart.restored_body')}</Text>
      </Notice> : null}
      {gone ? <Notice tone="info" testID="cart-discounts-removed" title={!gone.coupons.length ? t('pos_cart.discounts_removed_discount')
        : gone.coupons.length === 1 ? t(gone.discount ? 'pos_cart.discounts_removed_discount_coupon' : 'pos_cart.discounts_removed_coupon', { code: codes })
        : t(gone.discount ? 'pos_cart.discounts_removed_discount_coupons' : 'pos_cart.discounts_removed_coupons', { codes })}
        actions={[{ label: t('pos_cart.demoted_dismiss'), onPress: () => sale.dismissDiscountsRemoved(), testID: 'cart-discounts-removed-dismiss' }]} /> : null}
      {hasRestartLegs ? <Notice tone="warning" testID="cart-restart-legs" title={t('pos_cart.restart_title')}>
        {order.payments.filter((leg) => restartLegs.unknown.includes(leg.id)).map((leg) => (
          <Text key={leg.id} testID={`cart-restart-unknown-${leg.id}`}>
            {t('pos_cart.restart_unknown_line', { amount: format({ amount: leg.amountMinor, currency: order.currency }) ?? '' })}
          </Text>
        ))}
        {order.payments.filter((leg) => restartLegs.recheck.includes(leg.id)).map((leg) => (
          <Text key={leg.id} testID={`cart-restart-recheck-${leg.id}`}>
            {t('pos_cart.restart_recheck_line', { amount: format({ amount: leg.amountMinor, currency: order.currency }) ?? '' })}
          </Text>
        ))}
        {restartAmounts}
      </Notice> : null}
    </>
  );
}
