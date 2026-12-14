import { useEffect, useState } from 'react';
import { cashierCheckAdvertised } from './cashier-check';
import { sessionContext, type Session } from './session';

export async function readCashierCheckAdvertised(session: Session, signal?: AbortSignal): Promise<boolean | null> {
  if (session.kind !== 'api-key') return false;
  try {
    const response = await fetch(`${session.url}/tally/v1/info`, { headers: sessionContext(session).headers, signal });
    return response.ok && cashierCheckAdvertised(await response.json().catch(() => null));
  } catch { return null; }
}

export function keepKnownAnswer(previous: boolean | null, result: boolean | null): boolean | null { return result === null ? previous : result; }

export function useCashierCheckAdvertised(session: Session, recheck: number): boolean | null {
  const [advertised, setAdvertised] = useState<boolean | null>(null);
  const apiKey = session.kind === 'api-key' ? session.apiKey : undefined;
  const place = JSON.stringify([session.kind, session.url, session.channelToken, apiKey]);
  const [probedFor, setProbedFor] = useState(place);
  if (probedFor !== place) { setProbedFor(place); setAdvertised(null); }
  useEffect(() => {
    const controller = new AbortController();
    void readCashierCheckAdvertised(session, controller.signal).then(result => {
      if (!controller.signal.aborted) setAdvertised(previous => keepKnownAnswer(previous, result));
    });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.kind, session.url, session.channelToken, apiKey, recheck]);
  return probedFor === place ? advertised : null;
}
