import React, { useEffect, useState } from 'react';
import { supabase, SUPABASE_ANON_KEY } from '../supabaseClient';
import { useToast } from './useToast';

const SECTIONS = [
  ['dashboard', 'داشبورد'],
  ['customers', 'مشتریان'],
  ['inventory', 'انبار و کالاها'],
  ['quotations', 'پیش‌فاکتور'],
  ['official', 'فاکتور رسمی'],
  ['bot_orders', 'سفارش‌های ربات'],
  ['accounting', 'صندوق، بانک و گزارش مالی'],
  ['calendar', 'تقویم و یادآورها'],
  ['backup', 'پشتیبان‌گیری'],
  ['tutorial', 'آموزش نرم‌افزار'],
  ['contact', 'ارتباط با ما'],
];

const DEFAULT_PERMISSIONS = {
  dashboard: true,
  customers: true,
  inventory: true,
  quotations: true,
  official: true,
  bot_orders: false,
  accounting: false,
  calendar: true,
  backup: false,
  tutorial: true,
  contact: true,
};

const permissionValues = (value = {}) => Object.fromEntries(
  SECTIONS.map(([key]) => [key, Boolean(value[key])]),
);

export default function OrganizationManagementPanel({
  organization,
  membership,
  onOrganizationCreated,
  onMembershipChanged,
}) {
  const { confirm, toast } = useToast();
  const [organizationName, setOrganizationName] = useState(organization?.name || '');
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [feedback, setFeedback] = useState('');
  const [issuedAccessCode, setIssuedAccessCode] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState('member');
  const [invitePermissions, setInvitePermissions] = useState(DEFAULT_PERMISSIONS);
  const [members, setMembers] = useState([]);
  const [botStoreIdentifier, setBotStoreIdentifier] = useState('');
  const [botAdminChatId, setBotAdminChatId] = useState('');
  const isAdmin = membership?.role === 'owner' || membership?.role === 'admin';

  useEffect(() => {
    let active = true;
    if (organization?.id && isAdmin) {
      const loadMembers = async () => {
        try {
          const { data, error } = await supabase
            .from('organization_memberships')
            .select('user_id,email,role,section_permissions,access_code_verified,created_at')
            .eq('organization_id', organization.id)
            .order('created_at', { ascending: true });
          if (!active) return;
          if (error) throw error;
          setErrorMessage('');
          setMembers(data || []);
        } catch (error) {
          if (active) setErrorMessage(`دریافت اعضای فضای کاری ناموفق بود: ${error.message}`);
        }
      };
      void loadMembers();
    }

    return () => { active = false; };
  }, [organization?.id, isAdmin]);

  useEffect(() => {
    let active = true;
    if (organization?.id && isAdmin) {
      supabase.rpc('get_bot_store_config', {
        p_organization_id: organization.id,
      }).then(({ data, error }) => {
        if (!active) return;
        if (error) {
          setErrorMessage(`دریافت تنظیمات فروشگاه تلگرام ناموفق بود: ${error.message}`);
          return;
        }
        setBotStoreIdentifier(data?.store_identifier || '');
        setBotAdminChatId(data?.admin_chat_id || '');
      });
    }
    return () => { active = false; };
  }, [organization?.id, isAdmin]);

  const createOrganization = async (event) => {
    event.preventDefault();
    setBusy(true);
    setErrorMessage('');
    setFeedback('');
    try {
      const { data, error } = await supabase.rpc('create_organization', {
        p_name: organizationName.trim(),
      });
      if (error) throw error;
      const createdOrganization = Array.isArray(data) ? data[0] : data;
      if (!createdOrganization?.id) throw new Error('پاسخ ساخت فضای کاری از سرور معتبر نیست.');
      await onOrganizationCreated(createdOrganization);
    } catch (error) {
      setErrorMessage(`ساخت فضای کاری ناموفق بود: ${error.message}`);
    } finally {
      setBusy(false);
    }
  };

  const saveOrganizationName = async (event) => {
    event.preventDefault();
    setBusy(true);
    setErrorMessage('');
    setFeedback('');
    try {
      const { error } = await supabase.rpc('update_organization_name', {
        p_organization_id: organization.id,
        p_name: organizationName.trim(),
      });
      if (error) throw error;
      setFeedback('نام فضای کاری ذخیره شد.');
      await onMembershipChanged();
    } catch (error) {
      setErrorMessage(`ذخیرهٔ نام فضای کاری ناموفق بود: ${error.message}`);
    } finally {
      setBusy(false);
    }
  };

  const saveBotStoreConfig = async (event) => {
    event.preventDefault();
    const storeIdentifier = botStoreIdentifier.trim().toLowerCase();
    const adminChatId = botAdminChatId.trim();
    if (!/^[a-z0-9][a-z0-9-]{2,31}$/.test(storeIdentifier)) {
      setErrorMessage('شناسهٔ فروشگاه باید ۳ تا ۳۲ حرف کوچک انگلیسی، عدد یا خط تیره باشد.');
      return;
    }
    if (!/^-?\d+$/.test(adminChatId)) {
      setErrorMessage('شناسهٔ عددی گفت‌وگوی مدیر تلگرام را وارد کنید.');
      return;
    }
    setBusy(true);
    setErrorMessage('');
    setFeedback('');
    try {
      const { error } = await supabase.rpc('configure_bot_store', {
        p_organization_id: organization.id,
        p_store_identifier: storeIdentifier,
        p_admin_chat_id: adminChatId,
      });
      if (error) throw error;
      setBotStoreIdentifier(storeIdentifier);
      setFeedback('فروشگاه تلگرام این فضای کاری ذخیره شد. پیوند آن: /start ' + storeIdentifier);
    } catch (error) {
      setErrorMessage(`ذخیرهٔ فروشگاه تلگرام ناموفق بود: ${error.message}`);
    } finally {
      setBusy(false);
    }
  };

  const inviteMember = async (event) => {
    event.preventDefault();
    setBusy(true);
    setErrorMessage('');
    setFeedback('');
    try {
      const { data: { session }, error: sessionError } = await supabase.auth.getSession();
      if (sessionError) throw sessionError;
      if (!session?.access_token) {
        throw new Error('نشست ورود معتبر نیست. دوباره وارد برنامه شوید و دعوت را تکرار کنید.');
      }
      const { data, error } = await supabase.functions.invoke('invite-organization-member', {
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${session.access_token}`,
        },
        body: {
          organization_id: organization.id,
          email: inviteEmail.trim(),
          role: inviteRole,
          section_permissions: permissionValues(invitePermissions),
        },
      });
      if (error) {
        const response = error.context;
        if (response instanceof Response) {
          const result = await response.clone().json().catch(() => null);
          if (typeof result?.error === 'string') throw new Error(result.error);
        }
        throw error;
      }
      setInviteEmail('');
      setInviteRole('member');
      setInvitePermissions(DEFAULT_PERMISSIONS);
      setIssuedAccessCode(data?.access_code || '');
      setFeedback(data?.email_sent
        ? (data?.telegram_ready
          ? 'ایمیل دعوت و کد ارسال شد؛ کاربر با پیوند داخل ایمیل می‌تواند همان کد را در گفت‌وگوی خصوصی تلگرام دریافت کند.'
          : 'ایمیل دعوت و کد ارسال شد، اما نام کاربری ربات برای پیوند تلگرام تنظیم نشده است.')
        : 'ارسال خودکار ایمیل انجام نشد؛ کد را از پایین بردارید و دستی به کاربر برسانید.');
      await onMembershipChanged();
    } catch (error) {
      setErrorMessage(`دعوت کاربر ناموفق بود: ${error.message}`);
    } finally {
      setBusy(false);
    }
  };

  const reissueAccessCode = async (member) => {
    setBusy(true);
    setErrorMessage('');
    setFeedback('');
    try {
      const { data: { session }, error: sessionError } = await supabase.auth.getSession();
      if (sessionError) throw sessionError;
      if (!session?.access_token) throw new Error('نشست ورود معتبر نیست؛ دوباره وارد شوید.');
      const { data, error } = await supabase.functions.invoke('invite-organization-member', {
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${session.access_token}`,
        },
        body: {
          organization_id: organization.id,
          email: member.email,
          role: member.role,
          section_permissions: permissionValues(member.section_permissions),
          reissue_user_id: member.user_id,
        },
      });
      if (error) throw error;
      setIssuedAccessCode(data?.access_code || '');
      setFeedback(data?.email_sent
        ? (data?.telegram_ready
          ? 'کد قبلی باطل شد؛ کد تازه به ایمیل فرستاده شد و پیوند دریافت آن در تلگرام داخل ایمیل است.'
          : 'کد قبلی باطل شد و کد تازه به ایمیل فرستاده شد؛ نام کاربری ربات برای تلگرام تنظیم نشده است.')
        : 'کد تازه صادر شد، اما ایمیل ارسال نشد؛ کد را از پایین دستی برای کاربر بفرستید.');
    } catch (error) {
      setErrorMessage(`صدور دوبارهٔ کد انجام نشد: ${error.message}`);
    } finally {
      setBusy(false);
    }
  };

  const saveMemberPermissions = async (member, permissions) => {
    setBusy(true);
    setErrorMessage('');
    setFeedback('');
    try {
      const { error } = await supabase.rpc('update_member_section_permissions', {
        p_organization_id: organization.id,
        p_user_id: member.user_id,
        p_section_permissions: permissionValues(permissions),
      });
      if (error) throw error;
      setMembers((current) => current.map((item) => (
        item.user_id === member.user_id
          ? { ...item, section_permissions: permissionValues(permissions) }
          : item
      )));
      setFeedback('دسترسی‌های کاربر ذخیره شد.');
    } catch (error) {
      setErrorMessage(`ذخیرهٔ دسترسی‌ها ناموفق بود: ${error.message}`);
    } finally {
      setBusy(false);
    }
  };

  const removeMember = async (member) => {
    if (!await confirm(`دسترسی ${member.email || 'این کاربر'} از این فضای کاری حذف شود؟`)) return;
    setBusy(true);
    setErrorMessage('');
    setFeedback('');
    try {
      const { error } = await supabase.rpc('remove_organization_member', {
        p_organization_id: organization.id,
        p_user_id: member.user_id,
      });
      if (error) throw error;
      setMembers((current) => current.filter((item) => item.user_id !== member.user_id));
      setFeedback('دسترسی کاربر حذف شد.');
      toast('success', 'دسترسی کاربر حذف شد.');
    } catch (error) {
      setErrorMessage(`حذف دسترسی کاربر ناموفق بود: ${error.message}`);
      toast('error', `حذف دسترسی کاربر ناموفق بود: ${error.message}`);
    } finally {
      setBusy(false);
    }
  };

  const changeMemberRole = async (member, role) => {
    setBusy(true);
    setErrorMessage('');
    setFeedback('');
    try {
      const { error } = await supabase.rpc('set_organization_member_role', {
        p_organization_id: organization.id,
        p_user_id: member.user_id,
        p_role: role,
      });
      if (error) throw error;
      setMembers((current) => current.map((item) => (
        item.user_id === member.user_id
          ? {
            ...item,
            role,
            section_permissions: role === 'admin' ? {} : item.section_permissions,
          }
          : item
      )));
      setFeedback(role === 'admin' ? 'کاربر به مدیر سازمان ارتقا یافت.' : 'دسترسی مدیر از کاربر برداشته شد.');
    } catch (error) {
      setErrorMessage(`تغییر نقش کاربر ناموفق بود: ${error.message}`);
    } finally {
      setBusy(false);
    }
  };

  if (!organization) {
    return (
      <section className="organization-management" dir="rtl">
        <h3>ساخت فضای کاری</h3>
        <p>برای شروع، فضای کاری کسب‌وکار خود را بسازید. اطلاعات و اعضای هر فضا از فضاهای دیگر جدا هستند.</p>
        <form className="organization-name-form" onSubmit={createOrganization}>
          <label className="organization-form-field" htmlFor="new-organization-name">
            نام کسب‌وکار
            <input
              id="new-organization-name"
              value={organizationName}
              onChange={(event) => setOrganizationName(event.target.value)}
              maxLength={120}
              required
              disabled={busy}
            />
          </label>
          <button type="submit" disabled={busy || !organizationName.trim()}>
            {busy ? 'در حال ساخت…' : 'ساخت فضای کاری'}
          </button>
        </form>
        {errorMessage && <p role="alert">{errorMessage}</p>}
      </section>
    );
  }

  return (
    <section className="organization-management" dir="rtl">
      <h3>مدیریت فضای کاری و اعضا</h3>
      <p>دسترسی‌ها در سطح بخش تنظیم می‌شوند. امنیت داده‌ها علاوه بر این صفحه، در Supabase RLS اعمال می‌شود.</p>

      {membership?.role === 'owner' && organization.is_initial && (
        <p role="status">این فضای کاری شامل داده‌های قبلی سامانه و محدودهٔ فعال ربات تلگرام است.</p>
      )}

      {isAdmin && (
        <form className="organization-name-form" onSubmit={saveOrganizationName}>
          <label className="organization-form-field" htmlFor="organization-name">
            نام فضای کاری
            <input
              id="organization-name"
              value={organizationName}
              onChange={(event) => setOrganizationName(event.target.value)}
              maxLength={120}
              required
              disabled={busy}
            />
          </label>
          <button type="submit" disabled={busy || !organizationName.trim()}>
            ذخیرهٔ نام
          </button>
        </form>
      )}

      {isAdmin && (
        <>
          <h4>فروشگاه تلگرام این فضای کاری</h4>
          <p>یک شناسهٔ یکتا و شناسهٔ عددی گفت‌وگوی خصوصی مدیر ثبت کنید. مشتری با دستور ‎/start شناسه وارد کاتالوگ همین فضا می‌شود.</p>
          <form className="organization-name-form" onSubmit={saveBotStoreConfig}>
            <label className="organization-form-field">
              شناسهٔ فروشگاه
              <input
                value={botStoreIdentifier}
                onChange={(event) => setBotStoreIdentifier(event.target.value)}
                minLength={3}
                maxLength={32}
                pattern="[a-z0-9][a-z0-9-]{2,31}"
                placeholder="مثلاً azho-florist"
                required
                disabled={busy}
                dir="ltr"
              />
            </label>
            <label className="organization-form-field">
              شناسهٔ عددی مدیر تلگرام
              <input
                value={botAdminChatId}
                onChange={(event) => setBotAdminChatId(event.target.value)}
                inputMode="numeric"
                pattern="-?[0-9]+"
                placeholder="مثلاً 123456789"
                required
                disabled={busy}
                dir="ltr"
              />
            </label>
            <button type="submit" disabled={busy}>
              {busy ? 'در حال ذخیره…' : 'ذخیرهٔ فروشگاه تلگرام'}
            </button>
          </form>

          <h4>دعوت کاربر</h4>
          <p>برای حفظ امنیت، ارسال دعوت‌نامه از Edge Function سمت سرور انجام می‌شود؛ کلید Service Role در مرورگر قرار نمی‌گیرد.</p>
          <form className="organization-invite-form" onSubmit={inviteMember}>
            <label className="organization-form-field" htmlFor="organization-invite-email">
              ایمیل کاربر
              <input
                id="organization-invite-email"
                type="email"
                autoComplete="email"
                value={inviteEmail}
                onChange={(event) => setInviteEmail(event.target.value)}
                required
                disabled={busy}
              />
            </label>
            {membership.role === 'owner' && (
              <label className="organization-form-field">
                نقش
                <select value={inviteRole} onChange={(event) => setInviteRole(event.target.value)} disabled={busy}>
                  <option value="member">کاربر با دسترسی‌های انتخابی</option>
                  <option value="admin">مدیر سازمان با دسترسی کامل</option>
                </select>
              </label>
            )}
            {inviteRole === 'member' && <fieldset className="organization-permission-fieldset" disabled={busy}>
              <legend>بخش‌های مجاز</legend>
              {SECTIONS.map(([key, label]) => (
                <label className="organization-permission-option" key={key}>
                  <input
                    type="checkbox"
                    checked={Boolean(invitePermissions[key])}
                    onChange={(event) => setInvitePermissions((current) => ({
                      ...current,
                      [key]: event.target.checked,
                    }))}
                  />
                  {label}
                </label>
              ))}
            </fieldset>}
            <button type="submit" disabled={busy || !inviteEmail.trim()}>
              ارسال دعوت‌نامه
            </button>
          </form>

          <h4>اعضای فضای کاری</h4>
          {issuedAccessCode && (
            <div className="sms-auth-message sms-auth-success" role="status">
              کد یک‌بارمصرف فقط یک‌بار نمایش داده می‌شود؛ آن را امن و خارج از این صفحه برای کاربر بفرستید.
              <strong dir="ltr" style={{ display: 'block', marginTop: 8, userSelect: 'all' }}>{issuedAccessCode}</strong>
            </div>
          )}
          {members.map((member) => (
            <article key={member.user_id} className="organization-member">
              <header>
                <strong>{member.email || member.user_id}</strong>
                {!member.access_code_verified && <span>در انتظار تأیید کد</span>}
                <span>{member.role === 'owner' ? 'مالک' : member.role === 'admin' ? 'مدیر' : 'کاربر'}</span>
                {!member.access_code_verified && (
                  <button type="button" disabled={busy} onClick={() => reissueAccessCode(member)}>
                    صدور کد تازه
                  </button>
                )}
              </header>
              {member.role === 'member' && (
                <>
                  <div className="organization-member-permissions">
                    {SECTIONS.map(([key, label]) => (
                      <label className="organization-permission-option" key={key}>
                        <input
                          type="checkbox"
                          checked={Boolean(member.section_permissions?.[key])}
                          disabled={busy}
                          onChange={(event) => {
                            const nextPermissions = {
                              ...permissionValues(member.section_permissions),
                              [key]: event.target.checked,
                            };
                            setMembers((current) => current.map((item) => (
                              item.user_id === member.user_id
                                ? { ...item, section_permissions: nextPermissions }
                                : item
                            )));
                          }}
                        />
                        {label}
                      </label>
                    ))}
                  </div>
                  <div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => saveMemberPermissions(member, member.section_permissions)}
                    >
                      ذخیرهٔ دسترسی‌ها
                    </button>
                    <button type="button" disabled={busy} onClick={() => removeMember(member)}>
                      حذف دسترسی
                    </button>
                  </div>
                </>
              )}
              {member.role === 'admin' && membership.role === 'owner' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => changeMemberRole(member, 'member')}
                >
                  تبدیل به کاربر عادی
                </button>
              )}
              {member.role === 'member' && membership.role === 'owner' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => changeMemberRole(member, 'admin')}
                >
                  ارتقا به مدیر سازمان
                </button>
              )}
            </article>
          ))}
          {members.length === 0 && <p>هنوز عضوی در این فضای کاری نیست.</p>}
        </>
      )}

      {errorMessage && <p role="alert">{errorMessage}</p>}
      {feedback && <p role="status">{feedback}</p>}
    </section>
  );
}
