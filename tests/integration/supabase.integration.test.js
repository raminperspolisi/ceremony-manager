import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import 'fake-indexeddb/auto';

const supabaseUrl = process.env.VITE_SUPABASE_URL;
const anonKey = process.env.VITE_SUPABASE_ANON_KEY;
const serviceRoleKey = process.env.SUPABASE_TEST_SERVICE_ROLE_KEY;
const configured = Boolean(supabaseUrl && anonKey && serviceRoleKey);
const localHosts = new Set(['localhost', '127.0.0.1', '::1']);

if (supabaseUrl && !localHosts.has(new URL(supabaseUrl).hostname)) {
  throw new Error('Integration tests only run against a local Supabase URL (localhost/127.0.0.1/::1).');
}

let admin;
let appSupabase;
let users = [];
let organizations = [];
let offlineSync;

before(async () => {
  if (!configured) return;

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { onLine: true },
  });
  globalThis.document = { visibilityState: 'visible', addEventListener() {} };
  globalThis.window = {
    indexedDB: globalThis.indexedDB,
    addEventListener() {},
    dispatchEvent() {},
    setInterval,
    setTimeout,
    clearTimeout,
  };

  process.env.VITE_SUPABASE_URL = supabaseUrl;
  process.env.VITE_SUPABASE_ANON_KEY = anonKey;
  admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  appSupabase = createClient(supabaseUrl, anonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  for (const label of ['owner', 'outsider']) {
    const email = `integration-${label}-${suffix}@example.test`;
    const { data, error } = await admin.auth.admin.createUser({
      email,
      password: `Test-${suffix}-Password!`,
      email_confirm: true,
    });
    assert.ifError(error);
    users.push(data.user);
    data.user.integrationPassword = `Test-${suffix}-Password!`;
  }

  for (let index = 0; index < users.length; index += 1) {
    const { data: sessionData, error: signInError } = await appSupabase.auth.signInWithPassword({
      email: users[index].email,
      password: users[index].integrationPassword,
    });
    assert.ifError(signInError);
    const { data: organization, error: organizationError } = await appSupabase
      .rpc('create_organization', { p_name: `Integration ${suffix} ${index}` })
      .single();
    assert.ifError(organizationError);
    organizations.push(organization);
    users[index].session = sessionData.session;
    await appSupabase.auth.signOut();
  }

  const { supabase } = await import('../../src/supabaseClient.js');
  appSupabase = supabase;
  offlineSync = await import('../../src/offlineSync.js');
  await supabase.auth.stopAutoRefresh();
});

after(async () => {
  if (!configured) return;
  await appSupabase.auth.signOut();
  if (organizations.length) {
    const { error } = await admin.from('customers').delete()
      .in('organization_id', organizations.map((organization) => organization.id));
    assert.ifError(error);
  }
  for (const organization of organizations) {
    const { error } = await admin.from('organizations').delete().eq('id', organization.id);
    assert.ifError(error);
  }
  for (const user of users) {
    const { error } = await admin.auth.admin.deleteUser(user.id);
    assert.ifError(error);
  }
});

test('RLS isolates organizations and tenant rows between unrelated users', {
  skip: !configured && 'Set local Supabase integration environment variables to run this suite.',
}, async () => {
  const ownerSession = users[0].session;
  const outsiderSession = users[1].session;

  await appSupabase.auth.setSession(ownerSession);
  const ownerVisible = await appSupabase.from('organizations').select('id').in('id', organizations.map((row) => row.id));
  assert.ifError(ownerVisible.error);
  assert.deepEqual(ownerVisible.data.map((row) => row.id), [organizations[0].id]);

  const { data: customer, error: insertError } = await appSupabase
    .from('customers')
    .insert({ 'Full name': 'RLS integration fixture', organization_id: organizations[0].id })
    .select('id, organization_id')
    .single();
  assert.ifError(insertError);
  assert.equal(customer.organization_id, organizations[0].id);

  const crossOrganizationInsert = await appSupabase
    .from('customers')
    .insert({ 'Full name': 'Must be blocked by RLS', organization_id: organizations[1].id })
    .select('id');
  assert.equal(crossOrganizationInsert.error?.code, '42501');

  await appSupabase.auth.setSession(outsiderSession);
  const hiddenOrganizations = await appSupabase.from('organizations').select('id').eq('id', organizations[0].id);
  assert.ifError(hiddenOrganizations.error);
  assert.deepEqual(hiddenOrganizations.data, []);
  const hiddenMemberships = await appSupabase.from('organization_memberships')
    .select('organization_id').eq('organization_id', organizations[0].id);
  assert.ifError(hiddenMemberships.error);
  assert.deepEqual(hiddenMemberships.data, []);
  const hiddenCustomers = await appSupabase.from('customers').select('id').eq('id', customer.id);
  assert.ifError(hiddenCustomers.error);
  assert.deepEqual(hiddenCustomers.data, []);
});

test('a failed restore RPC rolls back earlier writes in the same request', {
  skip: !configured && 'Set local Supabase integration environment variables to run this suite.',
}, async () => {
  await appSupabase.auth.setSession(users[0].session);
  const { data: customer, error: createError } = await appSupabase
    .from('customers')
    .insert({ 'Full name': 'Before rollback test', organization_id: organizations[0].id })
    .select('id, organization_id')
    .single();
  assert.ifError(createError);

  const { error: restoreError } = await appSupabase.rpc('restore_backup_transaction', {
    p_organization_id: organizations[0].id,
    p_operations: [
      {
        operation: 'update',
        table: 'customers',
        id: customer.id,
        values: { 'Full name': 'This update must roll back' },
      },
      {
        operation: 'insert',
        table: 'customers',
        rows: [{
          sourceId: 'forced-failure',
          token: '__restore_id__:customers:forced-failure',
          row: { 'Full name': 'Invalid fixture', offline_sync_id: 'not-a-uuid' },
        }],
      },
    ],
  });
  assert.ok(restoreError);

  const { data: unchanged, error: readError } = await appSupabase
    .from('customers').select('Full name').eq('id', customer.id).single();
  assert.ifError(readError);
  assert.equal(unchanged['Full name'], 'Before rollback test');
});

test('offline writes replay to Supabase and remain visible to the owning organization', {
  skip: !configured && 'Set local Supabase integration environment variables to run this suite.',
}, async () => {
  await appSupabase.auth.setSession(users[0].session);
  offlineSync.setOfflineUser(users[0].id);
  offlineSync.setOfflineOrganization(organizations[0].id);
  globalThis.navigator.onLine = false;

  const localInsert = await offlineSync.insertRows('customers', [{ 'Full name': 'Offline integration fixture' }]);
  assert.equal(localInsert.offline, true);
  const localId = localInsert.data[0].id;

  globalThis.navigator.onLine = true;
  await offlineSync.syncPendingMutations();
  assert.deepEqual(await offlineSync.syncBeforeSignOut(users[0].id), undefined);

  globalThis.navigator.onLine = false;
  const localRows = await offlineSync.readTable('customers');
  assert.ok(localRows.data.some((row) => row.id === localId));
  assert.ok(localRows.data.find((row) => row.id === localId).organization_id === organizations[0].id);

  globalThis.navigator.onLine = true;
  const serverRows = await appSupabase.from('customers')
    .select('id, organization_id, "Full name"')
    .eq('organization_id', organizations[0].id);
  assert.ifError(serverRows.error);
  assert.ok(serverRows.data.some((row) => (
    row['Full name'] === 'Offline integration fixture'
    && row.organization_id === organizations[0].id
  )));
});
