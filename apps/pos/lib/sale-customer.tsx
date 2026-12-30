import { useState } from 'react';
import { View } from 'react-native';
import { AddressEditor, Avatar, avatarInitials, Button, CustomerPicker, HStack, IconButton, saleErrorText, Text, useT, VStack, XIcon, type AddressEditorValue } from '@tallyui/components';
import type { TallyConnector } from '@tallyui/core';
import { ADDRESS_CHANGE_REFUSED, UNTAXED_ADDRESS_ORDER_CREATE_VERSION, type useSale } from '@tallyui/pos';
import { addressEditorValue } from './customer-edit';
import { isWalkIn } from './customer-list';
import { addressZoneBlockText, liveSaleAddresses, saleAddresses, useSaleCountries, type TaxZone } from './sale-address';
import { sessionContext, type Session } from './session';
import { SlidersIcon } from './nav-icons';
import { useAppT } from './use-app-t';

export function SaleCustomer({ sale, connector, session, onSettings, orderCreate, taxZone }: {
  sale: ReturnType<typeof useSale>; connector: TallyConnector; session: Session;
  onSettings?: () => void;
  /** The store's order.create cap: the address pin shows from v11, which carries it to the store. */
  orderCreate?: number;
  /** /info's taxZone: while it is unknown the store could refuse a hand-added address after payment, so there is no Add or Edit. */
  taxZone?: TaxZone;
}) {
  const t = useAppT();
  const [open, setOpen] = useState(false);
  // The sale owns its addresses since TallyUI 6.18.0, so a guest sale takes one too, as in v2.
  const pin = useSaleAddressPin(sale, session, !!taxZone, !!connector.searchCustomers && (orderCreate ?? 0) >= UNTAXED_ADDRESS_ORDER_CREATE_VERSION);
  if (!connector.searchCustomers) return null;
  const customer = sale.order.customer;
  const label = customer ? customer.name : t('vendurepos.sale_customer.guest');
  return (
    <View className="gap-2 p-3">
      {/* v2's cart header: a quiet Customer label, then a chip with the customer (or Guest) that opens the picker. */}
      <HStack testID="customer-row" className="items-center gap-2">
        <Text className="text-sm text-muted-foreground">{t('vendurepos.sale_customer.label')}</Text>
        <Button testID="customer-chip" variant="outline" size="sm" className="pl-1" accessibilityLabel={t('vendurepos.sale_customer.choose')}
          disabled={sale.saving} onPress={() => setOpen(!open)}>
          <Avatar size="sm" tone="primary" className="h-6 w-6" fallback={avatarInitials(label)} />
          <Text testID={customer ? 'sale-customer' : undefined}>{label}</Text>
        </Button>
        {customer ? (
          <IconButton testID="customer-remove" variant="ghost" size="sm" accessibilityLabel={t('vendurepos.sale_customer.remove_customer')} disabled={sale.saving}
            onPress={() => sale.setCustomer(null)}>
            <XIcon size={16} />
          </IconButton>
        ) : null}
        {/* With no address, Add sits in this row: a row of its own pushed the open-register card under the tabs at 720 high. */}
        {!pin.shown && pin.canEdit ? <Button testID="sale-address-add" variant="outline" size="sm" onPress={pin.edit}><Text>{t('vendurepos.sale_customer.add_address')}</Text></Button> : null}
        {onSettings ? <>
          <View className="flex-1" />
          <IconButton testID="cart-settings-open" variant="ghost" size="sm" accessibilityLabel={t('vendurepos.sale_customer.cart_settings')} onPress={onSettings}>
            <SlidersIcon size={18} />
          </IconButton>
        </> : null}
      </HStack>
      {pin.shown || (pin.editing && pin.editable) ? <SaleAddress pin={pin} /> : null}
      {open ? (
        <View testID="customer-picker" className="rounded-md border border-border p-3">
          <CustomerPicker
            showAvatar
            withGuest
            search={(q) => connector.searchCustomers!(sessionContext(session), q, { limit: 20 }).then(results => results.filter(c => !isWalkIn(c)))}
            create={connector.createCustomer ? (input) => connector.createCustomer!(sessionContext(session), input) : undefined}
            selected={customer ? { id: customer.id, name: customer.name, email: customer.email } : null}
            onSelect={(c) => {
              sale.setCustomer(c ? { id: c.id, name: c.name, email: c.email } : null);
              setOpen(false);
            }}
            onError={(e) => console.warn('Customer lookup failed', e)}
            online={typeof navigator === 'undefined' || navigator.onLine !== false}
          />
        </View>
      ) : null}
    </View>
  );
}

type Editing = { value: AddressEditorValue; error?: string };

/**
 * The sale's address pin (shipping, else billing), on from order.create v11: Add, Edit and Remove in the cart only.
 * `shown` is undefined while the pin is off, and nothing is fetched then.
 */
// Exported for its render test.
export function useSaleAddressPin(sale: ReturnType<typeof useSale>, session: Session, zoneKnown: boolean, on: boolean) {
  const t = useAppT();
  const tc = useT();
  const { billing, shipping } = liveSaleAddresses(sale.order);
  const shown = on ? shipping ?? billing : undefined, editable = on && sale.stage.kind === 'cart' && !sale.saving;
  // A new sale or customer closes the editor: the state carries its key, a stale one reads as closed and is dropped.
  const key = `${sale.order.id}|${sale.order.customer?.id ?? 'guest'}`;
  // Without the store's countries there is no Add or Edit: a free-text country would be refused after payment.
  const countries = useSaleCountries(session, editable, key);
  const [state, setState] = useState<(Editing & { key: string }) | null>(null);
  if (state && state.key !== key) setState(null);
  const editing: Editing | null = state?.key === key ? state : null;
  const setEditing = (next: Editing | null) => setState(next && { ...next, key });
  const save = (value: AddressEditorValue) => {
    const addresses = saleAddresses(value, t);
    if ('error' in addresses) return setEditing({ value, error: addresses.error });
    setEditing(sale.setAddresses(addresses.billing, addresses.shipping) ? null : { value, error: saleErrorText(tc, ADDRESS_CHANGE_REFUSED) });
  };
  const edit = () => setEditing({ value: addressEditorValue({ billing, shipping }) });
  const remove = () => { sale.setAddresses(undefined, undefined); setEditing(null); };
  return { shown, editable, countries, editing, setEditing, save, edit, remove, canEdit: editable && zoneKnown && !!countries && !editing };
}

/** The pin below the customer row: the shown address with Edit and Remove, and the editor while it is open. */
// Exported for its render test.
export function SaleAddress({ pin: { shown, editable, countries, editing, setEditing, save, edit, remove, canEdit } }: { pin: ReturnType<typeof useSaleAddressPin> }) {
  const t = useAppT();
  return (
    <VStack className="gap-2">
      {shown ? <HStack className="items-center gap-2">
        <Text testID="sale-address" numberOfLines={1} className="flex-1 text-sm text-muted-foreground">{[shown.address1, shown.city, shown.country].filter(Boolean).join(', ')}</Text>
        {canEdit ? <Button testID="sale-address-edit" variant="outline" size="sm" onPress={edit}><Text>{t('vendurepos.sale_customer.edit')}</Text></Button> : null}
        {editable ? <Button testID="sale-address-remove" variant="ghost" size="sm" onPress={remove}><Text>{t('vendurepos.sale_customer.remove')}</Text></Button> : null}
      </HStack> : null}
      {editing && editable ? (
        <View className="gap-2 rounded-md border border-border p-3">
          <AddressEditor testID="sale-address-editor" value={editing.value} onChange={(value) => setEditing({ value })} countries={countries} billingEmail={false} />
          {editing.error ? <Text testID="sale-address-error" accessibilityRole="alert" className="text-sm text-destructive">{editing.error}</Text> : null}
          <HStack space="sm">
            <Button testID="sale-address-save" size="sm" onPress={() => save(editing.value)}><Text>{t('vendurepos.sale_customer.save')}</Text></Button>
            <Button testID="sale-address-cancel" variant="outline" size="sm" onPress={() => setEditing(null)}><Text>{t('vendurepos.sale_customer.cancel')}</Text></Button>
          </HStack>
        </View>
      ) : null}
    </VStack>
  );
}

/** Checkout's place while the address is outside the till's tax zone on a store that taxes by address: not dismissible. */
export function AddressZoneGate({ sale }: { sale: ReturnType<typeof useSale> }) {
  const t = useAppT();
  return (
    <VStack className="gap-2 rounded-md border border-destructive bg-destructive/10 p-3">
      <Text testID="address-block" className="text-sm">{addressZoneBlockText(t)}</Text>
      <Button testID="address-block-remove" variant="secondary" size="sm" disabled={sale.saving}
        onPress={() => sale.setAddresses(undefined, undefined)}><Text>{t('vendurepos.sale_customer.remove_address')}</Text></Button>
    </VStack>
  );
}
