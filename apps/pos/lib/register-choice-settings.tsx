import { useEffect, useRef, useState, type JSX } from 'react';
import { Pressable, View } from 'react-native';
import { Card, CardContent, CardHeader, CardTitle, Text, VStack } from '@tallyui/components';
import { useDateLocale } from './language-setting';
import { fetchRegisters, pickRefusal, registerChoices, type ListedRegister } from './register-choice';
import { defaultStore, type Session } from './session';
import { bindRegister, boundRegisterId, ownRegisterId } from './till-ids';
import { useAppT } from './use-app-t';

/** Settings › General: v2's register picker, the register this device is at (CHECKLIST 6.6). */
export function RegisterChoiceSettings({ session, tillUpdatesPending }: { session: Session; tillUpdatesPending?: number }): JSX.Element {
  const t = useAppT();
  const locale = useDateLocale();
  const [own] = useState(() => ownRegisterId(defaultStore()));
  const [bound, setBound] = useState(() => boundRegisterId(defaultStore()));
  const [listed, setListed] = useState<ListedRegister[]>([]);
  const [failed, setFailed] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const read = useRef(() => {});
  useEffect(() => {
    let controller = new AbortController();
    // Each read ends the one before it, so an older list never replaces a newer one.
    read.current = () => {
      controller.abort();
      controller = new AbortController();
      const { signal } = controller;
      void fetchRegisters(session, signal).then(
        (registers) => { if (!signal.aborted) { setListed(registers); setFailed(false); } },
        () => { if (!signal.aborted) setFailed(true); },
      );
    };
    read.current();
    return () => controller.abort();
  }, [session]);
  // The till's own open or close may still be on its way when Settings mounts: read again each time one reaches the store.
  const previousPending = useRef(tillUpdatesPending);
  useEffect(() => {
    if ((tillUpdatesPending ?? 0) < (previousPending.current ?? 0)) read.current();
    previousPending.current = tillUpdatesPending;
  }, [tillUpdatesPending]);
  return (
    <Card className="w-full max-w-[420px]">
      <CardHeader><CardTitle aria-level={2}>{t('vendurepos.settings_register_choice.title')}</CardTitle></CardHeader>
      <CardContent>
        <VStack space="sm">
          <Text>{t('vendurepos.settings_register_choice.question')}</Text>
          <View testID="register-choices" accessibilityRole="radiogroup" aria-label={t('vendurepos.settings_register_choice.question')}>
          {registerChoices(own, listed, new Date(), t, locale).map((choice) => {
            const testID = choice.id === own ? 'register-choice-own' : `register-choice-${choice.id}`;
            return (
              <Pressable key={choice.id} testID={testID} accessibilityRole="radio" aria-checked={choice.id === bound}
                className={`rounded-md px-3 py-2${choice.id === bound ? ' bg-muted' : ''}`}
                onPress={() => {
                  const refused = pickRefusal(choice.id, bound, t);
                  setRefusal(refused);
                  if (refused) return;
                  bindRegister(defaultStore(), choice.id);
                  setBound(choice.id);
                }}>
                <Text className="text-sm text-foreground">{choice.label}</Text>
                {choice.status ? <Text testID={`${testID}-status`} className="text-sm text-muted-foreground">{choice.status}</Text> : null}
              </Pressable>
            );
          })}
          </View>
          {refusal ? <Text testID="register-choice-refused">{refusal}</Text> : null}
          {failed ? <Text testID="register-choices-error" className="text-sm text-muted-foreground">{t('vendurepos.settings_register_choice.unreachable')}</Text> : null}
        </VStack>
      </CardContent>
    </Card>
  );
}
