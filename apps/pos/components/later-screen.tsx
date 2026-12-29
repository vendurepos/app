import { useEffect, type ComponentProps, type ComponentType } from 'react';
import { Platform } from 'react-native';
// First-screen imports only: this file is in the up-front JavaScript.
import { Button, Text, VStack } from '../lib/first-screen';
import { startLaterScreens, useLaterScreens, type LaterScreens } from '../lib/later-screens';
import { useAppT } from '../lib/use-app-t';

/** One screen of the later chunk; until the chunk is in memory, that it loads or could not load. */
export function LaterScreen<Name extends keyof LaterScreens>({ name, props }: {
  name: Name;
  props: ComponentProps<LaterScreens[Name]>;
}) {
  const t = useAppT();
  const later = useLaterScreens();
  // Does nothing while it loads or once it is ready; opening a screen after a failed load tries again.
  useEffect(startLaterScreens, []);

  if (later.status === 'ready') {
    // The caller's `props` are checked against `name` above; TypeScript cannot follow the pair to here.
    const Screen = later.screens[name] as ComponentType<object>;
    return <Screen {...(props as object)} />;
  }
  if (later.status === 'loading') {
    return (
      <VStack className="flex-1 items-center justify-center bg-background p-6">
        <Text testID="later-screen-loading" role="status" className="text-muted-foreground">{t('vendurepos.later_screen.loading')}</Text>
      </VStack>
    );
  }
  return (
    <VStack className="flex-1 items-center justify-center bg-background p-6" space="md">
      <Text testID="later-screen-failed" accessibilityRole="alert">{t('vendurepos.later_screen.failed')}</Text>
      {Platform.OS === 'web' ? (
        // After a deploy the old chunk is gone, and only a reload helps.
        <Button testID="later-screen-reload" onPress={() => window.location.reload()}><Text>{t('vendurepos.later_screen.reload')}</Text></Button>
      ) : null}
    </VStack>
  );
}
