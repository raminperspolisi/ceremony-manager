CREATE TABLE private.bot_store_config (
  organization_id uuid PRIMARY KEY
    REFERENCES public.organizations(id) ON DELETE CASCADE,
  store_identifier text NOT NULL UNIQUE
    CHECK (store_identifier ~ '^[a-z0-9][a-z0-9-]{2,31}$'),
  admin_chat_id text
    CHECK (admin_chat_id IS NULL OR admin_chat_id ~ '^-?[0-9]+$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE private.bot_store_config ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.bot_store_config FROM PUBLIC, anon, authenticated;

INSERT INTO private.bot_store_config (organization_id, store_identifier)
SELECT organization.id, 'initial'
FROM public.organizations AS organization
WHERE organization.is_initial
ON CONFLICT (organization_id) DO NOTHING;

CREATE OR REPLACE FUNCTION public.bot_store_info(p_store_identifier text)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT jsonb_build_object(
    'store_identifier', config.store_identifier,
    'is_initial', organization.is_initial
  )
  FROM private.bot_store_config AS config
  JOIN public.organizations AS organization
    ON organization.id = config.organization_id
  WHERE config.store_identifier = p_store_identifier
    AND p_store_identifier ~ '^[a-z0-9][a-z0-9-]{2,31}$';
$function$;

REVOKE ALL ON FUNCTION public.bot_store_info(text) FROM PUBLIC, authenticated;
GRANT EXECUTE ON FUNCTION public.bot_store_info(text) TO anon;

CREATE OR REPLACE FUNCTION public.configure_bot_store(
  p_organization_id uuid,
  p_store_identifier text,
  p_admin_chat_id text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_is_initial boolean;
BEGIN
  IF NOT public.is_organization_admin(p_organization_id) THEN
    RAISE EXCEPTION 'Organization administrator access is required.';
  END IF;

  IF p_store_identifier IS NULL
    OR p_store_identifier !~ '^[a-z0-9][a-z0-9-]{2,31}$'
    OR p_admin_chat_id IS NULL
    OR p_admin_chat_id !~ '^-?[0-9]+$' THEN
    RAISE EXCEPTION 'A valid store identifier and Telegram admin chat ID are required.';
  END IF;

  SELECT organization.is_initial
  INTO v_is_initial
  FROM public.organizations AS organization
  WHERE organization.id = p_organization_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Organization was not found.';
  END IF;
  IF (p_store_identifier = 'initial') IS DISTINCT FROM v_is_initial THEN
    RAISE EXCEPTION 'The initial store identifier is reserved for the initial workspace.';
  END IF;

  INSERT INTO private.bot_store_config (
    organization_id,
    store_identifier,
    admin_chat_id,
    updated_at
  )
  VALUES (
    p_organization_id,
    p_store_identifier,
    p_admin_chat_id,
    now()
  )
  ON CONFLICT (organization_id)
  DO UPDATE SET
    store_identifier = EXCLUDED.store_identifier,
    admin_chat_id = EXCLUDED.admin_chat_id,
    updated_at = now();

  RETURN jsonb_build_object('store_identifier', p_store_identifier);
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_bot_store_config(p_organization_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_config jsonb;
BEGIN
  IF NOT public.is_organization_admin(p_organization_id) THEN
    RAISE EXCEPTION 'Organization administrator access is required.';
  END IF;
  SELECT jsonb_build_object(
    'store_identifier', config.store_identifier,
    'admin_chat_id', config.admin_chat_id
  ) INTO v_config
  FROM private.bot_store_config AS config
  WHERE config.organization_id = p_organization_id;
  RETURN v_config;
END;
$function$;

REVOKE ALL ON FUNCTION public.get_bot_store_config(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_bot_store_config(uuid) TO authenticated;

REVOKE ALL ON FUNCTION public.configure_bot_store(uuid, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.configure_bot_store(uuid, text, text)
  TO authenticated;

ALTER TABLE public.bot_orders
  ADD COLUMN IF NOT EXISTS store_identifier text NOT NULL DEFAULT 'initial';

CREATE OR REPLACE FUNCTION public.set_bot_order_initial_organization()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_organization_id uuid;
BEGIN
  SELECT config.organization_id
  INTO v_organization_id
  FROM private.bot_store_config AS config
  WHERE config.store_identifier = NEW.store_identifier;

  IF v_organization_id IS NULL THEN
    RAISE EXCEPTION 'The Telegram storefront is not configured.';
  END IF;
  IF NEW.organization_id IS NOT NULL AND NEW.organization_id <> v_organization_id THEN
    RAISE EXCEPTION 'The bot order workspace does not match its storefront.';
  END IF;

  NEW.organization_id := v_organization_id;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.bot_catalog_for_store(p_store_identifier text)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', inventory.id,
        'title', inventory.title,
        'item_type', COALESCE(inventory.item_type, 'sale'),
        'price_level1', inventory.price_level1,
        'price_level2', inventory.price_level2,
        'price_level3', inventory.price_level3,
        'description', ''
      )
      ORDER BY inventory.title
    ),
    '[]'::jsonb
  )
  FROM private.bot_store_config AS config
  JOIN public.inventory AS inventory
    ON inventory.organization_id = config.organization_id
  WHERE config.store_identifier = p_store_identifier
    AND p_store_identifier ~ '^[a-z0-9][a-z0-9-]{2,31}$';
$function$;

CREATE OR REPLACE FUNCTION public.submit_bot_order_for_store(
  p_store_identifier text,
  p_telegram_user_id text,
  p_customer_name text,
  p_telegram_username text,
  p_items jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_organization_id uuid;
  v_item jsonb;
  v_product record;
  v_quantity numeric;
  v_total numeric(14, 0) := 0;
  v_has_unpriced_item boolean := false;
  v_order_items jsonb := '[]'::jsonb;
  v_order_id bigint;
BEGIN
  SELECT config.organization_id INTO v_organization_id
  FROM private.bot_store_config AS config
  WHERE config.store_identifier = p_store_identifier
    AND p_store_identifier ~ '^[a-z0-9][a-z0-9-]{2,31}$';
  IF v_organization_id IS NULL THEN RAISE EXCEPTION 'فروشگاه معتبر نیست.'; END IF;
  IF NULLIF(btrim(p_telegram_user_id), '') IS NULL
    OR NULLIF(btrim(p_customer_name), '') IS NULL THEN
    RAISE EXCEPTION 'شناسهٔ مشتری و نام نمایشی الزامی است.';
  END IF;
  IF jsonb_typeof(p_items) IS DISTINCT FROM 'array'
    OR jsonb_array_length(p_items) < 1 OR jsonb_array_length(p_items) > 50 THEN
    RAISE EXCEPTION 'فهرست اقلام سفارش معتبر نیست.';
  END IF;

  FOR v_item IN SELECT entry.value FROM jsonb_array_elements(p_items) AS entry(value)
  LOOP
    IF jsonb_typeof(v_item) IS DISTINCT FROM 'object'
      OR NULLIF(v_item->>'id', '') IS NULL
      OR jsonb_typeof(v_item->'quantity') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'قلم سفارش معتبر نیست.';
    END IF;
    v_quantity := (v_item->>'quantity')::numeric;
    IF v_quantity <> trunc(v_quantity) OR v_quantity < 1 OR v_quantity > 99 THEN
      RAISE EXCEPTION 'تعداد هر قلم باید بین ۱ تا ۹۹ باشد.';
    END IF;
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_order_items) AS saved(value)
      WHERE saved.value->>'id' = v_item->>'id'
    ) THEN
      RAISE EXCEPTION 'یک کالا در سفارش تکراری است.';
    END IF;

    SELECT inventory.id, inventory.title,
           COALESCE(inventory.item_type, 'sale') AS item_type,
           inventory.price_level1, inventory.price_level2, inventory.price_level3
    INTO v_product
    FROM public.inventory AS inventory
    WHERE inventory.id::text = v_item->>'id'
      AND inventory.organization_id = v_organization_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'یکی از کالاها در این فروشگاه موجود نیست.'; END IF;

    v_order_items := v_order_items || jsonb_build_array(jsonb_build_object(
      'id', v_product.id::text,
      'title', v_product.title,
      'item_type', v_product.item_type,
      'quantity', v_quantity,
      'unit_price', v_product.price_level1,
      'price_level1', v_product.price_level1,
      'price_level2', v_product.price_level2,
      'price_level3', v_product.price_level3,
      'description', ''
    ));
    IF v_product.price_level1 IS NULL THEN
      v_has_unpriced_item := true;
    ELSIF v_product.price_level1 < 0 THEN
      RAISE EXCEPTION 'قیمت کالا معتبر نیست.';
    ELSE
      v_total := v_total + v_product.price_level1 * v_quantity;
    END IF;
  END LOOP;

  INSERT INTO public.bot_orders (
    organization_id, store_identifier, telegram_user_id, customer_name,
    telegram_username, items, total_price, status
  ) VALUES (
    v_organization_id, p_store_identifier, btrim(p_telegram_user_id),
    left(btrim(p_customer_name), 120),
    left(COALESCE(btrim(p_telegram_username), ''), 64),
    v_order_items, CASE WHEN v_has_unpriced_item THEN NULL ELSE v_total END, 'pending'
  )
  RETURNING id INTO v_order_id;

  RETURN jsonb_build_object(
    'id', v_order_id,
    'items', v_order_items,
    'total_price', CASE WHEN v_has_unpriced_item THEN NULL ELSE v_total END,
    'status', 'pending'
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.process_bot_order_action_for_store(
  p_store_identifier text,
  p_order_id bigint,
  p_action text,
  p_approval_secret text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.bot_orders AS orders
    JOIN private.bot_store_config AS config
      ON config.organization_id = orders.organization_id
     AND config.store_identifier = orders.store_identifier
    WHERE orders.id = p_order_id
      AND orders.store_identifier = p_store_identifier
  ) THEN
    RAISE EXCEPTION 'سفارش در این فروشگاه پیدا نشد.';
  END IF;

  RETURN public.process_bot_order_action(
    p_order_id, p_action, p_approval_secret
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.bot_store_admin(
  p_store_identifier text,
  p_approval_secret text
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_expected_hash text;
  v_result jsonb;
BEGIN
  SELECT config.secret_hash INTO v_expected_hash
  FROM private.bot_approval_config AS config
  WHERE config.singleton;
  IF v_expected_hash IS NULL OR encode(
    extensions.digest(convert_to(COALESCE(p_approval_secret, ''), 'UTF8'), 'sha256'),
    'hex'
  ) IS DISTINCT FROM v_expected_hash THEN
    RAISE EXCEPTION 'اعتبار دسترسی ربات معتبر نیست.';
  END IF;

  SELECT jsonb_build_object(
    'store_identifier', config.store_identifier,
    'admin_chat_id', COALESCE(config.admin_chat_id, '')
  ) INTO v_result
  FROM private.bot_store_config AS config
  WHERE config.store_identifier = p_store_identifier;
  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.bot_store_identifiers()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT COALESCE(
    jsonb_agg(config.store_identifier ORDER BY config.store_identifier),
    '[]'::jsonb
  )
  FROM private.bot_store_config AS config;
$function$;

CREATE OR REPLACE FUNCTION public.claim_bot_order_payment_notification_for_store(
  p_store_identifier text,
  p_approval_secret text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_expected_hash text;
  v_order record;
  v_config private.bot_store_config%ROWTYPE;
  v_payment_card text;
  v_payment_holder text;
  v_payment_bank text;
BEGIN
  SELECT config.secret_hash INTO v_expected_hash
  FROM private.bot_approval_config AS config
  WHERE config.singleton;
  IF v_expected_hash IS NULL OR encode(
    extensions.digest(convert_to(COALESCE(p_approval_secret, ''), 'UTF8'), 'sha256'),
    'hex'
  ) IS DISTINCT FROM v_expected_hash THEN
    RAISE EXCEPTION 'اعتبار دسترسی ربات معتبر نیست.';
  END IF;

  SELECT * INTO v_config
  FROM private.bot_store_config AS config
  WHERE config.store_identifier = p_store_identifier;
  IF NOT FOUND THEN RAISE EXCEPTION 'فروشگاه معتبر نیست.'; END IF;

  SELECT orders.id, orders.telegram_user_id, orders.total_price
  INTO v_order
  FROM public.bot_orders AS orders
  WHERE orders.organization_id = v_config.organization_id
    AND orders.store_identifier = v_config.store_identifier
    AND orders.status = 'approved'
    AND orders.total_price IS NOT NULL
    AND orders.payment_notified_at IS NULL
    AND (
      orders.payment_notification_claimed_at IS NULL
      OR orders.payment_notification_claimed_at < now() - interval '2 minutes'
    )
  ORDER BY orders.created_at, orders.id
  LIMIT 1
  FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT NULLIF(btrim(account.card_number), ''),
         NULLIF(btrim(account.holder_name), ''),
         NULLIF(btrim(account.bank_name), '')
  INTO v_payment_card, v_payment_holder, v_payment_bank
  FROM public.financial_accounts AS account
  WHERE account.organization_id = v_config.organization_id
    AND account.is_active
    AND account.account_type = 'bank'
    AND NULLIF(btrim(account.card_number), '') IS NOT NULL
    AND NULLIF(btrim(account.holder_name), '') IS NOT NULL
  ORDER BY account.created_at DESC, account.id DESC
  LIMIT 1;
  IF v_payment_card IS NULL OR v_payment_holder IS NULL THEN
    RAISE EXCEPTION 'حساب بانکی فعال با شماره‌کارت و نام صاحب حساب ثبت نشده است.';
  END IF;

  UPDATE public.bot_orders
  SET payment_notification_claimed_at = now()
  WHERE id = v_order.id;

  RETURN jsonb_build_object(
    'id', v_order.id,
    'store_identifier', v_config.store_identifier,
    'telegram_user_id', v_order.telegram_user_id,
    'total_price', v_order.total_price,
    'admin_chat_id', v_config.admin_chat_id,
    'payment_info', jsonb_build_object(
      'card_number', v_payment_card,
      'holder_name', v_payment_holder,
      'bank_name', v_payment_bank
    )
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.complete_bot_order_payment_notification_for_store(
  p_store_identifier text,
  p_order_id bigint,
  p_approval_secret text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_expected_hash text;
  v_telegram_user_id text;
BEGIN
  SELECT config.secret_hash INTO v_expected_hash
  FROM private.bot_approval_config AS config
  WHERE config.singleton;
  IF v_expected_hash IS NULL OR encode(
    extensions.digest(convert_to(COALESCE(p_approval_secret, ''), 'UTF8'), 'sha256'),
    'hex'
  ) IS DISTINCT FROM v_expected_hash THEN
    RAISE EXCEPTION 'اعتبار دسترسی ربات معتبر نیست.';
  END IF;

  UPDATE public.bot_orders AS orders
  SET payment_notified_at = now()
  FROM private.bot_store_config AS config
  WHERE orders.id = p_order_id
    AND orders.organization_id = config.organization_id
    AND orders.store_identifier = config.store_identifier
    AND config.store_identifier = p_store_identifier
    AND orders.status = 'approved'
    AND orders.payment_notification_claimed_at IS NOT NULL
    AND orders.payment_notified_at IS NULL
  RETURNING orders.telegram_user_id INTO v_telegram_user_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('id', p_order_id, 'changed', false);
  END IF;

  INSERT INTO private.bot_order_customer_states (
    telegram_user_id, order_id, state, updated_at
  ) VALUES (v_telegram_user_id, p_order_id, 'awaiting_address', now())
  ON CONFLICT (order_id) DO UPDATE SET
    telegram_user_id = EXCLUDED.telegram_user_id,
    state = EXCLUDED.state,
    updated_at = EXCLUDED.updated_at;
  RETURN jsonb_build_object('id', p_order_id, 'changed', true);
END;
$function$;

CREATE OR REPLACE FUNCTION public.submit_bot_order_address_for_store(
  p_store_identifier text,
  p_telegram_user_id text,
  p_address text,
  p_approval_secret text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_expected_hash text;
  v_order_id bigint;
  v_customer_name text;
  v_resolved_store_identifier text;
BEGIN
  SELECT config.secret_hash INTO v_expected_hash
  FROM private.bot_approval_config AS config
  WHERE config.singleton;
  IF v_expected_hash IS NULL OR encode(
    extensions.digest(convert_to(COALESCE(p_approval_secret, ''), 'UTF8'), 'sha256'),
    'hex'
  ) IS DISTINCT FROM v_expected_hash THEN
    RAISE EXCEPTION 'اعتبار دسترسی ربات معتبر نیست.';
  END IF;

  SELECT state.order_id INTO v_order_id
  FROM private.bot_order_customer_states AS state
  JOIN public.bot_orders AS orders ON orders.id = state.order_id
  JOIN private.bot_store_config AS config
    ON config.organization_id = orders.organization_id
   AND config.store_identifier = orders.store_identifier
  WHERE state.telegram_user_id = btrim(COALESCE(p_telegram_user_id, ''))
    AND state.state = 'awaiting_address'
    AND (
      p_store_identifier IS NULL
      OR orders.store_identifier = p_store_identifier
    )
  ORDER BY state.updated_at DESC, state.order_id DESC
  LIMIT 1
  FOR UPDATE OF state;
  IF NOT FOUND THEN RETURN jsonb_build_object('found', false); END IF;

  IF length(btrim(COALESCE(p_address, ''))) < 10
    OR length(btrim(COALESCE(p_address, ''))) > 1000 THEN
    RETURN jsonb_build_object('found', true, 'saved', false);
  END IF;

  UPDATE public.bot_orders AS orders
  SET delivery_address = btrim(p_address)
  WHERE orders.id = v_order_id
    AND orders.telegram_user_id = btrim(p_telegram_user_id)
    AND (
      p_store_identifier IS NULL
      OR orders.store_identifier = p_store_identifier
    )
    AND orders.status IN ('approved', 'payment_review')
  RETURNING orders.customer_name, orders.store_identifier
    INTO v_customer_name, v_resolved_store_identifier;
  IF NOT FOUND THEN
    DELETE FROM private.bot_order_customer_states AS state
    WHERE state.order_id = v_order_id;
    RETURN jsonb_build_object('found', false);
  END IF;

  DELETE FROM private.bot_order_customer_states AS state
  WHERE state.order_id = v_order_id;
  RETURN jsonb_build_object(
    'found', true,
    'saved', true,
    'id', v_order_id,
    'telegram_user_id', btrim(p_telegram_user_id),
    'customer_name', v_customer_name,
    'delivery_address', btrim(p_address),
    'store_identifier', v_resolved_store_identifier
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.bot_catalog_for_store(text)
  FROM PUBLIC, authenticated;
GRANT EXECUTE ON FUNCTION public.bot_catalog_for_store(text) TO anon;
REVOKE ALL ON FUNCTION public.submit_bot_order_for_store(text, text, text, text, jsonb)
  FROM PUBLIC, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_bot_order_for_store(text, text, text, text, jsonb)
  TO anon;
REVOKE ALL ON FUNCTION public.process_bot_order_action_for_store(text, bigint, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_bot_order_action_for_store(text, bigint, text, text)
  TO anon;
REVOKE ALL ON FUNCTION public.bot_store_admin(text, text)
  FROM PUBLIC, authenticated;
GRANT EXECUTE ON FUNCTION public.bot_store_admin(text, text) TO anon;
REVOKE ALL ON FUNCTION public.bot_store_identifiers()
  FROM PUBLIC, authenticated;
GRANT EXECUTE ON FUNCTION public.bot_store_identifiers() TO anon;
REVOKE ALL ON FUNCTION public.claim_bot_order_payment_notification_for_store(text, text)
  FROM PUBLIC, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_bot_order_payment_notification_for_store(text, text)
  TO anon;
REVOKE ALL ON FUNCTION public.complete_bot_order_payment_notification_for_store(text, bigint, text)
  FROM PUBLIC, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_bot_order_payment_notification_for_store(text, bigint, text)
  TO anon;
REVOKE ALL ON FUNCTION public.submit_bot_order_address_for_store(text, text, text, text)
  FROM PUBLIC, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_bot_order_address_for_store(text, text, text, text)
  TO anon;

REVOKE ALL ON FUNCTION public.bot_catalog() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.submit_bot_order(text, text, text, jsonb)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.process_bot_order_action(bigint, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_bot_order_payment_notification(text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_bot_order_payment_notification(bigint, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.submit_bot_order_address(text, text, text)
  FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS bot_orders_set_initial_organization ON public.bot_orders;
CREATE TRIGGER bot_orders_set_initial_organization
BEFORE INSERT ON public.bot_orders
FOR EACH ROW EXECUTE FUNCTION public.set_bot_order_initial_organization();
