import { useEffect, useState } from 'react';
import { cashierCheckAdvertised } from './cashier-check';
import { sessionContext, type Session } from './session';

export async function readCashierCheckAdvertised(session: Session, signal?: AbortSignal): Promise<boolean> {
  if (session.kind !== 'api-key') return false;
  try {
    const response = await fetch(`${session.url}/tally/v1/info`, { headers: sessionContext(session).headers, signal });
    return response.ok && cashierCheckAdvertised(await response.json());
  } catch { return false; }
}

export function useCashierCheckAdvertised(session: Session): boolean {
  const [advertised, setAdvertised] = useState(false);
  const apiKey = session.kind === 'api-key' ? session.apiKey : undefined;
  useEffect(() => {
    const controller = new AbortController();
    setAdvertised(false);
    void readCashierCheckAdvertised(session, controller.signal).then(result => {
      if (!controller.signal.aborted) setAdvertised(result);
    });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.kind, session.url, session.channelToken, apiKey]);
  return advertised;
}
