import { View } from 'react-native';
import { HStack, IconButton, Text, VStack, XIcon } from '@tallyui/components';
import { DiscountIcon } from './nav-icons';
import { useAppT } from './use-app-t';

export function FeeCouponGate({ text }: { text: string }) {
  return (
    <VStack className="gap-2 rounded-md border border-destructive bg-destructive/10 p-3">
      <Text testID="fee-coupon-block" className="text-sm">{text}</Text>
    </VStack>
  );
}

export function CouponRows({ coupons, money, testID, onRemove }: {
  coupons: { code: string; amountMinor: number }[]; money(minor: number): string; testID: string; onRemove?: (code: string) => void;
}) {
  const t = useAppT();
  return <>
    {coupons.map(({ code, amountMinor }) => (
      <HStack key={code} space="none" className="items-center justify-between">
        <View className={`min-w-0 shrink flex-row items-center gap-1.5 rounded-full border border-border bg-card pl-3 ${onRemove ? 'pr-1' : 'py-1.5 pr-3'}`}>
          <View aria-hidden importantForAccessibility="no-hide-descendants"><DiscountIcon size={16} /></View>
          <Text className="shrink text-sm" numberOfLines={1}>{code}</Text>
          {onRemove && (
            <IconButton variant="ghost" size="sm" testID={`${testID}-${code}-remove`}
              accessibilityLabel={t('vendurepos.cart.remove_coupon', { code })} onPress={() => onRemove(code)}>
              <XIcon size={16} />
            </IconButton>
          )}
        </View>
        <Text testID={`${testID}-${code}`} className="shrink-0 text-sm">−{money(amountMinor)}</Text>
      </HStack>
    ))}
  </>;
}
