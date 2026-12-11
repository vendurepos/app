import { useEffect, useRef, useState, type JSX } from 'react';
import { Button, Card, CardContent, CardHeader, CardTitle, Input, InputField, Label, Text, VStack } from '@tallyui/components';
import { checkSearchFields, loadSearchFields, NO_SEARCH_FIELDS, parseFieldNames, saveSearchFields } from './search-fields';
import { sessionContext, type Session } from './session';
import { useAppT } from './use-app-t';

export function SearchFieldsSettings({ session }: { session: Session }): JSX.Element {
  const t = useAppT();
  const [initial] = useState(() => loadSearchFields(session));
  const [productText, setProductText] = useState(initial.product.join(', '));
  const [variantText, setVariantText] = useState(initial.variant.join(', '));
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function save() {
    setError('');
    setSaved(false);
    const product = parseFieldNames(productText);
    const variant = parseFieldNames(variantText);
    if (!product || !variant) {
      setError(t('vendurepos.settings_search_fields.invalid'));
      return;
    }
    if (!product.length && !variant.length) {
      saveSearchFields(session, NO_SEARCH_FIELDS);
    } else {
      setChecking(true);
      const fields = { product, variant };
      let result;
      try {
        result = await checkSearchFields(sessionContext(session), fields, t);
      } catch {
        if (mounted.current) {
          setChecking(false);
          setError(t('vendurepos.settings_search_fields.check_failed'));
        }
        return;
      }
      if (!mounted.current) return;
      setChecking(false);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      saveSearchFields(session, fields);
    }
    setSaved(true);
  }

  return (
    <Card className="w-full max-w-[420px]">
      <CardHeader><CardTitle aria-level={2}>{t('vendurepos.settings_search_fields.title')}</CardTitle></CardHeader>
      <CardContent>
        <VStack space="sm">
          <Text>{t('vendurepos.settings_search_fields.help')}</Text>
          <Label nativeID="search-fields-product-label">{t('vendurepos.settings_search_fields.product')}</Label>
          <Input><InputField testID="search-fields-product" value={productText} onChangeText={setProductText}
            accessibilityLabel={t('vendurepos.settings_search_fields.product')} accessibilityLabelledBy="search-fields-product-label" /></Input>
          <Label nativeID="search-fields-variant-label">{t('vendurepos.settings_search_fields.variant')}</Label>
          <Input><InputField testID="search-fields-variant" value={variantText} onChangeText={setVariantText}
            accessibilityLabel={t('vendurepos.settings_search_fields.variant')} accessibilityLabelledBy="search-fields-variant-label" /></Input>
          <Button testID="search-fields-save" disabled={checking} onPress={save}><Text>{t('vendurepos.settings_common.save')}</Text></Button>
          {error !== '' && <Text testID="search-fields-error">{error}</Text>}
          {saved && <Text testID="search-fields-saved">{t('vendurepos.settings_search_fields.saved')}</Text>}
        </VStack>
      </CardContent>
    </Card>
  );
}
