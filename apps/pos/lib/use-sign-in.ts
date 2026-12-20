import { useEffect, useRef, useState } from 'react';
import { Platform } from 'react-native';
import { catalogueConnector } from './catalogue';
import { administratorName, clearHandOverPrefill, nameCashier, recordCashier } from './saved-cashiers';
import { sessionContext } from './session';
import { useSession } from './session-context';
import { signIn } from './sign-in';
import { settleSignIn } from './store-epoch-sign-in';
import { useAppT } from './use-app-t';
import { readCapabilities } from './use-sale-settings';

export function useSignIn() {
  const t = useAppT();
  const { setSignedIn } = useSession();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  async function submit(values: Record<string, string | undefined>): Promise<boolean> {
    if (pending) return false;
    const controller = new AbortController();
    request.current = controller;
    setError(null);
    setPending(true);
    try {
      const result = await signIn(values, { signal: controller.signal, t });
      if (controller.signal.aborted) return false;
      if (result.ok) {
        const settled = await settleSignIn(result, t, { platform: Platform.OS, readCapabilities: (session) => readCapabilities(session, catalogueConnector(session)) });
        if (controller.signal.aborted) return false;
        if (settled.ok) {
          const now = new Date();
          setSignedIn({ ...result.session, signedInAt: now.toISOString() }, settled.notice);
          clearHandOverPrefill();
          recordCashier(result.session, now);
          if (result.session.kind !== 'api-key') {
            const place = { url: result.session.url, channelToken: result.session.channelToken };
            const email = result.session.email;
            void administratorName(sessionContext(result.session)).then((name) => { if (name) nameCashier(place, email, name); });
          }
          return true;
        }
        setError(settled.error);
      } else {
        setError(result.error);
      }
    } catch (error) {
      if ((error as { name?: unknown })?.name !== 'AbortError') throw error;
    } finally {
      if (!controller.signal.aborted) setPending(false);
    }
    return false;
  }

  return { pending, error, submit };
}
