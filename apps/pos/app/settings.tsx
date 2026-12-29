import { Redirect, Stack } from 'expo-router';
import { LaterScreen } from '../components/later-screen';
import { useSession } from '../lib/session-context';

/** /settings as a deep link; the till opens the same panel beside its rail (components/till-screen.tsx). */
export default function SettingsRoute() {
  const { session } = useSession();
  if (!session) return <Redirect href="/sign-in" />;
  return (
    <>
      <Stack.Screen options={{ title: 'Settings' }} />
      <LaterScreen name="SettingsScreen" props={{ session }} />
    </>
  );
}
