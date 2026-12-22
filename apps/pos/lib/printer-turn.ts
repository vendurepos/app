const turns = new WeakMap<object, Promise<void>>();

// A timed-out sink must not make another browser call on the next job's connection.
export function guardPrinter<T extends object>(device: T, timeoutError: () => Error | undefined): T {
  return new Proxy(device, { get(target, key) {
    const error = timeoutError();
    if (error) throw error;
    const value = Reflect.get(target, key);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}

/** Runs one job at a time per physical printer: two saved printers can be the same device. */
export async function inPrinterTurn<T>(device: object, job: () => Promise<T>): Promise<T> {
  const previous = turns.get(device);
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  turns.set(device, promise);
  if (previous) await previous;
  try {
    return await job();
  } finally {
    if (turns.get(device) === promise) turns.delete(device);
    resolve();
  }
}
