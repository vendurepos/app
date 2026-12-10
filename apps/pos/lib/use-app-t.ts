import { useT } from '@tallyui/components';
import { useCallback } from 'react';
import type { AppPluralKey, AppStringKey, AppT } from './app-strings';

export function useAppT(): AppT {
  const t = useT();
  return useCallback((key: AppStringKey | AppPluralKey, values?: Record<string, string | number>) => t(key, values), [t]);
}
