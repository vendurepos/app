import { useEffect, useState, type JSX, type ReactNode } from 'react';
import { Platform, View } from 'react-native';
import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, HStack, Input, InputField, Label, Switch, Text, Textarea } from '@tallyui/components';
import { ORDER_NOTE_MAX } from '@tallyui/core';
import { injectPrintOnlyStyle } from './print-only-style';
import { useAppT } from './use-app-t';

/**
 * v2's Order details dialog (CHECKLIST 2.11), opened by the ⋮ beside Checkout: a side sheet from the left with Void and Close.
 * Void is `useSale().closeSale()`, which refuses a sale that is saving, partly paid or in tender; the refusal shows in the sheet.
 * The Customer note (v2's, CHECKLIST 2.11) is useSale().setNote, offered only when the store accepts order.create 7 (onNote set).
 * When the store offers tax exemption, switching it on reveals the required reason and optional certificate.
 * Print (web) prints the open sale as an unpaid bill: only the bill reaches the page, and nothing in the sale changes.
 */
export function OrderDetailsSheet({ open, onOpenChange, onVoid, note, onNote, bill, taxExempt, taxExemptReason }: {
  open: boolean; onOpenChange(open: boolean): void; onVoid(): string | null; note: string; onNote?(note: string): void; bill?: ReactNode;
  taxExempt?: { checked: boolean; onCheckedChange(on: boolean): void; error?: string | null };
  taxExemptReason?: { text: string; certificateId: string; onChange(next: { text: string; certificateId: string }): void; error?: string | null };
}): JSX.Element {
  const t = useAppT();
  useEffect(injectPrintOnlyStyle, []);
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog open={open} onOpenChange={(next) => { setError(null); onOpenChange(next); }}>
      <DialogContent testID="order-details" dataSet={bill ? { print: 'sheet' } : { print: 'hide' }}
        className="left-0 right-auto top-0 h-full max-w-sm translate-x-0 translate-y-0 rounded-none border-0 border-r">
        <View dataSet={{ print: 'hide' }} className="flex-1 gap-4">
          <DialogHeader className="text-left">
            <DialogTitle>{t('vendurepos.order_details.title')}</DialogTitle>
            <DialogDescription>{t('vendurepos.order_details.description')}</DialogDescription>
          </DialogHeader>
          {onNote && <HStack space="md" className="items-start">
            <Label nativeID="order-details-note-label" className="w-28 pt-2">{t('vendurepos.order_details.note')}</Label>
            <Textarea testID="order-details-note" className="flex-1" value={note} onChangeText={onNote} maxLength={ORDER_NOTE_MAX}
              placeholder={t('vendurepos.order_details.note_placeholder')} accessibilityLabel={t('vendurepos.order_details.note')} accessibilityLabelledBy="order-details-note-label" />
          </HStack>}
          {taxExempt ? <View className="gap-1">
            <View className="flex-row items-center justify-between">
              <Label nativeID="order-tax-exempt-label">{t('vendurepos.order_details.tax_exempt')}</Label>
              <Switch testID="order-tax-exempt-switch" accessibilityLabel={t('vendurepos.order_details.tax_exempt')} accessibilityLabelledBy="order-tax-exempt-label"
                checked={taxExempt.checked} onCheckedChange={taxExempt.onCheckedChange} />
            </View>
            <Text className="text-sm text-muted-foreground">{t('vendurepos.order_details.tax_exempt_hint')}</Text>
            {taxExempt.checked && taxExemptReason ? <>
              <Label nativeID="order-tax-exempt-reason-label">{t('vendurepos.order_details.reason')}</Label>
              <Textarea testID="order-tax-exempt-reason-input" maxLength={200} value={taxExemptReason.text}
                accessibilityLabel={t('vendurepos.order_details.reason')} accessibilityLabelledBy="order-tax-exempt-reason-label"
                onChangeText={(text) => taxExemptReason.onChange({ text, certificateId: taxExemptReason.certificateId })} />
              <Label nativeID="order-tax-exempt-certificate-label">{t('vendurepos.order_details.certificate')}</Label>
              <Input><InputField testID="order-tax-exempt-certificate-input" maxLength={64} value={taxExemptReason.certificateId}
                accessibilityLabel={t('vendurepos.order_details.certificate')} accessibilityLabelledBy="order-tax-exempt-certificate-label"
                onChangeText={(certificateId) => taxExemptReason.onChange({ text: taxExemptReason.text, certificateId })} /></Input>
              {taxExemptReason.error ? <Text accessibilityRole="alert" testID="order-tax-exempt-reason-error" className="text-sm text-destructive">{taxExemptReason.error}</Text> : null}
            </> : null}
            {taxExempt.error ? <Text accessibilityRole="alert" testID="order-tax-exempt-error" className="text-sm text-destructive">{taxExempt.error}</Text> : null}
          </View> : null}
          {error ? <Text testID="order-details-error" accessibilityRole="alert" className="text-sm text-destructive">{error}</Text> : null}
          <HStack space="sm" className="mt-auto justify-between">
            <Button testID="order-details-void" variant="outline" className="border-destructive" onPress={() => {
              const refusal = onVoid(); // A refusal stays in the sheet; with none the error clears and the sheet closes.
              setError(refusal);
              if (!refusal) onOpenChange(false);
            }}>
              <Text className="text-destructive">{t('vendurepos.order_details.void')}</Text>
            </Button>
            <HStack space="sm">
              <Button testID="order-details-close" variant="outline" onPress={() => onOpenChange(false)}>
                <Text>{t('vendurepos.order_details.close')}</Text>
              </Button>
              {bill && Platform.OS === 'web' ? (
                <Button testID="order-details-print" variant="outline" onPress={() => window.print()}><Text>{t('vendurepos.order_details.print')}</Text></Button>
              ) : null}
            </HStack>
          </HStack>
        </View>
        {bill ? <View testID="order-details-bill" dataSet={{ print: 'only' }}>{bill}</View> : null}
      </DialogContent>
    </Dialog>
  );
}
