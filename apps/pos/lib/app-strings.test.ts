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
} as const;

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
    for (const [key, value] of Object.entries(APP_EN)) {
      if (!key.startsWith(prefix)) continue;
      expect(source).toContain(`'${key}'`);
      for (const literal of [`'${value}'`, `"${value}"`, `\`${value}\``, `>${value}<`]) expect(source).not.toContain(literal);
      const placeholder = value.indexOf('{');
      if (placeholder >= 10) expect(source).not.toContain(value.slice(0, placeholder));
    }
  }
});
