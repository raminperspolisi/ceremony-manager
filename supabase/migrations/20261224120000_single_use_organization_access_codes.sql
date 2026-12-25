ALTER TABLE public.organization_memberships
  ADD COLUMN IF NOT EXISTS access_code_verified boolean NOT NULL DEFAULT true;

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS public.organization_access_codes (
  code_hash text PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  email text NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '7 days'),
  redeemed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL REFERENCES auth.users(id)
);

ALTER TABLE public.organization_access_codes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.organization_access_codes FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.organization_access_codes TO service_role;

CREATE OR REPLACE FUNCTION public.is_organization_member(p_organization_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.organization_memberships AS membership
    WHERE membership.organization_id = p_organization_id
      AND membership.user_id = (SELECT auth.uid())
      AND membership.access_code_verified
  );
$function$;

CREATE OR REPLACE FUNCTION public.is_organization_admin(p_organization_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.organization_memberships AS membership
    WHERE membership.organization_id = p_organization_id
      AND membership.user_id = (SELECT auth.uid())
      AND membership.access_code_verified
      AND membership.role IN ('owner', 'admin')
  );
$function$;

CREATE OR REPLACE FUNCTION public.has_organization_section(
  p_organization_id uuid,
  p_section text
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.organization_memberships AS membership
    WHERE membership.organization_id = p_organization_id
      AND membership.user_id = (SELECT auth.uid())
      AND membership.access_code_verified
      AND (
        membership.role IN ('owner', 'admin')
        OR membership.section_permissions -> p_section = 'true'::jsonb
      )
  );
$function$;

CREATE OR REPLACE FUNCTION public.redeem_organization_access_code(p_code_hash text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_code public.organization_access_codes%ROWTYPE;
  v_user_id uuid := auth.uid();
  v_email text := lower(COALESCE(auth.jwt() ->> 'email', ''));
BEGIN
  IF v_user_id IS NULL OR p_code_hash IS NULL OR length(p_code_hash) <> 64 THEN
    RETURN false;
  END IF;

  SELECT code.*
  INTO v_code
  FROM public.organization_access_codes AS code
  WHERE code.code_hash = lower(p_code_hash)
    AND code.user_id = v_user_id
    AND lower(code.email) = v_email
    AND code.redeemed_at IS NULL
    AND code.expires_at > now()
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  UPDATE public.organization_access_codes
  SET redeemed_at = now()
  WHERE code_hash = v_code.code_hash;

  UPDATE public.organization_memberships
  SET access_code_verified = true
  WHERE organization_id = v_code.organization_id
    AND user_id = v_user_id
    AND lower(email) = v_email;

  RETURN FOUND;
END;
$function$;

REVOKE ALL ON FUNCTION public.redeem_organization_access_code(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.redeem_organization_access_code(text) TO authenticated;

CREATE OR REPLACE FUNCTION public.set_organization_member_role(
  p_organization_id uuid,
  p_user_id uuid,
  p_role text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.organization_memberships AS membership
    WHERE membership.organization_id = p_organization_id
      AND membership.user_id = (SELECT auth.uid())
      AND membership.role = 'owner'
      AND membership.access_code_verified
  ) THEN
    RAISE EXCEPTION 'Only an approved organization owner can change administrator roles.';
  END IF;
  IF p_role IS NULL
    OR p_role NOT IN ('admin', 'member')
    OR p_user_id = (SELECT auth.uid()) THEN
    RAISE EXCEPTION 'The requested organization role change is not allowed.';
  END IF;

  UPDATE public.organization_memberships
  SET role = p_role,
      section_permissions = CASE WHEN p_role = 'admin' THEN '{}'::jsonb ELSE section_permissions END
  WHERE organization_id = p_organization_id
    AND user_id = p_user_id
    AND role <> 'owner';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'The target organization member was not found or cannot be changed.';
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.set_organization_member_role(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_organization_member_role(uuid, uuid, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.create_organization(p_name text)
RETURNS public.organizations
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_organization public.organizations%ROWTYPE;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication is required.';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM public.organization_memberships AS membership
    WHERE membership.user_id = v_user_id
      AND membership.role = 'owner'
      AND membership.access_code_verified
  ) THEN
    RAISE EXCEPTION 'Only an approved organization owner can create another workspace.';
  END IF;
  IF length(btrim(COALESCE(p_name, ''))) NOT BETWEEN 1 AND 120 THEN
    RAISE EXCEPTION 'Organization name must contain 1 to 120 characters.';
  END IF;

  INSERT INTO public.organizations (name, slug)
  VALUES (
    btrim(p_name),
    'org-' || replace(gen_random_uuid()::text, '-', '')
  )
  RETURNING * INTO v_organization;

  INSERT INTO public.organization_memberships (
    organization_id, user_id, email, role, section_permissions, access_code_verified
  )
  VALUES (
    v_organization.id,
    v_user_id,
    COALESCE(auth.jwt() ->> 'email', ''),
    'owner',
    '{}'::jsonb,
    true
  )
  ON CONFLICT (organization_id, user_id) DO UPDATE
  SET role = 'owner', section_permissions = '{}'::jsonb, access_code_verified = true;

  RETURN v_organization;
END;
$function$;

CREATE OR REPLACE FUNCTION private.ensure_designated_owner_memberships()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_user_id uuid;
BEGIN
  SELECT account.id
  INTO v_user_id
  FROM auth.users AS account
  WHERE lower(account.email) = 'aliheydariramin@gmail.com'
    AND account.email_confirmed_at IS NOT NULL
  LIMIT 1;

  IF v_user_id IS NOT NULL THEN
    INSERT INTO public.organization_memberships (
      organization_id, user_id, email, role, section_permissions, access_code_verified
    )
    VALUES (
      NEW.id, v_user_id, 'aliheydariramin@gmail.com', 'owner', '{}'::jsonb, true
    )
    ON CONFLICT (organization_id, user_id) DO UPDATE
    SET role = 'owner', section_permissions = '{}'::jsonb, access_code_verified = true;
  END IF;

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION private.ensure_designated_owner_user_access()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF lower(COALESCE(NEW.email, '')) = 'aliheydariramin@gmail.com'
    AND NEW.email_confirmed_at IS NOT NULL THEN
    INSERT INTO public.organization_memberships (
      organization_id, user_id, email, role, section_permissions, access_code_verified
    )
    SELECT organization.id, NEW.id, 'aliheydariramin@gmail.com', 'owner', '{}'::jsonb, true
    FROM public.organizations AS organization
    ON CONFLICT (organization_id, user_id) DO UPDATE
    SET role = 'owner', section_permissions = '{}'::jsonb, access_code_verified = true;
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION private.ensure_designated_owner_memberships() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.ensure_designated_owner_user_access() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS ensure_designated_owner_memberships ON public.organizations;
CREATE TRIGGER ensure_designated_owner_memberships
AFTER INSERT ON public.organizations
FOR EACH ROW EXECUTE FUNCTION private.ensure_designated_owner_memberships();

DROP TRIGGER IF EXISTS ensure_designated_owner_user_access ON auth.users;
CREATE TRIGGER ensure_designated_owner_user_access
AFTER INSERT OR UPDATE ON auth.users
FOR EACH ROW EXECUTE FUNCTION private.ensure_designated_owner_user_access();

INSERT INTO public.organization_memberships (
  organization_id, user_id, email, role, section_permissions, access_code_verified
)
SELECT organization.id, account.id, 'aliheydariramin@gmail.com', 'owner', '{}'::jsonb, true
FROM public.organizations AS organization
CROSS JOIN auth.users AS account
WHERE lower(account.email) = 'aliheydariramin@gmail.com'
  AND account.email_confirmed_at IS NOT NULL
ON CONFLICT (organization_id, user_id) DO UPDATE
SET role = 'owner', section_permissions = '{}'::jsonb, access_code_verified = true;
