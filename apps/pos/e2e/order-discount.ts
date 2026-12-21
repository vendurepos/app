import { expect, type Page } from '@playwright/test';

/** An order discount through the cart's Add discount sheet (a store that offers coupons). */
export async function addOrderDiscount(page: Page, type: 'Percent' | 'Amount', value: string): Promise<void> {
  await page.getByTestId('cart').getByTestId('order-discount').click();
  const sheet = page.getByTestId('add-discount-sheet');
  await expect(sheet).toBeVisible();
  await sheet.getByRole('button', { name: type, exact: true }).click();
  await sheet.getByTestId('discount-amount-input').fill(value);
  await sheet.getByTestId('add-discount-submit').click();
  await expect(sheet).toHaveCount(0);
}

/** Types a coupon code into the Add discount sheet and applies it with Enter. Does not wait for the outcome. */
export async function enterCoupon(page: Page, code: string): Promise<void> {
  const sheet = page.getByTestId('add-discount-sheet');
  if (await sheet.count() === 0) await page.getByTestId('cart').getByTestId('order-discount').click();
  await expect(sheet).toBeVisible();
  const combobox = sheet.getByTestId('add-coupon-combobox');
  if (await combobox.count() === 0) await sheet.getByTestId('add-discount-kind-coupon').click();
  await combobox.click();
  const search = page.getByTestId('add-coupon-search-input');
  await search.fill(code);
  await search.press('Enter');
}

/** enterCoupon, then waits for the sheet to close: the code was accepted. */
export async function addCoupon(page: Page, code: string): Promise<void> {
  await enterCoupon(page, code);
  await expect(page.getByTestId('add-discount-sheet')).toHaveCount(0);
}
