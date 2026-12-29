// First: the demo build's simulated store must answer before the session loads or anything fetches.
import '../lib/demo/install';
import { installLogSinks } from '../lib/logging';
import '../global.css';
import { FontProvider, I18nProvider, ICON_SETS, IconSetProvider, resolveIconSet, ScaleProvider } from '../lib/first-screen';
import { PortalHost } from '@tallyui/primitives';
import { ScanHubProvider } from '@tallyui/pos';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { Platform } from 'react-native';
import { ScopedVariables, useUniwind } from 'uniwind';
import { loadAppFonts } from '../lib/app-fonts';
import { APP_CATALOGUES } from '../lib/app-strings';
import { useStoredFont } from '../lib/font-setting';
import { useStoredIcons } from '../lib/icon-setting';
import { dateLocale, useStoredLanguage } from '../lib/language-setting';
import { startLaterScreens } from '../lib/later-screens';
import { printInLightScheme } from '../lib/print-light';
import { useStoredScale } from '../lib/scale-setting';
import { SessionProvider } from '../lib/session-context';
import { statusBarStyle } from '../lib/status-bar-style';
import { useStackColors } from '../lib/theme-colors';
import { applyTheme, loadTheme } from '../lib/theme-setting';
import { liveScannerSettings, reportScannerError } from '../lib/device-scanner';
import { scannerProfileStore } from '../lib/scanner-profiles';

const scannerProfiles = scannerProfileStore();
const scannerSettings = liveScannerSettings();

// The money-path loggers write nowhere until a sink is installed.
installLogSinks();
// Apply this device's stored appearance before any screen renders.
const startTheme = loadTheme();
if (startTheme !== 'system') applyTheme(startTheme);

export default function RootLayout() {
  const font = useStoredFont();
  const icons = useStoredIcons();
  const language = useStoredLanguage();
  const scale = useStoredScale();
  const stackColors = useStackColors();
  const { theme } = useUniwind();
  useEffect(printInLightScheme, []);
  // Runs after the first screen shows, so the till, printing, payments and refunds are in memory before anyone needs
  // them, also when the network goes.
  useEffect(startLaterScreens, []);

  return (
    // The web uses TallyUI's root mirror.
    <ScaleProvider scale={scale} scope={Platform.OS === 'web' ? undefined : ScopedVariables}>
      <FontProvider font={font} loadFonts={loadAppFonts}>
        <IconSetProvider set={ICON_SETS[resolveIconSet(icons)]}>
          {/* TallyUI formats dates in the provider's locale, so it shares the app's till date locale (#897). Translations resolve through the base language. */}
          <I18nProvider locale={dateLocale(language)} resources={APP_CATALOGUES}>
            <SessionProvider>
              <ScanHubProvider profiles={scannerProfiles} settings={scannerSettings} onError={reportScannerError}>
                <StatusBar style={statusBarStyle(theme)} />
                <Stack screenOptions={stackColors} />
                {/* The one root host, after navigation: the register's panel, sheets and dialogs draw above every screen. */}
                <PortalHost />
              </ScanHubProvider>
            </SessionProvider>
          </I18nProvider>
        </IconSetProvider>
      </FontProvider>
    </ScaleProvider>
  );
}
