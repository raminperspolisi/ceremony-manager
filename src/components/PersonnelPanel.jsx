import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { deleteRows, insertRows, readTable, recordCashTransaction, updateRows, editCashTransaction } from '../offlineSync';
import { formatJalaliDate, parseJalaliDate } from '../cashbookUtils';
import FormattedNumberInput from './FormattedNumberInput';
import PersianDateInput from './PersianDateInput';
import EmptyState from './EmptyState';
import { useToast } from './useToast';
import './PersonnelPanel.css';

const EMPTY_PERSON = { first_name: '', last_name: '', job_title: '', personnel_code: '', phone: '', join_date: '', notes: '' };
const todayIso = () => {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};
const monthLabel = (value) => {
  if (!value) return 'ماه نامشخص';
  const date = new Date(`${value.slice(0, 7)}-01T12:00:00`);
  return new Intl.DateTimeFormat('fa-IR', { calendar: 'persian', year: 'numeric', month: 'long' }).format(date);
};
const fullName = (person) => `${person.first_name || ''} ${person.last_name || ''}`.trim();
const readAllRows = async (table, orderBy, columns) => {
  const rows = [];
  for (let offset = 0; ; offset += 1000) {
    const result = await readTable(table, { columns, orderBy, ascending: false, limit: 1000, offset });
    if (result.error) return result;
    rows.push(...(result.data || []));
    if ((result.data || []).length < 1000) return { data: rows, error: null };
  }
};

export default function PersonnelPanel({ organizationId, canManagePayroll = false }) {
  const { confirm, toast } = useToast();
  const [contacts, setContacts] = useState([]);
  const [people, setPeople] = useState([]);
  const [transactions, setTransactions] = useState([]);
  const [accounts, setAccounts] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [personFormOpen, setPersonFormOpen] = useState(false);
  const [contactPickerOpen, setContactPickerOpen] = useState(false);
  const [editingPersonId, setEditingPersonId] = useState(null);
  const [personForm, setPersonForm] = useState(EMPTY_PERSON);
  const [payFormOpen, setPayFormOpen] = useState(false);
  const [editingPayment, setEditingPayment] = useState(null);
  const [payForm, setPayForm] = useState({ amount: '', account_id: '', payroll_month: todayIso().slice(0, 7), transaction_date: formatJalaliDate(todayIso()), receipt_note: '', reason: '' });

  const refresh = useCallback(async () => {
    setLoading(true);
    const [peopleResult, transactionResult, accountResult] = await Promise.all([
      readAllRows('business_contacts', 'last_name', 'id,first_name,last_name,company_name,field_of_work,phone,notes,is_personnel,job_title,personnel_code,join_date'),
      canManagePayroll ? readAllRows('cash_transactions', 'transaction_date') : Promise.resolve({ data: [], error: null }),
      canManagePayroll ? readTable('financial_accounts', { orderBy: 'id', ascending: false }) : Promise.resolve({ data: [], error: null }),
    ]);
    const errors = [peopleResult.error, transactionResult.error, accountResult.error].filter(Boolean);
    const migrationMissing = peopleResult.error && /is_personnel|schema cache/i.test(peopleResult.error.message || '');
    setError(migrationMissing
      ? 'برای نمایش همکاران، migration کارت پرسنلی را در Supabase اجرا و schema cache را تازه‌سازی کنید.'
      : errors.map((item) => item.message).join(' · '));
    if (!peopleResult.error) {
      setContacts(peopleResult.data || []);
      setPeople((peopleResult.data || []).filter((person) => person.is_personnel));
    }
    if (!transactionResult.error) setTransactions(transactionResult.data || []);
    if (!accountResult.error) setAccounts(accountResult.data || []);
    setLoading(false);
  }, [canManagePayroll]);

  useEffect(() => {
    const timer = window.setTimeout(() => { void refresh(); }, 0);
    const handleUpdate = () => { void refresh(); };
    window.addEventListener('offline-data-updated', handleUpdate);
    window.addEventListener('focus', handleUpdate);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('offline-data-updated', handleUpdate);
      window.removeEventListener('focus', handleUpdate);
    };
  }, [refresh]);

  const filteredPeople = useMemo(() => {
    const query = search.trim().toLocaleLowerCase('fa-IR');
    return people.filter((person) => !query || [fullName(person), person.job_title, person.personnel_code, person.phone]
      .some((value) => String(value || '').toLocaleLowerCase('fa-IR').includes(query)));
  }, [people, search]);
  const selectedPerson = people.find((person) => String(person.id) === String(selectedId));
  const reversedTransactionIds = useMemo(() => new Set(
    transactions
      .map((transaction) => transaction.reversal_of_transaction_id)
      .filter((id) => id !== null && id !== undefined)
      .map(String),
  ), [transactions]);
  const salaryPayments = useMemo(() => transactions
    .filter((item) => String(item.personnel_id) === String(selectedId)
      && item.transaction_type === 'expense'
      && item.category === 'حقوق و دستمزد'
      && !reversedTransactionIds.has(String(item.id)))
    .sort((a, b) => String(b.payroll_month || b.transaction_date).localeCompare(String(a.payroll_month || a.transaction_date))),
  [transactions, selectedId, reversedTransactionIds]);

  const openNewPerson = () => {
    setEditingPersonId(null);
    setPersonForm(EMPTY_PERSON);
    setPersonFormOpen(true);
    setError('');
  };
  const openEditPerson = (person) => {
    setEditingPersonId(person.id);
    setPersonForm({
      first_name: person.first_name || '', last_name: person.last_name || '', job_title: person.job_title || '',
      personnel_code: person.personnel_code || '', phone: person.phone || '', join_date: person.join_date || '', notes: person.notes || '',
    });
    setPersonFormOpen(true);
    setError('');
  };
  const savePerson = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    const payload = {
      first_name: personForm.first_name.trim(), last_name: personForm.last_name.trim(),
      is_personnel: true, job_title: personForm.job_title.trim() || null,
      personnel_code: personForm.personnel_code.trim() || null, phone: personForm.phone.trim() || null,
      join_date: personForm.join_date || null, notes: personForm.notes.trim() || null,
    };
    const result = editingPersonId
      ? await updateRows('business_contacts', payload, [{ column: 'id', operator: 'eq', value: editingPersonId }])
      : await insertRows('business_contacts', [{ ...payload, organization_id: organizationId }]);
    setBusy(false);
    if (result.error) { setError(`ذخیرهٔ پرونده همکار ناموفق بود: ${result.error.message}`); return; }
    setPersonFormOpen(false);
    toast('success', editingPersonId ? 'پروندهٔ همکار به‌روز شد.' : 'همکار جدید ثبت شد.');
    await refresh();
  };
  const removePerson = async (person) => {
    if (!await confirm(`پروندهٔ «${fullName(person)}» حذف شود؟ سابقهٔ پرداخت‌ها باقی می‌ماند اما از کارت همکار جدا می‌شود.`)) return;
    const result = await deleteRows('business_contacts', [{ column: 'id', operator: 'eq', value: person.id }]);
    if (result.error) { setError(`حذف همکار ناموفق بود: ${result.error.message}`); return; }
    setSelectedId(null);
    toast('success', 'پروندهٔ همکار حذف شد.');
    await refresh();
  };
  const promoteContact = async (contact) => {
    const result = await updateRows('business_contacts', { is_personnel: true }, [{ column: 'id', operator: 'eq', value: contact.id }]);
    if (result.error) { setError(`افزودن مخاطب به همکاران ناموفق بود: ${result.error.message}`); return; }
    setContactPickerOpen(false);
    setSelectedId(contact.id);
    toast('success', `${fullName(contact)} به فهرست همکاران اضافه شد.`);
    await refresh();
  };

  const openNewPayment = () => {
    setEditingPayment(null);
    setPayForm({ amount: '', account_id: String(accounts[0]?.id || ''), payroll_month: todayIso().slice(0, 7), transaction_date: formatJalaliDate(todayIso()), receipt_note: '', reason: '' });
    setPayFormOpen(true);
    setError('');
  };
  const openEditPayment = (payment) => {
    setEditingPayment(payment);
    setPayForm({
      amount: String(payment.amount || ''), account_id: String(payment.account_id || ''),
      payroll_month: String(payment.payroll_month || payment.transaction_date || todayIso()).slice(0, 7),
      transaction_date: formatJalaliDate(payment.transaction_date), receipt_note: payment.receipt_note || '', reason: '',
    });
    setPayFormOpen(true);
    setError('');
  };
  const savePayment = async (event) => {
    event.preventDefault();
    if (!selectedPerson) return;
    const amount = Math.round(Number(payForm.amount));
    const transactionDate = parseJalaliDate(payForm.transaction_date);
    if (!transactionDate) { setError('تاریخ پرداخت معتبر نیست.'); return; }
    if (!Number.isSafeInteger(amount) || amount <= 0) { setError('مبلغ حقوق باید عددی بیشتر از صفر باشد.'); return; }
    if (!payForm.account_id || !payForm.payroll_month) { setError('حساب پرداخت و ماه حقوق را انتخاب کنید.'); return; }
    if (editingPayment && payForm.reason.trim().length < 4) { setError('برای اصلاح پرداخت، دلیل را با حداقل ۴ نویسه بنویسید.'); return; }
    setBusy(true);
    setError('');
    const payment = {
      transaction_type: 'expense', amount, account_id: Number(payForm.account_id), transaction_date: transactionDate,
      category: 'حقوق و دستمزد', description: `حقوق ${monthLabel(`${payForm.payroll_month}-01`)} · ${fullName(selectedPerson)}`,
      receipt_note: payForm.receipt_note.trim(), personnel_id: selectedPerson.id,
      payroll_month: `${payForm.payroll_month}-01`,
    };
    const result = editingPayment
      ? await editCashTransaction(editingPayment.id, payment, payForm.reason.trim())
      : await recordCashTransaction(payment);
    if (result.error) { setBusy(false); setError(`ثبت پرداخت حقوق ناموفق بود: ${result.error.message}`); return; }
    const transactionId = result.data?.transaction?.id || result.data?.id || editingPayment?.id;
    const linkResult = transactionId
      ? await updateRows('cash_transactions', { personnel_id: selectedPerson.id, payroll_month: payment.payroll_month }, [{ column: 'id', operator: 'eq', value: transactionId }])
      : { error: null };
    setBusy(false);
    if (linkResult.error) { setError(`پرداخت ثبت شد اما اتصال به پروندهٔ همکار ناموفق بود: ${linkResult.error.message}`); return; }
    window.dispatchEvent(new Event('offline-data-updated'));
    setPayFormOpen(false);
    setEditingPayment(null);
    toast('success', editingPayment ? 'پرداخت حقوق با حفظ سابقه اصلاح شد.' : 'پرداخت حقوق ثبت شد.');
    await refresh();
  };

  return (
    <section className="personnel-panel" dir="rtl">
      <header className="personnel-header">
        <div><span>مدیریت اعضای مجموعه</span><h2>همکاران مجموعه</h2><p>پروندهٔ اعضا، تاریخ عضویت، یادداشت‌ها و سابقهٔ پرداخت حقوق</p></div>
        <div className="personnel-header-actions"><button type="button" onClick={() => setContactPickerOpen(true)} disabled={!contacts.some((contact) => !contact.is_personnel)}>افزودن از دفترچهٔ کاری</button><button type="button" className="personnel-primary" onClick={openNewPerson}>افزودن همکار</button></div>
      </header>
      {error && <p className="personnel-error" role="alert">{error}</p>}
      <div className="personnel-toolbar"><input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="جست‌وجو در همکاران…" /><span>{people.length.toLocaleString('fa-IR')} همکار</span></div>
      {loading ? <p className="personnel-empty">در حال بارگذاری…</p> : filteredPeople.length ? (
        <div className="personnel-grid">
          {filteredPeople.map((person) => (
            <button type="button" className="personnel-card" key={person.id} onClick={() => setSelectedId(person.id)}>
              <span className="personnel-avatar">{(person.first_name || '?').slice(0, 1)}</span>
              <span className="personnel-card-copy"><strong>{fullName(person)}</strong><small>{person.job_title || 'سمت ثبت نشده'}</small><small>{person.personnel_code || 'بدون کد پرسنلی'}</small></span>
              <span className="personnel-card-arrow">مشاهدهٔ پرونده ←</span>
            </button>
          ))}
        </div>
      ) : <EmptyState icon="list" title={search ? 'همکاری پیدا نشد' : 'هنوز همکاری ثبت نشده'} description={search ? 'عبارت دیگری جست‌وجو کنید.' : 'همکار جدید را اضافه کنید یا مخاطب ثبت‌شده‌ای را به فهرست همکاران منتقل کنید.'} primaryAction={!search ? { label: 'افزودن همکار', onClick: openNewPerson } : undefined} />}

      {contactPickerOpen && <div className="personnel-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setContactPickerOpen(false); }}><section className="personnel-dialog personnel-contact-picker" role="dialog" aria-modal="true" aria-labelledby="personnel-contact-picker-title"><h3 id="personnel-contact-picker-title">افزودن مخاطب ثبت‌شده به همکاران</h3><p>مخاطب را انتخاب کنید؛ اطلاعات فعلی‌اش حفظ می‌شود و می‌توانید سمت و تاریخ عضویت را بعداً ویرایش کنید.</p>{contacts.filter((contact) => !contact.is_personnel).map((contact) => <button type="button" className="personnel-contact-option" key={contact.id} onClick={() => void promoteContact(contact)}><strong>{fullName(contact)}</strong><span>{contact.field_of_work || contact.company_name || contact.phone || 'بدون توضیحات'}</span><b>افزودن</b></button>)}{!contacts.some((contact) => !contact.is_personnel) && <p className="personnel-empty">مخاطب دیگری برای افزودن وجود ندارد.</p>}<div className="personnel-dialog-actions"><button type="button" onClick={() => setContactPickerOpen(false)}>بستن</button></div></section></div>}

      {selectedPerson && <div className="personnel-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setSelectedId(null); }}>
        <section className="personnel-detail" role="dialog" aria-modal="true" aria-labelledby="personnel-detail-title">
          <header className="personnel-detail-header"><div><span>پروندهٔ پرسنلی</span><h3 id="personnel-detail-title">{fullName(selectedPerson)}</h3><p>{selectedPerson.job_title || 'سمت ثبت نشده'}{selectedPerson.personnel_code ? ` · کد ${selectedPerson.personnel_code}` : ''}</p></div><button type="button" aria-label="بستن" onClick={() => setSelectedId(null)}>×</button></header>
          <div className="personnel-detail-actions"><button type="button" onClick={() => openEditPerson(selectedPerson)}>ویرایش اطلاعات</button>{canManagePayroll && <button type="button" className="personnel-primary" onClick={openNewPayment} disabled={!accounts.length}>ثبت پرداخت حقوق</button>}<button type="button" className="personnel-danger" onClick={() => void removePerson(selectedPerson)}>حذف پرونده</button></div>
          <dl className="personnel-info-grid"><div><dt>سمت</dt><dd>{selectedPerson.job_title || '—'}</dd></div><div><dt>کد پرسنلی</dt><dd>{selectedPerson.personnel_code || '—'}</dd></div><div><dt>تلفن</dt><dd dir="ltr">{selectedPerson.phone || '—'}</dd></div><div><dt>تاریخ عضویت</dt><dd>{selectedPerson.join_date ? formatJalaliDate(selectedPerson.join_date) : 'ثبت نشده'}</dd></div><div className="personnel-info-notes"><dt>یادداشت پرونده</dt><dd>{selectedPerson.notes || 'یادداشتی ثبت نشده است.'}</dd></div></dl>
          {canManagePayroll && <section className="personnel-payments"><div className="personnel-payments-heading"><div><h4>سابقهٔ حقوق و دستمزد</h4><small>مجموع پرداخت‌ها: {salaryPayments.reduce((sum, item) => sum + Number(item.amount || 0), 0).toLocaleString('fa-IR')} تومان</small></div><button type="button" onClick={openNewPayment} disabled={!accounts.length}>پرداخت جدید</button></div>
            {!accounts.length && <p className="personnel-empty">برای پرداخت حقوق ابتدا در صندوق و بانک یک حساب بسازید.</p>}
            {salaryPayments.length ? <div className="personnel-payment-list">{salaryPayments.map((payment) => <article className="personnel-payment-row" key={payment.id}><div><strong>{monthLabel(payment.payroll_month || payment.transaction_date)}</strong><span>{Number(payment.amount || 0).toLocaleString('fa-IR')} تومان</span><small>پرداخت در {formatJalaliDate(payment.transaction_date)} · {accounts.find((account) => String(account.id) === String(payment.account_id))?.account_name || 'حساب حذف‌شده'}</small>{payment.receipt_note && <small>{payment.receipt_note}</small>}</div><button type="button" onClick={() => openEditPayment(payment)}>ویرایش پرداخت</button></article>)}</div> : <p className="personnel-empty">هنوز پرداخت حقوقی برای این همکار ثبت نشده است.</p>}
          </section>}
        </section>
      </div>}

      {personFormOpen && <div className="personnel-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setPersonFormOpen(false); }}><form className="personnel-dialog" onSubmit={savePerson} role="dialog" aria-modal="true"><h3>{editingPersonId ? 'ویرایش پروندهٔ همکار' : 'ثبت همکار جدید'}</h3><div className="personnel-form-grid"><label>نام<input required maxLength={100} value={personForm.first_name} onChange={(event) => setPersonForm({ ...personForm, first_name: event.target.value })} /></label><label>نام خانوادگی<input required maxLength={100} value={personForm.last_name} onChange={(event) => setPersonForm({ ...personForm, last_name: event.target.value })} /></label><label>سمت<input maxLength={160} value={personForm.job_title} onChange={(event) => setPersonForm({ ...personForm, job_title: event.target.value })} /></label><label>کد پرسنلی<input maxLength={40} value={personForm.personnel_code} onChange={(event) => setPersonForm({ ...personForm, personnel_code: event.target.value })} /></label><label>شماره تماس<input dir="ltr" value={personForm.phone} onChange={(event) => setPersonForm({ ...personForm, phone: event.target.value })} /></label><label>تاریخ عضویت<input type="date" value={personForm.join_date} onChange={(event) => setPersonForm({ ...personForm, join_date: event.target.value })} /></label><label className="personnel-notes-field">یادداشت<textarea rows={4} maxLength={2000} value={personForm.notes} onChange={(event) => setPersonForm({ ...personForm, notes: event.target.value })} /></label></div><div className="personnel-dialog-actions"><button type="submit" className="personnel-primary" disabled={busy}>{busy ? 'در حال ذخیره…' : 'ذخیرهٔ پرونده'}</button><button type="button" onClick={() => setPersonFormOpen(false)} disabled={busy}>انصراف</button></div></form></div>}

      {payFormOpen && selectedPerson && <div className="personnel-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) setPayFormOpen(false); }}><form className="personnel-dialog" onSubmit={savePayment} role="dialog" aria-modal="true"><h3>{editingPayment ? `ویرایش پرداخت حقوق · ${fullName(selectedPerson)}` : `پرداخت حقوق · ${fullName(selectedPerson)}`}</h3><div className="personnel-form-grid"><label>ماه حقوق<input type="month" required value={payForm.payroll_month} onChange={(event) => setPayForm({ ...payForm, payroll_month: event.target.value })} /></label><label>مبلغ (تومان)<FormattedNumberInput value={payForm.amount} onValueChange={(amount) => setPayForm({ ...payForm, amount })} allowDecimal={false} inputMode="numeric" required /></label><label>پرداخت از حساب<select required value={payForm.account_id} onChange={(event) => setPayForm({ ...payForm, account_id: event.target.value })}><option value="">انتخاب حساب</option>{accounts.map((account) => <option key={account.id} value={account.id}>{account.account_name}</option>)}</select></label><label>تاریخ پرداخت<PersianDateInput value={payForm.transaction_date} onChange={(transaction_date) => setPayForm({ ...payForm, transaction_date })} /></label><label className="personnel-notes-field">یادداشت رسید<input maxLength={240} value={payForm.receipt_note} onChange={(event) => setPayForm({ ...payForm, receipt_note: event.target.value })} placeholder="مثلاً حقوق پایه یا پاداش" /></label>{editingPayment && <label className="personnel-notes-field">دلیل اصلاح<input required minLength={4} maxLength={240} value={payForm.reason} onChange={(event) => setPayForm({ ...payForm, reason: event.target.value })} /></label>}</div><div className="personnel-dialog-actions"><button type="submit" className="personnel-primary" disabled={busy}>{busy ? 'در حال ثبت…' : editingPayment ? 'ذخیرهٔ اصلاح' : 'ثبت پرداخت'}</button><button type="button" onClick={() => setPayFormOpen(false)} disabled={busy}>انصراف</button></div></form></div>}
    </section>
  );
}
