import type { ComponentProps } from 'react';
import { Dialog, DialogContent, DialogTitle, DiscountForm, useT } from '@tallyui/components';
import { loadCartSide } from './cart-side-setting';

export function AddDiscountSheet({ open, autoFocus, currency, onClose, onApply, onApplyCoupon }: {
  open: boolean;
} & Required<Pick<ComponentProps<typeof DiscountForm>, 'autoFocus' | 'currency' | 'onClose' | 'onApply' | 'onApplyCoupon'>>) {
  const tc = useT();
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent testID="add-discount-sheet" side={loadCartSide() === 'left' ? 'right' : 'left'}
        showClose closeLabel={tc('common.close')} dataSet={{ print: 'hide' }} className="flex-col p-4">
        <DialogTitle>{tc('pos_cart.add_discount')}</DialogTitle>
        <DiscountForm layout="dialog" autoFocus={autoFocus} currency={currency} onClose={onClose}
          onApply={onApply} onApplyCoupon={onApplyCoupon} />
      </DialogContent>
    </Dialog>
  );
}
