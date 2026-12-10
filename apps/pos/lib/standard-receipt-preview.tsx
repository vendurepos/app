import { useMemo, type JSX } from 'react';
import { Platform } from 'react-native';
import type { ReceiptData } from '@tallyui/pos';
import { standardReceiptHtml } from './standard-receipt';

/** The print sheet's preview: the same HTML the dialog prints (standardReceiptHtml), in a frame. Web only; null on native. */
export function StandardReceiptPreview({ receipt, testID }: { receipt: ReceiptData; testID: string }): JSX.Element | null {
  const html = useMemo(() => (Platform.OS === 'web' ? standardReceiptHtml(receipt) : ''), [receipt]);
  if (Platform.OS !== 'web') return null;
  return <iframe srcDoc={html} data-testid={testID} title="Receipt preview" style={{ width: '100%', height: 480, border: 0, background: 'white' }} />;
}
