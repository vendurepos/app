import { expect, it } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { canTakeOver, isClosingStatus, registerConflictText } from './register-conflict';

it.each(['counting', 'closed'])('treats %s as closing', (status) => {
  expect(isClosingStatus(status)).toBe(true);
});

it.each(['open', 'conflict', 'superseded', 'abandoned', undefined])('does not treat %s as closing', (status) => {
  expect(isClosingStatus(status)).toBe(false);
});

it('describes a conflict without details', () => {
  expect(registerConflictText(undefined, englishT, 'en-GB')).toBe('This register is open on another till.');
});

it('describes a queued take-over', () => {
  expect(registerConflictText({ sessionId: 'other', takingOver: true, canTakeOver: true }, englishT, 'en-GB'))
    .toBe('Taking over this register… waiting for the online store.');
});

it('describes the other till, opening time and cashier', () => {
  const openedAt = '2026-10-06T09:00:00.000Z';
  const conflict = { sessionId: 'other', takingOver: false, canTakeOver: true, deviceName: 'Front till', openedAt, openedBy: 'sam' };
  const gbText = registerConflictText(conflict, englishT, 'en-GB');
  const usText = registerConflictText(conflict, englishT, 'en-US');
  expect(gbText).toBe('This register is open on Front till since ' + new Date(openedAt).toLocaleString('en-GB') + ' by sam.');
  expect(usText).toBe('This register is open on Front till since ' + new Date(openedAt).toLocaleString('en-US') + ' by sam.');
  expect(usText).not.toBe(gbText);
});

it('describes the other till and its opening time without a cashier', () => {
  const openedAt = '2026-10-06T09:00:00.000Z';
  expect(registerConflictText({ sessionId: 'other', takingOver: false, canTakeOver: true, deviceName: 'Front till', openedAt, openedBy: undefined }, englishT, 'en-GB'))
    .toBe('This register is open on Front till since ' + new Date(openedAt).toLocaleString('en-GB') + '.');
});

it('describes the cashier without an opening time', () => {
  expect(registerConflictText({ sessionId: 'other', takingOver: false, canTakeOver: true, deviceName: undefined, openedAt: undefined, openedBy: 'sam' }, englishT, 'en-GB'))
    .toBe('This register is open on another till by sam.');
});

it.each(['', '   '])('uses another till for a blank device name (%j)', (deviceName) => {
  expect(registerConflictText({ sessionId: 'other', takingOver: false, canTakeOver: true, deviceName, openedAt: undefined, openedBy: undefined }, englishT, 'en-GB'))
    .toBe('This register is open on another till.');
});

it.each([undefined, 'invalid'])('omits a missing or invalid opening time (%s) and absent cashier', (openedAt) => {
  expect(registerConflictText({ sessionId: 'other', takingOver: false, canTakeOver: true, openedAt, openedBy: undefined, deviceName: undefined }, englishT, 'en-GB'))
    .toBe('This register is open on another till.');
});

it.each([undefined, 0, 1])('does not offer take-over for contract %s', (contract) => {
  expect(canTakeOver(contract)).toBe(false);
});

it.each([2, 3])('offers take-over for contract %s', (contract) => {
  expect(canTakeOver(contract)).toBe(true);
});
