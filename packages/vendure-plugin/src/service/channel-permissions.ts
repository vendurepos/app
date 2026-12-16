import { type ID, idsAreEqual, type Permission, type User } from '@vendure/core';

/** The permissions `user` holds on `channelId`: every permission of every role that lists that channel, each once.
 * Replaces Vendure's internal getUserChannelsPermissions, whose dist path is not public API (#974 item 6). */
export function channelPermissions(user: Pick<User, 'roles'>, channelId: ID): Permission[] {
  const permissions = new Set<Permission>();
  for (const role of user.roles ?? []) {
    if (role.channels?.some(channel => idsAreEqual(channel.id, channelId))) {
      for (const permission of role.permissions) permissions.add(permission);
    }
  }
  return [...permissions];
}
