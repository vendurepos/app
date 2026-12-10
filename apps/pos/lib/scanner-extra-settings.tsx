import { useState, type JSX } from 'react';
import { Platform } from 'react-native';
import { Input, InputField, Label, SettingsRow, Switch, Text } from '@tallyui/components';
import { loadScannerAffixes, loadScanSounds, saveScannerAffixes, saveScanSounds } from './scanner-settings';
import { ScannerTestArea } from './scanner-test-area';
import { DirectScannerSettings } from './direct-scanner-settings';
import { useAppT } from './use-app-t';

/** Settings › Scanner: the prefix and suffix taken off each scan, and scan sounds. */
export function ScannerExtraSettings(): JSX.Element {
  const t = useAppT();
  const [affixes, setAffixes] = useState(() => loadScannerAffixes());
  const [sounds, setSounds] = useState(() => loadScanSounds());
  return <>
    <Label nativeID="scanner-prefix-label">{t('vendurepos.settings_scanner_extras.prefix')}</Label>
    <Input><InputField testID="scanner-prefix" accessibilityLabelledBy="scanner-prefix-label"
      maxLength={8} autoCapitalize="none" autoCorrect={false} value={affixes.prefix} onChangeText={(prefix) => {
        const next = { ...affixes, prefix };
        saveScannerAffixes(next);
        setAffixes(next);
      }} /></Input>
    <Label nativeID="scanner-suffix-label">{t('vendurepos.settings_scanner_extras.suffix')}</Label>
    <Input><InputField testID="scanner-suffix" accessibilityLabelledBy="scanner-suffix-label"
      maxLength={8} autoCapitalize="none" autoCorrect={false} value={affixes.suffix} onChangeText={(suffix) => {
        const next = { ...affixes, suffix };
        saveScannerAffixes(next);
        setAffixes(next);
      }} /></Input>
    <Text>{t('vendurepos.settings_scanner_extras.affix_help')}</Text>
    {Platform.OS === 'web' && <>
      <SettingsRow label={t('vendurepos.settings_scanner_extras.sounds')} description={t('vendurepos.settings_scanner_extras.sounds_help')}
        action={<Switch testID="scan-sounds-toggle" accessibilityLabel={t('vendurepos.settings_scanner_extras.sounds')} checked={sounds}
          onCheckedChange={(on) => { saveScanSounds(on); setSounds(on); }} />} />
    </>}
    <DirectScannerSettings />
    <ScannerTestArea />
  </>;
}
