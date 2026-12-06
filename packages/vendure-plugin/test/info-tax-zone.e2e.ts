import { AddressBasedTaxZoneStrategy, DefaultTaxZoneStrategy } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TaxZoneStrategyKind } from '../src/service/tax-zone-info';
import { createPluginTestEnvironment } from './env';

// Places a sale exactly as its parent, but is not the class /info can describe, so it may read the address.
class OwnZone extends DefaultTaxZoneStrategy {}
class OwnAddressZone extends AddressBasedTaxZoneStrategy {}

// env.ts's default tax zone, Denmark, has one member: the country DK.
const cases: Array<[string, Parameters<typeof createPluginTestEnvironment>[0], boolean, TaxZoneStrategyKind]> = [
  ['the default tax zone strategy', {}, false, 'default'],
  ['AddressBasedTaxZoneStrategy', { taxOptions: { taxZoneStrategy: new AddressBasedTaxZoneStrategy() } }, true, 'address'],
  ['a subclass of DefaultTaxZoneStrategy', { taxOptions: { taxZoneStrategy: new OwnZone() } }, true, 'custom'],
  ['a subclass of AddressBasedTaxZoneStrategy', { taxOptions: { taxZoneStrategy: new OwnAddressZone() } }, true, 'custom'],
];

for (const [name, override, byAddress, strategy] of cases) {
  describe(`GET /tally/v1/info taxZone with ${name}`, () => {
    const environment = createPluginTestEnvironment(override);
    const { server, adminClient } = environment;
    beforeAll(() => environment.init());
    afterAll(() => server.destroy());

    async function taxZone() {
      const response = await fetch(`${await server.app.getUrl()}/tally/v1/info`, {
        headers: { Authorization: `Bearer ${adminClient.getAuthToken()}` },
      });
      expect(response.status).toBe(200);
      return (await response.json()).taxZone;
    }

    it(`advertises byAddress ${byAddress} and the default zone's countries`, async () => {
      expect(await taxZone()).toEqual({ byAddress, countries: ['DK'], strategy,
        ...(strategy === 'address' ? { shippingOutside: ['DE'] } : {}) });
    });

    if (byAddress) return;
    it('lists a country added to the default tax zone on the next read, sorted', async () => {
      expect(await taxZone()).toEqual({ byAddress, countries: ['DK'], strategy: 'default' });
      const { activeChannel, countries } = await adminClient.query<{
        activeChannel: { defaultTaxZone: { id: string } }; countries: { items: Array<{ id: string; code: string }> };
      }>(parse(`query { activeChannel { defaultTaxZone { id } } countries { items { id code } } }`));
      await adminClient.query(parse(`mutation AddMember($zoneId: ID!, $memberIds: [ID!]!) {
        addMembersToZone(zoneId: $zoneId, memberIds: $memberIds) { id }
      }`), { zoneId: activeChannel.defaultTaxZone.id, memberIds: [countries.items.find(country => country.code === 'DE')!.id] });
      expect(await taxZone()).toEqual({ byAddress, countries: ['DE', 'DK'], strategy: 'default' });
    });

    it("lists the channel's default zone, not the first zone", async () => {
      const { activeChannel, zones } = await adminClient.query<{
        activeChannel: { id: string; defaultTaxZone: { id: string } }; zones: { items: Array<{ id: string; name: string }> };
      }>(parse(`query { activeChannel { id defaultTaxZone { id } } zones { items { id name } } }`));
      const setDefaultZone = async (defaultTaxZoneId: string) => {
        const { updateChannel } = await adminClient.query<{ updateChannel: { __typename: string; errorCode?: string } }>(
          parse(`mutation SetZone($input: UpdateChannelInput!) {
            updateChannel(input: $input) { __typename ... on Channel { id } ... on ErrorResult { errorCode message } }
          }`), { input: { id: activeChannel.id, defaultTaxZoneId } });
        expect(updateChannel).toMatchObject({ __typename: 'Channel' });
      };
      await setDefaultZone(zones.items.find(zone => zone.name === 'Germany')!.id);
      try {
        expect(await taxZone()).toEqual({ byAddress, countries: ['DE'], strategy: 'default' });
      } finally {
        await setDefaultZone(activeChannel.defaultTaxZone.id);
      }
    });
  });
}
