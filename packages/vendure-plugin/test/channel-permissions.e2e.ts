import { Permission, type User } from '@vendure/core';
// The oracle only: if Vendure moves this internal file, this test fails at import, never the plugin (#974 item 6).
import { getChannelPermissions } from '@vendure/core/dist/service/helpers/utils/get-user-channels-permissions';
import { describe, expect, it } from 'vitest';
import { channelPermissions } from '../src/service/channel-permissions';

describe('channelPermissions', () => {
  const first = { id: 1, code: 'first' };
  const second = { id: 2, code: 'second' };
  const reader = { permissions: [Permission.ReadOrder], channels: [first] };
  const writer = { permissions: [Permission.CreateOrder, Permission.ReadOrder], channels: [first, second] };

  it('returns the permissions of a role on the channel', () => {
    expect(channelPermissions({ roles: [reader] } as User, first.id)).toEqual(reader.permissions);
  });

  it('returns overlapping permissions once, in first-seen order', () => {
    const user = { roles: [reader, writer] } as User;
    expect(channelPermissions(user, first.id)).toEqual([Permission.ReadOrder, Permission.CreateOrder]);
  });

  it('ignores a role on another channel', () => {
    expect(channelPermissions({ roles: [reader] } as User, second.id)).toEqual([]);
  });

  it('does not lend a role held only on another channel', () => {
    const approver = { permissions: [Permission.SuperAdmin], channels: [second] };
    const user = { roles: [reader, approver] } as User;
    expect(channelPermissions(user, first.id)).toEqual(reader.permissions);
    expect(channelPermissions(user, second.id)).toEqual(approver.permissions);
  });

  it('grants a shared role’s permissions on each listed channel', () => {
    const user = { roles: [writer] } as User;
    expect(channelPermissions(user, first.id)).toEqual(writer.permissions);
    expect(channelPermissions(user, second.id)).toEqual(writer.permissions);
  });

  it('matches numeric and string forms of the same channel ID', () => {
    expect(channelPermissions({ roles: [writer] } as User, '2')).toEqual(writer.permissions);
  });

  it('returns no permissions when roles are not loaded', () => {
    expect(channelPermissions({} as User, first.id)).toEqual([]);
  });

  it('skips a role whose channels are not loaded', () => {
    const user = { roles: [{ permissions: [Permission.SuperAdmin] }, reader] } as User;
    expect(channelPermissions(user, first.id)).toEqual(reader.permissions);
  });

  it('matches Vendure for a multi-role user on each channel', () => {
    const user = {
      roles: [reader, writer, { permissions: [Permission.UpdateSettings], channels: [second] }],
    } as User;
    const vendure = getChannelPermissions(user.roles);
    for (const channel of [first, second]) {
      const expected = vendure.find(entry => entry.id === channel.id);
      expect(channelPermissions(user, channel.id).sort()).toEqual(expected?.permissions.sort());
    }
  });
});
