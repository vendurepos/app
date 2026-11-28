import { idsAreEqual, Order } from '@vendure/core';
import { EntitySubscriberInterface, EventSubscriber, UpdateEvent } from 'typeorm';
import { isPosOrder } from '../api/shop-api';

// #555/#557: stored addresses belong to the earlier customer; a save that changes a placed POS sale's customer clears them.
// Limit: this sees only an entity save that sets `customer`. A query-builder or Repository.update() write, or a save that
// sets only customerId, is not seen. Vendure 3.7.3 core and this plugin change an order's customer only by such a save.
@EventSubscriber()
export class MovedOrderAddresses implements EntitySubscriberInterface<Order> {
  listenTo() { return Order; }

  beforeUpdate(event: UpdateEvent<Order>) {
    const order = event.entity as Order | undefined;
    const before = event.databaseEntity as Order | undefined;
    if (!order || !before || !('customer' in order) || order.customer === undefined) return;
    const newId = order.customer?.id ?? null;
    const oldId = before.customerId ?? null;
    if ((newId === null && oldId === null) || idsAreEqual(newId, oldId)) return;
    if (!(order.orderPlacedAt ?? before.orderPlacedAt) || !isPosOrder((order.customFields ?? before.customFields) as Parameters<typeof isPosOrder>[0])) return;
    if (Object.keys(order.billingAddress ?? before.billingAddress ?? {}).length || Object.keys(order.shippingAddress ?? before.shippingAddress ?? {}).length) {
      // Not OrderService.unset*Address: those reprice the paid sale via applyPriceAdjustments.
      // The clear rides the caller's UPDATE, so it commits or rolls back with the move.
      order.billingAddress = {};
      order.shippingAddress = {};
    }
  }
}
