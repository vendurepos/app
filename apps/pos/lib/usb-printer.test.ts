import { afterEach, expect, it, vi } from 'vitest';
import { PrintError, type PrinterProfile } from '@tallyui/pos';
import { chooseUsbPrinter, isUsbAddress, usbAddress, usbSinkFor, usbSupported, usbVendor, type UsbPrinterDevice } from './usb-printer';

const profile: PrinterProfile = { id: 'usb', name: 'Counter', connectionType: 'usb', address: 'webusb:1208:42:A' };
const bytes = new Uint8Array([1, 2, 3]);

function printer(serialNumber: string | null = 'A', vendorId = 0x04b8, hang = false) {
  const port = {
    interfaceNumber: 1, claimed: false,
    alternate: { interfaceClass: 7, endpoints: [{ endpointNumber: 2, direction: 'out', type: 'bulk' }] } as const,
  };
  let abort: ((error: DOMException) => void) | undefined;
  let opened = false;
  return {
    vendorId, productId: 42, serialNumber,
    get opened() { return opened; },
    configuration: { interfaces: [port] },
    async open() { opened = true; },
    async selectConfiguration() {},
    async clearHalt() {},
    async claimInterface() {
      if (!opened) throw new DOMException('Closed', 'InvalidStateError');
      port.claimed = true;
    },
    transferOut: vi.fn(async (_endpoint: number, data: Uint8Array) => {
      if (!opened || !port.claimed) throw new DOMException('Not claimed', 'InvalidStateError');
      if (hang) await new Promise<void>((_, reject) => { abort = reject; });
      return { status: 'ok' as const, bytesWritten: data.length };
    }),
    close: vi.fn(async () => {
      opened = false;
      port.claimed = false;
      abort?.(new DOMException('Closed', 'AbortError'));
      abort = undefined;
      hang = false;
    }),
  } satisfies UsbPrinterDevice;
}

function connect(...devices: UsbPrinterDevice[]) {
  const requestDevice = vi.fn(async () => devices[0]);
  vi.stubGlobal('navigator', { usb: { requestDevice, getDevices: async () => devices } });
  return { devices, requestDevice };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('addresses printers by decimal vendor, product and optional serial', () => {
  expect(usbAddress(printer())).toBe('webusb:1208:42:A');
  expect(usbAddress(printer(null))).toBe('webusb:1208:42:');
  expect(isUsbAddress(profile.address)).toBe(true);
  expect(isUsbAddress(undefined)).toBe(false);
  expect(isUsbAddress('/dev/usb/lp0')).toBe(false);
});

it('identifies Epson, Star and other printers', () => {
  expect(usbVendor(printer())).toBe('epson');
  expect(usbVendor(printer('B', 0x0519))).toBe('star');
  expect(usbVendor(printer('C', 123))).toBe('generic');
});

it('requests printer class, Epson or Star synchronously and returns the chosen device', async () => {
  const device = printer();
  const { requestDevice } = connect(device);
  const choice = chooseUsbPrinter();
  expect(requestDevice).toHaveBeenCalledWith({ filters: [{ classCode: 7 }, { vendorId: 0x04b8 }, { vendorId: 0x0519 }] });
  expect(await choice).toBe(device);
});

it('returns null when the chooser is cancelled', async () => {
  connect().requestDevice.mockRejectedValueOnce(new DOMException('Cancelled', 'NotFoundError'));
  expect(await chooseUsbPrinter()).toBeNull();
});

it.each([{}, undefined])('has no chooser or USB sink without WebUSB (%j)', async (navigator) => {
  vi.stubGlobal('navigator', navigator);
  expect(usbSupported()).toBe(false);
  expect(await chooseUsbPrinter()).toBeNull();
  expect(usbSinkFor(profile)).toBeNull();
});

it('leaves typed USB addresses and network profiles alone', () => {
  connect();
  expect(usbSupported()).toBe(true);
  expect(usbSinkFor({ ...profile, address: '/dev/usb/lp0' })).toBeNull();
  expect(usbSinkFor({ ...profile, connectionType: 'network' })).toBeNull();
});

it('writes only to the matching serial and leaves the device open with no timer', async () => {
  vi.useFakeTimers();
  const other = printer('B');
  const device = printer();
  connect(other, device);
  await usbSinkFor(profile)!.write(bytes);
  expect(other.transferOut).not.toHaveBeenCalled();
  expect(device.transferOut).toHaveBeenCalledWith(2, bytes);
  expect(device.close).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('looks up the new device on the next write after a replug', async () => {
  const first = printer();
  const second = printer();
  const { devices } = connect(first);
  const sink = usbSinkFor(profile)!;
  await sink.write(bytes);
  devices[0] = second;
  await sink.write(bytes);
  expect(first.transferOut).toHaveBeenCalledTimes(1);
  expect(second.transferOut).toHaveBeenCalledWith(2, bytes);
});

it('reports an unavailable printer when no device matches', async () => {
  connect(printer('B'));
  const write = usbSinkFor(profile)!.write(bytes);
  await expect(write).rejects.toBeInstanceOf(PrintError);
  await expect(write).rejects.toMatchObject({ code: 'unavailable' });
});

it('aborts a stuck transfer at 20 seconds and reopens the same device for the next job', async () => {
  vi.useFakeTimers();
  const device = printer('A', 0x04b8, true);
  connect(device);
  const sink = usbSinkFor(profile)!;
  const failed = vi.fn();
  const result = sink.write(bytes).catch(failed);
  await vi.advanceTimersByTimeAsync(19_999);
  expect(device.transferOut).toHaveBeenCalledTimes(1);
  expect(failed).not.toHaveBeenCalled();
  expect(device.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(failed).toHaveBeenCalledWith(expect.objectContaining({ code: 'unavailable' }));
  expect(failed.mock.calls[0][0]).toBeInstanceOf(PrintError);
  expect(device.close).toHaveBeenCalledTimes(1);
  await result;
  await sink.write(bytes);
  expect(device.transferOut).toHaveBeenCalledTimes(2);
});
