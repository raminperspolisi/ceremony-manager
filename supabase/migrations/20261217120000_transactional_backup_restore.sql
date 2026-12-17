BEGIN;

CREATE OR REPLACE FUNCTION public.resolve_backup_restore_ids(
  p_value jsonb,
  p_id_map jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $function$
DECLARE
  v_result jsonb;
  v_text text;
  v_entry record;
BEGIN
  IF p_value IS NULL THEN
    RETURN NULL;
  END IF;
  CASE jsonb_typeof(p_value)
    WHEN 'object' THEN
      SELECT COALESCE(jsonb_object_agg(entry.key, public.resolve_backup_restore_ids(entry.value, p_id_map)), '{}'::jsonb)
      INTO v_result
      FROM jsonb_each(p_value) AS entry;
      RETURN v_result;
    WHEN 'array' THEN
      SELECT COALESCE(jsonb_agg(public.resolve_backup_restore_ids(entry.value, p_id_map) ORDER BY entry.ordinality), '[]'::jsonb)
      INTO v_result
      FROM jsonb_array_elements(p_value) WITH ORDINALITY AS entry(value, ordinality);
      RETURN v_result;
    WHEN 'string' THEN
      v_text := p_value #>> '{}';
      IF p_id_map ? v_text THEN
        RETURN p_id_map -> v_text;
      END IF;
      FOR v_entry IN SELECT key, value FROM jsonb_each(p_id_map)
      LOOP
        v_text := replace(v_text, v_entry.key, v_entry.value #>> '{}');
      END LOOP;
      RETURN to_jsonb(v_text);
    ELSE
      RETURN p_value;
  END CASE;
END;
$function$;

CREATE OR REPLACE FUNCTION public.restore_backup_transaction(
  p_organization_id uuid,
  p_operations jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  v_allowed_tables text[] := ARRAY[
    'customers', 'ceremonies', 'events', 'event_tasks', 'inventory', 'quotations',
    'invoices', 'financial_accounts', 'cash_transactions', 'invoice_expenses',
    'business_contacts', 'workspace_tasks', 'inventory_warehouses', 'inventory_suppliers',
    'inventory_purchase_receipts', 'inventory_transfers', 'inventory_reservations',
    'inventory_stock_movements'
  ];
  v_operation jsonb;
  v_record jsonb;
  v_row jsonb;
  v_values jsonb;
  v_id_map jsonb := '{}'::jsonb;
  v_table text;
  v_kind text;
  v_token text;
  v_target_id text;
  v_id jsonb;
  v_columns text;
  v_column_list text;
  v_sql text;
  v_processed integer := 0;
  v_column_count integer := 0;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_organization_member(p_organization_id) THEN
    RAISE EXCEPTION 'Organization membership is required for backup restore.' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_operations) <> 'array' THEN
    RAISE EXCEPTION 'Restore operations must be a JSON array.';
  END IF;

  FOR v_operation IN SELECT value FROM jsonb_array_elements(p_operations)
  LOOP
    v_table := v_operation ->> 'table';
    v_kind := v_operation ->> 'operation';
    IF NOT (v_table = ANY(v_allowed_tables)) THEN
      RAISE EXCEPTION 'Table is not allowed in backup restore: %', v_table;
    END IF;

    IF v_kind = 'update' THEN
      v_values := public.resolve_backup_restore_ids(v_operation -> 'values', v_id_map);
      v_values := v_values - 'id' - 'organization_id';
      SELECT string_agg(format('%I', key), ', ' ORDER BY key)
      INTO v_column_list
      FROM jsonb_object_keys(v_values) AS keys(key)
      WHERE EXISTS (
        SELECT 1 FROM information_schema.columns AS col
        WHERE col.table_schema = 'public' AND col.table_name = v_table AND col.column_name = key
      );
      SELECT count(*) INTO v_column_count FROM jsonb_object_keys(v_values);
      IF (SELECT count(*) FROM information_schema.columns AS col
          WHERE col.table_schema = 'public' AND col.table_name = v_table
            AND col.column_name IN (SELECT key FROM jsonb_object_keys(v_values) AS keys(key))) <> v_column_count THEN
        RAISE EXCEPTION 'Restore update contains an unknown column for %.', v_table;
      END IF;
      IF v_column_list IS NULL THEN
        CONTINUE;
      END IF;
      SELECT string_agg(format('record_value.%I', key), ', ' ORDER BY key)
      INTO v_columns
      FROM jsonb_object_keys(v_values) AS keys(key)
      WHERE EXISTS (
        SELECT 1 FROM information_schema.columns AS col
        WHERE col.table_schema = 'public' AND col.table_name = v_table AND col.column_name = key
      );
      v_sql := format(
        'UPDATE public.%I AS target SET (%s) = (SELECT %s FROM jsonb_populate_record(NULL::public.%I, $1) AS record_value) WHERE target.id::text = $2 AND target.organization_id = $3',
        v_table, v_column_list, v_columns, v_table
      );
      EXECUTE v_sql USING v_values, v_operation ->> 'id', p_organization_id;
      GET DIAGNOSTICS v_processed = ROW_COUNT;
      IF v_processed <> 1 THEN
        RAISE EXCEPTION 'Restore update did not match exactly one row in %.', v_table;
      END IF;
    ELSIF v_kind = 'insert' THEN
      FOR v_record IN SELECT value FROM jsonb_array_elements(v_operation -> 'rows')
      LOOP
        v_token := v_record ->> 'token';
        v_row := public.resolve_backup_restore_ids(v_record -> 'row', v_id_map) - 'id';
        v_row := jsonb_set(v_row, '{organization_id}', to_jsonb(p_organization_id::text), true);
        SELECT string_agg(format('%I', key), ', ' ORDER BY key)
        INTO v_column_list
        FROM jsonb_object_keys(v_row) AS keys(key)
        WHERE EXISTS (
          SELECT 1 FROM information_schema.columns AS col
          WHERE col.table_schema = 'public' AND col.table_name = v_table AND col.column_name = key
        );
        SELECT count(*) INTO v_column_count FROM jsonb_object_keys(v_row);
        IF (SELECT count(*) FROM information_schema.columns AS col
            WHERE col.table_schema = 'public' AND col.table_name = v_table
              AND col.column_name IN (SELECT key FROM jsonb_object_keys(v_row) AS keys(key))) <> v_column_count THEN
          RAISE EXCEPTION 'Restore insert contains an unknown column for %.', v_table;
        END IF;
        IF v_column_list IS NULL THEN
          RAISE EXCEPTION 'Restore row has no valid columns for %.', v_table;
        END IF;
        SELECT string_agg(format('record_value.%I', key), ', ' ORDER BY key)
        INTO v_columns
        FROM jsonb_object_keys(v_row) AS keys(key)
        WHERE EXISTS (
          SELECT 1 FROM information_schema.columns AS col
          WHERE col.table_schema = 'public' AND col.table_name = v_table AND col.column_name = key
        );
        v_sql := format(
          'INSERT INTO public.%I (%s) SELECT %s FROM jsonb_populate_record(NULL::public.%I, $1) AS record_value RETURNING to_jsonb(id)',
          v_table, v_column_list, v_columns, v_table
        );
        EXECUTE v_sql USING v_row INTO v_id;
        IF v_token IS NULL OR v_id IS NULL THEN
          RAISE EXCEPTION 'Restore insert did not return an ID for %.', v_table;
        END IF;
        v_id_map := v_id_map || jsonb_build_object(v_token, v_id);
      END LOOP;
    ELSE
      RAISE EXCEPTION 'Unknown restore operation: %', v_kind;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('restored', true);
END;
$function$;

REVOKE ALL ON FUNCTION public.resolve_backup_restore_ids(jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_backup_restore_ids(jsonb, jsonb) TO authenticated;
REVOKE ALL ON FUNCTION public.restore_backup_transaction(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.restore_backup_transaction(uuid, jsonb) TO authenticated;

COMMIT;
