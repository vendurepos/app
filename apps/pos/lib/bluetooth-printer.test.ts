import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PrintError, type PrinterProfile } from '@tallyui/pos';
import {
  bluetoothAddress, bluetoothSinkFor, bluetoothSupported, chooseBluetoothPrinter, isBluetoothAddress,
  rememberBluetoothPrinter, type BluetoothPrinterDevice,
} from './bluetooth-printer';

const profile = (id: string): PrinterProfile => ({ id, name: 'Counter', connectionType: 'bluetooth', address: 'webbluetooth:MTP-II' });
const bytes = Uint8Array.from({ length: 41 }, (_, i) => i);

function printer(name = 'MTP-II', hang = false, pending?: (() => void)[]) {
  const writes: number[] = [];
  let connected = false;
  let generation = 0;
  let abort: ((error: DOMException) => void) | undefined;
  const gatt = {
    get connected() { return connected; },
    connect: vi.fn(async () => {
      const start = generation;
      if (pending) await new Promise<void>(resolve => pending.push(resolve));
      else {
        await Promise.resolve();
        if (start !== generation) throw new DOMException('Disconnected', 'NetworkError');
      }
      connected = true;
    }),
    disconnect: vi.fn(() => {
      connected = false;
      generation++;
      abort?.(new DOMException('Disconnected', 'NetworkError'));
      abort = undefined;
      hang = false;
    }),
    async getPrimaryService() {
      const start = generation;
      async function write(chunk: Uint8Array) {
        if (!connected || start !== generation) throw new DOMException('Disconnected', 'NetworkError');
        if (hang) await new Promise<void>((_, reject) => { abort = reject; });
        writes.push(...chunk);
      }
      return {
        async getCharacteristic() {
          return {
            properties: { write: true, writeWithoutResponse: true },
            writeValueWithResponse: write, writeValueWithoutResponse: write,
          };
        },
      };
    },
  };
  const device = { name, gatt } satisfies BluetoothPrinterDevice;
  return { device, writes, gatt };
}

function chooser(device: BluetoothPrinterDevice) {
  const requestDevice = vi.fn(async () => device);
  vi.stubGlobal('navigator', { bluetooth: { requestDevice } });
  return requestDevice;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('addresses printers by name, including an unnamed printer', () => {
  const address = bluetoothAddress({ name: 'MTP-II' });
  expect(address).toBe('webbluetooth:MTP-II');
  expect(bluetoothAddress({ name: null })).toBe('webbluetooth:');
  expect(isBluetoothAddress(address)).toBe(true);
  expect(isBluetoothAddress(undefined)).toBe(false);
  expect(isBluetoothAddress('00:11:22:33:44:55')).toBe(false);
});

it('requests all devices with the four print services synchronously and returns null on cancel', async () => {
  const { device } = printer();
  const request = chooser(device);
  const choice = chooseBluetoothPrinter();
  expect(request).toHaveBeenCalledWith({ acceptAllDevices: true, optionalServices: [
    '000018f0-0000-1000-8000-00805f9b34fb',
    '0000ff00-0000-1000-8000-00805f9b34fb',
    '49535343-fe7d-4ae5-8fa9-9fafd205e455',
    'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
  ] });
  expect(await choice).toBe(device);
  request.mockRejectedValueOnce(new DOMException('Cancelled', 'NotFoundError'));
  expect(await chooseBluetoothPrinter()).toBeNull();
});

it.each([{}, undefined])('has no chooser or sink without Web Bluetooth (%j)', async (navigator) => {
  vi.stubGlobal('navigator', navigator);
  expect(bluetoothSupported()).toBe(false);
  expect(await chooseBluetoothPrinter()).toBeNull();
  expect(bluetoothSinkFor(profile(navigator ? 'unsupported' : 'no-navigator'))).toBeNull();
});

it('leaves typed Bluetooth addresses and network profiles alone', () => {
  chooser(printer().device);
  expect(bluetoothSupported()).toBe(true);
  expect(bluetoothSinkFor({ ...profile('typed'), address: '00:11:22:33:44:55' })).toBeNull();
  expect(bluetoothSinkFor({ ...profile('network'), connectionType: 'network' })).toBeNull();
});

it('writes all bytes in order to the remembered printer without asking', async () => {
  const { device, writes } = printer();
  const request = chooser(device);
  rememberBluetoothPrinter('saved', device);
  const job = bluetoothSinkFor(profile('saved'))!.write(bytes);
  await vi.advanceTimersByTimeAsync(340);
  await job;
  expect(writes).toEqual([...bytes]);
  expect(request).not.toHaveBeenCalled();
});

it('asks on the first print only and excludes chooser time from the limit', async () => {
  const { device, writes } = printer();
  const request = chooser(device).mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(device), 40_000)));
  const first = bluetoothSinkFor(profile('reload'))!.write(bytes);
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(40_340);
  await first;
  const second = bluetoothSinkFor(profile('reload'))!.write(bytes);
  await vi.advanceTimersByTimeAsync(340);
  await second;
  expect(request).toHaveBeenCalledTimes(1);
  expect(writes).toEqual([...bytes, ...bytes]);
});

it.each(['cancelled', 'wrong name', 'changed name'])('asks again after a choice fails (%s)', async (id) => {
  const other = printer('Other');
  const { device, writes } = printer();
  const request = chooser(device);
  if (id === 'changed name') rememberBluetoothPrinter(id, other.device);
  if (id === 'wrong name') request.mockResolvedValueOnce(other.device);
  else request.mockRejectedValueOnce(new DOMException('Cancelled', 'NotFoundError'));
  const sink = bluetoothSinkFor(profile(id))!;
  await expect(sink.write(bytes)).rejects.toMatchObject({ code: 'unavailable', message: 'Bluetooth printer not chosen' });
  expect(other.gatt.connect).not.toHaveBeenCalled();
  expect(other.writes).toEqual([]);
  expect(writes).toEqual([]);
  const next = sink.write(bytes);
  await vi.advanceTimersByTimeAsync(340);
  await next;
  expect(request).toHaveBeenCalledTimes(2);
  expect(writes).toEqual([...bytes]);
});

it.each([[20, 30_100], [41, 30_300]])('aborts a stuck %i-byte job at %i ms and reconnects without asking', async (size, limit) => {
  const { device, writes, gatt } = printer('MTP-II', true);
  const request = chooser(device);
  const sink = bluetoothSinkFor(profile('timeout-' + size))!;
  const failed = vi.fn();
  const result = sink.write(bytes.slice(0, size)).catch(failed);
  await vi.advanceTimersByTimeAsync(limit - 1);
  expect(gatt.connected).toBe(true);
  expect(gatt.disconnect).not.toHaveBeenCalled();
  expect(failed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(failed).toHaveBeenCalledWith(expect.objectContaining({ code: 'unavailable', message: 'Bluetooth print job timed out' }));
  expect(failed.mock.calls[0][0]).toBeInstanceOf(PrintError);
  expect(gatt.disconnect).toHaveBeenCalledTimes(1);
  await result;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(writes).toEqual([]);
  const next = sink.write(bytes);
  await vi.advanceTimersByTimeAsync(340);
  await next;
  expect(request).toHaveBeenCalledTimes(1);
  expect(gatt.connect).toHaveBeenCalledTimes(2);
  expect(writes).toEqual([...bytes]);
});

it('writes nothing on a late connection and drops it after one idle minute', async () => {
  const pending: (() => void)[] = [];
  const { device, writes, gatt } = printer('MTP-II', false, pending);
  chooser(device);
  const failed = vi.fn();
  const job = bluetoothSinkFor(profile('late'))!.write(bytes).catch(failed);
  await vi.advanceTimersByTimeAsync(30_299);
  expect(pending).toHaveLength(1);
  expect(failed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(failed).toHaveBeenCalledWith(expect.objectContaining({ code: 'unavailable', message: 'Bluetooth print job timed out' }));
  await job;
  pending[0]();
  await vi.advanceTimersByTimeAsync(59_999);
  expect(writes).toEqual([]);
  expect(gatt.connected).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(gatt.connected).toBe(false);
});

it('lets only the retry print when both connections finish after the first job times out', async () => {
  const pending: (() => void)[] = [];
  const { device, writes, gatt } = printer('MTP-II', false, pending);
  chooser(device);
  const sink = bluetoothSinkFor(profile('late-retry'))!;
  const first = expect(sink.write(Uint8Array.of(99))).rejects.toThrow('Bluetooth print job timed out');
  await vi.advanceTimersByTimeAsync(30_100);
  await first;
  const retry = sink.write(bytes);
  expect(pending).toHaveLength(2);
  pending[1]();
  await vi.advanceTimersByTimeAsync(1);
  pending[0]();
  await vi.advanceTimersByTimeAsync(340);
  await retry;
  expect(writes).toEqual([...bytes]);
  await vi.advanceTimersByTimeAsync(59_998);
  expect(gatt.connected).toBe(true);
  await vi.advanceTimersByTimeAsync(2);
  expect(gatt.connected).toBe(false);
});

it('does not let a late connection cut off a retry that prints for over a minute', async () => {
  const pending: (() => void)[] = [];
  const { device, writes, gatt } = printer('MTP-II', false, pending);
  chooser(device);
  const sink = bluetoothSinkFor(profile('late-long-retry'))!;
  const first = expect(sink.write(Uint8Array.of(99))).rejects.toThrow('Bluetooth print job timed out');
  await vi.advanceTimersByTimeAsync(30_100);
  await first;
  const receipt = new Uint8Array(62_000).fill(7);
  const failed = vi.fn();
  const retry = sink.write(receipt).catch(failed);
  pending[1]();
  await vi.advanceTimersByTimeAsync(1);
  pending[0]();
  await vi.advanceTimersByTimeAsync(60_001);
  expect(gatt.disconnect).toHaveBeenCalledTimes(1);
  expect(gatt.connected).toBe(true);
  await vi.advanceTimersByTimeAsync(62_280 - 60_002);
  await retry;
  expect(failed).not.toHaveBeenCalled();
  expect(writes).toEqual([...receipt]);
  await vi.advanceTimersByTimeAsync(59_999);
  expect(gatt.connected).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(gatt.connected).toBe(false);
});

it('cancels the idle drop during a second job, disconnects after one idle minute and reconnects', async () => {
  const { device, gatt } = printer();
  const request = chooser(device);
  const sink = bluetoothSinkFor(profile('idle'))!;
  const first = sink.write(bytes);
  await vi.advanceTimersByTimeAsync(340 + 59_999);
  await first;
  expect(gatt.connected).toBe(true);
  const second = sink.write(bytes);
  await vi.advanceTimersByTimeAsync(340 + 59_999);
  await second;
  expect(gatt.disconnect).not.toHaveBeenCalled();
  expect(gatt.connected).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(gatt.connected).toBe(false);
  const third = sink.write(bytes);
  await vi.advanceTimersByTimeAsync(340);
  await third;
  expect(gatt.connect).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledTimes(1);
});

it('a timeout on one saved printer does not cut off the same printer saved twice', async () => {
  const { device, writes, gatt } = printer('MTP-II', true);
  chooser(device);
  rememberBluetoothPrinter('stuck', device);
  rememberBluetoothPrinter('waiting', device);
  const first = expect(bluetoothSinkFor(profile('stuck'))!.write(Uint8Array.of(99))).rejects.toMatchObject({ code: 'unavailable' });
  const second = bluetoothSinkFor(profile('waiting'))!.write(bytes);
  await vi.advanceTimersByTimeAsync(30_099);
  expect(gatt.disconnect).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  await first;
  expect(gatt.disconnect).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(340);
  await second;
  expect(writes).toEqual([...bytes]);
});

it("a job that timed out while finding the print service never prints on the next job's connection", async () => {
  const { device, writes, gatt } = printer();
  chooser(device);
  rememberBluetoothPrinter('searching', device);
  rememberBluetoothPrinter('next', device);
  const held = Promise.withResolvers<never>();
  vi.spyOn(gatt, 'getPrimaryService').mockImplementationOnce(() => held.promise);
  const first = expect(bluetoothSinkFor(profile('searching'))!.write(Uint8Array.of(99))).rejects.toThrow('Bluetooth print job timed out');
  const second = bluetoothSinkFor(profile('next'))!.write(bytes);
  await vi.advanceTimersByTimeAsync(30_100);
  await first;
  await vi.advanceTimersByTimeAsync(1);
  expect(writes).toEqual([...bytes.slice(0, 20)]);
  held.reject(new DOMException('Disconnected', 'NetworkError'));
  await vi.advanceTimersByTimeAsync(340);
  await second;
  expect(writes).toEqual([...bytes]);
});

it('prints two receipts for one printer saved twice one after the other', async () => {
  const { device, writes } = printer();
  chooser(device);
  rememberBluetoothPrinter('first', device);
  rememberBluetoothPrinter('second', device);
  const receipt = new Uint8Array(41).fill(99);
  const first = bluetoothSinkFor(profile('first'))!.write(receipt);
  const second = bluetoothSinkFor(profile('second'))!.write(bytes);
  await vi.advanceTimersByTimeAsync(680);
  await Promise.all([first, second]);
  expect(writes).toEqual([...receipt, ...bytes]);
});
