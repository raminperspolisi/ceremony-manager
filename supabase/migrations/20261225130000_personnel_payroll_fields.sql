ALTER TABLE public.business_contacts
  ADD COLUMN IF NOT EXISTS is_personnel boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS job_title text,
  ADD COLUMN IF NOT EXISTS personnel_code text,
  ADD COLUMN IF NOT EXISTS join_date date;

ALTER TABLE public.cash_transactions
  ADD COLUMN IF NOT EXISTS personnel_id uuid REFERENCES public.business_contacts(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS payroll_month date;

CREATE INDEX IF NOT EXISTS business_contacts_personnel_idx
  ON public.business_contacts (organization_id, is_personnel, last_name, first_name)
  WHERE is_personnel = true;
CREATE INDEX IF NOT EXISTS cash_transactions_personnel_idx
  ON public.cash_transactions (personnel_id, transaction_date DESC)
  WHERE personnel_id IS NOT NULL;

DROP POLICY IF EXISTS business_contacts_personnel_accounting_read ON public.business_contacts;
CREATE POLICY business_contacts_personnel_accounting_read
ON public.business_contacts
FOR SELECT TO authenticated
USING (is_personnel = true AND public.has_organization_section(organization_id, 'accounting'));

DROP POLICY IF EXISTS business_contacts_personnel_accounting_manage ON public.business_contacts;
CREATE POLICY business_contacts_personnel_accounting_manage
ON public.business_contacts
FOR ALL TO authenticated
USING (is_personnel = true AND public.has_organization_section(organization_id, 'accounting'))
WITH CHECK (is_personnel = true AND public.has_organization_section(organization_id, 'accounting'));

REVOKE UPDATE ON TABLE public.cash_transactions FROM authenticated;
GRANT UPDATE (event_id, personnel_id, payroll_month) ON TABLE public.cash_transactions TO authenticated;

CREATE OR REPLACE FUNCTION public.validate_cash_transaction_personnel()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  IF NEW.personnel_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM public.business_contacts AS contact
    WHERE contact.id = NEW.personnel_id
      AND contact.organization_id = NEW.organization_id
      AND contact.is_personnel = true
  ) THEN
    RAISE EXCEPTION 'Ù¾Ø±Ø³Ù†Ù„ Ø¨Ø§ÛŒØ¯ Ø¹Ø¶Ùˆ Ù‡Ù…Ø§Ù† ÙØ¶Ø§ÛŒ Ú©Ø§Ø±ÛŒ Ø¨Ø§Ø´Ø¯.';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS cash_transactions_validate_personnel ON public.cash_transactions;
CREATE TRIGGER cash_transactions_validate_personnel
BEFORE INSERT OR UPDATE OF personnel_id, organization_id ON public.cash_transactions
FOR EACH ROW EXECUTE FUNCTION public.validate_cash_transaction_personnel();
REVOKE ALL ON FUNCTION public.validate_cash_transaction_personnel() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'business_contacts_personnel_code_length_check') THEN
    ALTER TABLE public.business_contacts ADD CONSTRAINT business_contacts_personnel_code_length_check
      CHECK (personnel_code IS NULL OR length(personnel_code) <= 40);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'business_contacts_job_title_length_check') THEN
    ALTER TABLE public.business_contacts ADD CONSTRAINT business_contacts_job_title_length_check
      CHECK (job_title IS NULL OR length(job_title) <= 160);
  END IF;
END
$$;

NOTIFY pgrst, 'reload schema';
