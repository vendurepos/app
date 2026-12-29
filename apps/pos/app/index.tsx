import { Redirect, Stack } from 'expo-router';
import { LaterScreen } from '../components/later-screen';
import { DEMO_MODE } from '../lib/demo/mode';
import { useSession } from '../lib/session-context';

/** The till itself is components/till-screen.tsx, loaded after the first screen (lib/later-screens.ts). */
export default function HomeScreen() {
  const { session, signOut } = useSession();
  if (!session) return <Redirect href={DEMO_MODE ? '/demo' : '/sign-in'} />;
  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <LaterScreen name="TillScreen" props={{ session, signOut }} />
    </>
  );
}
