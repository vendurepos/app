import { bootstrap, defaultConfig, LanguageCode, mergeConfig, type CustomFieldConfig } from '@vendure/core';
import { getConfigurationFunction } from '@vendure/core/dist/plugin/plugin-metadata';
import { describe, expect, it } from 'vitest';
import { TallyPosPlugin } from '../src';
import { channelCustomFields, orderCustomFields, orderLineCustomFields } from '../src/config/custom-fields';
import { pluginTestConfig } from './env';

describe('a store that declares a custom field with one of our names (#1452)', () => {
  const lists: Array<['Channel' | 'Order' | 'OrderLine', CustomFieldConfig[]]> = [['Channel', channelCustomFields], ['Order', orderCustomFields], ['OrderLine', orderLineCustomFields]];
  const configure = getConfigurationFunction(TallyPosPlugin)!;
  const storeConfig = (entity: string, fields: object[]) => mergeConfig(defaultConfig, { customFields: { [entity]: fields as CustomFieldConfig[] } });
  const refusal = (field: string, what: string) => new Error(`TallyPosPlugin cannot start: customFields.${field} is a field of this plugin, but your Vendure config also declares it, with ${what}. Remove your field or give it another name.`);

  it.each(lists)('f1: %s: any of our names, not private or of another type, stops the start', (entity, own) => {
    for (const { name, type } of own) {
      const otherType = `type 'float' instead of '${type}'`;
      for (const [field, what] of [
        [{ name, type, public: true }, 'public not set to false'], [{ name, type }, 'public not set to false'],
        [{ name, type: 'float', public: false }, otherType], [{ name, type: 'float' }, `${otherType} and public not set to false`],
      ] as const) expect(() => configure(storeConfig(entity, [field])), JSON.stringify(field)).toThrow(refusal(`${entity}.${name}`, what));
    }
  });

  it.each(lists)('f2: %s: a private field of our name and type starts and stays the store\'s, next to its own public field', async (entity, own) => {
    const giftNote = { name: 'giftNote', type: 'string', public: true };
    for (const { name, type } of own) {
      const theirs = { name, type, public: false, label: [{ languageCode: LanguageCode.en, value: 'Theirs' }] };
      const fields = (await configure(storeConfig(entity, [theirs, giftNote]))).customFields[entity];
      expect(fields.filter(field => [name, 'giftNote'].includes(field.name))).toEqual([theirs, giftNote]);
      expect(fields).toContain(theirs); // the same object
    }
  });

  it('f3: configured twice, each of our fields is there once', async () => {
    const { customFields } = await configure(await configure(mergeConfig(defaultConfig, {})));
    for (const [entity, own] of lists) expect(customFields[entity].map(field => field.name)).toEqual(own.map(field => field.name));
  });

  it('f4: bootstrap refuses a public tallySnapshot before it connects to the database', async () => {
    const config = pluginTestConfig({ dbConnectionOptions: { port: 1 }, customFields: { Order: [{ name: 'tallySnapshot', type: 'text', public: true }] } });
    await expect(bootstrap(config)).rejects.toThrow(refusal('Order.tallySnapshot', 'public not set to false'));
  });
});
