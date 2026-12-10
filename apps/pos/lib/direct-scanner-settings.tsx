import { Platform, View } from 'react-native';
import { Button, SettingsRow, Text } from '@tallyui/components';
import { useDeviceScanControls } from '@tallyui/pos';
import { clearScannerError, useScannerError } from './device-scanner';
import { forgetScannerProfiles } from './scanner-profiles';
import { useAppT } from './use-app-t';

export function DirectScannerSettings() {
  const t = useAppT();
  const { hid, serial } = useDeviceScanControls();
  const message = useScannerError();
  return <>
    <Text testID="direct-scanner" className="font-semibold">{t('vendurepos.settings_direct_scanner.title')}</Text>
    <Text>{t('vendurepos.settings_direct_scanner.help')}</Text>
    {([
      { id: 'hid', label: t('vendurepos.settings_direct_scanner.hid'), type: 'hid-pos', control: hid },
      { id: 'serial', label: t('vendurepos.settings_direct_scanner.serial'), type: 'usb-serial', control: serial },
    ] as const).map(({ id, label, type, control }) => control.available && <SettingsRow key={id} label={label}
      action={<View className="flex-row items-center gap-3">
        <Text className="text-sm text-muted-foreground" testID={`direct-scanner-${id}-status`}>{control.connected ? t('vendurepos.settings_direct_scanner.connected') : t('vendurepos.settings_direct_scanner.not_connected')}</Text>
        {control.connected
          ? <Button testID={`direct-scanner-${id}-disconnect`} onPress={async () => {
            await control.disconnect(); forgetScannerProfiles([type]);
          }}><Text>{t('vendurepos.settings_direct_scanner.disconnect')}</Text></Button>
          : <Button testID={`direct-scanner-${id}-connect`} onPress={() => {
            clearScannerError(); void control.connect();
          }}><Text>{t('vendurepos.settings_direct_scanner.connect')}</Text></Button>}
      </View>} />)}
    {!hid.available && !serial.available && <Text testID="direct-scanner-unsupported">{Platform.OS === 'web'
      ? t('vendurepos.settings_direct_scanner.unsupported_web')
      : t('vendurepos.settings_direct_scanner.unsupported_native')}</Text>}
    {message !== null && <Text testID="direct-scanner-error">{t('vendurepos.settings_direct_scanner.error', { message })}</Text>}
  </>;
}
