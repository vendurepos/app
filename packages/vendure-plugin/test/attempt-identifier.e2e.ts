import { expect, it } from 'vitest';
import { attemptIdentifier } from '../src/service/attempt-identifier';

it('hashes the trimmed, lower-cased name as UTF-8 SHA-256 hex', () => {
  expect(attemptIdentifier('  José@Example.COM ')).toBe('b0a53cf19e34d05b57bced7365c6b00ddbe38d62957e863de2a66a56c3b42cea');
  expect(attemptIdentifier('josé@example.com')).toBe(attemptIdentifier(' JOSÉ@EXAMPLE.COM'));
  expect(attemptIdentifier('ann@x.example')).toMatch(/^[0-9a-f]{64}$/);
});
