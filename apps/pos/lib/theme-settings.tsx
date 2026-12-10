import { useEffect, useState, type JSX } from 'react';
import { Platform, View } from 'react-native';
import { FONT_SETTINGS, TYPE_SETS, fontFamilyStyle } from '@tallyui/theme';
import {
  Card, CardContent, CardHeader, CardTitle, Text, ToggleGroup, ToggleGroupItem, VStack,
  CheckIcon, ICON_SETS, ICON_SETTINGS, IconSetProvider, resolveIconSet, SearchIcon, SettingsIcon, ShoppingCartIcon,
} from '@tallyui/components';
import { UI_SCALES, UI_THEMES } from '@tallyui/pos';
import { ALL_FONT_FAMILIES, loadAppFonts } from './app-fonts';
import { FONT_LABELS, loadFont, saveFont } from './font-setting';
import { ICON_LABELS, loadIcons, saveIcons } from './icon-setting';
import { loadScale, saveScale } from './scale-setting';
import { applyTheme, loadTheme, saveTheme } from './theme-setting';
import { useAppT } from './use-app-t';

export function ThemeSettings(): JSX.Element {
  const t = useAppT();
  const [theme, setTheme] = useState(() => loadTheme());
  const [scale, setScale] = useState(() => loadScale());
  const [font, setFont] = useState(() => loadFont());
  const [icons, setIcons] = useState(() => loadIcons());
  useEffect(() => { loadAppFonts(ALL_FONT_FAMILIES).catch(() => undefined); }, []);
  return (
    <Card className="w-full max-w-[420px]">
      <CardHeader><CardTitle aria-level={2}>{t('vendurepos.settings_appearance.title')}</CardTitle></CardHeader>
      <CardContent>
        <VStack space="lg">
          <Text>{t('vendurepos.settings_appearance.help')}</Text>
          <ToggleGroup type="single" className="flex-wrap justify-start" accessibilityLabel={t('vendurepos.settings_appearance.theme')} testID="theme"
            value={theme} onValueChange={(value) => {
              if (value === '') return;
              const theme = UI_THEMES.find((theme) => theme === value)!;
              saveTheme(theme);
              applyTheme(theme);
              setTheme(theme);
            }}>
            {UI_THEMES.map((item) => (
              <ToggleGroupItem key={item} value={item} testID={`theme-${item}`} className={item === theme ? 'bg-secondary' : undefined}>
                <Text>{item === 'system' ? t('vendurepos.settings_appearance.theme_system') : item === 'light' ? t('vendurepos.settings_appearance.theme_light') : t('vendurepos.settings_appearance.theme_dark')}</Text>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <Text>{t('vendurepos.settings_appearance.scale_help')}</Text>
          <ToggleGroup type="single" className="flex-wrap justify-start" accessibilityLabel={t('vendurepos.settings_appearance.scale')} testID="scale"
            value={scale} onValueChange={(value) => {
              if (value === '') return;
              const scale = UI_SCALES.find((scale) => scale === value)!;
              saveScale(scale);
              setScale(scale);
            }}>
            {UI_SCALES.map((item) => (
              <ToggleGroupItem key={item} value={item} testID={`scale-${item}`} className={item === scale ? 'bg-secondary' : undefined}>
                <Text>{item === 'auto' ? t('vendurepos.settings_appearance.scale_auto') : item === 'compact' ? t('vendurepos.settings_appearance.scale_compact') : item === 'regular' ? t('vendurepos.settings_appearance.scale_regular') : t('vendurepos.settings_appearance.scale_spacious')}</Text>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <Text testID="font-help">{t('vendurepos.settings_appearance.font_help')}</Text>
          <ToggleGroup type="single" className="flex-wrap justify-start" accessibilityLabel={t('vendurepos.settings_appearance.font')} testID="font"
            value={font} onValueChange={(value) => {
              if (value === '') return;
              const id = FONT_SETTINGS.find((id) => id === value)!;
              saveFont(id);
              setFont(id);
            }}>
            {FONT_SETTINGS.map((id) => (
              <ToggleGroupItem key={id} value={id} testID={`font-${id}`} className={id === font ? 'bg-secondary' : undefined}>
                <Text style={id === 'auto' ? undefined : fontFamilyStyle(TYPE_SETS[id].body, Platform.OS === 'web')}>{FONT_LABELS[id]}</Text>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <Text testID="icons-help">{t('vendurepos.settings_appearance.icons_help')}</Text>
          <ToggleGroup type="single" className="flex-wrap justify-start" accessibilityLabel={t('vendurepos.settings_appearance.icons')} testID="icons"
            value={icons} onValueChange={(value) => {
              if (value === '') return;
              const id = ICON_SETTINGS.find((id) => id === value)!;
              saveIcons(id);
              setIcons(id);
            }}>
            {ICON_SETTINGS.map((id) => (
              <ToggleGroupItem key={id} value={id} testID={`icons-${id}`} className={`h-auto py-1${id === icons ? ' bg-secondary' : ''}`}>
                <Text>{ICON_LABELS[id]}</Text>
                <IconSetProvider set={ICON_SETS[resolveIconSet(id)]}>
                  <View testID={`icons-${id}-samples`} className="flex-row gap-2">
                    <ShoppingCartIcon size={16} className="text-foreground" />
                    <SearchIcon size={16} className="text-foreground" />
                    <SettingsIcon size={16} className="text-foreground" />
                    <CheckIcon size={16} className="text-foreground" />
                  </View>
                </IconSetProvider>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </VStack>
      </CardContent>
    </Card>
  );
}
