import { GiftIcon, InCartBadge, ShoppingCartIcon, Tabs, TabsList, TabsTrigger, Text } from '@tallyui/components';
import { View } from 'react-native';
import type { AppT } from './app-strings';

/** v2's phone tab bar (apps/main/components/pos-phone-tab-bar.tsx): Products and Cart at the foot of the till. */
export function PhoneTabBar({ tab, onTab, count, cartName, lit, t }: {
  tab: 'products' | 'cart'; onTab(tab: 'products' | 'cart'): void;
  /** Items in the cart, over the cart icon; no badge at 0. */
  count: number;
  /** The Cart tab's accessible name: its count and total. */
  cartName: string;
  /** Just added to: the Cart tab lights up. */
  lit: boolean; t: AppT;
}) {
  return (
    <View testID="phone-tab-bar" dataSet={{ print: 'hide' }} className="border-t border-border bg-card">
      <Tabs value={tab} onValueChange={(value) => onTab(value === 'cart' ? 'cart' : 'products')}>
        <TabsList className="h-auto flex-row justify-around rounded-none bg-transparent px-0 py-2">
          {(['products', 'cart'] as const).map((value) => {
            const cart = value === 'cart';
            const Icon = cart ? ShoppingCartIcon : GiftIcon;
            const tone = tab === value ? 'text-primary' : 'text-muted-foreground';
            return (
              <TabsTrigger key={value} value={value} testID={cart ? 'tab-cart' : 'tab-products'} aria-label={cart ? cartName : undefined}
                className="flex-1 flex-col items-center gap-1 bg-transparent px-0 py-1 shadow-none">
                {cart && lit ? (
                  <View testID="tab-cart-highlight" pointerEvents="none" className="absolute inset-0 rounded-sm border border-primary bg-primary/10" />
                ) : null}
                <View className="relative">
                  <Icon size={20} className={tone} />
                  {cart && count > 0 ? <InCartBadge count={count} testID="tab-cart-count" className="absolute -top-2 left-3" /> : null}
                </View>
                <Text className={`text-xs ${tone}`}>{cart ? t('vendurepos.till_screen.tab_cart') : t('vendurepos.till_screen.tab_products')}</Text>
              </TabsTrigger>
            );
          })}
        </TabsList>
      </Tabs>
    </View>
  );
}
