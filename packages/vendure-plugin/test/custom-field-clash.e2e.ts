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
    for (const ours of own) {
      const { public: _, ...notPrivate } = ours;
      const otherType = `type 'float' instead of '${ours.type}'`;
      for (const [field, what] of [
        [{ ...ours, public: true }, 'public not set to false'], [notPrivate, 'public not set to false'],
        [{ ...ours, type: 'float' }, otherType], [{ ...notPrivate, type: 'float' }, `${otherType} and public not set to false`],
      ] as const) expect(() => configure(storeConfig(entity, [field])), JSON.stringify(field)).toThrow(refusal(`${entity}.${ours.name}`, what));
    }
  });

  it.each(lists)('f2: %s: a private field of our name, type, list, unique and readonly (false or left out), whatever its length and nullable, starts and stays the store\'s, next to its own public field', async (entity, own) => {
    const giftNote = { name: 'giftNote', type: 'string', public: true };
    for (const ours of own) {
      const theirs = { list: false, unique: false, readonly: false, ...ours, length: 99, nullable: false, label: [{ languageCode: LanguageCode.en, value: 'Theirs' }] };
      const fields = (await configure(storeConfig(entity, [theirs, giftNote]))).customFields[entity];
      expect(fields.filter(field => [ours.name, 'giftNote'].includes(field.name))).toEqual([theirs, giftNote]);
      expect(fields).toContain(theirs); // the same object
    }
  });

  it('f3: configured twice, each of our fields is there once', async () => {
    const { customFields } = await configure(await configure(mergeConfig(defaultConfig, {})));
    for (const [entity, own] of lists) expect(customFields[entity].map(field => field.name)).toEqual(own.map(field => field.name));
  });

  it('f4: bootstrap refuses a public tallySnapshot before it connects to the database', async () => {
    const config = pluginTestConfig({ dbConnectionOptions: { port: 1 }, customFields: { Order: [{ name: 'tallySnapshot', type: 'text', readonly: true, public: true }] } });
    await expect(bootstrap(config)).rejects.toThrow(refusal('Order.tallySnapshot', 'public not set to false'));
  });

  it.each(lists)('f5: %s: any of our fields with another list, unique or readonly stops the start (#1486)', (entity, own) => {
    for (const ours of own) for (const key of ['list', 'unique', 'readonly'] as const) {
      const flag = Boolean(ours[key]);
      expect(() => configure(storeConfig(entity, [{ ...ours, [key]: !flag }])), `${ours.name} ${key}`)
        .toThrow(refusal(`${entity}.${ours.name}`, `${key} ${!flag} instead of ${flag}`));
    }
  });

  it('f6: a private tallyClientOrderId that is not unique and not readonly stops the start, with both named, and one wrong in all five names them in order (#1486)', () => {
    expect(() => configure(storeConfig('Order', [{ name: 'tallyClientOrderId', type: 'string', public: false }])))
      .toThrow(refusal('Order.tallyClientOrderId', 'unique false instead of true and readonly false instead of true'));
    expect(() => configure(storeConfig('Order', [{ name: 'tallyClientOrderId', type: 'text', list: true }])))
      .toThrow(refusal('Order.tallyClientOrderId', "type 'text' instead of 'string' and public not set to false and list true instead of false and unique false instead of true and readonly false instead of true"));
  });
});
