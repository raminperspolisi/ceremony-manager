import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const supportedSections = new Set([
  'dashboard',
  'customers',
  'inventory',
  'quotations',
  'official',
  'bot_orders',
  'accounting',
  'calendar',
  'backup',
  'tutorial',
  'contact',
]);

const response = (status: number, body: Record<string, unknown>) => new Response(
  JSON.stringify(body),
  {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  },
);

const codeAlphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const createAccessCode = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (byte) => codeAlphabet[byte % codeAlphabet.length]).join('');
};
const hashAccessCode = async (value: string) => {
  const bytes = new TextEncoder().encode(value.trim().toUpperCase().replace(/[-\s]/g, ''));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
};

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (request.method !== 'POST') return response(405, { error: 'Method not allowed.' });

  const authorization = request.headers.get('Authorization');
  if (!authorization?.startsWith('Bearer ')) {
    return response(401, { error: 'Authentication is required.' });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !anonKey || !serviceRoleKey) {
    console.error('Invite function is missing Supabase environment configuration.');
    return response(500, { error: 'Invitation service is not configured.' });
  }

  try {
    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authorization } },
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const adminClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const { data: userData, error: userError } = await userClient.auth.getUser(
      authorization.slice('Bearer '.length),
    );
    if (userError || !userData.user) {
      console.error('Could not verify invitation requester:', userError?.message || 'No user returned.');
      return response(401, { error: 'The access token is invalid or expired.' });
    }

    let payload: {
      organization_id?: unknown;
      email?: unknown;
      section_permissions?: unknown;
      role?: unknown;
      reissue_user_id?: unknown;
    };
    try {
      const body: unknown = await request.json();
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return response(400, { error: 'Request body must be a JSON object.' });
      }
      payload = body as typeof payload;
    } catch {
      return response(400, { error: 'Request body must be valid JSON.' });
    }

    const organizationId = typeof payload.organization_id === 'string'
      ? payload.organization_id
      : '';
    const email = typeof payload.email === 'string'
      ? payload.email.trim().toLowerCase()
      : '';
    const sectionPermissions = payload.section_permissions;
    const reissueUserId = typeof payload.reissue_user_id === 'string' ? payload.reissue_user_id : '';
    const requestedRole = payload.role === undefined ? 'member' : payload.role;
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(organizationId)
      || email.length > 254
      || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
      || !sectionPermissions
      || typeof sectionPermissions !== 'object'
      || Array.isArray(sectionPermissions)
    ) {
      return response(400, { error: 'Organization, email, or section permissions are invalid.' });
    }
    if (requestedRole !== 'member' && requestedRole !== 'admin') {
      return response(400, { error: 'The requested organization role is invalid.' });
    }
    const role = requestedRole;

    const permissionEntries = Object.entries(sectionPermissions as Record<string, unknown>);
    if (permissionEntries.some(([key, value]) => (
      !supportedSections.has(key) || typeof value !== 'boolean'
    ))) {
      return response(400, { error: 'Section permissions contain an unsupported value.' });
    }
    const normalizedPermissions = Object.fromEntries(
      [...supportedSections].map((section) => [
        section,
        (sectionPermissions as Record<string, boolean>)[section] === true,
      ]),
    );

    const { data: actorMembership, error: membershipError } = await adminClient
      .from('organization_memberships')
      .select('role,access_code_verified')
      .eq('organization_id', organizationId)
      .eq('user_id', userData.user.id)
      .maybeSingle();
    if (membershipError) {
      console.error('Could not verify invitation administrator:', membershipError.message);
      return response(500, { error: 'Could not verify organization administrator access.' });
    }
    if (!actorMembership || !actorMembership.access_code_verified || !['owner', 'admin'].includes(actorMembership.role)) {
      return response(403, { error: 'Organization administrator access is required.' });
    }
    if (role === 'admin' && actorMembership.role !== 'owner') {
      return response(403, { error: 'Only the organization owner can invite an administrator.' });
    }

    const redirectTo = Deno.env.get('INVITE_REDIRECT_URL');
    const rawTelegramBotUsername = (Deno.env.get('TELEGRAM_BOT_USERNAME') || '').trim().replace(/^@/, '');
    const telegramBotUsername = /^[A-Za-z0-9_]{5,32}$/.test(rawTelegramBotUsername)
      ? rawTelegramBotUsername
      : '';
    const { data: existingMembership, error: existingMembershipError } = await adminClient
      .from('organization_memberships')
      .select('user_id,access_code_verified')
      .eq('organization_id', organizationId)
      .eq('email', email)
      .maybeSingle();
    if (existingMembershipError) {
      console.error('Could not check existing organization membership:', existingMembershipError.message);
      return response(500, { error: 'Could not verify the current organization membership.' });
    }
    if (existingMembership) {
      if (reissueUserId === existingMembership.user_id && !existingMembership.access_code_verified) {
        const accessCode = createAccessCode();
        const accessCodeHash = await hashAccessCode(accessCode);
        const { error: codeInsertError } = await adminClient
          .from('organization_access_codes')
          .insert({
            code_hash: accessCodeHash,
            organization_id: organizationId,
            user_id: existingMembership.user_id,
            email,
            created_by: userData.user.id,
          });
        if (codeInsertError) {
          console.error('Could not reissue organization access code:', codeInsertError.message);
          return response(500, { error: 'Could not create a replacement security code.' });
        }
        const { error: oldCodeError } = await adminClient
          .from('organization_access_codes')
          .delete()
          .eq('organization_id', organizationId)
          .eq('user_id', existingMembership.user_id)
          .neq('code_hash', accessCodeHash)
          .is('redeemed_at', null);
        if (oldCodeError) {
          console.error('Could not invalidate previous organization access codes:', oldCodeError.message);
          return response(500, { error: 'A new code was created, but an older code could not be revoked.' });
        }
        const { data: targetUserData, error: targetUserError } = await adminClient.auth.admin.getUserById(existingMembership.user_id);
        if (targetUserError || !targetUserData.user) {
          console.error('Could not update access-code email metadata:', targetUserError?.message || 'User not found.');
          return response(200, { reissued: true, email_sent: false, access_code: accessCode });
        }
        const { error: metadataError } = await adminClient.auth.admin.updateUserById(existingMembership.user_id, {
          user_metadata: {
            ...(targetUserData.user.user_metadata || {}),
            organization_id: organizationId,
            access_code: accessCode,
            telegram_bot_username: telegramBotUsername,
          },
        });
        if (metadataError) {
          console.error('Could not update access-code email metadata:', metadataError.message);
          return response(200, { reissued: true, email_sent: false, access_code: accessCode });
        }
        const mailerClient = createClient(supabaseUrl, anonKey, {
          auth: { autoRefreshToken: false, persistSession: false },
        });
        const { error: emailError } = await mailerClient.auth.signInWithOtp({
          email,
          options: {
            shouldCreateUser: false,
            ...(redirectTo ? { emailRedirectTo: redirectTo } : {}),
          },
        });
        if (emailError) console.error('Could not email replacement access code:', emailError.message);
        return response(200, {
          reissued: true,
          email_sent: !emailError,
          telegram_ready: Boolean(telegramBotUsername),
          access_code: accessCode,
        });
      }
      return response(409, { error: 'This email is already a member of the organization.' });
    }
    if (reissueUserId) {
      return response(404, { error: 'The pending organization invitation was not found.' });
    }

    const accessCode = createAccessCode();
    const accessCodeHash = await hashAccessCode(accessCode);
    const inviteOptions = {
      data: {
        organization_id: organizationId,
        access_code: accessCode,
        telegram_bot_username: telegramBotUsername,
      },
      ...(redirectTo ? { redirectTo } : {}),
    };
    const { data: inviteData, error: inviteError } = await adminClient.auth.admin
      .inviteUserByEmail(email, inviteOptions);
    let invitedUser = inviteData?.user || null;
    let existingUserAdded = false;
    if (
      inviteError
      && (inviteError.status === 422 || /already|exists|registered/i.test(inviteError.message))
    ) {
      for (let page = 1; page <= 100; page += 1) {
        const { data, error } = await adminClient.auth.admin.listUsers({
          page,
          perPage: 1000,
        });
        if (error) {
          console.error('Could not find an existing invitee:', error.message);
          return response(500, { error: 'Could not verify the existing user account.' });
        }
        invitedUser = data.users.find((candidate) => candidate.email?.toLowerCase() === email) || null;
        if (invitedUser || data.users.length < 1000) break;
      }
      if (invitedUser) existingUserAdded = true;
    } else if (inviteError) {
      return response(409, { error: `Could not invite this email: ${inviteError.message}` });
    }
    if (!invitedUser) {
      return response(500, { error: 'Supabase did not return an invited user.' });
    }

    const { error: insertError } = await adminClient
      .from('organization_memberships')
      .insert({
        organization_id: organizationId,
        user_id: invitedUser.id,
        email,
        role,
        section_permissions: normalizedPermissions,
        invited_by: userData.user.id,
        access_code_verified: false,
      });
    if (insertError) {
      console.error('Invitation was sent but membership creation failed:', insertError.message);
      if (insertError.code === '23505') {
        return response(409, { error: 'This user is already a member of the organization.' });
      }
      return response(500, {
        error: 'The invitation was sent, but access could not be assigned. Contact the system administrator.',
      });
    }

    const { error: accessCodeError } = await adminClient
      .from('organization_access_codes')
      .insert({
        code_hash: accessCodeHash,
        organization_id: organizationId,
        user_id: invitedUser.id,
        email,
        created_by: userData.user.id,
      });
    if (accessCodeError) {
      console.error('Could not save organization access code:', accessCodeError.message);
      await adminClient
        .from('organization_memberships')
        .delete()
        .eq('organization_id', organizationId)
        .eq('user_id', invitedUser.id)
        .eq('access_code_verified', false);
      return response(500, { error: 'The invitation was sent, but its access code could not be created. Please retry the invitation.' });
    }

    let accessCodeEmailSent = !existingUserAdded;
    if (existingUserAdded) {
      const { data: targetUserData, error: targetUserError } = await adminClient.auth.admin.getUserById(invitedUser.id);
      if (!targetUserError && targetUserData.user) {
        const { error: metadataError } = await adminClient.auth.admin.updateUserById(invitedUser.id, {
          user_metadata: {
            ...(targetUserData.user.user_metadata || {}),
            organization_id: organizationId,
            access_code: accessCode,
            telegram_bot_username: telegramBotUsername,
          },
        });
        if (!metadataError) {
          const mailerClient = createClient(supabaseUrl, anonKey, {
            auth: { autoRefreshToken: false, persistSession: false },
          });
          const { error: emailError } = await mailerClient.auth.signInWithOtp({
            email,
            options: {
              shouldCreateUser: false,
              ...(redirectTo ? { emailRedirectTo: redirectTo } : {}),
            },
          });
          accessCodeEmailSent = !emailError;
          if (emailError) console.error('Could not email organization access code:', emailError.message);
        } else {
          console.error('Could not update access-code email metadata:', metadataError.message);
        }
      } else {
        console.error('Could not prepare access-code email:', targetUserError?.message || 'User not found.');
      }
    }

    return response(200, {
      invited: !existingUserAdded,
      existing_user_added: existingUserAdded,
      role,
      access_code: accessCode,
      email_sent: accessCodeEmailSent,
      telegram_ready: Boolean(telegramBotUsername),
    });
  } catch (error) {
    console.error('Organization invitation failed:', error instanceof Error ? error.message : error);
    return response(500, { error: 'Invitation could not be completed.' });
  }
});
