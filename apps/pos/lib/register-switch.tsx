import { useEffect, useState, type JSX } from 'react';
import { Button, Dialog, DialogContent, DialogHeader, DialogTitle, HStack, Text, VStack } from '@tallyui/components';
import { boundRegisterLabel, fetchRegisters, type ListedRegister } from './register-choice';
import { RegisterChoiceSettings } from './register-choice-settings';
import { defaultStore, type Session } from './session';
import { boundRegisterId, ownRegisterId } from './till-ids';
import { useAppT } from './use-app-t';

/** v2's cashier sheet Store and Register rows (CHECKLIST 6.1): Store read-only; Register switches through the Settings picker. */
export function RegisterSwitchRows({ session, store, held, onSwitched }: {
  session: Session; store: string; held: boolean; onSwitched(): void;
}): JSX.Element {
  const t = useAppT();
  const [listed, setListed] = useState<ListedRegister[]>([]);
  const [bound, setBound] = useState(() => boundRegisterId(defaultStore()));
  const [pickerOpen, setPickerOpen] = useState(false);
  useEffect(() => {
    const controller = new AbortController(), { signal } = controller;
    void fetchRegisters(session, signal).then((registers) => { if (!signal.aborted) setListed(registers); }, () => {});
    return () => controller.abort();
  }, [session]);
  const close = () => {
    setPickerOpen(false);
    setBound(boundRegisterId(defaultStore()));
    onSwitched();
  };
  return (
    <VStack testID="cashier-switch-rows" className="w-full pt-3" space="sm">
      <HStack testID="cashier-store-row" className="w-full items-start justify-between">
        <Text testID="cashier-store-label" className="w-[120px] text-sm text-muted-foreground">{t('vendurepos.register_choice.store_label')}</Text>
        <Text testID="cashier-store-name" className="flex-1">{store}</Text>
      </HStack>
      <HStack testID="cashier-register-row" className="w-full items-start justify-between">
        <VStack className="w-[120px]">
          <Text testID="cashier-register-label" className="text-sm text-muted-foreground">{t('vendurepos.register_choice.register_label')}</Text>
          {held ? <Text testID="cashier-register-held" className="text-xs text-muted-foreground">{t('vendurepos.register_choice.close_first')}</Text> : null}
        </VStack>
        <Text testID="cashier-register-name" className="flex-1">{boundRegisterLabel(ownRegisterId(defaultStore()), listed, bound, t)}</Text>
        <Button testID="cashier-register-switch" variant="ghost" size="sm" disabled={held} onPress={() => setPickerOpen(true)}><Text>{t('vendurepos.register_choice.switch')}</Text></Button>
      </HStack>
      <Dialog open={pickerOpen} onOpenChange={(open) => { if (!open) close(); }}>
        <DialogContent testID="cashier-register-picker" className="max-w-md">
          <DialogHeader><DialogTitle testID="cashier-register-picker-title">{t('vendurepos.register_choice.switch_title')}</DialogTitle></DialogHeader>
          <RegisterChoiceSettings session={session} />
          <Button testID="cashier-register-picker-done" onPress={close}><Text>{t('vendurepos.register_choice.done')}</Text></Button>
        </DialogContent>
      </Dialog>
    </VStack>
  );
}
