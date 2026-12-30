import { useState, type ComponentProps, type JSX } from 'react';
import { RegisterCount } from '@tallyui/components';
import type { CloseWarningLine } from './close-warnings';
import { CloseWarningsCard } from './close-warnings-card';

/** The count with its warning card above it: Close waits while the card's order button leaves the count (#1354). `lines` is null unless the register is counting. */
export function CountSlot({ lines, approving, onOpenOrder, ...count }: Omit<ComponentProps<typeof RegisterCount>, 'disabled'> & {
  lines: readonly CloseWarningLine[] | null; approving: boolean; onOpenOrder(orderId: string): void;
}): JSX.Element {
  const [leaving, setLeaving] = useState(false);
  return <>
    {lines ? <CloseWarningsCard lines={lines} currency={count.currency} register={count.register} approving={approving} onOpenOrder={onOpenOrder} onLeaving={setLeaving} /> : null}
    <RegisterCount {...count} disabled={leaving} />
  </>;
}
