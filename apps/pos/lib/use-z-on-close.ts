import { useEffect, useState } from 'react';

/** RegisterCount's onPrint comes from the render before the close, so the print waits for the closure. */
export function useZOnClose({ shownClosureId, blind, print }: {
  shownClosureId: string | null; blind: boolean; print(): Promise<void>;
}): {
  /** Asks for the Z of this session once its closure is shown. */
  request(sessionId: string): void;
  /** The print asked for failed, for the closure shown now. */
  failed: boolean;
  /** The sheet's own print button: clears `failed`, then prints; a failure rethrows for the sheet to show. */
  printAgain(): Promise<void>;
} {
  const [requestedId, setRequestedId] = useState<string | null>(null);
  const [failedId, setFailedId] = useState<string | null>(null);

  useEffect(() => {
    if (requestedId === null || requestedId !== shownClosureId) return;
    setRequestedId(null);
    if (blind) return;
    void print().catch(() => setFailedId(requestedId));
  }, [requestedId, shownClosureId, blind, print]);

  return {
    request: setRequestedId,
    failed: failedId !== null && failedId === shownClosureId,
    async printAgain() {
      setFailedId(null);
      await print();
    },
  };
}
