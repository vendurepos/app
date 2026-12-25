// XML 1.0 forbids characters that can break a receipt. This belongs in TallyUI's thermal renderer once it strips them.
export function xmlSafe<T>(value: T): T {
  if (typeof value === 'string') return value.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '') as T;
  if (Array.isArray(value)) return value.map(xmlSafe) as T;
  if (typeof value === 'object' && value !== null && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [xmlSafe(key), xmlSafe(item)])) as T;
  }
  return value;
}
