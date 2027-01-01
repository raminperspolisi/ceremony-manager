CREATE OR REPLACE FUNCTION public.invoice_inventory_signature(p_items jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'inventory_id', line.value->>'inventory_id',
        'item_type', COALESCE(line.value->>'item_type', 'sale')
      )
      ORDER BY line.value->>'inventory_id'
    ),
    '[]'::jsonb
  )
  FROM jsonb_array_elements(COALESCE(p_items, '[]'::jsonb)) AS line(value)
  WHERE NULLIF(line.value->>'inventory_id', '') IS NOT NULL;
$function$;

CREATE OR REPLACE FUNCTION public.guard_invoice_inventory_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF public.invoice_inventory_signature(OLD.items_data)
      IS DISTINCT FROM public.invoice_inventory_signature(NEW.items_data)
    AND (
      EXISTS (
        SELECT 1
        FROM public.inventory_stock_movements AS movement
        WHERE movement.organization_id = OLD.organization_id
          AND movement.source_type = 'invoice'
          AND movement.source_id LIKE OLD.id::text || ':%'
      )
      OR EXISTS (
        SELECT 1
        FROM public.inventory_reservations AS reservation
        WHERE reservation.organization_id = OLD.organization_id
          AND reservation.source_type = 'invoice'
          AND reservation.source_id LIKE OLD.id::text || ':%'
      )
    )
    AND NOT (
      public.invoice_inventory_signature(NEW.items_data)
        @> public.invoice_inventory_signature(OLD.items_data)
    ) THEN
    RAISE EXCEPTION 'کالای متصل به انبار این فاکتور قابل حذف یا تعویض نیست؛ تعداد و تاریخ اجاره را می‌توانید مستقیماً از فاکتور اصلاح کنید.';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.validate_inventory_reservation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
DECLARE
  v_item_type text;
  v_stock numeric(14, 3);
  v_reserved numeric(14, 3);
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status = 'issued'
      AND NEW.status = 'issued'
      AND OLD.source_type = 'invoice'
      AND NEW.source_type = 'invoice'
      AND OLD.reservation_type = 'rent'
      AND NEW.reservation_type = 'rent'
      AND NEW.quantity = OLD.quantity
      AND NEW.offline_sync_id IS NOT DISTINCT FROM OLD.offline_sync_id
      AND (to_jsonb(NEW) - 'starts_on' - 'ends_on')
        IS NOT DISTINCT FROM (to_jsonb(OLD) - 'starts_on' - 'ends_on') THEN
      RETURN NEW;
    END IF;

    IF OLD.status = 'reserved'
      AND NEW.status = 'reserved'
      AND OLD.source_type = 'invoice'
      AND NEW.source_type = 'invoice'
      AND NEW.offline_sync_id IS NOT DISTINCT FROM OLD.offline_sync_id
      AND (to_jsonb(NEW) - 'quantity' - 'starts_on' - 'ends_on')
        IS NOT DISTINCT FROM (to_jsonb(OLD) - 'quantity' - 'starts_on' - 'ends_on') THEN
      SELECT COALESCE(item.item_type, 'sale')
      INTO v_item_type
      FROM public.inventory AS item
      JOIN public.inventory_warehouses AS warehouse
        ON warehouse.organization_id = item.organization_id
      WHERE item.id = NEW.inventory_id
        AND item.organization_id = NEW.organization_id
        AND warehouse.id = NEW.warehouse_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'کالا یا انبار متعلق به فضای کاری فعال نیست.';
      END IF;
      IF (NEW.reservation_type = 'rent' AND v_item_type <> 'rent')
        OR (NEW.reservation_type = 'sale' AND v_item_type <> 'sale') THEN
        RAISE EXCEPTION 'نوع رزرو با نوع کالا هم‌خوانی ندارد.';
      END IF;

      PERFORM 1 FROM public.inventory AS item
      WHERE item.id = NEW.inventory_id AND item.organization_id = NEW.organization_id
      FOR UPDATE;
      SELECT COALESCE(sum(movement.quantity_delta), 0)
      INTO v_stock
      FROM public.inventory_stock_movements AS movement
      WHERE movement.organization_id = NEW.organization_id
        AND movement.inventory_id = NEW.inventory_id
        AND movement.warehouse_id = NEW.warehouse_id;

      IF NEW.reservation_type = 'rent' THEN
        SELECT COALESCE(sum(reservation.quantity), 0)
        INTO v_reserved
        FROM public.inventory_reservations AS reservation
        WHERE reservation.organization_id = NEW.organization_id
          AND reservation.inventory_id = NEW.inventory_id
          AND reservation.warehouse_id = NEW.warehouse_id
          AND reservation.status = 'reserved'
          AND reservation.id <> OLD.id
          AND (
            reservation.reservation_type = 'sale'
            OR (
              reservation.reservation_type = 'rent'
              AND reservation.starts_on <= NEW.ends_on
              AND reservation.ends_on >= NEW.starts_on
            )
          );
      ELSE
        SELECT COALESCE(sum(reservation.quantity), 0)
        INTO v_reserved
        FROM public.inventory_reservations AS reservation
        WHERE reservation.organization_id = NEW.organization_id
          AND reservation.inventory_id = NEW.inventory_id
          AND reservation.warehouse_id = NEW.warehouse_id
          AND reservation.status = 'reserved'
          AND reservation.reservation_type = 'sale'
          AND reservation.id <> OLD.id;
      END IF;

      IF v_stock - v_reserved < NEW.quantity THEN
        RAISE EXCEPTION 'موجودی آزاد برای تعداد یا بازهٔ جدید فاکتور کافی نیست.';
      END IF;
      RETURN NEW;
    END IF;

    IF NEW.offline_sync_id = OLD.offline_sync_id
      AND (to_jsonb(NEW) - 'id' - 'created_at' - 'status')
        IS NOT DISTINCT FROM (to_jsonb(OLD) - 'id' - 'created_at' - 'status') THEN
      IF OLD.status = 'reserved' AND NEW.status = 'cancelled' THEN
        RETURN NEW;
      END IF;
      IF OLD.status = NEW.status THEN
        RETURN OLD;
      END IF;
      IF NEW.status = 'reserved'
        AND OLD.status IN ('issued', 'fulfilled', 'returned', 'cancelled') THEN
        RETURN OLD;
      END IF;
      IF OLD.status = 'reserved' AND NEW.status IN ('issued', 'fulfilled')
        AND EXISTS (
          SELECT 1
          FROM public.inventory_stock_movements AS movement
          WHERE movement.reservation_id = OLD.id
            AND movement.quantity_delta = -OLD.quantity
            AND (
              (NEW.status = 'issued' AND movement.movement_type = 'rental_issue')
              OR (NEW.status = 'fulfilled' AND movement.movement_type = 'sale_issue')
            )
        ) THEN
        RETURN NEW;
      END IF;
      IF OLD.status = 'issued' AND NEW.status = 'returned'
        AND EXISTS (
          SELECT 1
          FROM public.inventory_stock_movements AS movement
          WHERE movement.reservation_id = OLD.id
            AND movement.movement_type = 'rental_return'
            AND movement.quantity_delta = OLD.quantity
        ) THEN
        RETURN NEW;
      END IF;
    END IF;
    RAISE EXCEPTION 'رزرو فقط از مسیر مجاز انبار قابل تغییر است.';
  END IF;

  SELECT COALESCE(item.item_type, 'sale')
  INTO v_item_type
  FROM public.inventory AS item
  JOIN public.inventory_warehouses AS warehouse
    ON warehouse.organization_id = item.organization_id
  WHERE item.id = NEW.inventory_id
    AND item.organization_id = NEW.organization_id
    AND warehouse.id = NEW.warehouse_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'کالا یا انبار متعلق به فضای کاری فعال نیست.';
  END IF;
  IF (NEW.reservation_type = 'rent' AND v_item_type <> 'rent')
    OR (NEW.reservation_type = 'sale' AND v_item_type <> 'sale') THEN
    RAISE EXCEPTION 'نوع رزرو با نوع کالا هم‌خوانی ندارد.';
  END IF;

  PERFORM 1 FROM public.inventory AS item
  WHERE item.id = NEW.inventory_id AND item.organization_id = NEW.organization_id
  FOR UPDATE;
  SELECT COALESCE(sum(movement.quantity_delta), 0)
  INTO v_stock
  FROM public.inventory_stock_movements AS movement
  WHERE movement.organization_id = NEW.organization_id
    AND movement.inventory_id = NEW.inventory_id
    AND movement.warehouse_id = NEW.warehouse_id;

  IF NEW.reservation_type = 'rent' THEN
    SELECT COALESCE(sum(reservation.quantity), 0)
    INTO v_reserved
    FROM public.inventory_reservations AS reservation
    WHERE reservation.organization_id = NEW.organization_id
      AND reservation.inventory_id = NEW.inventory_id
      AND reservation.warehouse_id = NEW.warehouse_id
      AND reservation.status = 'reserved'
      AND reservation.reservation_type = 'rent'
      AND reservation.starts_on <= NEW.ends_on
      AND reservation.ends_on >= NEW.starts_on;
  ELSE
    SELECT COALESCE(sum(reservation.quantity), 0)
    INTO v_reserved
    FROM public.inventory_reservations AS reservation
    WHERE reservation.organization_id = NEW.organization_id
      AND reservation.inventory_id = NEW.inventory_id
      AND reservation.warehouse_id = NEW.warehouse_id
      AND reservation.status = 'reserved'
      AND reservation.reservation_type = 'sale';
  END IF;

  IF v_stock - v_reserved < NEW.quantity THEN
    RAISE EXCEPTION 'موجودی آزاد برای این رزرو کافی نیست.';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.reconcile_invoice_inventory_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_line record;
  v_inventory_id bigint;
  v_source_id text;
  v_quantity numeric(14, 3);
  v_old_quantity numeric(14, 3);
  v_item_type text;
  v_checkout date;
  v_return date;
  v_old_checkout date;
  v_old_return date;
  v_reservation_id bigint;
  v_reservation_status text;
  v_reservation_quantity numeric(14, 3);
  v_reservation_checkout date;
  v_reservation_return date;
  v_issued_quantity numeric(14, 3);
  v_correction_total numeric(14, 3);
  v_adjustment_delta numeric(14, 3);
  v_correction_note text;
BEGIN
  FOR v_line IN
    SELECT line.value
    FROM jsonb_array_elements(COALESCE(NEW.items_data, '[]'::jsonb)) AS line(value)
    WHERE NULLIF(line.value->>'inventory_id', '') IS NOT NULL
  LOOP
    v_inventory_id := (v_line.value->>'inventory_id')::bigint;
    v_source_id := NEW.id::text || ':' || v_inventory_id::text;
    v_quantity := COALESCE(
      NULLIF(v_line.value->>'qty', ''),
      NULLIF(v_line.value->>'quantity', '')
    )::numeric;
    v_item_type := COALESCE(NULLIF(v_line.value->>'item_type', ''), 'sale');

    SELECT
      COALESCE(NULLIF(line.value->>'qty', ''), NULLIF(line.value->>'quantity', ''))::numeric,
      NULLIF(line.value->>'rental_checkout_date', '')::date,
      NULLIF(line.value->>'rental_return_date', '')::date
    INTO v_old_quantity, v_old_checkout, v_old_return
    FROM jsonb_array_elements(COALESCE(OLD.items_data, '[]'::jsonb)) AS line(value)
    WHERE line.value->>'inventory_id' = v_inventory_id::text
    LIMIT 1;
    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    IF v_item_type = 'sale' AND v_old_quantity IS DISTINCT FROM v_quantity THEN
      SELECT COALESCE(sum(-movement.quantity_delta), 0)
      INTO v_issued_quantity
      FROM public.inventory_stock_movements AS movement
      WHERE movement.organization_id = NEW.organization_id
        AND movement.source_type = 'invoice'
        AND movement.source_id = v_source_id
        AND movement.movement_type = 'sale_issue';

      IF v_issued_quantity > 0 THEN
        v_correction_note := 'اصلاح خودکار تعداد فاکتور رسمی شمارهٔ '
          || NEW.id::text || ' برای کالای ' || v_inventory_id::text;
        SELECT COALESCE(sum(movement.quantity_delta), 0)
        INTO v_correction_total
        FROM public.inventory_stock_movements AS movement
        WHERE movement.organization_id = NEW.organization_id
          AND movement.source_type = 'invoice'
          AND left(movement.source_id, length(v_source_id || ':edit:')) = v_source_id || ':edit:'
          AND movement.movement_type = 'adjustment'
          AND movement.note = v_correction_note;

        v_adjustment_delta := v_issued_quantity - v_correction_total - v_quantity;
        IF v_adjustment_delta <> 0 THEN
          INSERT INTO public.inventory_stock_movements (
            organization_id, inventory_id, warehouse_id, movement_type,
            quantity_delta, note, source_type, source_id, offline_sync_id
          )
          SELECT
            NEW.organization_id, v_inventory_id, warehouse.id, 'adjustment',
            v_adjustment_delta, v_correction_note, 'invoice',
            v_source_id || ':edit:' || gen_random_uuid()::text, gen_random_uuid()
          FROM public.inventory_warehouses AS warehouse
          WHERE warehouse.organization_id = NEW.organization_id
            AND warehouse.is_default;
          IF NOT FOUND THEN
            RAISE EXCEPTION 'برای این فضای کاری انبار اصلی تعریف نشده است.';
          END IF;
        END IF;
      END IF;
    ELSIF v_item_type = 'rent'
      AND (
        v_old_quantity IS DISTINCT FROM v_quantity
        OR v_old_checkout IS DISTINCT FROM NULLIF(v_line.value->>'rental_checkout_date', '')::date
        OR v_old_return IS DISTINCT FROM NULLIF(v_line.value->>'rental_return_date', '')::date
      ) THEN
      v_checkout := NULLIF(v_line.value->>'rental_checkout_date', '')::date;
      v_return := NULLIF(v_line.value->>'rental_return_date', '')::date;
      IF v_quantity IS NULL OR v_quantity <= 0
        OR v_checkout IS NULL OR v_return IS NULL OR v_return < v_checkout THEN
        RAISE EXCEPTION 'تعداد یا بازهٔ اجارهٔ فاکتور معتبر نیست.';
      END IF;
      SELECT reservation.id, reservation.status, reservation.quantity,
        reservation.starts_on, reservation.ends_on
      INTO v_reservation_id, v_reservation_status, v_reservation_quantity,
        v_reservation_checkout, v_reservation_return
      FROM public.inventory_reservations AS reservation
      WHERE reservation.organization_id = NEW.organization_id
        AND reservation.source_type = 'invoice'
        AND reservation.source_id = v_source_id
        AND reservation.inventory_id = v_inventory_id
        AND reservation.reservation_type = 'rent'
      FOR UPDATE;

      IF FOUND THEN
        IF v_reservation_status = 'issued'
          AND v_reservation_quantity IS DISTINCT FROM v_quantity THEN
          RAISE EXCEPTION 'تعداد کالای اجاره‌ای پس از تحویل، بدون ثبت گردش واقعی انبار قابل تغییر نیست.';
        ELSIF v_reservation_status NOT IN ('reserved', 'issued') THEN
          RAISE EXCEPTION 'تغییر کالای اجاره‌ای پس از عودت آن ممکن نیست.';
        END IF;
        IF v_reservation_quantity IS DISTINCT FROM v_quantity
          OR v_reservation_checkout IS DISTINCT FROM v_checkout
          OR v_reservation_return IS DISTINCT FROM v_return THEN
          UPDATE public.inventory_reservations
          SET quantity = v_quantity,
            starts_on = v_checkout,
            ends_on = v_return
          WHERE id = v_reservation_id;
        END IF;
      END IF;
    END IF;
  END LOOP;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS invoices_reconcile_inventory_after_items_update
  ON public.invoices;
CREATE TRIGGER invoices_reconcile_inventory_after_items_update
AFTER UPDATE OF items_data ON public.invoices
FOR EACH ROW EXECUTE FUNCTION public.reconcile_invoice_inventory_update();

REVOKE ALL ON FUNCTION public.invoice_inventory_signature(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_invoice_inventory_update() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.validate_inventory_reservation() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reconcile_invoice_inventory_update() FROM PUBLIC, anon, authenticated;
