import { expect, it, vi } from 'vitest';
import { inPrinterTurn } from './printer-turn';

it('runs three jobs in order even when the first rejects', async () => {
  const device = {};
  const order: number[] = [];
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const a = inPrinterTurn(device, () => {
    order.push(1);
    return first.promise;
  });
  const b = inPrinterTurn(device, () => {
    order.push(2);
    return second.promise;
  });
  const c = inPrinterTurn(device, async () => { order.push(3); });
  expect(order).toEqual([1]);
  first.reject(new Error('failed'));
  await expect(a).rejects.toThrow('failed');
  expect(order).toEqual([1, 2]);
  second.resolve();
  await Promise.all([b, c]);
  expect(order).toEqual([1, 2, 3]);
});

it('starts synchronously when free, including after a failure or success', async () => {
  const device = {};
  const job = vi.fn(async () => 42).mockRejectedValueOnce(new Error('failed'));
  const first = inPrinterTurn(device, job);
  expect(job).toHaveBeenCalledTimes(1);
  await expect(first).rejects.toThrow('failed');
  const retry = inPrinterTurn(device, job);
  expect(job).toHaveBeenCalledTimes(2);
  expect(await retry).toBe(42);
  const next = inPrinterTurn(device, job);
  expect(job).toHaveBeenCalledTimes(3);
  await next;
});

it('lets two different printers print at the same time', async () => {
  const pending = Promise.withResolvers<void>();
  const first = inPrinterTurn({}, () => pending.promise);
  const second = inPrinterTurn({}, async () => 'printed');
  expect(await second).toBe('printed');
  pending.resolve();
  await first;
});
