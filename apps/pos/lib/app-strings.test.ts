import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { APP_CATALOGUES, APP_EN } from './app-strings';

const SOURCES = {
  'vendurepos.sign_in.': '../app/sign-in.tsx',
  'vendurepos.sign_in_error.': './sign-in.ts',
  'vendurepos.settings_language.': './language-settings.tsx',
  'vendurepos.settings_general.': '../components/settings-panel.tsx',
  'vendurepos.settings_sections.': './settings-sections.ts',
  'vendurepos.settings_register.': '../components/settings-panel.tsx',
  'vendurepos.settings_common.': '../components/settings-panel.tsx',
  'vendurepos.settings_barcode.': '../components/settings-panel.tsx',
  'vendurepos.settings_printing.': '../components/settings-panel.tsx',
  'vendurepos.settings_display.': '../components/settings-panel.tsx',
  'vendurepos.settings_cart.': './cart-side-settings.tsx',
  'vendurepos.settings_register_choice.': './register-choice-settings.tsx',
  'vendurepos.settings_products.': './tile-size-settings.tsx',
  'vendurepos.settings_search_fields.': './search-fields-settings.tsx',
  'vendurepos.settings_scanner_extras.': './scanner-extra-settings.tsx',
  'vendurepos.settings_direct_scanner.': './direct-scanner-settings.tsx',
  'vendurepos.settings_scanner_test.': './scanner-test-area.tsx',
  'vendurepos.settings_card_readers.': './card-reader-settings.tsx',
} as const;

/** A segment of English as a pattern that does not match inside an identifier, so `setVariationsStyle` holds no `Variations`. */
function segmentPattern(segment: string): RegExp {
  const escaped = segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(?<![\\w$])' + escaped + '(?!\\w)');
}

it('every app key sits under vendurepos. and has non-empty English', () => {
  for (const [key, value] of Object.entries(APP_EN)) {
    expect(key).toMatch(/^vendurepos\.[a-z_]+\.[a-z_]+$/);
    expect(typeof value).toBe('string');
    expect(value.length).toBeGreaterThan(0);
    expect(value).toBe(value.trim());
  }
});

it('the root catalogue is the English one, and English only', () => {
  expect(Object.keys(APP_CATALOGUES)).toEqual(['en']);
  expect(APP_CATALOGUES.en).toBe(APP_EN);
});

it('each screen reads its own keys and hard-codes none of their English', () => {
  for (const key of Object.keys(APP_EN)) {
    expect(Object.keys(SOURCES).filter(prefix => key.startsWith(prefix)), key).toHaveLength(1);
  }
  for (const [prefix, path] of Object.entries(SOURCES)) {
    const source = readFileSync(resolve(__dirname, path), 'utf8');
    // Comments removed (a // after a colon stays, so https:// survives).
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    // JSX text split over lines: newline runs become one space, then no space hugs a tag edge.
    const flat = code.replace(/\s*\n\s*/g, ' ').replace(/>\s+/g, '>').replace(/\s+</g, '<');
    for (const [key, value] of Object.entries(APP_EN)) {
      if (!key.startsWith(prefix)) continue;
      // Section labels are data read by the panel; every other key is read through t(.
      if (prefix === 'vendurepos.settings_sections.') expect(source, key).toContain(`labelKey: '${key}'`);
      else expect(code, key).toMatch(new RegExp(`\\bt\\(\\s*'${key.replace(/\./g, '\\.')}'`));
      for (const literal of [`'${value}'`, `"${value}"`, `\`${value}\``, `>${value}<`, `'${value.replace(/'/g, "\\'")}'`]) expect(source, key).not.toContain(literal);
      expect(flat, key).not.toContain(`>${value}<`);
      for (const segment of value.split(/\{\w+\}/).map(part => part.trim())) {
        if (segment.length < 10) continue;
        const re = segmentPattern(segment);
        expect(code, key).not.toMatch(re);
        expect(flat, key).not.toMatch(re);
      }
      const entity = value.replace(/'/g, '&apos;');
      if (entity !== value) {
        expect(flat, key).not.toContain(`>${entity}<`);
        for (const segment of entity.split(/\{\w+\}/).map(part => part.trim())) {
          if (segment.length < 10) continue;
          const re = segmentPattern(segment);
          expect(code, key).not.toMatch(re);
          expect(flat, key).not.toMatch(re);
        }
      }
    }
  }
});

it('a segment inside an identifier is not hard-coded English, but the same words as text are', () => {
  expect('setVariationsStyle(x)').not.toMatch(segmentPattern('Variations'));
  expect('<Text>Variations</Text>').toMatch(segmentPattern('Variations'));
  expect("'Sort products by'").toMatch(segmentPattern('Sort products by'));
  expect('Sort products by${x}').toMatch(segmentPattern('Sort products by'));
});
