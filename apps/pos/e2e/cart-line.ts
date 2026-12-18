import { expect, type Locator, type Page } from '@playwright/test';

/**
 * Opens a cart line's quantity popover. RN-web can drop a press on the trigger (#1141, the #699 class), so press again
 * only while no popover is mounted, until one is. TallyUI keeps a closing line popover mounted through its fade-out
 * (LinePopover's forceMount), so first let any closing one go: a mounted popover is then this press's.
 */
export async function openQuantityPopover(page: Page, line: Locator): Promise<void> {
  const popovers = page.getByTestId('quantity-popover');
  await expect(popovers).toHaveCount(0);
  await expect(async () => {
    if ((await popovers.count()) === 0) await line.getByTestId('quantity-popover-trigger').click({ timeout: 2_000 });
    await expect(popovers).toHaveCount(1, { timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
}
/** Opens a cart line's quantity keypad and presses one of its action buttons. */
export async function lineAction(page: Page, sku: string, action: 'discount' | 'price' | 'remove'): Promise<void> {
  const popovers = page.getByTestId('quantity-popover');
  await openQuantityPopover(page, page.getByTestId('cart').getByTestId(`cart-line-${sku}`));
  await popovers.getByTestId(`quantity-popover-action-${action}`).click();
}
