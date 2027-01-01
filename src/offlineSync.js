import { supabase, SUPABASE_ANON_KEY, SUPABASE_URL } from './supabaseClient.js';

const DATABASE_NAME = 'ceremony-manager-offline';
const DATABASE_VERSION = 1;
const CACHE_PAGE_SIZE = 100;
const READ_TIMEOUT_MS = 8000;
const INVENTORY_READ_TIMEOUT_MS = 20000;
export const INVENTORY_LIST_COLUMNS = 'id, organization_id, title, item_type, sort_order, base_cost, price_level1, price_level2, price_level3, minimum_stock';
const PENDING_ID_PREFIX = 'offline:';
const OFFLINE_CACHE_TABLES = [
  'customers',
  'ceremonies',
  'events',
  'event_tasks',
  'inventory',
  'quotations',
  'invoices',
  'invoice_expenses',
  'financial_accounts',
  'cash_transactions',
  'bot_catalog_items',
  'bot_orders',
  'inventory_warehouses',
  'inventory_suppliers',
  'inventory_stock_movements',
  'inventory_purchase_receipts',
  'inventory_transfers',
  'inventory_reservations',
  'business_contacts',
  'workspace_tasks',
];
const TENANT_TABLES = new Set([
  'customers',
  'ceremonies',
  'events',
  'event_tasks',
  'inventory',
  'quotations',
  'invoices',
  'invoice_expenses',
  'financial_accounts',
  'cash_transactions',
  'bot_orders',
  'inventory_warehouses',
  'inventory_suppliers',
  'inventory_stock_movements',
  'inventory_purchase_receipts',
  'inventory_transfers',
  'inventory_reservations',
  'business_contacts',
  'workspace_tasks',
]);

let databasePromise;
let activeUserId = null;
let activeOrganizationId = null;
let syncPromise = null;
let syncStatus = navigator.onLine ? 'online' : 'offline';
const statusListeners = new Set();

const notifyStatus = (nextStatus) => {
  syncStatus = nextStatus;
  statusListeners.forEach((listener) => listener(nextStatus));
  window.dispatchEvent(new CustomEvent('offline-sync-status', { detail: nextStatus }));
};

const openDatabase = () => {
  if (!('indexedDB' in window)) {
    return Promise.reject(new Error('ذخیره‌سازی آفلاین در این مرورگر پشتیبانی نمی‌شود.'));
  }
  if (databasePromise) return databasePromise;

  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      const records = database.createObjectStore('records', { keyPath: 'key' });
      records.createIndex('by-user-table', ['userId', 'table']);
      records.createIndex('by-user-table-id', ['userId', 'table', 'id'], { unique: true });
      const mutations = database.createObjectStore('mutations', { keyPath: 'seq', autoIncrement: true });
      mutations.createIndex('by-user', 'userId');
      const idMappings = database.createObjectStore('idMappings', { keyPath: 'key' });
      idMappings.createIndex('by-user', 'userId');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      databasePromise = null;
      reject(request.error || new Error('بازکردن حافظهٔ آفلاین ناموفق بود.'));
    };
  });
  return databasePromise;
};

const requestResult = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error || new Error('خواندن حافظهٔ آفلاین ناموفق بود.'));
});

const getStore = async (name, mode = 'readonly') => {
  const database = await openDatabase();
  const transaction = database.transaction(name, mode);
  return { store: transaction.objectStore(name), transaction };
};

const getUserId = async () => {
  if (!activeUserId) {
    const { data, error } = await supabase.auth.getSession();
    if (error) throw error;
    activeUserId = data.session?.user?.id || null;
  }
  if (!activeUserId) throw new Error('برای استفاده از داده‌های آفلاین ابتدا باید آنلاین وارد حساب شوید.');
  if (!activeOrganizationId) throw new Error('برای دسترسی به داده‌ها باید یک فضای کاری انتخاب شود.');
  return `${activeUserId}:${activeOrganizationId}`;
};

const organizationIdForScope = (userScope) => String(userScope).split(':').slice(1).join(':');
const withOrganizationForScope = (table, row, userScope) => (
  TENANT_TABLES.has(table)
    ? { ...row, organization_id: organizationIdForScope(userScope) }
    : row
);
const withOrganizationFilter = (table, filters, organizationId) => {
  if (!TENANT_TABLES.has(table)) return filters;
  if (!organizationId) throw new Error('همگام‌سازی تغییر فاقد شناسهٔ فضای کاری مجاز نیست.');
  return [...filters, { column: 'organization_id', operator: 'eq', value: organizationId }];
};

const makeCacheKey = (userId, table, id) => `${userId}:${table}:${String(id)}`;
const makeMappingKey = (userId, table, localId) => `${userId}:${table}:${String(localId)}`;
const isPendingId = (id) => String(id).startsWith(PENDING_ID_PREFIX);
const makePendingId = () => `${PENDING_ID_PREFIX}${crypto.randomUUID()}`;
const isNetworkError = (error) =>
  !navigator.onLine ||
  error?.name === 'TypeError' ||
  error?.name === 'AbortError' ||
  /abort|failed to fetch|network|offline|load failed|fetch failed|timed? ?out/i.test(error?.message || '');

const updateNetworkStatus = async () => {
  if (syncPromise) return;
  if (!navigator.onLine) {
    notifyStatus('offline-pending');
    return;
  }

  let timeoutId;
  try {
    const controller = new AbortController();
    timeoutId = setTimeout(() => controller.abort(), 4000);
    const response = await fetch(`${SUPABASE_URL}/auth/v1/health`, {
      cache: 'no-store',
      signal: controller.signal,
      headers: { apikey: SUPABASE_ANON_KEY },
    });
    if (!response.ok) throw new Error(`Supabase health check returned ${response.status}.`);
    clearTimeout(timeoutId);
    notifyStatus('online');
  } catch {
    if (timeoutId) clearTimeout(timeoutId);
    notifyStatus(navigator.onLine ? 'server-unavailable' : 'offline-pending');
  }
};

const getMappings = async (userId) => {
  const { store } = await getStore('idMappings');
  return requestResult(store.index('by-user').getAll(userId));
};

const localizeRows = async (userId, table, rows) => {
  const mappings = await getMappings(userId);
  const localIdByServerId = new Map(
    mappings.filter((mapping) => mapping.table === table)
      .map((mapping) => [String(mapping.serverId), mapping.localId]),
  );
  const localIdByTableAndServerId = new Map(mappings.map((mapping) => [
    `${mapping.table}:${String(mapping.serverId)}`,
    mapping.localId,
  ]));
  const referenceTables = {
    event_tasks: { event_id: 'events' },
    invoices: {
      quotation_id: 'quotations',
      event_id: 'events',
    },
    invoice_expenses: {
      invoice_id: 'invoices',
      account_id: 'financial_accounts',
      cash_transaction_id: 'cash_transactions',
    },
    cash_transactions: {
      account_id: 'financial_accounts',
      transfer_to_account_id: 'financial_accounts',
      invoice_id: 'invoices',
      event_id: 'events',
      reversal_of_transaction_id: 'cash_transactions',
    },
    inventory_stock_movements: {
      inventory_id: 'inventory',
      warehouse_id: 'inventory_warehouses',
      reservation_id: 'inventory_reservations',
    },
    inventory_purchase_receipts: {
      inventory_id: 'inventory',
      warehouse_id: 'inventory_warehouses',
      supplier_id: 'inventory_suppliers',
    },
    inventory_transfers: {
      inventory_id: 'inventory',
      from_warehouse_id: 'inventory_warehouses',
      to_warehouse_id: 'inventory_warehouses',
    },
    inventory_reservations: {
      inventory_id: 'inventory',
      warehouse_id: 'inventory_warehouses',
    },
  };
  return rows.map((row) => {
    const localId = localIdByServerId.get(String(row.id));
    let localizedRow = localId === undefined ? row : { ...row, id: localId };
    const itemField = table === 'quotations' ? 'items_json' : table === 'invoices' ? 'items_data' : null;
    if (itemField && Array.isArray(row[itemField])) {
      localizedRow = {
        ...localizedRow,
        [itemField]: row[itemField].map((item) => {
          if (item.inventory_id === undefined || item.inventory_id === null) return item;
          const localInventoryId = localIdByTableAndServerId.get(`inventory:${String(item.inventory_id)}`);
          return localInventoryId === undefined
            ? item
            : { ...item, inventory_id: localInventoryId };
        }),
      };
    }
    for (const [column, referencedTable] of Object.entries(referenceTables[table] || {})) {
      if (row[column] === undefined || row[column] === null) continue;
      const localizedReferenceId = localIdByTableAndServerId.get(`${referencedTable}:${String(row[column])}`);
      if (localizedReferenceId !== undefined) {
        localizedRow = { ...localizedRow, [column]: localizedReferenceId };
      }
    }
    return localizedRow;
  });
};

const cacheRows = async (userId, table, rows) => {
  if (!rows?.length) return;
  const localizedRows = await localizeRows(userId, table, rows);
  const { store, transaction } = await getStore('records', 'readwrite');
  for (const row of localizedRows) {
    if (row.id === undefined || row.id === null) continue;
    const key = makeCacheKey(userId, table, row.id);
    const existing = await requestResult(store.get(key));
    if (existing?.pending) continue;
    store.put({
      key,
      userId,
      table,
      id: row.id,
      serverId: row.id,
      value: { ...existing?.value, ...row },
      pending: false,
      deleted: false,
    });
  }
  await new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error('ذخیرهٔ دادهٔ آفلاین ناموفق بود.'));
    transaction.onabort = () => reject(transaction.error || new Error('ذخیرهٔ دادهٔ آفلاین لغو شد.'));
  });
};

const pruneCachedTable = async (userId, table, serverRows) => {
  const localizedRows = await localizeRows(userId, table, serverRows);
  const currentIds = new Set(localizedRows.map((row) => String(row.id)));
  const { store, transaction } = await getStore('records', 'readwrite');
  const entries = await requestResult(store.index('by-user-table').getAll([userId, table]));
  for (const entry of entries) {
    if (!entry.pending && !currentIds.has(String(entry.id))) store.delete(entry.key);
  }
  await new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error('همگام‌سازی حافظهٔ محلی ناموفق بود.'));
  });
};

const getCachedEntries = async (userId, table) => {
  const { store } = await getStore('records');
  return requestResult(store.index('by-user-table').getAll([userId, table]));
};

const getCachedRows = async (userId, table) => {
  const entries = await getCachedEntries(userId, table);
  return entries.filter((entry) => !entry.deleted).map((entry) => entry.value);
};

const matchesFilter = (row, filter) => {
  const value = row[filter.column];
  if (filter.operator === 'in') return filter.value.some((item) => String(item) === String(value));
  if (filter.operator === 'notNull') return value !== null && value !== undefined;
  if (filter.operator === 'isNull') return value === null || value === undefined;
  return String(value) === String(filter.value);
};

const filterRows = (rows, filters = []) => rows.filter((row) => filters.every((filter) => matchesFilter(row, filter)));

const projectColumns = (rows, columns) => {
  if (!columns || columns.trim() === '*') return rows;
  const names = columns.split(',').map((column) => column.trim().replace(/^"|"$/g, ''));
  return rows.map((row) => Object.fromEntries(names.filter((name) => name in row).map((name) => [name, row[name]])));
};

const sortRows = (rows, orderBy, ascending = true) => {
  if (!orderBy) return rows;
  const columns = Array.isArray(orderBy) ? orderBy : [orderBy];
  const direction = ascending ? 1 : -1;
  return rows.sort((first, second) => {
    for (const column of columns) {
      const a = first[column];
      const b = second[column];
      if (a === b) continue;
      if (a === null || a === undefined) return -direction;
      if (b === null || b === undefined) return direction;
      return (a < b ? -1 : 1) * direction;
    }
    return 0;
  });
};

const buildQuery = (
  table,
  { columns = '*', filters = [], orderBy, ascending = true, limit, offset } = {},
  organizationId = activeOrganizationId,
) => {
  let query = supabase.from(table).select(columns);
  const scopedFilters = TENANT_TABLES.has(table)
    ? [...filters, { column: 'organization_id', operator: 'eq', value: organizationId }]
    : filters;
  for (const filter of scopedFilters) {
    if (filter.operator === 'in') query = query.in(filter.column, filter.value);
    else if (filter.operator === 'notNull') query = query.not(filter.column, 'is', null);
    else if (filter.operator === 'isNull') query = query.is(filter.column, null);
    else query = query.eq(filter.column, filter.value);
  }
  const orderColumns = Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : [];
  for (const column of orderColumns) query = query.order(column, { ascending });
  if (offset !== undefined && limit) query = query.range(offset, offset + limit - 1);
  else if (limit) query = query.limit(limit);
  return query;
};

export const setOfflineUser = (userId) => {
  if (activeUserId !== (userId || null)) activeOrganizationId = null;
  activeUserId = userId || null;
  if (!activeUserId) {
    activeOrganizationId = null;
    notifyStatus(navigator.onLine ? 'online' : 'offline');
    return;
  }
  notifyStatus(navigator.onLine ? 'online' : 'offline');
  if (activeOrganizationId && navigator.onLine) void syncPendingMutations();
};

export const setOfflineOrganization = (organizationId) => {
  if (activeOrganizationId === (organizationId || null)) return;
  activeOrganizationId = organizationId || null;
  notifyStatus(navigator.onLine ? 'online' : 'offline');
  if (activeOrganizationId && activeUserId && navigator.onLine) void syncPendingMutations();
};

export async function restoreRowsTransaction(organizationId, operations) {
  if (!navigator.onLine) {
    return { data: null, error: { message: 'بازیابی پشتیبان به اتصال آنلاین نیاز دارد؛ هیچ تغییری اعمال نشد.' } };
  }
  return supabase.rpc('restore_backup_transaction', {
    p_organization_id: organizationId,
    p_operations: operations,
  });
}

export async function clearOfflineDataForUser(userId) {
  if (!userId) return;
  const database = await openDatabase();
  const scopePrefix = `${userId}:`;
  const transaction = database.transaction(['records', 'mutations', 'idMappings'], 'readwrite');
  const records = transaction.objectStore('records');
  const mutations = transaction.objectStore('mutations');
  const idMappings = transaction.objectStore('idMappings');
  const [recordEntries, pendingMutations, mappings] = await Promise.all([
    requestResult(records.getAll()),
    requestResult(mutations.getAll()),
    requestResult(idMappings.getAll()),
  ]);
  if (pendingMutations.some((mutation) => mutation.userId?.startsWith(scopePrefix))) {
    transaction.abort();
    throw new Error('تغییرات آفلاین همگام‌نشده وجود دارد؛ پس از اتصال دوباره تلاش کنید تا اطلاعات از دست نرود.');
  }
  recordEntries
    .filter((entry) => entry.userId?.startsWith(scopePrefix))
    .forEach((entry) => records.delete(entry.key));
  mappings
    .filter((mapping) => mapping.userId?.startsWith(scopePrefix))
    .forEach((mapping) => idMappings.delete(mapping.key));
  await new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error('پاک‌سازی داده‌های آفلاین ناموفق بود.'));
    transaction.onabort = () => reject(transaction.error || new Error('پاک‌سازی داده‌های آفلاین لغو شد.'));
  });
}

export async function syncBeforeSignOut(userId) {
  if (!userId) return;
  if (navigator.onLine && activeUserId === userId && activeOrganizationId) {
    await syncPendingMutations();
  }
  const { store } = await getStore('mutations');
  const pendingMutations = await requestResult(store.getAll());
  if (pendingMutations.some((mutation) => mutation.userId?.startsWith(`${userId}:`))) {
    throw new Error('تغییرات آفلاین همگام‌نشده وجود دارد؛ برای جلوگیری از حذف اطلاعات، ابتدا اتصال را برقرار و همگام‌سازی را کامل کنید.');
  }
}

export const getOfflineSyncStatus = () => syncStatus;
export const subscribeOfflineSyncStatus = (listener) => {
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
};

export async function readTable(table, options = {}) {
  const requireOnline = options.requireOnline === true;
  let networkReadError = null;
  try {
    const userId = await getUserId();
    const organizationId = organizationIdForScope(userId);
    if (navigator.onLine) {
      const defaultTimeoutMs = table === 'inventory' || table.startsWith('inventory_')
        ? INVENTORY_READ_TIMEOUT_MS
        : READ_TIMEOUT_MS;
      const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
      const rows = [];
      const requestedLimit = options.limit ?? Number.POSITIVE_INFINITY;
      let result = { data: [], error: null };
      while (rows.length < requestedLimit) {
        const pageLimit = Math.min(CACHE_PAGE_SIZE, requestedLimit - rows.length);
        const controller = new AbortController();
        const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs);
        try {
          result = await buildQuery(table, {
            ...options,
            limit: pageLimit,
            offset: (options.offset || 0) + rows.length,
          }, organizationId).abortSignal(controller.signal);
        } catch (error) {
          result = { data: null, error };
        } finally {
          window.clearTimeout(timeoutId);
        }
        if (result.error) break;
        const page = result.data || [];
        rows.push(...page);
        if (page.length < pageLimit) break;
      }

      if (!result.error) result.data = rows;
      const { data, error } = result;
      if (!error) {
        await cacheRows(userId, table, data || []);
        const cachedEntries = await getCachedEntries(userId, table);
        if (cachedEntries.some((entry) => entry.pending)) {
          let rows = cachedEntries
            .filter((entry) => !entry.deleted)
            .map((entry) => entry.value);
          rows = filterRows(rows, options.filters);
          sortRows(rows, options.orderBy, options.ascending);
          if (options.offset !== undefined && options.limit) rows = rows.slice(options.offset, options.offset + options.limit);
          else if (options.limit) rows = rows.slice(0, options.limit);
          return { data: projectColumns(rows, options.columns), error: null, offline: false };
        }
        return { data: data || [], error: null, offline: false };
      }
      if (!isNetworkError(error)) return { data: null, error };
      networkReadError = error;
      notifyStatus(navigator.onLine ? 'server-unavailable' : 'offline-pending');
      if (requireOnline) {
        return {
          data: null,
          error: { message: 'سرور پاسخ نداد؛ فهرست تازه دریافت نشد.' },
          offline: true,
        };
      }
    }

    if (requireOnline) {
      return {
        data: null,
        error: { message: 'برای دریافت فهرست تازه از سرور، اتصال اینترنت لازم است.' },
        offline: true,
      };
    }

    let rows = await getCachedRows(userId, table);
    if (table === 'inventory' && networkReadError && rows.length === 0) {
      return {
        data: null,
        error: { message: 'سرور پاسخ نداد؛ فهرست کالاها دریافت نشد.' },
        offline: true,
      };
    }
    rows = filterRows(rows, options.filters);
    sortRows(rows, options.orderBy, options.ascending);
    if (options.offset !== undefined && options.limit) rows = rows.slice(options.offset, options.offset + options.limit);
    else if (options.limit) rows = rows.slice(0, options.limit);
    return { data: projectColumns(rows, options.columns), error: null, offline: true };
  } catch (error) {
    return { data: null, error: { message: error.message } };
  }
}

const resolveServerId = async (userId, table, id) => {
  const { store } = await getStore('idMappings');
  const mapping = await requestResult(store.get(makeMappingKey(userId, table, id)));
  return mapping?.serverId ?? id;
};

const rewriteReferences = async (userId, table, value) => {
  const rewritten = { ...value };
  for (const [key, id] of Object.entries(rewritten)) {
    if (key === 'id' || key.endsWith('_id')) {
      const serverId = await resolveServerId(userId, tableForReference(key, table), id);
      rewritten[key] = key === 'quotation_id' ? String(serverId) : serverId;
    }
  }
  const itemField = table === 'quotations' ? 'items_json' : table === 'invoices' ? 'items_data' : null;
  if (itemField && Array.isArray(rewritten[itemField])) {
    rewritten[itemField] = await Promise.all(rewritten[itemField].map(async (item) => {
      if (item.inventory_id === undefined || item.inventory_id === null) return item;
      return {
        ...item,
        inventory_id: await resolveServerId(userId, 'inventory', item.inventory_id),
      };
    }));
  }
  return rewritten;
};

const tableForReference = (key, fallback) => {
  if (key === 'customer_id') return 'customers';
  if (key === 'event_id') return 'events';
  if (key === 'quotation_id') return 'quotations';
  if (key === 'account_id' || key === 'transfer_to_account_id') return 'financial_accounts';
  if (key === 'invoice_id') return 'invoices';
  if (key === 'inventory_id') return 'inventory';
  if (key === 'warehouse_id' || key === 'from_warehouse_id' || key === 'to_warehouse_id') {
    return 'inventory_warehouses';
  }
  if (key === 'supplier_id') return 'inventory_suppliers';
  if (key === 'reservation_id') return 'inventory_reservations';
  if (key === 'cash_transaction_id') return 'cash_transactions';
  return fallback;
};

const rewriteFilters = async (userId, table, filters) => Promise.all(filters.map(async (filter) => ({
  ...filter,
  value: filter.operator === 'in'
    ? await Promise.all(filter.value.map((id) => resolveServerId(userId, tableForReference(filter.column, table), id)))
    : await resolveServerId(userId, tableForReference(filter.column, table), filter.value),
})));

const putLocalRows = async (userId, table, rows, { pending = false } = {}) => {
  const { store, transaction } = await getStore('records', 'readwrite');
  for (const row of rows) {
    const key = makeCacheKey(userId, table, row.id);
    const existing = await requestResult(store.get(key));
    store.put({
      key,
      userId,
      table,
      id: row.id,
      serverId: existing?.serverId ?? (isPendingId(row.id) ? null : row.id),
      value: { ...existing?.value, ...row },
      pending,
      deleted: false,
    });
  }
  await new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error('ذخیرهٔ محلی ناموفق بود.'));
    transaction.onabort = () => reject(transaction.error || new Error('ذخیرهٔ محلی لغو شد.'));
  });
};

const enqueueMutation = async (userId, mutation) => {
  const { store, transaction } = await getStore('mutations', 'readwrite');
  store.add({
    ...mutation,
    userId,
    organizationId: organizationIdForScope(userId),
    createdAt: Date.now(),
  });
  await new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error('ثبت تغییر برای همگام‌سازی ناموفق بود.'));
    transaction.onabort = () => reject(transaction.error || new Error('ثبت تغییر برای همگام‌سازی لغو شد.'));
  });
  notifyStatus(navigator.onLine ? 'pending' : 'offline-pending');
};

const saveOfflineInsert = async (userId, table, rows) => {
  const localRows = rows.map((row) => ({
    ...withOrganizationForScope(table, row, userId),
    id: row.id ?? makePendingId(),
    offline_sync_id: row.offline_sync_id || crypto.randomUUID(),
  }));
  for (const row of localRows) {
    await putLocalRows(userId, table, [row], { pending: true });
    await enqueueMutation(userId, { type: 'insert', table, row });
  }
  return localRows;
};

export async function insertRows(table, rows) {
  const userId = await getUserId();
  if (!(await mustQueueBehindPendingMutations(userId))) {
    const preparedRows = await Promise.all(rows.map((row) => (
      rewriteReferences(userId, table, withOrganizationForScope(table, row, userId))
    )));
    const { data, error } = await supabase.from(table).insert(preparedRows).select('*');
    if (!error) {
      await cacheRows(userId, table, data || []);
      return { data, error: null, offline: false };
    }
    if (!isNetworkError(error)) return { data: null, error };
  }

  try {
    const data = await saveOfflineInsert(userId, table, rows);
    notifyStatus(navigator.onLine ? 'pending' : 'offline-pending');
    if (navigator.onLine) void syncPendingMutations();
    return { data, error: null, offline: true };
  } catch (error) {
    return { data: null, error: { message: error.message } };
  }
}

const getInvoiceCacheRow = async (userId, invoiceId) => {
  const { store } = await getStore('records');
  return requestResult(store.get(makeCacheKey(userId, 'invoices', invoiceId)));
};

const applyCashTransactionResult = async (userId, localRow, result) => {
  if (!result?.transaction) throw new Error('پاسخ ثبت گردش مالی از سرور معتبر نیست.');
  if (localRow && isPendingId(localRow.id)) {
    await reconcileInsertedRow(userId, 'cash_transactions', localRow, result.transaction);
  } else {
    await cacheRows(userId, 'cash_transactions', [result.transaction]);
  }
  if (result.invoice) {
    const invoice = (await localizeRows(userId, 'invoices', [result.invoice]))[0];
    const { id, ...updates } = invoice;
    const changed = await updateCachedRows(userId, 'invoices', [{ column: 'id', operator: 'eq', value: id }], updates);
    if (!changed.length) await cacheRows(userId, 'invoices', [result.invoice]);
  }
  window.dispatchEvent(new Event('offline-data-updated'));
};

export async function recordCashTransaction(transaction) {
  const userId = await getUserId();
  const organizationId = organizationIdForScope(userId);
  const row = {
    ...transaction,
    organization_id: organizationId,
    offline_sync_id: transaction.offline_sync_id || crypto.randomUUID(),
  };

  if (!(await mustQueueBehindPendingMutations(userId))) {
    const serverRow = await rewriteReferences(userId, 'cash_transactions', row);
    const { data, error } = await supabase.rpc('record_cash_transaction', { p_transaction: serverRow });
    if (!error) {
      await applyCashTransactionResult(userId, null, data);
      return { data, error: null, offline: false };
    }

    if (!isNetworkError(error)) {
      const missingReceiptColumn = /reference_number|receipt_note/i.test(error.message || '');
      return {
        data: null,
        error: {
          ...error,
          message: missingReceiptColumn
            ? `${error.message}. ابتدا migration supabase/migrations/20261119000000_reconcile_cashbook_receipt_columns.sql را در SQL Editor سوپابیس اجرا کنید.`
            : error.message,
        },
      };
    }
  }

  try {
    const localRow = { ...row, id: row.id ?? makePendingId() };
    if (localRow.invoice_id !== undefined && localRow.invoice_id !== null) {
      const cachedInvoice = await getInvoiceCacheRow(userId, localRow.invoice_id);
      if (!cachedInvoice || cachedInvoice.deleted) {
        throw new Error('برای ثبت دریافت آفلاین، ابتدا فاکتور را در همین دستگاه بارگیری کنید.');
      }
      const invoice = cachedInvoice.value;
      const paidAmount = Number(invoice.paid_amount || 0) + Number(localRow.amount);
      const totalAmount = Number(invoice.total_price || invoice.total_amount || 0);
      if (paidAmount > totalAmount) throw new Error('مبلغ دریافت از مانده فاکتور بیشتر است.');
      await updateCachedRows(
        userId,
        'invoices',
        [{ column: 'id', operator: 'eq', value: localRow.invoice_id }],
        {
          paid_amount: paidAmount,
          payment_status: paidAmount >= totalAmount ? 'paid' : 'deposit_paid',
        },
        { pending: true },
      );
    }
    await putLocalRows(userId, 'cash_transactions', [localRow], { pending: true });
    await enqueueMutation(userId, { type: 'cash-transaction', table: 'cash_transactions', row: localRow });
    window.dispatchEvent(new Event('offline-data-updated'));
    if (navigator.onLine) void syncPendingMutations();
    return { data: localRow, error: null, offline: true };
  } catch (error) {
    return { data: null, error: { message: error.message } };
  }
}

export async function reverseCashTransaction(transactionId, reason) {
  if (!navigator.onLine) {
    return { data: null, error: { message: 'برای ثبت برگشت مالی، اتصال اینترنت لازم است.' } };
  }

  try {
    const userId = await getUserId();
    if ((await getPendingMutations(userId)).length) {
      return {
        data: null,
        error: { message: 'ابتدا تغییرهای در صف همگام‌سازی را کامل کنید؛ سپس برگشت مالی را ثبت کنید.' },
      };
    }

    const serverTransactionId = await resolveServerId(userId, 'cash_transactions', transactionId);
    if (isPendingId(serverTransactionId)) {
      return {
        data: null,
        error: { message: 'ابتدا گردش اصلی را همگام‌سازی کنید؛ سپس برگشت مالی را ثبت کنید.' },
      };
    }

    const { data, error } = await supabase.rpc('reverse_cash_transaction', {
      p_transaction_id: serverTransactionId,
      p_reason: reason,
    });
    if (error) return { data: null, error };
    if (!data?.transaction) {
      return { data: null, error: { message: 'پاسخ ثبت برگشت از سرور معتبر نیست.' } };
    }

    await applyCashTransactionResult(userId, null, data);
    if (data.invoice_expense_id) {
      await updateCachedRows(
        userId,
        'invoice_expenses',
        [{ column: 'id', operator: 'eq', value: data.invoice_expense_id }],
        { is_paid: false, payment_date: null, account_id: null, cash_transaction_id: null },
      );
      window.dispatchEvent(new Event('offline-data-updated'));
    }
    return { data, error: null, offline: false };
  } catch (error) {
    return { data: null, error: { message: error.message } };
  }
}

export async function editCashTransaction(transactionId, transaction, reason) {
  if (!navigator.onLine) {
    return { data: null, error: { message: 'برای اصلاح گردش مالی، اتصال اینترنت لازم است.' } };
  }

  try {
    const userId = await getUserId();
    if ((await getPendingMutations(userId)).length) {
      return {
        data: null,
        error: { message: 'ابتدا تغییرهای در صف همگام‌سازی را کامل کنید؛ سپس گردش را اصلاح کنید.' },
      };
    }

    const serverTransactionId = await resolveServerId(userId, 'cash_transactions', transactionId);
    if (isPendingId(serverTransactionId)) {
      return {
        data: null,
        error: { message: 'ابتدا گردش ذخیره‌شده را همگام‌سازی کنید؛ سپس آن را اصلاح کنید.' },
      };
    }
    const organizationId = organizationIdForScope(userId);
    const row = await rewriteReferences(userId, 'cash_transactions', {
      ...transaction,
      organization_id: organizationId,
    });
    const { data, error } = await supabase.rpc('edit_cash_transaction', {
      p_transaction_id: serverTransactionId,
      p_transaction: row,
      p_reason: reason,
    });
    if (error) return { data: null, error };
    if (!data?.transaction) {
      return { data: null, error: { message: 'پاسخ اصلاح گردش از سرور معتبر نیست.' } };
    }

    await applyCashTransactionResult(userId, null, data);
    if (data.invoice_expense) {
      await cacheRows(userId, 'invoice_expenses', [data.invoice_expense]);
    }
    return { data, error: null, offline: false };
  } catch (error) {
    return { data: null, error: { message: error.message } };
  }
}

export async function payInvoiceExpense(expenseId, accountId, paymentDate) {
  if (!navigator.onLine) {
    return { data: null, error: { message: 'برای ثبت پرداخت هزینهٔ فاکتور، اتصال اینترنت لازم است.' } };
  }
  if (isPendingId(expenseId)) {
    return { data: null, error: { message: 'ابتدا هزینهٔ ذخیره‌شده را همگام‌سازی کنید، سپس پرداخت آن را ثبت کنید.' } };
  }
  if (isPendingId(accountId)) {
    return { data: null, error: { message: 'ابتدا حساب صندوق/بانک را همگام‌سازی کنید، سپس پرداخت را ثبت کنید.' } };
  }

  const userId = await getUserId();
  const serverExpenseId = await resolveServerId(userId, 'invoice_expenses', expenseId);
  const serverAccountId = await resolveServerId(userId, 'financial_accounts', accountId);
  const { data, error } = await supabase.rpc('pay_invoice_expense', {
    p_expense_id: serverExpenseId,
    p_account_id: serverAccountId,
    p_payment_date: paymentDate,
    p_offline_sync_id: crypto.randomUUID(),
  });
  if (error) return { data: null, error };
  if (!data?.expense || !data?.transaction) {
    return { data: null, error: { message: 'پاسخ ثبت پرداخت هزینه از سرور معتبر نیست.' } };
  }

  await cacheRows(userId, 'invoice_expenses', [data.expense]);
  await cacheRows(userId, 'cash_transactions', [data.transaction]);
  window.dispatchEvent(new Event('offline-data-updated'));
  return { data, error: null, offline: false };
}

const updateCachedRows = async (userId, table, filters, updates, { pending = false } = {}) => {
  const { store, transaction } = await getStore('records', 'readwrite');
  const entries = await requestResult(store.index('by-user-table').getAll([userId, table]));
  const changed = [];
  for (const entry of entries) {
    if (entry.deleted || !filters.every((filter) => matchesFilter(entry.value, filter))) continue;
    const value = { ...entry.value, ...updates };
    changed.push(value);
    store.put({ ...entry, value, pending });
  }
  await new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error('به‌روزرسانی محلی ناموفق بود.'));
    transaction.onabort = () => reject(transaction.error || new Error('به‌روزرسانی محلی لغو شد.'));
  });
  return changed;
};

export async function updateRows(table, updates, filters) {
  const userId = await getUserId();
  const organizationId = organizationIdForScope(userId);
  if (TENANT_TABLES.has(table) && Object.hasOwn(updates, 'organization_id')) {
    return { data: null, error: { message: 'تغییر سازمان یک رکورد مجاز نیست.' } };
  }
  if (!(await mustQueueBehindPendingMutations(userId))) {
    const serverFilters = withOrganizationFilter(
      table,
      await rewriteFilters(userId, table, filters),
      organizationId,
    );
    const serverUpdates = await rewriteReferences(userId, table, updates);
    let query = supabase.from(table).update(serverUpdates);
    for (const filter of serverFilters) {
      if (filter.operator === 'in') query = query.in(filter.column, filter.value);
      else query = query.eq(filter.column, filter.value);
    }
    const { data, error } = await query.select('*');
    if (!error) {
      await updateCachedRows(userId, table, filters, updates);
      await cacheRows(userId, table, data || []);
      window.dispatchEvent(new Event('offline-data-updated'));
      return { data, error: null, offline: false };
    }
    if (!isNetworkError(error)) return { data: null, error };
  }

  try {
    const changed = await updateCachedRows(userId, table, filters, updates, { pending: true });
    await enqueueMutation(userId, { type: 'update', table, updates, filters });
    window.dispatchEvent(new Event('offline-data-updated'));
    if (navigator.onLine) void syncPendingMutations();
    return { data: changed, error: null, offline: true };
  } catch (error) {
    return { data: null, error: { message: error.message } };
  }
}

const markDeletedRows = async (userId, table, filters, deleted = true, pending = deleted) => {
  const { store, transaction } = await getStore('records', 'readwrite');
  const entries = await requestResult(store.index('by-user-table').getAll([userId, table]));
  for (const entry of entries) {
    if (filters.every((filter) => matchesFilter(entry.value, filter))) {
      store.put({ ...entry, deleted, pending });
    }
  }
  await new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error('حذف محلی ناموفق بود.'));
    transaction.onabort = () => reject(transaction.error || new Error('حذف محلی لغو شد.'));
  });
};

const purgeDeletedRows = async (userId, table, filters) => {
  const { store, transaction } = await getStore('records', 'readwrite');
  const entries = await requestResult(store.index('by-user-table').getAll([userId, table]));
  for (const entry of entries) {
    if (entry.deleted && filters.every((filter) => matchesFilter(entry.value, filter))) {
      store.delete(entry.key);
    }
  }
  await new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error('پاک‌کردن رکورد حذف‌شده ناموفق بود.'));
  });
};

export async function deleteRows(table, filters) {
  const userId = await getUserId();
  const organizationId = organizationIdForScope(userId);
  if (!(await mustQueueBehindPendingMutations(userId))) {
    const serverFilters = withOrganizationFilter(
      table,
      await rewriteFilters(userId, table, filters),
      organizationId,
    );
    let query = supabase.from(table).delete();
    for (const filter of serverFilters) {
      if (filter.operator === 'in') query = query.in(filter.column, filter.value);
      else query = query.eq(filter.column, filter.value);
    }
    const { error } = await query;
    if (!error) {
      await markDeletedRows(userId, table, filters, true, false);
      await purgeDeletedRows(userId, table, filters);
      return { data: null, error: null, offline: false };
    }
    if (!isNetworkError(error)) return { data: null, error };
  }

  try {
    await markDeletedRows(userId, table, filters);
    await enqueueMutation(userId, { type: 'delete', table, filters });
    if (navigator.onLine) void syncPendingMutations();
    return { data: null, error: null, offline: true };
  } catch (error) {
    return { data: null, error: { message: error.message } };
  }
}

const removeMutation = async (seq) => {
  const { store, transaction } = await getStore('mutations', 'readwrite');
  store.delete(seq);
  await new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error('پاک‌کردن صف همگام‌سازی ناموفق بود.'));
  });
};

const reconcileInsertedRow = async (userId, table, localRow, serverRow) => {
  const localId = localRow.id;
  const { store, transaction } = await getStore('idMappings', 'readwrite');
  store.put({
    key: makeMappingKey(userId, table, localId),
    userId,
    table,
    localId,
    serverId: serverRow.id,
  });
  await new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error('ذخیرهٔ شناسهٔ همگام‌شده ناموفق بود.'));
  });

  const localizedServerRow = (await localizeRows(userId, table, [serverRow]))[0];
  const { store: recordStore, transaction: recordTransaction } = await getStore('records', 'readwrite');
  const recordKey = makeCacheKey(userId, table, localId);
  const entry = await requestResult(recordStore.get(recordKey));
  if (entry) {
    recordStore.put({
      ...entry,
      serverId: serverRow.id,
      pending: false,
      value: { ...entry.value, ...localizedServerRow, id: localId },
    });
  }
  await new Promise((resolve, reject) => {
    recordTransaction.oncomplete = resolve;
    recordTransaction.onerror = () => reject(recordTransaction.error || new Error('به‌روزرسانی رکورد همگام‌شده ناموفق بود.'));
  });
};

const discardLocalInsertedRow = async (userId, table, localRow) => {
  const { store, transaction } = await getStore('records', 'readwrite');
  store.delete(makeCacheKey(userId, table, localRow.id));
  await new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error('پاک‌کردن فاکتور تکراری از حافظهٔ محلی ناموفق بود.'));
  });
};

const getPendingMutations = async (userId) => {
  const { store } = await getStore('mutations');
  return requestResult(store.index('by-user').getAll(userId));
};

async function mustQueueBehindPendingMutations(userId) {
  if (!navigator.onLine) return true;
  if (!(await getPendingMutations(userId)).length) return false;
  await syncPendingMutations();
  return (await getPendingMutations(userId)).length > 0;
}

export async function warmOfflineCache({ tables = OFFLINE_CACHE_TABLES } = {}) {
  if (!Array.isArray(tables)) throw new TypeError('فهرست جدول‌های حافظهٔ آفلاین معتبر نیست.');
  const selectedTables = [...new Set(tables)];
  const unsupportedTables = selectedTables.filter((table) => !OFFLINE_CACHE_TABLES.includes(table));
  if (unsupportedTables.length) {
    throw new Error(`جدول‌های حافظهٔ آفلاین پشتیبانی نمی‌شوند: ${unsupportedTables.join('، ')}`);
  }
  const failures = [];
  await Promise.all(selectedTables.map(async (table) => {
    const serverRows = [];
    for (let offset = 0; ; offset += CACHE_PAGE_SIZE) {
      const result = await readTable(table, {
        ...(table === 'inventory' ? { columns: INVENTORY_LIST_COLUMNS } : {}),
        orderBy: 'id',
        ascending: true,
        offset,
        limit: CACHE_PAGE_SIZE,
      });
      if (result.error) {
        failures.push(`${table}: ${result.error.message}`);
        return;
      }
      if (result.offline) return;
      serverRows.push(...(result.data || []));
      if ((result.data || []).length < CACHE_PAGE_SIZE) {
        await pruneCachedTable(await getUserId(), table, serverRows);
        return;
      }
    }
  }));
  if (failures.length) throw new Error(`ذخیرهٔ آفلاین بعضی اطلاعات ناموفق بود: ${failures.join('؛ ')}`);
  if (selectedTables.length) window.dispatchEvent(new Event('offline-data-updated'));
}

const applyMutation = async (userId, mutation) => {
  if (mutation.type === 'cash-transaction') {
    const row = await rewriteReferences(userId, mutation.table, mutation.row);
    const { data, error } = await supabase.rpc('record_cash_transaction', { p_transaction: row });
    if (error) throw error;
    await applyCashTransactionResult(userId, mutation.row, data);
    return;
  }

  if (mutation.type === 'insert') {
    const row = await rewriteReferences(userId, mutation.table, mutation.row);
    const localId = row.id;
    row.offline_sync_id ||= crypto.randomUUID();
    if (isPendingId(localId)) delete row.id;
    const { data, error } = await supabase
      .from(mutation.table)
      .upsert([row], { onConflict: 'offline_sync_id' })
      .select('*');
    if (error) {
      if (mutation.table === 'invoices' && mutation.row.quotation_id && error.code === '23505') {
        const { data: existingInvoice, error: lookupError } = await supabase
          .from('invoices')
          .select('*')
          .eq('quotation_id', String(row.quotation_id))
          .eq('organization_id', mutation.organizationId)
          .maybeSingle();
        if (!lookupError && existingInvoice) {
          if (isPendingId(localId)) {
            await discardLocalInsertedRow(userId, mutation.table, { id: localId });
          } else {
            await putLocalRows(userId, mutation.table, [existingInvoice]);
          }
          return;
        }
      }
      throw error;
    }
    if (data?.[0] && isPendingId(localId)) {
      await reconcileInsertedRow(userId, mutation.table, { ...mutation.row, id: localId }, data[0]);
    } else if (data?.[0]) {
      await putLocalRows(userId, mutation.table, data);
    }
    return;
  }

  const filters = withOrganizationFilter(
    mutation.table,
    await rewriteFilters(userId, mutation.table, mutation.filters),
    mutation.organizationId,
  );
  const updates = mutation.type === 'update'
    ? await rewriteReferences(userId, mutation.table, mutation.updates)
    : null;
  let query = mutation.type === 'delete'
    ? supabase.from(mutation.table).delete()
    : supabase.from(mutation.table).update(updates);
  for (const filter of filters) {
    if (filter.operator === 'in') query = query.in(filter.column, filter.value);
    else query = query.eq(filter.column, filter.value);
  }
  if (!filters.length) throw new Error('تغییر آفلاین بدون شرط ایمن قابل همگام‌سازی نیست.');
  const { error } = await query;
  if (error) throw error;
  if (mutation.type === 'delete') await purgeDeletedRows(userId, mutation.table, mutation.filters);
  else await updateCachedRows(userId, mutation.table, mutation.filters, mutation.updates);
};

export async function syncPendingMutations() {
  if (!navigator.onLine || syncPromise) return syncPromise;
  syncPromise = (async () => {
    try {
      const userId = await getUserId();
      notifyStatus('syncing');
      while (true) {
        const mutations = await getPendingMutations(userId);
        if (!mutations.length) break;
        for (const mutation of mutations) {
          try {
            await applyMutation(userId, mutation);
            await removeMutation(mutation.seq);
          } catch (error) {
            if (isNetworkError(error)) {
              notifyStatus(navigator.onLine ? 'server-unavailable' : 'offline-pending');
              return;
            }
            notifyStatus('sync-error');
            const migrationHint = /record_cash_transaction|cash_transactions|financial_accounts/i.test(error.message || '')
              ? ' برای فعال‌شدن صندوق و بانک، migration supabase/migrations/20261023200000_cashbook_accounts_and_transactions.sql را در Supabase اجرا کنید.'
              : /quotation_id/i.test(error.message || '')
                ? ' برای جلوگیری از صدور تکراری، migration supabase/migrations/20261023190000_link_quotations_to_invoices.sql را در Supabase اجرا کنید.'
              : /offline_sync_id|on conflict.*unique/i.test(error.message || '')
                ? ' در Supabase باید migration supabase/migrations/20261022000000_offline_sync_ids.sql اجرا شود.'
                : '';
            window.dispatchEvent(new CustomEvent('offline-sync-error', {
              detail: `همگام‌سازی ${mutation.table} ناموفق بود: ${error.message}${migrationHint}`,
            }));
            return;
          }
        }
      }
      notifyStatus('online');
      window.dispatchEvent(new Event('offline-data-updated'));
    } catch (error) {
      notifyStatus(navigator.onLine ? 'sync-error' : 'offline-pending');
      window.dispatchEvent(new CustomEvent('offline-sync-error', { detail: error.message }));
    } finally {
      syncPromise = null;
    }
  })();
  return syncPromise;
}

if (typeof window !== 'undefined') {
  const resumeSync = async (retryPending = false) => {
    if (document.visibilityState === 'hidden') return;
    if (!navigator.onLine) {
      notifyStatus('offline-pending');
      return;
    }
    if (syncPromise) return;
    if (activeUserId) {
      try {
        const mutations = await getPendingMutations(activeUserId);
        if (mutations.length) {
          await syncPendingMutations();
          return;
        }
      } catch (error) {
        notifyStatus('sync-error');
        window.dispatchEvent(new CustomEvent('offline-sync-error', { detail: error.message }));
      }
    }
    if (retryPending || syncStatus !== 'online') await updateNetworkStatus();
  };
  window.addEventListener('online', () => {
    void resumeSync(true);
  });
  window.addEventListener('focus', () => {
    void resumeSync(true);
  });
  window.addEventListener('pageshow', () => {
    void resumeSync(true);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      void resumeSync(true);
    }
  });
  window.addEventListener('offline', () => notifyStatus('offline-pending'));
  window.addEventListener('load', () => {
    void updateNetworkStatus();
  });
  window.setInterval(() => {
    if (document.visibilityState === 'visible') void resumeSync();
  }, 5000);
}
