import { useState, type JSX } from 'react';
import { Card, CardContent, CardHeader, CardTitle, Label, Text, ToggleGroup, ToggleGroupItem, VStack } from '@tallyui/components';
import { LANGUAGES, loadLanguage, saveLanguage } from './language-setting';

/** Settings › General: v2's Localization › Language (CHECKLIST 9.3), kept on this device. */
export function LanguageSettings(): JSX.Element {
  const [language, setLanguage] = useState(() => loadLanguage());
  return (
    <Card className="w-full max-w-[420px]">
      <CardHeader><CardTitle aria-level={2}>Localization</CardTitle></CardHeader>
      <CardContent>
        <VStack space="sm">
          <Label nativeID="language-label">Language</Label>
          <ToggleGroup type="single" className="flex-wrap justify-start" accessibilityLabel="Language" testID="language"
            value={language} onValueChange={(value) => {
              if (value === '') return;
              const { code } = LANGUAGES.find(({ code }) => code === value)!;
              saveLanguage(code);
              setLanguage(code);
            }}>
            {LANGUAGES.map(({ code, label }) => (
              <ToggleGroupItem key={code} value={code} testID={`language-${code}`} className={code === language ? 'bg-secondary' : undefined}>
                <Text>{label}</Text>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <Text className="text-sm text-muted-foreground" testID="language-help">The language of the app on this device. English is the only one for now.</Text>
        </VStack>
      </CardContent>
    </Card>
  );
}
