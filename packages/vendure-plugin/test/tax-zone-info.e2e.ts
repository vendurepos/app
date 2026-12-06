import { AddressBasedTaxZoneStrategy, DefaultTaxZoneStrategy, type Channel, type Order, type RequestContext, type Zone } from '@vendure/core';
import { describe, expect, it } from 'vitest';
import { shippingOutside, taxZoneStrategyKind } from '../src/service/tax-zone-info';

describe('taxZoneStrategyKind', () => {
  class OwnDefault extends DefaultTaxZoneStrategy {}
  class OwnAddress extends AddressBasedTaxZoneStrategy {}
  it.each([
    [new DefaultTaxZoneStrategy(), 'default'], [new AddressBasedTaxZoneStrategy(), 'address'],
    [new OwnDefault(), 'custom'], [new OwnAddress(), 'custom'], [undefined, 'custom'],
  ] as const)('classifies %o as %s', (strategy, expected) => {
    expect(taxZoneStrategyKind(strategy)).toBe(expected);
  });
});

describe('shippingOutside', () => {
  const country = (code: string) => ({ code, type: 'country' });
  const zone = (id: number, name: string, ...members: { code: string; type: string }[]) => ({ id, name, members }) as unknown as Zone;
  const denmark = zone(1, 'Denmark', country('DK'));
  const germany = zone(2, 'Germany', country('DE'));
  const overlap = zone(1, 'Denmark', country('DK'), country('DE'));
  const nordics = zone(3, 'Nordics', country('DK'), country('SE'));
  const outside = (zones: Zone[], defaultTaxZone: Zone | undefined) => shippingOutside({} as RequestContext, new AddressBasedTaxZoneStrategy(),
    zones, { defaultTaxZone } as unknown as Channel);

  it('lists DE, but not DK in the default zone', async () => {
    expect(await outside([denmark, germany], denmark)).toEqual(['DE']);
  });

  it('lists every member code, without throwing, when the channel has no default tax zone', async () => {
    expect(await outside([denmark, germany], undefined)).toEqual(['DE', 'DK']);
  });

  it('resolves a shared code to whichever zone Vendure puts first', async () => {
    expect(await outside([germany, overlap], overlap)).toEqual(['DE']);
    expect(await outside([overlap, germany], overlap)).toEqual([]);
  });

  it('lists the shared DK but not SE when Nordics is the default and Denmark is first', async () => {
    expect(await outside([denmark, nordics], nordics)).toEqual(['DK']);
  });

  it('includes province codes as well as countries, sorted', async () => {
    const mixed = zone(2, 'Germany', { code: 'XX', type: 'province' }, country('DE'));
    expect(await outside([denmark, mixed], denmark)).toEqual(['DE', 'XX']);
  });
});

describe('AddressBasedTaxZoneStrategy (installed @vendure/core) reads only the shipping address', () => {
  const denmark = { id: 1, name: 'Denmark', members: [{ code: 'DK', type: 'country' }] } as unknown as Zone;
  const germany = { id: 2, name: 'Germany', members: [{ code: 'DE', type: 'country' }] } as unknown as Zone;

  it.each([
    ['(p1) billing DE, shipping DK resolves to Denmark', 'DE', { countryCode: 'DK' }, denmark],
    ['(p2) billing DK, shipping DE resolves to Germany', 'DK', { countryCode: 'DE' }, germany],
    ['(p3) billing DE, no shipping country resolves to Denmark', 'DE', {}, denmark],
    ['(p4) billing DE, shipping FR resolves to Denmark', 'DE', { countryCode: 'FR' }, denmark],
  ] as const)('%s', async (_name, billingCountry, shippingAddress, expected) => {
    const order = { code: 'T1', billingAddress: { countryCode: billingCountry }, shippingAddress } as unknown as Order;
    const resolved = await new AddressBasedTaxZoneStrategy().determineTaxZone(
      {} as RequestContext, [denmark, germany], { defaultTaxZone: denmark } as unknown as Channel, order);
    expect(resolved).toBe(expected);
  });
});
