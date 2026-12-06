import { useEffect, useRef, useState, type JSX } from 'react';
import { Button, Card, CardContent, CardHeader, CardTitle, Input, InputField, Label, Text, VStack } from '@tallyui/components';
import { checkSearchFields, loadSearchFields, NO_SEARCH_FIELDS, parseFieldNames, saveSearchFields } from './search-fields';
import { sessionContext, type Session } from './session';

export function SearchFieldsSettings({ session }: { session: Session }): JSX.Element {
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
      setError('Enter up to 10 custom field names separated by commas, such as material, supplierCode.');
      return;
    }
    if (!product.length && !variant.length) {
      saveSearchFields(session, NO_SEARCH_FIELDS);
    } else {
      setChecking(true);
      const fields = { product, variant };
      let result;
      try {
        result = await checkSearchFields(sessionContext(session), fields);
      } catch {
        if (mounted.current) {
          setChecking(false);
          setError("Could not check the store's custom fields. Try again.");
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
      <CardHeader><CardTitle aria-level={2}>Product search</CardTitle></CardHeader>
      <CardContent>
        <VStack space="sm">
          <Text>{"Also search these custom fields of the store's products and variants. Separate names with commas, such as material, supplierCode."}</Text>
          <Label nativeID="search-fields-product-label">Product custom fields</Label>
          <Input><InputField testID="search-fields-product" value={productText} onChangeText={setProductText}
            accessibilityLabel="Product custom fields" accessibilityLabelledBy="search-fields-product-label" /></Input>
          <Label nativeID="search-fields-variant-label">Variant custom fields</Label>
          <Input><InputField testID="search-fields-variant" value={variantText} onChangeText={setVariantText}
            accessibilityLabel="Variant custom fields" accessibilityLabelledBy="search-fields-variant-label" /></Input>
          <Button testID="search-fields-save" disabled={checking} onPress={save}><Text>Save</Text></Button>
          {error !== '' && <Text testID="search-fields-error">{error}</Text>}
          {saved && <Text testID="search-fields-saved">Saved. The till downloads the catalogue again to read these fields.</Text>}
        </VStack>
      </CardContent>
    </Card>
  );
}
