import React, { useEffect, useMemo, useState } from 'react';
import {
  insertRows,
  readTable,
  recordCashTransaction,
  editCashTransaction,
  reverseCashTransaction,
  updateRows,
} from '../offlineSync';
import FormattedNumberInput from './FormattedNumberInput';
import PersianDateInput from './PersianDateInput';
import { formatPersianDigits } from '../styles';
import {
  calculateAccountBalances,
  EXPENSE_CATEGORIES,
  formatJalaliDate,
  getPeriodCostOfGoodsEntries,
  isCashbookDateInRange,
  maskCardNumber,
  normalizeCardNumber,
  parseJalaliDate,
  summarizeCashTransactions,
} from '../cashbookUtils';

const ACCOUNT_TYPES = [
  { value: 'cash', label: 'صندوق نقدی' },
  { value: 'bank', label: 'حساب بانکی' },
];

const TRANSACTION_TYPES = [
  { value: 'income', label: 'دریافت وجه' },
  { value: 'expense', label: 'پرداخت هزینه' },
  { value: 'transfer', label: 'انتقال بین حساب‌ها' },
];

const money = (value) => `${Math.round(Number(value) || 0).toLocaleString('fa-IR')} تومان`;
const todayJalali = () => new Date().toLocaleDateString('fa-IR');
const invoiceDisplayNumber = (invoice) => formatPersianDigits(
  invoice?.invoice_number || invoice?.invoiceNumber || invoice?.id || '—',
);
const localIsoDate = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
const monthStartIso = () => {
  const now = new Date();
  return localIsoDate(new Date(now.getFullYear(), now.getMonth(), 1));
};
const readAllRows = async (table, orderBy) => {
  const rows = [];
  for (let offset = 0; ; offset += 1000) {
    const result = await readTable(table, { orderBy, ascending: false, limit: 1000, offset });
    if (result.error) return result;
    rows.push(...(result.data || []));
    if ((result.data || []).length < 1000) return { data: rows, error: null };
  }
};
const accountLabel = (account) => `${account.account_name} (${account.account_type === 'cash' ? 'صندوق' : 'بانک'})`;
const newTransactionForm = () => ({
  transaction_type: 'income',
  amount: '',
  account_id: '',
  transfer_to_account_id: '',
  invoice_id: '',
  event_id: '',
  category: EXPENSE_CATEGORIES[0],
  description: '',
  reference_number: '',
  receipt_note: '',
  personnel_id: '',
  transaction_date: todayJalali(),
});

export default function CashbookPanel() {
  const [accounts, setAccounts] = useState([]);
  const [transactions, setTransactions] = useState([]);
  const [invoices, setInvoices] = useState([]);
  const [events, setEvents] = useState([]);
  const [personnel, setPersonnel] = useState([]);
  const [invoiceExpenseTransactionIds, setInvoiceExpenseTransactionIds] = useState(new Set());
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const [accountFormOpen, setAccountFormOpen] = useState(false);
  const [editingAccountId, setEditingAccountId] = useState(null);
  const [accountName, setAccountName] = useState('');
  const [accountType, setAccountType] = useState('cash');
  const [bankName, setBankName] = useState('');
  const [holderName, setHolderName] = useState('');
  const [cardNumber, setCardNumber] = useState('');
  const [openingBalance, setOpeningBalance] = useState('');
  const [openingDate, setOpeningDate] = useState(todayJalali);
  const [transactionForm, setTransactionForm] = useState(newTransactionForm);
  const [transactionModalOpen, setTransactionModalOpen] = useState(false);
  const [accountFilter, setAccountFilter] = useState('all');
  const [typeFilter, setTypeFilter] = useState('all');
  const [dateFrom, setDateFrom] = useState(monthStartIso);
  const [dateTo, setDateTo] = useState(() => localIsoDate(new Date()));
  const [ledgerSearch, setLedgerSearch] = useState('');
  const [periodDetailsType, setPeriodDetailsType] = useState(null);
  const [editingTransaction, setEditingTransaction] = useState(null);
  const [editReason, setEditReason] = useState('');
  const [savingEventTransactionId, setSavingEventTransactionId] = useState(null);
  const [reversalTarget, setReversalTarget] = useState(null);
  const [reversalReason, setReversalReason] = useState('');

  const balances = useMemo(
    () => calculateAccountBalances(accounts, transactions),
    [accounts, transactions],
  );
  const cashBalance = accounts
    .filter((account) => account.account_type === 'cash')
    .reduce((sum, account) => sum + (balances.get(String(account.id)) || 0), 0);
  const bankBalance = accounts
    .filter((account) => account.account_type === 'bank')
    .reduce((sum, account) => sum + (balances.get(String(account.id)) || 0), 0);
  const periodSummary = useMemo(
    () => summarizeCashTransactions(transactions, dateFrom, dateTo, invoices),
    [transactions, dateFrom, dateTo, invoices],
  );
  const periodTransactions = useMemo(() => transactions
    .filter((transaction) => isCashbookDateInRange(transaction.transaction_date, dateFrom, dateTo))
    .sort((first, second) => (
      String(second.transaction_date).localeCompare(String(first.transaction_date))
      || Number(second.id || 0) - Number(first.id || 0)
    )), [transactions, dateFrom, dateTo]);
  const reversedTransactionIds = useMemo(() => new Set(
    transactions
      .map((transaction) => transaction.reversal_of_transaction_id)
      .filter((id) => id !== null && id !== undefined)
      .map(String),
  ), [transactions]);
  const periodSalaryTransactions = useMemo(
    () => transactions.filter((transaction) => (
      transaction.transaction_type === 'expense'
      && transaction.category === 'حقوق و دستمزد'
      && !reversedTransactionIds.has(String(transaction.id))
    )),
    [transactions, reversedTransactionIds],
  );
  const isEditingTransactionTypeLocked = Boolean(editingTransaction && (
    editingTransaction.invoice_id
    || invoiceExpenseTransactionIds.has(String(editingTransaction.id))
    || editingTransaction.reversal_of_transaction_id
    || reversedTransactionIds.has(String(editingTransaction.id))
  ));
  const periodCostOfGoodsEntries = useMemo(
    () => getPeriodCostOfGoodsEntries(invoices, dateFrom, dateTo),
    [invoices, dateFrom, dateTo],
  );
  const periodDetailsTransactions = periodDetailsType === 'income'
    ? periodTransactions.filter((transaction) => transaction.transaction_type === 'income')
    : periodDetailsType === 'payroll'
      ? periodSalaryTransactions
      : periodDetailsType === 'expense'
      ? [
        ...periodTransactions.filter((transaction) => transaction.transaction_type === 'expense'),
        ...periodCostOfGoodsEntries,
      ]
      : [...periodTransactions, ...periodCostOfGoodsEntries];
  const periodDetailsTitle = periodDetailsType === 'income'
    ? 'جزئیات دریافتی‌های دوره'
    : periodDetailsType === 'payroll'
      ? 'جزئیات حقوق و دستمزد دوره'
    : periodDetailsType === 'expense'
      ? 'جزئیات هزینه‌های دوره'
      : 'جزئیات گردش‌های دوره';
  const periodDetailsTotal = periodDetailsType === 'all'
    ? periodSummary.income - periodSummary.expenses
    : periodDetailsType === 'payroll'
      ? periodSalaryTransactions.reduce((total, transaction) => total + Number(transaction.amount || 0), 0)
    : periodDetailsType === 'expense'
      ? periodSummary.expenses
      : periodDetailsTransactions.reduce(
        (total, transaction) => total + Number(transaction.amount || 0),
        0,
      );
  const isEditableCashTransaction = (transaction) => !transaction.isCostOfGoods;
  const outstandingInvoices = invoices
    .map((invoice) => ({
      ...invoice,
      total: Number(invoice.total_price || invoice.total_amount || 0),
      paid: Number(invoice.paid_amount || 0),
    }))
    .filter((invoice) => invoice.total > invoice.paid)
    .sort((first, second) => (second.total - second.paid) - (first.total - first.paid));

  const handleDateFromChange = (value) => {
    setDateFrom(value);
    if (value && value > dateTo) setDateTo(value);
  };
  const handleDateToChange = (value) => {
    setDateTo(value);
    if (value && value < dateFrom) setDateFrom(value);
  };

  const refreshData = async () => {
    setLoading(true);
    const [accountResult, transactionResult, invoiceResult, eventResult, invoiceExpenseResult, personnelResult] = await Promise.all([
      readTable('financial_accounts', { orderBy: 'id', ascending: false }),
      readAllRows('cash_transactions', 'transaction_date'),
      readAllRows('invoices', 'created_at'),
      readAllRows('events', 'event_date'),
      readAllRows('invoice_expenses', 'expense_date'),
      readAllRows('business_contacts', 'last_name'),
    ]);
    const failures = [
      accountResult.error && `حساب‌ها: ${accountResult.error.message}`,
      transactionResult.error && `گردش‌ها: ${transactionResult.error.message}`,
      invoiceResult.error && `فاکتورها: ${invoiceResult.error.message}`,
      eventResult.error && `مراسم‌ها: ${eventResult.error.message}`,
      invoiceExpenseResult.error && `هزینه‌های فاکتور: ${invoiceExpenseResult.error.message}`,
    ].filter(Boolean);
    setLoadError(failures.join('؛ '));
    if (!accountResult.error) setAccounts(accountResult.data || []);
    if (!transactionResult.error) setTransactions(transactionResult.data || []);
    if (!invoiceResult.error) setInvoices(invoiceResult.data || []);
    if (!eventResult.error) setEvents(eventResult.data || []);
    if (!invoiceExpenseResult.error) {
      setInvoiceExpenseTransactionIds(new Set((invoiceExpenseResult.data || [])
        .map((expense) => expense.cash_transaction_id)
        .filter((id) => id !== null && id !== undefined)
        .map(String)));
    }
    if (!personnelResult.error) setPersonnel((personnelResult.data || []).filter((person) => person.is_personnel));
    setLoading(false);
  };

  useEffect(() => {
    const initialLoad = window.setTimeout(() => { void refreshData(); }, 0);
    const handleDataUpdate = () => { void refreshData(); };
    window.addEventListener('offline-data-updated', handleDataUpdate);
    return () => {
      window.clearTimeout(initialLoad);
      window.removeEventListener('offline-data-updated', handleDataUpdate);
    };
  }, []);

  useEffect(() => {
    const handleAppEscape = (event) => {
      if (transactionModalOpen) {
        event.preventDefault();
        if (!busy) {
          setTransactionModalOpen(false);
          setEditingTransaction(null);
          setEditReason('');
        }
        return;
      }
      if (!periodDetailsType) return;
      event.preventDefault();
      setPeriodDetailsType(null);
    };
    window.addEventListener('app-escape', handleAppEscape);
    return () => window.removeEventListener('app-escape', handleAppEscape);
  }, [busy, periodDetailsType, transactionModalOpen]);

  const openPeriodDetails = (type) => setPeriodDetailsType(type);
  const handlePeriodCardKeyDown = (event, type) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openPeriodDetails(type);
    }
  };

  const visibleTransactions = transactions.filter((transaction) => (
    (accountFilter === 'all'
      || String(transaction.account_id) === accountFilter
      || String(transaction.transfer_to_account_id) === accountFilter)
    && (typeFilter === 'all' || transaction.transaction_type === typeFilter)
    && ((transaction.transaction_type === 'expense' && transaction.category === 'حقوق و دستمزد')
      || isCashbookDateInRange(transaction.transaction_date, dateFrom, dateTo))
    && (!ledgerSearch.trim() || [
      transaction.description,
      transaction.category,
      transaction.reference_number,
      transaction.receipt_note,
      personnel.find((person) => String(person.id) === String(transaction.personnel_id))?.first_name,
      personnel.find((person) => String(person.id) === String(transaction.personnel_id))?.last_name,
      accounts.find((account) => String(account.id) === String(transaction.account_id))?.account_name,
      invoices.find((invoice) => String(invoice.id) === String(transaction.invoice_id))?.customer_name,
      transaction.invoice_id,
    ].some((value) => String(value ?? '').toLocaleLowerCase().includes(ledgerSearch.trim().toLocaleLowerCase())))  ));

  const handleAccountSubmit = async (event) => {
    event.preventDefault();
    setBusy(true);
    setFeedback('');
    setErrorMessage('');
    const name = accountName.trim();
    if (!name) {
      setErrorMessage('نام حساب را وارد کنید.');
      setBusy(false);
      return;
    }
    if (accountType === 'bank' && !bankName.trim()) {
      setErrorMessage('نام بانک را وارد کنید.');
      setBusy(false);
      return;
    }

    const normalizedCardNumber = cardNumber.trim() ? normalizeCardNumber(cardNumber) : null;
    if (cardNumber.trim() && !normalizedCardNumber) {
      setErrorMessage('شمارهٔ کارت باید ۱۶ رقم باشد.');
      setBusy(false);
      return;
    }

    const initialBalance = Number(openingBalance || 0);
    if (!Number.isSafeInteger(initialBalance) || initialBalance < 0) {
      setErrorMessage('موجودی اولیه باید عدد صحیح و صفر یا بیشتر باشد.');
      setBusy(false);
      return;
    }

    const accountDate = editingAccountId ? null : parseJalaliDate(openingDate);
    if (!editingAccountId && !accountDate) {
      setErrorMessage('تاریخ شمسی افتتاح حساب معتبر نیست.');
      setBusy(false);
      return;
    }

    const result = editingAccountId
      ? await updateRows('financial_accounts', {
        account_name: name,
        bank_name: accountType === 'bank' ? bankName.trim() : null,
        holder_name: accountType === 'bank' ? holderName.trim() || null : null,
        card_number: accountType === 'bank' ? normalizedCardNumber : null,
        opening_balance: initialBalance,
      }, [
        { column: 'id', operator: 'eq', value: editingAccountId },
      ])
      : await insertRows('financial_accounts', [{
        account_name: name,
        account_type: accountType,
        bank_name: accountType === 'bank' ? bankName.trim() : null,
        holder_name: accountType === 'bank' ? holderName.trim() || null : null,
        card_number: accountType === 'bank' ? normalizedCardNumber : null,
        opening_balance: Number(openingBalance) || 0,
        opening_date: accountDate,
      }]);
    setBusy(false);
    if (result.error) {
      setErrorMessage(`ذخیرهٔ حساب ناموفق بود: ${result.error.message}`);
      return;
    }

    setFeedback(result.offline ? 'حساب ذخیره شد و پس از اتصال همگام می‌شود.' : 'حساب با موفقیت ذخیره شد.');
    setAccountFormOpen(false);
    setEditingAccountId(null);
    setAccountName('');
    setBankName('');
    setHolderName('');
    setCardNumber('');
    setOpeningBalance('');
    setOpeningDate(todayJalali());
    await refreshData();
  };

  const startEditAccount = (account) => {
    setEditingAccountId(account.id);
    setAccountName(account.account_name);
    setAccountType(account.account_type);
    setBankName(account.bank_name || '');
    setHolderName(account.holder_name || '');
    setCardNumber(account.card_number || '');
    setOpeningBalance(String(account.opening_balance ?? 0));
    setAccountFormOpen(true);
  };

  const handleTransactionSubmit = async (event) => {
    event.preventDefault();
    setBusy(true);
    setFeedback('');
    setErrorMessage('');
    const amount = Math.round(Number(transactionForm.amount));
    const transactionDate = parseJalaliDate(transactionForm.transaction_date);
    const selectedAccountId = transactionForm.account_id || accounts[0]?.id;
    const account = accounts.find((item) => String(item.id) === String(selectedAccountId));
    if (!account) {
      setErrorMessage('حساب موردنظر را انتخاب کنید.');
      setBusy(false);
      return;
    }
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      setErrorMessage('مبلغ باید عدد صحیح و بیشتر از صفر باشد.');
      setBusy(false);
      return;
    }
    if (!transactionDate) {
      setErrorMessage('تاریخ شمسی گردش معتبر نیست.');
      setBusy(false);
      return;
    }
    if (editingTransaction && editReason.trim().length < 4) {
      setErrorMessage('دلیل اصلاح باید دست‌کم ۴ نویسه باشد.');
      setBusy(false);
      return;
    }
    if (isEditingTransactionTypeLocked
      && transactionForm.transaction_type !== editingTransaction.transaction_type) {
      setErrorMessage('نوع گردش متصل به فاکتور یا مرتبط با برگشت قابل تغییر نیست.');
      setBusy(false);
      return;
    }

    const transaction = {
      transaction_type: transactionForm.transaction_type,
      amount,
      account_id: account.id,
      transaction_date: transactionDate,
      description: transactionForm.description.trim(),
      reference_number: transactionForm.reference_number.trim(),
      receipt_note: transactionForm.receipt_note.trim(),
      personnel_id: transactionForm.transaction_type === 'expense' ? transactionForm.personnel_id || null : null,
      category: transactionForm.transaction_type === 'expense' ? transactionForm.category : null,
    };
    const balanceAfterUndoingEdit = (accountId) => {
      let balance = balances.get(String(accountId)) || 0;
      if (!editingTransaction) return balance;
      if (String(editingTransaction.account_id) === String(accountId)) {
        balance += editingTransaction.transaction_type === 'income'
          ? -Number(editingTransaction.amount || 0)
          : Number(editingTransaction.amount || 0);
      }
      if (editingTransaction.transaction_type === 'transfer'
        && String(editingTransaction.transfer_to_account_id) === String(accountId)) {
        balance -= Number(editingTransaction.amount || 0);
      }
      return balance;
    };
    if (transactionForm.transaction_type === 'transfer') {
      const destination = accounts.find((item) => String(item.id) === String(transactionForm.transfer_to_account_id));
      if (!destination || String(destination.id) === String(account.id)) {
        setErrorMessage('حساب مقصد انتقال باید با حساب مبدا متفاوت باشد.');
        setBusy(false);
        return;
      }
      if (balanceAfterUndoingEdit(account.id) < amount) {
        setErrorMessage('ماندهٔ حساب مبدا برای این انتقال کافی نیست.');
        setBusy(false);
        return;
      }
      transaction.transfer_to_account_id = destination.id;
    }
    if (transactionForm.transaction_type === 'expense'
      && balanceAfterUndoingEdit(account.id) < amount) {
      setErrorMessage('ماندهٔ حساب برای پرداخت این هزینه کافی نیست.');
      setBusy(false);
      return;
    }
    if (transactionForm.transaction_type === 'income' && transactionForm.invoice_id && !editingTransaction) {
      const invoice = invoices.find((item) => String(item.id) === String(transactionForm.invoice_id));
      if (!invoice) {
        setErrorMessage('فاکتور انتخاب‌شده پیدا نشد؛ فهرست را تازه‌سازی کنید.');
        setBusy(false);
        return;
      }
      const remaining = Math.max(
        Number(invoice.total_price || invoice.total_amount || 0) - Number(invoice.paid_amount || 0),
        0,
      );
      if (amount > remaining) {
        setErrorMessage(`مبلغ دریافت بیشتر از ماندهٔ فاکتور (${money(remaining)}) است.`);
        setBusy(false);
        return;
      }
      transaction.invoice_id = invoice.id;
    }
    if (transactionForm.transaction_type === 'income' && transactionForm.invoice_id && editingTransaction) {
      setErrorMessage('گردش متصل به فاکتور از این مسیر قابل ویرایش نیست.');
      setBusy(false);
      return;
    }
    if (
      transactionForm.event_id
      && (transactionForm.transaction_type === 'expense'
        || (transactionForm.transaction_type === 'income' && !transaction.invoice_id))
    ) {
      transaction.event_id = transactionForm.event_id;
    }

    const result = editingTransaction
      ? await editCashTransaction(editingTransaction.id, transaction, editReason.trim())
      : await recordCashTransaction(transaction);
    setBusy(false);
    const savedTransactionId = result.data?.transaction?.id || result.data?.id || editingTransaction?.id;
    if (!result.error && savedTransactionId) {
      const personnelResult = await updateRows('cash_transactions', {
        personnel_id: transaction.personnel_id || null,
      }, [{ column: 'id', operator: 'eq', value: savedTransactionId }]);
      if (personnelResult.error) setErrorMessage(`گردش ثبت شد اما اتصال کارت پرسنلی ناموفق بود: ${personnelResult.error.message}`);
    }
    if (result.error) {
      setErrorMessage(`${editingTransaction ? 'اصلاح گردش مالی' : 'ثبت گردش مالی'} ناموفق بود: ${result.error.message}`);
      return;
    }
    setFeedback(editingTransaction
      ? 'گردش با حفظ سابقه اصلاح شد؛ گردش قبلی برگشت خورده و نسخهٔ جدید ثبت شد.'
      : result.offline
        ? 'گردش مالی در دستگاه ذخیره شد و پس از اتصال همگام می‌شود.'
        : 'گردش مالی با موفقیت ثبت شد.');
    setTransactionForm(newTransactionForm());
    setTransactionModalOpen(false);
    setEditingTransaction(null);
    setEditReason('');
    await refreshData();
  };

  const startEditTransaction = (transaction) => {
    setEditingTransaction(transaction);
    setEditReason('');
    setErrorMessage('');
    setTransactionForm({
      transaction_type: transaction.transaction_type,
      amount: String(transaction.amount ?? ''),
      account_id: String(transaction.account_id ?? ''),
      transfer_to_account_id: String(transaction.transfer_to_account_id ?? ''),
      invoice_id: '',
      event_id: String(transaction.event_id || ''),
      category: transaction.category || EXPENSE_CATEGORIES[0],
      description: transaction.description || '',
      reference_number: transaction.reference_number || '',
      receipt_note: transaction.receipt_note || '',
      personnel_id: String(transaction.personnel_id || ''),
      transaction_date: formatJalaliDate(transaction.transaction_date),
    });
    setTransactionModalOpen(true);
  };

  const handleTransactionEventChange = async (transaction, eventId) => {
    setSavingEventTransactionId(transaction.id);
    setErrorMessage('');
    const result = await updateRows('cash_transactions', {
      event_id: eventId || null,
    }, [{ column: 'id', operator: 'eq', value: transaction.id }]);
    setSavingEventTransactionId(null);
    if (result.error) {
      setErrorMessage(`اتصال گردش به مراسم ذخیره نشد: ${result.error.message}`);
      return;
    }
    setTransactions((current) => current.map((item) => (
      String(item.id) === String(transaction.id)
        ? { ...item, event_id: eventId || null }
        : item
    )));
    window.dispatchEvent(new Event('offline-data-updated'));
  };

  const handleReversalSubmit = async (event) => {
    event.preventDefault();
    if (!reversalTarget) return;
    const reason = reversalReason.trim();
    if (reason.length < 4 || reason.length > 240) {
      setErrorMessage('دلیل برگشت باید بین ۴ تا ۲۴۰ نویسه باشد.');
      return;
    }

    setBusy(true);
    setErrorMessage('');
    setFeedback('');
    const result = await reverseCashTransaction(reversalTarget.id, reason);
    setBusy(false);
    if (result.error) {
      setErrorMessage(`ثبت برگشت ناموفق بود: ${result.error.message}`);
      return;
    }

    setFeedback('برگشت کامل با ارجاع به گردش اصلی ثبت شد؛ سابقهٔ قبلی بدون تغییر باقی ماند.');
    setReversalTarget(null);
    setReversalReason('');
    await refreshData();
  };

  const accountOptions = accounts.map((account) => (
    <option key={account.id} value={account.id}>{accountLabel(account)}</option>
  ));
  const prefillInvoiceReceipt = (invoice) => {
    setTransactionForm((current) => ({
      ...current,
      transaction_type: 'income',
      invoice_id: String(invoice.id),
      amount: '',
      account_id: current.account_id || String(accounts[0]?.id || ''),
      transaction_date: todayJalali(),
    }));
    setFeedback(`برای فاکتور ${invoice.customer_name || `#${invoice.id}`} دریافت ثبت کنید.`);
    setErrorMessage('');
    setTransactionModalOpen(true);
  };

  return (
    <div className="cashbook-panel" dir="rtl">
      <div className="cashbook-heading">
        <div>
          <p className="page-eyebrow">مدیریت نقدینگی</p>
          <h3>صندوق و بانک</h3>
          <p>دریافت، هزینه و انتقال وجه را ثبت کنید؛ دریافت فاکتور به‌صورت یکپارچه در سوابق تسویه می‌شود.</p>
        </div>
        <button
          type="button"
          className="cashbook-secondary-button"
          onClick={() => {
            setEditingAccountId(null);
            setAccountName('');
            setAccountType('cash');
            setBankName('');
            setHolderName('');
            setCardNumber('');
            setOpeningBalance('');
            setOpeningDate(todayJalali());
            setAccountFormOpen((open) => !open);
          }}
        >
          {accountFormOpen && !editingAccountId ? 'بستن فرم حساب' : 'افزودن حساب'}
        </button>
      </div>

      {loadError && <div className="cashbook-alert cashbook-alert-error" role="alert">{loadError}</div>}
      {feedback && <div className="cashbook-alert cashbook-alert-success" role="status">{feedback}</div>}
      {errorMessage && !transactionModalOpen && (
        <div className="cashbook-alert cashbook-alert-error" role="alert">{errorMessage}</div>
      )}

      <div className="cashbook-summary">
        <article className="cashbook-summary-cash"><span>موجودی صندوق</span><strong>{money(cashBalance)}</strong><small>{accounts.filter((account) => account.account_type === 'cash').length.toLocaleString('fa-IR')} حساب نقدی</small></article>
        <article className="cashbook-summary-bank"><span>موجودی بانک</span><strong>{money(bankBalance)}</strong><small>{accounts.filter((account) => account.account_type === 'bank').length.toLocaleString('fa-IR')} حساب بانکی</small></article>
        <article className="cashbook-summary-total"><span>جمع موجودی</span><strong>{money(cashBalance + bankBalance)}</strong><small>مجموع همهٔ حساب‌ها</small></article>
      </div>

      <section className="cashbook-period-dashboard" aria-label="خلاصهٔ مالی دوره">
        <div className="cashbook-section-title">
          <div>
            <h4>خلاصهٔ عملکرد مالی</h4>
            <span>گردش‌های مالی و بهای تمام‌شدهٔ اقلام فروخته‌شده در بازهٔ انتخابی</span>
          </div>
          <div className="cashbook-date-range">
            <label>از تاریخ
              <PersianDateInput value={dateFrom} onChange={handleDateFromChange} />
            </label>
            <label>تا تاریخ
              <PersianDateInput value={dateTo} onChange={handleDateToChange} />
            </label>
          </div>
        </div>
        <div className="cashbook-period-grid">
          <article
            className="cashbook-period-income cashbook-period-card"
            role="button"
            tabIndex={0}
            aria-label="نمایش جزئیات دریافتی‌های دوره؛ دوبار کلیک کنید"
            title="برای مشاهدهٔ جزئیات دوبار کلیک کنید"
            onDoubleClick={() => openPeriodDetails('income')}
            onKeyDown={(event) => handlePeriodCardKeyDown(event, 'income')}
          >
            <span>دریافتی دوره</span><strong>{money(periodSummary.income)}</strong>
            <small>برای جزئیات دوبار کلیک کنید</small>
          </article>
          <article
            className="cashbook-period-expense cashbook-period-card"
            role="button"
            tabIndex={0}
            aria-label="نمایش جزئیات هزینه‌های دوره؛ دوبار کلیک کنید"
            title="برای مشاهدهٔ جزئیات دوبار کلیک کنید"
            onDoubleClick={() => openPeriodDetails('expense')}
            onKeyDown={(event) => handlePeriodCardKeyDown(event, 'expense')}
          >
            <span>هزینهٔ دوره</span><strong>{money(periodSummary.expenses)}</strong>
            <small>شامل هزینهٔ نقدی و بهای تمام‌شدهٔ فروش · جزئیات با دوبار کلیک</small>
          </article>
          <article
            className="cashbook-period-payroll cashbook-period-card"
            role="button"
            tabIndex={0}
            aria-label="نمایش جزئیات حقوق و دستمزد پرداخت‌شدهٔ دوره؛ دوبار کلیک کنید"
            title="برای مشاهدهٔ جزئیات دوبار کلیک کنید"
            onDoubleClick={() => openPeriodDetails('payroll')}
            onKeyDown={(event) => handlePeriodCardKeyDown(event, 'payroll')}
          >
            <span>حقوق و دستمزد دوره</span>
            <strong>{money(periodSalaryTransactions.reduce((total, transaction) => total + Number(transaction.amount || 0), 0))}</strong>
            <small>مجموع پرداخت‌های ثبت‌شده · جزئیات با دوبار کلیک</small>
          </article>
          <article
            className="cashbook-period-net cashbook-period-card"
            role="button"
            tabIndex={0}
            aria-label="نمایش جزئیات همهٔ گردش‌های دوره؛ دوبار کلیک کنید"
            title="برای مشاهدهٔ جزئیات دوبار کلیک کنید"
            onDoubleClick={() => openPeriodDetails('all')}
            onKeyDown={(event) => handlePeriodCardKeyDown(event, 'all')}
          >
            <span>خالص گردش دوره</span><strong>{money(periodSummary.income - periodSummary.expenses)}</strong>
            <small>برای جزئیات دوبار کلیک کنید</small>
          </article>
        </div>
      </section>

      {periodDetailsType && (
        <div
          className="cashbook-period-details-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setPeriodDetailsType(null);
          }}
        >
          <section
            className="cashbook-period-details-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="cashbook-period-details-title"
            dir="rtl"
          >
            <header className="cashbook-period-details-header">
              <div>
                <h3 id="cashbook-period-details-title">{periodDetailsTitle}</h3>
                <p>{formatJalaliDate(dateFrom)} تا {formatJalaliDate(dateTo)}</p>
              </div>
              <button
                type="button"
                aria-label="بستن جزئیات"
                onClick={() => setPeriodDetailsType(null)}
              >
                ×
              </button>
            </header>
            <div className="cashbook-period-details-summary">
              <span>
                {periodDetailsType === 'all'
                  ? 'خالص دوره'
                  : `${formatPersianDigits(periodDetailsTransactions.length)} مورد`}
              </span>
              <strong>{money(periodDetailsTotal)}</strong>
            </div>
            {periodDetailsTransactions.length === 0 ? (
              <p className="cashbook-empty">در این بازه گردش ثبت‌شده‌ای وجود ندارد.</p>
            ) : (
              <div className="cashbook-period-details-list">
                {periodDetailsTransactions.map((transaction) => {
                  const sourceAccount = accounts.find(
                    (account) => String(account.id) === String(transaction.account_id),
                  );
                  const destinationAccount = accounts.find(
                    (account) => String(account.id) === String(transaction.transfer_to_account_id),
                  );
                  const invoice = invoices.find(
                    (item) => String(item.id) === String(transaction.invoice_id),
                  );
                  const typeLabel = TRANSACTION_TYPES.find(
                    (type) => type.value === transaction.transaction_type,
                  )?.label || transaction.transaction_type;
                  return (
                    <article className="cashbook-period-detail" key={transaction.id}>
                      <div className="cashbook-period-detail-heading">
                        <span className={`cashbook-type-badge cashbook-type-${transaction.transaction_type}`}>
                          {transaction.isCostOfGoods ? 'بهای تمام‌شدهٔ فروش' : typeLabel}
                        </span>
                        <strong className={`cashbook-amount cashbook-amount-${transaction.transaction_type}`}>
                          {money(transaction.amount)}
                        </strong>
                      </div>
                      <dl>
                        <div>
                          <dt>تاریخ</dt>
                          <dd>{formatJalaliDate(transaction.transaction_date)}</dd>
                        </div>
                        <div>
                          <dt>{transaction.isCostOfGoods
                            ? 'نوع هزینه'
                            : transaction.transaction_type === 'transfer' ? 'حساب مبدا' : 'حساب'}</dt>
                          <dd>{transaction.isCostOfGoods
                            ? 'هزینهٔ محاسباتی؛ بدون تغییر ماندهٔ صندوق/بانک'
                            : sourceAccount?.account_name || 'حساب حذف‌شده'}</dd>
                        </div>
                        {transaction.transaction_type === 'transfer' && (
                          <div>
                            <dt>حساب مقصد</dt>
                            <dd>{destinationAccount?.account_name || 'حساب حذف‌شده'}</dd>
                          </div>
                        )}
                        {transaction.category && (
                          <div>
                            <dt>دسته‌بندی</dt>
                            <dd>{transaction.category}</dd>
                          </div>
                        )}
                        {periodDetailsType === 'payroll' && transaction.personnel_id && (
                          <div>
                            <dt>همکار</dt>
                            <dd>{(() => {
                              const person = personnel.find((item) => String(item.id) === String(transaction.personnel_id));
                              return person ? `${person.first_name || ''} ${person.last_name || ''}`.trim() : 'همکار حذف‌شده';
                            })()}</dd>
                          </div>
                        )}
                        {invoice && (
                          <>
                            <div>
                              <dt>فاکتور</dt>
                              <dd>#{invoiceDisplayNumber(invoice)} · {invoice.customer_name || 'مشتری بدون نام'}</dd>
                            </div>
                            <div>
                              <dt>مبلغ کل فاکتور</dt>
                              <dd>{money(invoice.total_price || invoice.total_amount)}</dd>
                            </div>
                          </>
                        )}
                        <div className="cashbook-period-detail-wide">
                          <dt>شرح</dt>
                          <dd>{transaction.description || 'ثبت نشده'}</dd>
                        </div>
                        <div className="cashbook-period-detail-wide">
                          <dt>یادداشت رسید</dt>
                          <dd>{transaction.receipt_note || 'ثبت نشده'}</dd>
                        </div>
                        <div>
                          <dt>شمارهٔ پیگیری / رسید</dt>
                          <dd>{transaction.reference_number || 'ثبت نشده'}</dd>
                        </div>
                      </dl>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}

      <section className="cashbook-invoice-followup" aria-label="فاکتورهای دارای مانده">
        <div className="cashbook-section-title">
          <div><h4>پیگیری دریافت فاکتورها</h4><span>{outstandingInvoices.length.toLocaleString('fa-IR')} فاکتور دارای مانده</span></div>
          <strong>جمع مانده: {money(outstandingInvoices.reduce((sum, invoice) => sum + invoice.total - invoice.paid, 0))}</strong>
        </div>
        {outstandingInvoices.length === 0 ? (
          <p className="cashbook-empty">فاکتور پرداخت‌نشده یا نیمه‌پرداخت‌شده‌ای وجود ندارد.</p>
        ) : (
          <div className="cashbook-invoice-list">
            {outstandingInvoices.slice(0, 8).map((invoice) => {
              const remaining = invoice.total - invoice.paid;
              return (
                <article key={invoice.id} className="cashbook-invoice-row">
                  <div>
                    <strong>{invoice.customer_name || 'مشتری بدون نام'}</strong>
                    <span>فاکتور #{invoiceDisplayNumber(invoice)}</span>
                  </div>
                  <div><small>کل فاکتور</small><strong>{money(invoice.total)}</strong></div>
                  <div><small>پرداخت‌شده</small><strong>{money(invoice.paid)}</strong></div>
                  <div className="cashbook-invoice-remaining"><small>مانده</small><strong>{money(remaining)}</strong></div>
                  <button
                    type="button"
                    className="cashbook-primary-button"
                    onClick={() => prefillInvoiceReceipt(invoice)}
                    disabled={accounts.length === 0}
                    title={accounts.length === 0 ? 'ابتدا یک حساب صندوق یا بانک بسازید.' : undefined}
                  >
                    ثبت دریافت
                  </button>
                </article>
              );
            })}
            {outstandingInvoices.length > 8 && <p className="cashbook-sensitive-note">۸ فاکتور با بیشترین مانده نمایش داده شده‌اند.</p>}
          </div>
        )}
      </section>

      {accountFormOpen && (
        <form className="cashbook-form cashbook-account-form" onSubmit={handleAccountSubmit}>
          <div className="cashbook-form-heading">
            <span className="cashbook-form-icon">{accountType === 'cash' ? 'صندوق نقدی' : 'حساب بانکی'}</span>
            <div>
              <h4>{editingAccountId ? 'ویرایش اطلاعات حساب' : 'حساب تازه بسازید'}</h4>
              <p>اطلاعات حساب را وارد کنید تا دریافت‌ها و هزینه‌ها در ماندهٔ آن ثبت شوند.</p>
            </div>
          </div>
          <label>
            نام حساب
            <input value={accountName} onChange={(event) => setAccountName(event.target.value)} maxLength={80} placeholder={accountType === 'cash' ? 'مثلاً صندوق اصلی' : 'مثلاً حساب فروش'} required />
          </label>
          {!editingAccountId && (
            <label className="cashbook-type-field">
              نوع حساب
              <select value={accountType} onChange={(event) => setAccountType(event.target.value)}>
                {ACCOUNT_TYPES.map((type) => <option key={type.value} value={type.value}>{type.label}</option>)}
              </select>
            </label>
          )}
          {accountType === 'bank' && (
            <>
              <label>
                نام بانک
                <input value={bankName} onChange={(event) => setBankName(event.target.value)} maxLength={80} placeholder="مثلاً بانک ملت" required />
              </label>
              <label>
                نام صاحب حساب
                <input value={holderName} onChange={(event) => setHolderName(event.target.value)} maxLength={120} placeholder="نام صاحب کارت" />
                <small className="cashbook-sensitive-note">برای نمایش اطلاعات واریز به مشتریان بات استفاده می‌شود.</small>
              </label>
              <label>
                شماره کارت
                <input
                  value={cardNumber}
                  onChange={(event) => setCardNumber(event.target.value.replace(/[^\d۰-۹٠-٩ -]/g, '').slice(0, 23))}
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={23}
                  placeholder="۱۶ رقم کارت"
                  dir="ltr"
                  aria-describedby="cashbook-card-note"
                />
                <small id="cashbook-card-note" className="cashbook-sensitive-note">شماره کارت در پایگاه داده ذخیره و در این صفحه پوشیده نمایش داده می‌شود.</small>
              </label>
            </>
          )}
          <label>
            موجودی اولیه (تومان)
            <FormattedNumberInput
              value={openingBalance}
              onValueChange={setOpeningBalance}
              allowDecimal={false}
              inputMode="numeric"
              required
            />
            {editingAccountId && (
              <small className="cashbook-sensitive-note">
                ماندهٔ فعلی از موجودی اولیه و گردش‌های ثبت‌شده محاسبه می‌شود؛ تغییر این مقدار، گردش‌ها را حذف یا ویرایش نمی‌کند.
              </small>
            )}
          </label>
          {!editingAccountId && (
            <>
              <label>
                تاریخ افتتاح (شمسی)
                <input value={openingDate} onChange={(event) => setOpeningDate(event.target.value)} placeholder="۱۴۰۵/۰۷/۰۱" required />
              </label>
            </>
          )}
          <div className="cashbook-form-actions">
            <button type="submit" className="cashbook-primary-button" disabled={busy}>{busy ? 'در حال ذخیره…' : 'ذخیره حساب'}</button>
            <button type="button" className="cashbook-secondary-button" onClick={() => { setAccountFormOpen(false); setEditingAccountId(null); setBankName(''); setHolderName(''); setCardNumber(''); }}>انصراف</button>
          </div>
        </form>
      )}

      <section className="cashbook-accounts" aria-label="حساب‌های صندوق و بانک">
        <div className="cashbook-section-title"><h4>حساب‌ها</h4><span>{accounts.length.toLocaleString('fa-IR')} حساب</span></div>
        {!accounts.length && !loading && <p className="cashbook-empty">هنوز حسابی ثبت نشده است؛ برای شروع یک صندوق یا حساب بانکی بسازید.</p>}
        <div className="cashbook-account-grid">
          {accounts.map((account) => (
            <article className={`cashbook-account-card cashbook-account-${account.account_type}`} key={account.id}>
              <div>
                <span className="cashbook-account-kind">{account.account_type === 'cash' ? 'صندوق نقدی' : account.bank_name || 'حساب بانکی'}</span>
                <h5>{account.account_name}</h5>
              </div>
              <strong>{money(balances.get(String(account.id)) || 0)}</strong>
              {account.account_type === 'bank' && account.card_number && <small className="cashbook-card-number">{maskCardNumber(account.card_number)}</small>}
              <small>موجودی آغازین: {money(account.opening_balance)} · از {formatJalaliDate(account.opening_date)}</small>
              <button type="button" className="cashbook-link-button" onClick={() => startEditAccount(account)}>ویرایش حساب</button>
            </article>
          ))}
        </div>
      </section>

      <section className="cashbook-transactions">
        <div className="cashbook-section-title">
          <h4>ثبت گردش جدید</h4>
          {accounts.length > 0 && (
            <button
              type="button"
              className="cashbook-primary-button"
              onClick={() => {
                setErrorMessage('');
                setEditingTransaction(null);
                setEditReason('');
                setTransactionForm(newTransactionForm());
                setTransactionModalOpen(true);
              }}
            >
              ثبت گردش
            </button>
          )}
        </div>
        {!accounts.length ? (
          <p className="cashbook-empty">برای ثبت گردش، ابتدا یک حساب بسازید.</p>
        ) : null}
      </section>

      {transactionModalOpen && accounts.length > 0 && (
        <div
          className="cashbook-transaction-modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !busy) {
              setTransactionModalOpen(false);
              setEditingTransaction(null);
              setEditReason('');
            }
          }}
        >
          <section
            className="cashbook-transaction-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="cashbook-transaction-modal-title"
            dir="rtl"
          >
            <header className="cashbook-transaction-modal-header">
              <div>
                <h3 id="cashbook-transaction-modal-title">
                  {editingTransaction
                    ? 'اصلاح گردش مالی'
                    : transactionForm.transaction_type === 'income' ? 'ثبت دریافت' : 'ثبت گردش مالی'}
                </h3>
                <p>{editingTransaction
                  ? 'گردش قبلی حفظ و برگشت می‌خورد؛ نسخهٔ اصلاح‌شده جداگانه ثبت می‌شود.'
                  : 'اطلاعات گردش و حساب مقصد را وارد کنید.'}</p>
              </div>
              <button
                type="button"
                aria-label="بستن پنجره"
                onClick={() => {
                  setTransactionModalOpen(false);
                  setEditingTransaction(null);
                  setEditReason('');
                }}
                disabled={busy}
              >
                ×
              </button>
            </header>
            {errorMessage && <div className="cashbook-alert cashbook-alert-error" role="alert">{errorMessage}</div>}
            <form id="cashbook-transaction-form" className="cashbook-form cashbook-transaction-form" onSubmit={handleTransactionSubmit}>
            <label>
              نوع گردش
              <select
                value={transactionForm.transaction_type}
                disabled={isEditingTransactionTypeLocked}
                onChange={(event) => setTransactionForm((current) => ({
                  ...current,
                  transaction_type: event.target.value,
                  invoice_id: '',
                  event_id: '',
                  transfer_to_account_id: '',
                }))}
              >
                {TRANSACTION_TYPES.map((type) => <option key={type.value} value={type.value}>{type.label}</option>)}
              </select>
              {isEditingTransactionTypeLocked && (
                <small className="cashbook-sensitive-note">
                  برای حفظ ارتباط فاکتور و سوابق برگشت، نوع این گردش قابل تغییر نیست.
                </small>
              )}
            </label>
            <label>
              مبلغ (تومان)
              <FormattedNumberInput
                value={transactionForm.amount}
                onValueChange={(amount) => setTransactionForm((current) => ({ ...current, amount }))}
                allowDecimal={false}
                inputMode="numeric"
                required
              />
            </label>
            <label>
              {transactionForm.transaction_type === 'transfer' ? 'حساب مبدا' : 'حساب'}
              <select value={transactionForm.account_id || String(accounts[0]?.id || '')} onChange={(event) => setTransactionForm((current) => ({ ...current, account_id: event.target.value }))} required>
                {accountOptions}
              </select>
            </label>
            {transactionForm.transaction_type === 'transfer' && (
              <label>
                حساب مقصد
                <select value={transactionForm.transfer_to_account_id} onChange={(event) => setTransactionForm((current) => ({ ...current, transfer_to_account_id: event.target.value }))} required>
                  <option value="">انتخاب کنید</option>
                  {accountOptions}
                </select>
              </label>
            )}
            {transactionForm.transaction_type === 'expense' && (
              <label>
                دسته هزینه
                <select value={transactionForm.category} onChange={(event) => setTransactionForm((current) => ({ ...current, category: event.target.value }))}>
                  {EXPENSE_CATEGORIES.map((category) => <option key={category} value={category}>{category}</option>)}
                </select>
              </label>
            )}
            {transactionForm.transaction_type === 'expense' && (
              <label>
                کارت پرسنلی / پرداخت به
                <select value={transactionForm.personnel_id} onChange={(event) => setTransactionForm((current) => ({ ...current, personnel_id: event.target.value }))}>
                  <option value="">بدون اتصال به پرسنل</option>
                  {personnel.map((person) => <option key={person.id} value={person.id}>{person.first_name} {person.last_name}{person.job_title ? ` · ${person.job_title}` : ''}{person.personnel_code ? ` · ${person.personnel_code}` : ''}</option>)}
                </select>
                <small className="cashbook-sensitive-note">با انتخاب کارت، نام عضو در سوابق پرداخت حقوق ثبت می‌شود.</small>
              </label>
            )}
            {transactionForm.transaction_type === 'income' && !editingTransaction && (
              <label>
                دریافت بابت فاکتور (اختیاری)
                <select value={transactionForm.invoice_id} onChange={(event) => setTransactionForm((current) => ({
                  ...current,
                  invoice_id: event.target.value,
                  event_id: '',
                }))}>
                  <option value="">دریافت متفرقه / بدون فاکتور</option>
                  {invoices.filter((invoice) => Number(invoice.total_price || invoice.total_amount || 0) > Number(invoice.paid_amount || 0)).map((invoice) => (
                    <option key={invoice.id} value={invoice.id}>
                      #{invoiceDisplayNumber(invoice)} · {invoice.customer_name || 'مشتری'} · مانده {money(Math.max(Number(invoice.total_price || invoice.total_amount || 0) - Number(invoice.paid_amount || 0), 0))}
                    </option>
                  ))}
                </select>
                <small className="cashbook-sensitive-note">با انتخاب فاکتور، مبلغ دریافتی هم به ماندهٔ این حساب و هم به پرداختی فاکتور اضافه می‌شود.</small>
              </label>
            )}
            {(transactionForm.transaction_type === 'expense'
              || (transactionForm.transaction_type === 'income'
                && !transactionForm.invoice_id
                && !editingTransaction?.invoice_id)) && (
              <label>
                اتصال به مراسم (اختیاری)
                <select
                  value={transactionForm.event_id}
                  onChange={(event) => setTransactionForm((current) => ({ ...current, event_id: event.target.value }))}
                >
                  <option value="">هزینه / درآمد عمومی</option>
                  {events.map((event) => (
                    <option key={event.id} value={event.id}>
                      {event.customer_name || event.event_type || 'مراسم بدون نام'}
                      {event.event_date ? ` · ${formatJalaliDate(event.event_date)}` : ''}
                    </option>
                  ))}
                </select>
                <small className="cashbook-sensitive-note">برای گزارش سود و زیان، هزینه را فقط به مراسمی وصل کنید که واقعاً مربوط به آن است.</small>
              </label>
            )}
            <label>
              تاریخ (شمسی)
              <input
                value={transactionForm.transaction_date}
                onChange={(event) => setTransactionForm((current) => ({ ...current, transaction_date: event.target.value }))}
                placeholder="۱۴۰۵/۰۷/۰۱"
                required
              />
            </label>
            <label className="cashbook-description-field">
              توضیحات
              <input
                value={transactionForm.description}
                onChange={(event) => setTransactionForm((current) => ({ ...current, description: event.target.value }))}
                maxLength={240}
                placeholder={transactionForm.transaction_type === 'expense' ? 'شرح یا گیرندهٔ هزینه' : 'توضیح اختیاری'}
              />
            </label>
            <label>
              شمارهٔ پیگیری / رسید
              <input
                value={transactionForm.reference_number}
                onChange={(event) => setTransactionForm((current) => ({ ...current, reference_number: event.target.value }))}
                maxLength={80}
                placeholder="اختیاری"
              />
            </label>
            <label>
              یادداشت رسید
              <input
                value={transactionForm.receipt_note}
                onChange={(event) => setTransactionForm((current) => ({ ...current, receipt_note: event.target.value }))}
                maxLength={240}
                placeholder="مثلاً شماره چک یا توضیح پرداخت"
              />
            </label>
            {editingTransaction && (
              <label className="cashbook-description-field">
                دلیل اصلاح (برای ثبت در سوابق)
                <input
                  value={editReason}
                  onChange={(event) => setEditReason(event.target.value)}
                  minLength={4}
                  maxLength={240}
                  required
                  placeholder="مثلاً اصلاح مبلغ یا تاریخ"
                />
              </label>
            )}
            <div className="cashbook-form-actions cashbook-transaction-submit">
              <button type="submit" className="cashbook-primary-button" disabled={busy}>
                {busy ? 'در حال ثبت…' : editingTransaction ? 'ثبت اصلاح' : 'ثبت گردش مالی'}
              </button>
              {editingTransaction && (
                <button
                  type="button"
                  className="cashbook-secondary-button"
                  onClick={() => {
                    setTransactionModalOpen(false);
                    setEditingTransaction(null);
                    setEditReason('');
                  }}
                  disabled={busy}
                >
                  انصراف
                </button>
              )}
            </div>
            </form>
          </section>
        </div>
      )}

      <section className="cashbook-ledger">
        <div className="cashbook-section-title">
          <h4>دفتر گردش حساب</h4>
          <div className="cashbook-ledger-tools">
            <input
              className="cashbook-ledger-search"
              value={ledgerSearch}
              onChange={(event) => setLedgerSearch(event.target.value)}
              placeholder="جستجوی شرح، مشتری یا پیگیری"
              aria-label="جستجو در دفتر گردش حساب"
            />
            <div className="cashbook-filters">
            <select aria-label="فیلتر حساب" value={accountFilter} onChange={(event) => setAccountFilter(event.target.value)}>
              <option value="all">همهٔ حساب‌ها</option>
              {accountOptions}
            </select>
            <select aria-label="فیلتر نوع گردش" value={typeFilter} onChange={(event) => setTypeFilter(event.target.value)}>
              <option value="all">همهٔ گردش‌ها</option>
              {TRANSACTION_TYPES.map((type) => <option key={type.value} value={type.value}>{type.label}</option>)}
            </select>
            </div>
          </div>
        </div>
        {loading ? <p className="cashbook-empty">در حال بارگذاری…</p> : visibleTransactions.length === 0 ? (
          <p className="cashbook-empty">گردشی برای نمایش وجود ندارد.</p>
        ) : (
          <div className="cashbook-table-wrap">
            <table className="cashbook-table">
              <thead>
                <tr><th>تاریخ</th><th>نوع</th><th>حساب</th><th>دسته / مرجع</th><th>مراسم</th><th>توضیحات و رسید</th><th>مبلغ</th><th>عملیات</th></tr>
              </thead>
              <tbody>
                {visibleTransactions.map((transaction) => {
                  const sourceAccount = accounts.find((account) => String(account.id) === String(transaction.account_id));
                  const destinationAccount = accounts.find((account) => String(account.id) === String(transaction.transfer_to_account_id));
                  const invoice = invoices.find((item) => String(item.id) === String(transaction.invoice_id));
                  const linkedEvent = events.find((item) => String(item.id) === String(transaction.event_id));
                  const linkedPersonnel = personnel.find((item) => String(item.id) === String(transaction.personnel_id));
                  const isInvoiceExpenseTransaction = invoiceExpenseTransactionIds.has(String(transaction.id));
                  const baseTypeLabel = TRANSACTION_TYPES.find((type) => type.value === transaction.transaction_type)?.label || transaction.transaction_type;
                  const typeLabel = transaction.reversal_of_transaction_id
                    ? `برگشت ${baseTypeLabel}`
                    : baseTypeLabel;
                  return (
                    <tr key={transaction.id}>
                      <td>{formatJalaliDate(transaction.transaction_date)}</td>
                      <td><span className={`cashbook-type-badge cashbook-type-${transaction.transaction_type}`}>{typeLabel}</span></td>
                      <td>{transaction.transaction_type === 'transfer'
                        ? `${sourceAccount?.account_name || 'حساب'} ← ${destinationAccount?.account_name || 'حساب'}`
                        : sourceAccount?.account_name || 'حساب حذف‌شده'}</td>
                      <td>
                        {linkedPersonnel && <span className="cashbook-personnel-label">{linkedPersonnel.first_name} {linkedPersonnel.last_name}</span>}
                        {transaction.category || (invoice ? `فاکتور #${invoiceDisplayNumber(invoice)}` : '—')}
                      </td>
                      <td>
                        {transaction.transaction_type === 'transfer' || transaction.invoice_id || isInvoiceExpenseTransaction ? (
                          linkedEvent?.customer_name || (transaction.invoice_id || isInvoiceExpenseTransaction ? 'از روی فاکتور' : '—')
                        ) : (
                          <select
                            aria-label="اتصال گردش به مراسم"
                            value={transaction.event_id || ''}
                            disabled={String(savingEventTransactionId) === String(transaction.id)}
                            onChange={(event) => { void handleTransactionEventChange(transaction, event.target.value); }}
                          >
                            <option value="">عمومی / بدون مراسم</option>
                            {events.map((item) => (
                              <option key={item.id} value={item.id}>
                                {item.customer_name || item.event_type || 'مراسم بدون نام'}
                                {item.event_date ? ` · ${formatJalaliDate(item.event_date)}` : ''}
                              </option>
                            ))}
                          </select>
                        )}
                      </td>
                      <td>
                        {transaction.description || transaction.receipt_note || '—'}
                        {transaction.reversal_of_transaction_id && (
                          <small className="cashbook-ledger-reference">
                            برگشت گردش #{formatPersianDigits(transaction.reversal_of_transaction_id)}
                          </small>
                        )}
                        {transaction.reference_number && <small className="cashbook-ledger-reference">پیگیری: {transaction.reference_number}</small>}
                      </td>
                      <td className={`cashbook-amount cashbook-amount-${transaction.transaction_type}`}>{money(transaction.amount)}</td>
                      <td>
                        {isEditableCashTransaction(transaction) && (
                          <button
                            type="button"
                            className="cashbook-link-button"
                            onClick={() => startEditTransaction(transaction)}
                            disabled={busy}
                            aria-label={`ویرایش گردش ${formatPersianDigits(transaction.id)}`}
                          >
                            ویرایش
                          </button>
                        )}
                        {transaction.reversal_of_transaction_id ? (
                          <span className="cashbook-sensitive-note">برگشت</span>
                        ) : reversedTransactionIds.has(String(transaction.id)) ? (
                          <span className="cashbook-sensitive-note">برگشت خورده</span>
                        ) : (
                          <button
                            type="button"
                            className="cashbook-link-button"
                            onClick={() => {
                              setReversalTarget(transaction);
                              setReversalReason('');
                              setErrorMessage('');
                            }}
                            disabled={busy}
                            aria-label={`ثبت برگشت کامل برای گردش ${formatPersianDigits(transaction.id)}`}
                          >
                            ثبت برگشت
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {reversalTarget && (
        <div
          className="cashbook-transaction-modal-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !busy) setReversalTarget(null);
          }}
        >
          <section
            className="cashbook-transaction-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="cashbook-reversal-modal-title"
            dir="rtl"
          >
            <header className="cashbook-transaction-modal-header">
              <div>
                <h3 id="cashbook-reversal-modal-title">ثبت برگشت کامل گردش</h3>
                <p>گردش اصلی حذف یا ویرایش نمی‌شود؛ یک گردش جبرانی با همان مبلغ ساخته خواهد شد.</p>
              </div>
              <button
                type="button"
                aria-label="بستن پنجره"
                onClick={() => setReversalTarget(null)}
                disabled={busy}
              >
                ×
              </button>
            </header>
            {errorMessage && <div className="cashbook-alert cashbook-alert-error" role="alert">{errorMessage}</div>}
            <form className="cashbook-form cashbook-transaction-form" onSubmit={handleReversalSubmit}>
              <p>
                گردش #{formatPersianDigits(reversalTarget.id)} · {money(reversalTarget.amount)} ·
                {' '}{formatJalaliDate(reversalTarget.transaction_date)}
              </p>
              <label>
                دلیل برگشت
                <input
                  value={reversalReason}
                  onChange={(event) => setReversalReason(event.target.value)}
                  minLength={4}
                  maxLength={240}
                  required
                  autoFocus
                  placeholder="علت ثبت برگشت را بنویسید"
                />
              </label>
              <small className="cashbook-sensitive-note">
                برگشت فقط برای کل مبلغ انجام می‌شود و به اتصال اینترنت نیاز دارد. اگر موجودی حساب برای برگشت کافی نباشد، ثبت رد می‌شود.
              </small>
              <div className="cashbook-form-actions cashbook-transaction-submit">
                <button type="submit" className="cashbook-primary-button" disabled={busy}>
                  {busy ? 'در حال ثبت…' : 'تأیید و ثبت برگشت'}
                </button>
                <button
                  type="button"
                  className="cashbook-secondary-button"
                  onClick={() => setReversalTarget(null)}
                  disabled={busy}
                >
                  انصراف
                </button>
              </div>
            </form>
          </section>
        </div>
      )}
    </div>
  );
}
