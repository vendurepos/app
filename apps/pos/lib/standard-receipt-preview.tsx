import { useMemo, useState, type JSX } from 'react';
import { Platform } from 'react-native';
import type { ReceiptData, ReceiptPaper } from '@tallyui/pos';
import { useDateLocale } from './language-setting';
import { dialogReceiptHtml } from './standard-receipt';
import { useAppT } from './use-app-t';

const MIN_HEIGHT = 480;

/** The print sheet previews the selected template's dialog HTML in a frame. Web only, null on native. */
export function StandardReceiptPreview({ receipt, paper, testID }: { receipt: ReceiptData; paper: ReceiptPaper | null; testID: string }): JSX.Element | null {
  const t = useAppT();
  const locale = useDateLocale();
  const html = useMemo(() => (Platform.OS === 'web' ? dialogReceiptHtml(receipt, locale, paper) : ''), [receipt, locale, paper]);
  const [height, setHeight] = useState(MIN_HEIGHT);
  if (Platform.OS !== 'web') return null;
  return <iframe srcDoc={html} data-testid={testID} title={t('vendurepos.receipt_preview.title')}
    style={{ width: '100%', height, border: 0, background: 'white' }}
    onLoad={({ currentTarget: frame }) => {
      const doc = frame.contentDocument;
      if (!doc) return;
      frame.style.height = `${MIN_HEIGHT}px`;
      const nextHeight = Math.max(MIN_HEIGHT, doc.documentElement.scrollHeight);
      // Restore the measured height even when the new receipt is as tall as the previous one.
      frame.style.height = `${nextHeight}px`;
      setHeight(nextHeight);
    }} />;
}
