import { DiscountBadge, HStack, IconButton, Text, XIcon } from '@tallyui/components';
import { useAppT } from './use-app-t';

export function CouponRows({ coupons, money, testID, onRemove }: {
  coupons: { code: string; amountMinor: number }[]; money(minor: number): string; testID: string; onRemove?: (code: string) => void;
}) {
  const t = useAppT();
  return <>
    {coupons.map(({ code, amountMinor }) => (
      <HStack key={code} space="none" className="items-center justify-between">
        <HStack space="none" className="items-center">
          <DiscountBadge label={code} />
          {onRemove && (
            <IconButton variant="ghost" size="sm" testID={`${testID}-${code}-remove`}
              accessibilityLabel={t('vendurepos.cart.remove_coupon', { code })} onPress={() => onRemove(code)}>
              <XIcon size={16} />
            </IconButton>
          )}
        </HStack>
        <Text testID={`${testID}-${code}`} className="text-sm">−{money(amountMinor)}</Text>
      </HStack>
    ))}
  </>;
}
