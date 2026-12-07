import { useT } from '@tallyui/components';
import { useCallback } from 'react';
import type { AppT } from './app-strings';

export function useAppT(): AppT {
  const t = useT();
  return useCallback((key, values) => t(key, values), [t]);
}
