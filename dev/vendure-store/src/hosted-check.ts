import { POS_TILL_PERMISSIONS } from '@vendurepos/plugin';
import { POS_CHANNEL_CODE, POS_CHANNEL_TOKEN, SERVER_HOST, SERVER_PORT, SUPERADMIN_USERNAME } from './constants';
import { readTesterEnv } from './store-env';

const ADMIN_API = `http://${SERVER_HOST}:${SERVER_PORT}/admin-api`;

async function check() {
  const { username, password } = readTesterEnv(process.env, SUPERADMIN_USERNAME);
  const headers = { 'content-type': 'application/json', 'vendure-token': POS_CHANNEL_TOKEN };
  const login = await fetch(ADMIN_API, {
    method: 'POST', headers,
    body: JSON.stringify({
      query: `mutation Login($username: String!, $password: String!) {
        login(username: $username, password: $password) { ... on CurrentUser { identifier } }
      }`,
      variables: { username, password },
    }),
  });
  if (!login.ok) throw new Error(`Login HTTP ${login.status}`);
  const loggedIn = await login.json();
  const token = login.headers.get('vendure-auth-token');
  if (loggedIn.errors?.length || loggedIn.data?.login?.identifier !== username || !token) throw new Error(`Login failed for tester ${username}`);
  const response = await fetch(ADMIN_API, {
    method: 'POST', headers: { ...headers, Authorization: `Bearer ${token}` },
    body: JSON.stringify({ query: '{ me { channels { code permissions } } }' }),
  });
  if (!response.ok) throw new Error(`Permissions query HTTP ${response.status}`);
  const body = await response.json();
  if (body.errors?.length) throw new Error(JSON.stringify(body.errors));
  const permissions: string[] | undefined = body.data?.me?.channels.find((channel: { code: string }) => channel.code === POS_CHANNEL_CODE)?.permissions;
  if (!permissions?.includes('TallyPosSell')) throw new Error('Tester lacks TallyPosSell on the POS channel');
  const expected = new Set([...POS_TILL_PERMISSIONS, 'Authenticated']);
  const actual = new Set(permissions);
  const extra = [...actual].filter(permission => !expected.has(permission));
  const missing = [...expected].filter(permission => !actual.has(permission));
  if (extra.length || missing.length) {
    throw new Error(`Tester permissions on the POS channel differ from the POS till role: extra [${extra.join(', ')}] missing [${missing.join(', ')}]`);
  }
  console.log(`ok - tester ${username} signs in with the POS till role only`);
}

check().catch(error => {
  console.error(error);
  process.exit(1);
});
