import { expect, it } from 'vitest';
import { APP_EN } from './app-strings';
import { settingsSections } from './settings-sections';

it("lists v2's sections with the till's own Register and Sync log", () => {
  const sections = settingsSections({ printing: true, customerDisplay: false, cardReaders: false });
  expect(sections.map(s => s.id)).toEqual(['general', 'tax', 'register', 'printing', 'barcode', 'theme', 'sync-log']);
  expect(sections.map(s => APP_EN[s.labelKey])).toEqual(['General', 'Tax', 'Register', 'Printing', 'Barcode scanning', 'Theme', 'Sync log']);
});

it('leaves Printing out where the till cannot print', () => {
  expect(settingsSections({ printing: false, customerDisplay: false, cardReaders: false }).map(s => s.id)).toEqual(['general', 'tax', 'register', 'barcode', 'theme', 'sync-log']);
});

it('lists Customer display after Printing only where the store advertises one, on the web and on native', () => {
  const web = settingsSections({ printing: true, customerDisplay: true, cardReaders: false });
  expect(web.map(s => s.id)).toEqual(['general', 'tax', 'register', 'printing', 'customer-display', 'barcode', 'theme', 'sync-log']);
  expect(APP_EN[web.find(s => s.id === 'customer-display')!.labelKey]).toBe('Customer display');
  expect(settingsSections({ printing: false, customerDisplay: true, cardReaders: false }).map(s => s.id))
    .toEqual(['general', 'tax', 'register', 'customer-display', 'barcode', 'theme', 'sync-log']);
});

it('t1: lists Card readers immediately after Barcode scanning with or without Printing', () => {
  for (const printing of [true, false]) {
    const sections = settingsSections({ printing, customerDisplay: false, cardReaders: true });
    const barcode = sections.findIndex(section => section.id === 'barcode');
    expect(barcode).toBeGreaterThanOrEqual(0);
    expect(sections[barcode + 1]).toEqual({ id: 'card-readers', labelKey: 'vendurepos.settings_sections.card_readers' });
  }
});
