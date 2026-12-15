import { useCallback, useRef } from 'react';
import type { AppT } from './app-strings';
// Fetches keyed on this translator do not rerun when the language changes.
export function useStableT(t: AppT): AppT {
  const latest = useRef(t); latest.current = t;
  return useCallback<AppT>((...args) => latest.current(...args as Parameters<AppT>), []);
}
