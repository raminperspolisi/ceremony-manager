CREATE INDEX IF NOT EXISTS bot_orders_organization_created_at_idx
  ON public.bot_orders (organization_id, created_at DESC, id DESC);
