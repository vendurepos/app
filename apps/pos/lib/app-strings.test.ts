import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { APP_CATALOGUES, APP_EN } from './app-strings';

vi.mock('@tallyui/components', () => ({ useT: () => (key: string) => key }));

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

it('the sign-in screen reads every sign_in key and hard-codes none of its English', () => {
  const source = readFileSync(resolve(__dirname, '../app/sign-in.tsx'), 'utf8');
  for (const [key, value] of Object.entries(APP_EN)) {
    if (!key.startsWith('vendurepos.sign_in.')) continue;
    expect(source).toContain(`'${key}'`);
    expect(source).not.toContain(`'${value}'`);
    expect(source).not.toContain(`>${value}<`);
  }
});
