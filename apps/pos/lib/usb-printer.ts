import { createWebUsbSink, networkSinkFor, PrintError, type EscPosSink, type PrinterProfile, type WebUsbDevice } from '@tallyui/pos';
import { bluetoothSinkFor } from './bluetooth-printer';

export interface UsbPrinterDevice extends WebUsbDevice {
  readonly vendorId: number;
  readonly productId: number;
  readonly serialNumber?: string | null;
  close(): Promise<void>;
}

interface WebUsb {
  requestDevice(options: { filters: { classCode?: number; vendorId?: number }[] }): Promise<UsbPrinterDevice>;
  getDevices(): Promise<UsbPrinterDevice[]>;
}

function usb(): WebUsb | null {
  return (globalThis.navigator as Navigator & { usb?: WebUsb })?.usb ?? null;
}

export function usbSupported(): boolean {
  return usb() !== null;
}

export const USB_ADDRESS_PREFIX = 'webusb:';
const USB_JOB_TIMEOUT_MS = 20_000;

export function usbAddress(device: UsbPrinterDevice): string {
  return `${USB_ADDRESS_PREFIX}${device.vendorId}:${device.productId}:${device.serialNumber ?? ''}`;
}

export function isUsbAddress(address: string | undefined): boolean {
  return address?.startsWith(USB_ADDRESS_PREFIX) ?? false;
}

export function usbVendor(device: UsbPrinterDevice): 'epson' | 'star' | 'generic' {
  if (device.vendorId === 0x04b8) return 'epson';
  return device.vendorId === 0x0519 ? 'star' : 'generic';
}

export async function chooseUsbPrinter(): Promise<UsbPrinterDevice | null> {
  const browser = usb();
  if (!browser) return null;
  try {
    return await browser.requestDevice({ filters: [{ classCode: 7 }, { vendorId: 0x04b8 }, { vendorId: 0x0519 }] });
  } catch {
    return null;
  }
}

export function usbSinkFor(profile: PrinterProfile): EscPosSink | null {
  if (profile.connectionType !== 'usb' || !isUsbAddress(profile.address) || !usbSupported()) return null;
  return {
    async write(bytes) {
      // Replugging a printer gives it a new device object.
      const device = (await usb()!.getDevices()).find((candidate) => usbAddress(candidate) === profile.address);
      if (!device) throw new PrintError('unavailable', 'USB printer not found');
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new PrintError('unavailable', 'USB print job timed out'));
          // Abort the transfer so it cannot print after we report failure.
          void device.close().catch(() => undefined);
        }, USB_JOB_TIMEOUT_MS);
      });
      try {
        await Promise.race([createWebUsbSink({ device }).write(bytes), timeout]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export function directSinkFor(profile: PrinterProfile): EscPosSink | null {
  return networkSinkFor(profile) ?? usbSinkFor(profile) ?? bluetoothSinkFor(profile);
}
