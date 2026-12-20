// @vitest-environment happy-dom
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useZOnClose } from './use-z-on-close';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: { render(node: unknown): void; unmount(): void };
let result: ReturnType<typeof useZOnClose>;
const print = vi.fn<() => Promise<void>>();

function Probe(props: Parameters<typeof useZOnClose>[0]) {
  result = useZOnClose(props);
  return null;
}

function render(shownClosureId: string | null, blind = false, printer = print) {
  act(() => root.render(createElement(Probe, { shownClosureId, blind, print: printer })));
}

beforeEach(() => {
  root = createRoot(document.createElement('div'));
  print.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  act(() => root.unmount());
});

it('prints once when the closure is shown after the request', () => {
  render(null);
  act(() => result.request('one'));
  expect(print).not.toHaveBeenCalled();
  render('one');
  render('one');
  expect(print).toHaveBeenCalledTimes(1);
});

it('prints once when the request comes after the closure is shown', () => {
  render('one');
  expect(print).not.toHaveBeenCalled();
  act(() => result.request('one'));
  render('one');
  expect(print).toHaveBeenCalledTimes(1);
});

it('waits while a different closure is shown and lets a later request replace the first', () => {
  render('one');
  act(() => result.request('two'));
  expect(print).not.toHaveBeenCalled();
  act(() => result.request('three'));
  render('two');
  expect(print).not.toHaveBeenCalled();
  render('three');
  expect(print).toHaveBeenCalledTimes(1);
});

it('uses the print from the render showing the closure', () => {
  const latest = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  render(null);
  act(() => result.request('one'));
  render('one', false, latest);
  expect(print).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledTimes(1);
});

it('discards a blind print request even if the same closure later stops being blind', () => {
  render(null);
  act(() => result.request('one'));
  render('one', true);
  expect(print).not.toHaveBeenCalled();
  render('one', false);
  expect(print).not.toHaveBeenCalled();
});

it('shows a rejected print only for the failed closure', async () => {
  print.mockRejectedValueOnce(new Error('print failed'));
  render('one');
  await act(async () => result.request('one'));
  expect(result.failed).toBe(true);
  render('two');
  expect(result.failed).toBe(false);
  render(null);
  expect(result.failed).toBe(false);
});

it('printAgain clears the failure on success and rethrows a rejection for the sheet', async () => {
  const failure = new Error('print failed');
  print.mockRejectedValueOnce(failure);
  render('one');
  await act(async () => result.request('one'));
  expect(result.failed).toBe(true);
  await act(async () => result.printAgain());
  expect(result.failed).toBe(false);
  expect(print).toHaveBeenCalledTimes(2);
  print.mockRejectedValueOnce(failure);
  await act(async () => { await expect(result.printAgain()).rejects.toBe(failure); });
});
