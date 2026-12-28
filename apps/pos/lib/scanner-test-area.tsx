import { useEffect, useState, type JSX } from 'react';
import { Platform, View } from 'react-native';
import { Label, Text } from '@tallyui/components';
import type { AppT } from './app-strings';
import { useWedgeScanner } from './use-wedge-scanner';
import { useAppT } from './use-app-t';

/**
 * One keydown as the test area logs it: the key, then the gap since the key before. Each gap in a scan must be below
 * the till's setting (24 ms by default). The first key has no gap, so only its label shows.
 */
export function describeKey(key: string, gapMs: number, t: AppT): string {
  // DOM key values with a name of their own; any other key shows as itself in quotes.
  const named: Record<string, string> = { Enter: t('vendurepos.settings_scanner_test.key_enter'), ' ': t('vendurepos.settings_scanner_test.key_space') };
  const label = Object.hasOwn(named, key) ? named[key] : t('vendurepos.settings_scanner_test.key_char', { char: key });
  return Number.isFinite(gapMs) ? t('vendurepos.settings_scanner_test.key_gap', { label, ms: String(Math.round(gapMs)) }) : label;
}

/**
 * Settings › Scanner's test area, as WCPOS v2's Barcode Scanning Test: the last key the scanner sent and the code the
 * till's own detector (the same affixes, shortest length and sounds) found in it. Web only, as the wedge listener is.
 */
export function ScannerTestArea(): JSX.Element | null {
  const t = useAppT();
  const [lastKey, setLastKey] = useState<{ key: string; gapMs: number } | null>(null);
  const [code, setCode] = useState<string | null>(null);
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    let lastAt = -Infinity;
    function onKeyDown(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      // Keys typed into a field (the prefix, say) are the typist's, as the detector takes them.
      if (target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.isContentEditable) return;
      if (event.key === 'Shift') return;
      setLastKey({ key: event.key, gapMs: event.timeStamp - lastAt });
      lastAt = event.timeStamp;
    }
    // On window and before the detector's listener there, which stops a scan's keys for every later one.
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);
  useWedgeScanner((detected) => {
    setCode(detected);
    return true;
  });
  if (Platform.OS !== 'web') return null;
  return <View className="gap-2 border-t border-border pt-3">
    <Text role="heading" aria-level={3} className="font-semibold">{t('vendurepos.settings_scanner_test.title')}</Text>
    <Text className="text-sm text-muted-foreground">{t('vendurepos.settings_scanner_test.help')}</Text>
    <Label>{t('vendurepos.settings_scanner_test.last_key')}</Label>
    <View className="rounded-md border border-border bg-muted px-3 py-2">
      <Text testID="scanner-test-key">{lastKey ? describeKey(lastKey.key, lastKey.gapMs, t) : t('vendurepos.settings_scanner_test.none_yet')}</Text>
    </View>
    <Label>{t('vendurepos.settings_scanner_test.detected')}</Label>
    <View className="rounded-md border border-border bg-muted px-3 py-2">
      <Text testID="scanner-test-code">{code ?? t('vendurepos.settings_scanner_test.none_yet')}</Text>
    </View>
  </View>;
}
