import { useEffect, useState } from 'react';

// A normal sale switch (park, resume, switch tab) settles in well under a second; after this the switch is treated as
// hung (ADR-061 storage worker) and stops locking Sign out, whose own storage timeout then recovers the till (#831).
export const SWITCH_LOCK_MAX_MS = 10_000;

/** Pure controller: report each `switching` value to update(). onExpired(true) fires when the current switch has run for
 * maxMs; onExpired(false) fires when an expired switch ends. A switch that ends and starts again gets a fresh bound. */
export function createSwitchLock(onExpired: (expired: boolean) => void, maxMs = SWITCH_LOCK_MAX_MS): {
  update(switching: boolean): void;
  dispose(): void;
} {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  return {
    update(switching: boolean) {
      if (switching) {
        if (expired || timer !== undefined) return;
        timer = setTimeout(() => {
          timer = undefined;
          expired = true;
          onExpired(true);
        }, maxMs);
      } else {
        clearTimeout(timer);
        timer = undefined;
        if (expired) {
          expired = false;
          onExpired(false);
        }
      }
    },
    dispose() {
      clearTimeout(timer);
      timer = undefined;
    },
  };
}

/** React wrapper: true while `switching` and the current switch has not expired; true in the first render of a switch. */
export function useSwitchLock(switching: boolean, maxMs = SWITCH_LOCK_MAX_MS): boolean {
  const [expired, setExpired] = useState(false);
  const [controller] = useState(() => createSwitchLock(setExpired, maxMs));
  useEffect(() => controller.update(switching), [switching, controller]);
  useEffect(() => controller.dispose, [controller]);
  return switching && !expired;
}
