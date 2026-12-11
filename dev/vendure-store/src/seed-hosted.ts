import {
  AdministratorService, bootstrapWorker, ChannelService, ID, Permission, RequestContextService, RoleService, TransactionalConnection, User,
} from '@vendure/core';
import { POS_TILL_PERMISSIONS, POS_TILL_ROLE_CODE } from '@vendurepos/plugin';
import { SUPERADMIN_USERNAME } from './constants';
import { readTesterEnv } from './store-env';
import { config } from './vendure-config';

async function seed() {
  const { app } = await bootstrapWorker(config);
  const users = app.get(TransactionalConnection).rawConnection.getRepository(User);
  const user = await users.findOneOrFail({ where: { identifier: SUPERADMIN_USERNAME }, relations: ['roles', 'roles.channels'] });
  const ctx = await app.get(RequestContextService).create({ apiType: 'admin', user });
  const roles = app.get(RoleService);
  const channels = app.get(ChannelService);
  const { items: [existing] } = await roles.findAll(ctx, { filter: { code: { eq: POS_TILL_ROLE_CODE } } });
  const channelIds: ID[] = [];
  let totalItems: number;
  do {
    const page = await channels.findAll(ctx, { skip: channelIds.length });
    channelIds.push(...page.items.map(channel => channel.id));
    totalItems = page.totalItems;
  } while (channelIds.length < totalItems);
  const role = existing ? await roles.update(ctx, {
    id: existing.id, permissions: [...new Set([...existing.permissions, ...POS_TILL_PERMISSIONS])] as Permission[],
    channelIds: [...new Set([...existing.channels.map(channel => channel.id), ...channelIds])],
  }) : await roles.create(ctx, {
    code: POS_TILL_ROLE_CODE, description: 'VendurePOS till', permissions: POS_TILL_PERMISSIONS as Permission[], channelIds,
  });
  const { username, password } = readTesterEnv(process.env, SUPERADMIN_USERNAME);
  if (await users.findOneBy({ identifier: username })) throw new Error(`tester ${username} already exists`);
  await app.get(AdministratorService).create(ctx, {
    firstName: 'Demo', lastName: 'Tester', emailAddress: username, password, roleIds: [role.id],
  });
  console.log(`Seeded tester ${username} with role ${role.code}`);
  await app.close();
}

seed().catch(error => {
  console.error(error);
  process.exit(1);
});
