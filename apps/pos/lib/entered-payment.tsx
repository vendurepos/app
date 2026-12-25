import { Button, HStack, saleErrorText, Text, useT, VStack } from '@tallyui/components';
import type { useSale } from '@tallyui/pos';

export function withoutEnteredSentence(message: string | null, sentence?: string) {
  if (!sentence) return message;
  return message?.split(sentence).map(part => part.trim()).filter(Boolean).join(' ') || null;
}

export function EnteredPaymentAlert({ sale }: { sale: ReturnType<typeof useSale> }) {
  const t = useT();
  if (!sale.enteredPayment || sale.stage.kind === 'receipt') return null;
  return (
    <VStack testID="cart-entered-payment" space="none" className="gap-1.5">
      <Text accessibilityRole="alert" className="text-sm text-destructive">{saleErrorText(t, sale.enteredPayment.sentence)}</Text>
      <HStack space="sm" className="flex-wrap">
        <Button testID="cart-entered-payment-taken" variant="outline" disabled={sale.saving}
          onPress={() => sale.settleEnteredPayment(true)}>
          <Text>{t('pos_cart.entered_payment_taken')}</Text>
        </Button>
        <Button testID="cart-entered-payment-not-taken" variant="outline" disabled={sale.saving}
          onPress={() => sale.settleEnteredPayment(false)}>
          <Text>{t('pos_cart.entered_payment_not_taken')}</Text>
        </Button>
      </HStack>
    </VStack>
  );
}
