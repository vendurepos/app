import { useMemo, type JSX } from 'react';
import { Platform } from 'react-native';
import type { ReceiptData } from '@tallyui/pos';
import { useDateLocale } from './language-setting';
import { standardReceiptHtml } from './standard-receipt';
import { useAppT } from './use-app-t';

/** The print sheet's preview: the same HTML the dialog prints (standardReceiptHtml), in a frame. Web only; null on native. */
export function StandardReceiptPreview({ receipt, testID }: { receipt: ReceiptData; testID: string }): JSX.Element | null {
  const t = useAppT();
  const locale = useDateLocale();
  const html = useMemo(() => (Platform.OS === 'web' ? standardReceiptHtml(receipt, locale) : ''), [receipt, locale]);
  if (Platform.OS !== 'web') return null;
  return <iframe srcDoc={html} data-testid={testID} title={t('vendurepos.receipt_preview.title')} style={{ width: '100%', height: 480, border: 0, background: 'white' }} />;
}
