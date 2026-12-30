import { Fragment, useState, type JSX } from 'react';
import { Button, Card, Text, VStack } from '@tallyui/components';
import type { useRegisterSession } from '@tallyui/pos';
import { closeWarningText, type CloseWarningLine } from './close-warnings';
import { useDateLocale } from './language-setting';
import { useAppT } from './use-app-t';

/** The count's warning card (AUDIT §4): what the close leaves behind, above RegisterCount. Nothing when nothing is left. */
export function CloseWarningsCard({ lines, currency, register, approving, onOpenOrder, onLeaving }: {
  lines: readonly CloseWarningLine[]; currency: string;
  approving: boolean;
  register: ReturnType<typeof useRegisterSession>; onOpenOrder(orderId: string): void;
  /** True while the order button goes back to selling: the count cannot close then. */
  onLeaving(leaving: boolean): void;
}): JSX.Element | null {
  const t = useAppT();
  const locale = useDateLocale();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  if (lines.length === 0) return null;

  const openOrder = async (orderId: string) => {
    setPending(true);
    onLeaving(true);
    setFailed(false);
    try {
      await register.actions.backToSelling();
    } catch {
      setFailed(true);
      return;
    } finally {
      setPending(false);
      onLeaving(false);
    }
    onOpenOrder(orderId);
  };

  return <Card testID="close-warnings" className="mx-4 mt-3 border border-border p-3">
    <VStack space="xs">
      <Text testID="close-warnings-title" className="font-semibold">{t('vendurepos.close_warnings.title')}</Text>
      {lines.map((line) => <Fragment key={line.code === 'waitingRefund' ? line.id : line.code}>
        <Text testID={`close-warning-${line.code}`} className="text-sm">{closeWarningText(line, t, { currency, locale, now: new Date() })}</Text>
        {line.code === 'waitingRefund' ? (
          <Button testID={`close-warning-open-${line.id}`} variant="secondary" size="sm" className="self-start"
            disabled={pending || approving || register.closing} onPress={() => void openOrder(line.orderId)}>
            <Text>{t('vendurepos.close_warnings.open_order')}</Text>
          </Button>
        ) : null}
      </Fragment>)}
      {failed ? <Text testID="close-warnings-error" accessibilityRole="alert" className="text-sm text-destructive">{t('vendurepos.close_warnings.open_order_failed')}</Text> : null}
      <Text testID="close-warnings-follow-up" className="text-sm text-muted-foreground">{t('vendurepos.close_warnings.follow_up')}</Text>
    </VStack>
  </Card>;
}
