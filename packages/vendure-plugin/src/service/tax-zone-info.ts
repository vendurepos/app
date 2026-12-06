import { AddressBasedTaxZoneStrategy, DefaultTaxZoneStrategy, idsAreEqual, type Channel, type Order, type RequestContext, type TaxZoneStrategy, type Zone } from '@vendure/core';
/**
 * 5.2a: false only for exactly Vendure's DefaultTaxZoneStrategy (the channel's default zone, whatever the address),
 * by constructor and never `instanceof`: a subclass or a custom strategy may read the order's address.
 */
export function taxesByAddress(strategy: TaxZoneStrategy | undefined): boolean {
  return strategy?.constructor !== DefaultTaxZoneStrategy;
}

export type TaxZoneStrategyKind = 'default' | 'address' | 'custom';

/** Names only the exact stock strategies: a subclass can decide the zone differently. */
export function taxZoneStrategyKind(strategy: TaxZoneStrategy | undefined): TaxZoneStrategyKind {
  if (strategy?.constructor === DefaultTaxZoneStrategy) return 'default';
  if (strategy?.constructor === AddressBasedTaxZoneStrategy) return 'address';
  return 'custom';
}

/** Lists shipping codes that leave the till's zone, asking the strategy so Vendure decides the zone order. */
export async function shippingOutside(ctx: RequestContext, strategy: TaxZoneStrategy, zones: Zone[], channel: Channel): Promise<string[]> {
  const probe = (countryCode?: string) => ({ code: 'tally-info-probe', shippingAddress: countryCode === undefined ? undefined : { countryCode } }) as unknown as Order;
  const till = await strategy.determineTaxZone(ctx, zones, channel, probe());
  const codes = new Set(zones.flatMap(zone => (zone.members ?? []).map(member => member.code)));
  const outside: string[] = [];
  for (const code of codes) {
    const resolved = await strategy.determineTaxZone(ctx, zones, channel, probe(code));
    if (!idsAreEqual(till?.id, resolved?.id)) outside.push(code);
  }
  return outside.sort();
}
