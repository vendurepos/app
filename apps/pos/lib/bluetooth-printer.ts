import { BLUETOOTH_PRINT_SERVICES, createWebBluetoothSink, PrintError, type EscPosSink, type PrinterProfile, type WebBluetoothDevice } from '@tallyui/pos';
import { guardPrinter, inPrinterTurn } from './printer-turn';

export type BluetoothPrinterDevice = WebBluetoothDevice & {
  readonly gatt?: (NonNullable<WebBluetoothDevice['gatt']> & { disconnect(): void }) | null;
};

interface WebBluetooth {
  requestDevice(options: { acceptAllDevices: true; optionalServices: string[] }): Promise<BluetoothPrinterDevice>;
}

function bluetooth(): WebBluetooth | null {
  return (globalThis.navigator as Navigator & { bluetooth?: WebBluetooth })?.bluetooth ?? null;
}

export function bluetoothSupported(): boolean {
  return bluetooth() !== null;
}

export const BLUETOOTH_ADDRESS_PREFIX = 'webbluetooth:';
// In v2, connecting to a slow printer can take 10 to 20 seconds. At 20 bytes a write a long receipt takes several more.
const CONNECT_TIMEOUT_MS = 30_000;
const BYTES_PER_WRITE = 20;
const TIMEOUT_PER_WRITE_MS = 100;
const IDLE_MS = 60_000;
const devices = new Map<string, BluetoothPrinterDevice>();
const idleTimers = new WeakMap<BluetoothPrinterDevice, ReturnType<typeof setTimeout>>();
const runningJobs = new WeakMap<BluetoothPrinterDevice, number>();

// Disconnect only when idle so other tills can find the printer once it resumes advertising.
function scheduleIdleDisconnect(device: BluetoothPrinterDevice): void {
  if (runningJobs.get(device)) return;
  clearTimeout(idleTimers.get(device));
  idleTimers.set(device, setTimeout(() => device.gatt?.disconnect(), IDLE_MS));
}

export function bluetoothAddress(device: BluetoothPrinterDevice): string {
  // Save the name because the browser's device id can change after a reload.
  return BLUETOOTH_ADDRESS_PREFIX + (device.name ?? '');
}

export function isBluetoothAddress(address: string | undefined): boolean {
  return address?.startsWith(BLUETOOTH_ADDRESS_PREFIX) ?? false;
}

export async function chooseBluetoothPrinter(): Promise<BluetoothPrinterDevice | null> {
  const browser = bluetooth();
  if (!browser) return null;
  try {
    return await browser.requestDevice({ acceptAllDevices: true, optionalServices: [...BLUETOOTH_PRINT_SERVICES] });
  } catch {
    return null;
  }
}

export function rememberBluetoothPrinter(profileId: string, device: BluetoothPrinterDevice): void {
  devices.set(profileId, device);
}

export function bluetoothSinkFor(profile: PrinterProfile): EscPosSink | null {
  if (profile.connectionType !== 'bluetooth' || !isBluetoothAddress(profile.address) || !bluetoothSupported()) return null;
  return {
    async write(bytes) {
      const saved = devices.get(profile.id);
      const device = saved && bluetoothAddress(saved) === profile.address ? saved : await chooseBluetoothPrinter();
      if (!device || bluetoothAddress(device) !== profile.address) {
        throw new PrintError('unavailable', 'Bluetooth printer not chosen');
      }
      rememberBluetoothPrinter(profile.id, device);
      return inPrinterTurn(device, async () => {
        clearTimeout(idleTimers.get(device));
        runningJobs.set(device, (runningJobs.get(device) ?? 0) + 1);
        const limit = CONNECT_TIMEOUT_MS + Math.ceil(bytes.length / BYTES_PER_WRITE) * TIMEOUT_PER_WRITE_MS;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let timeoutError: PrintError | undefined;
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timeoutError = new PrintError('unavailable', 'Bluetooth print job timed out');
            reject(timeoutError);
            device.gatt?.disconnect();
          }, limit);
        });
        const print = async () => {
          // disconnect() can leave connect() pending. Check for timeout before the sink can start writing.
          if (device.gatt && !device.gatt.connected) {
            try {
              await device.gatt.connect();
            } catch (error) {
              throw new PrintError('failed', `${device.name || 'Bluetooth printer'}: connect failed: ${error instanceof Error ? error.message : error}`, { cause: error });
            }
            if (timeoutError) {
              scheduleIdleDisconnect(device); // An active retry will start the timer when it finishes.
              throw timeoutError;
            }
          }
          const gatt = device.gatt && guardPrinter(device.gatt, () => timeoutError);
          return createWebBluetoothSink({ device: { name: device.name, gatt } }).write(bytes);
        };
        try {
          await Promise.race([print(), timeout]);
        } finally {
          clearTimeout(timer);
          runningJobs.set(device, runningJobs.get(device)! - 1);
          if (device.gatt?.connected) scheduleIdleDisconnect(device);
        }
      });
    },
  };
}
