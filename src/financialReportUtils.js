import { getInvoiceSalesCost } from './invoiceFinancials.js';
import {
  calculateInvoiceItemsTotal,
  getInvoiceItemDetails,
  getInvoiceItemCost,
  getInvoiceItems,
} from './invoiceFinancials.js';
import { getInvoiceExpenses, sumInvoiceExpenses } from './invoiceExpenseUtils.js';

export {
  calculateInvoiceItemsTotal,
  getInvoiceItemDetails,
  getInvoiceItemCost,
  getInvoiceItems,
};

export const summarizeInvoiceAnalytics = (invoices, invoiceExpenses, getMonthKey) => {
  const summary = {
    revenue: 0,
    salesRevenue: 0,
    costedSalesRevenue: 0,
    collected: 0,
    receivables: 0,
    costOfGoods: 0,
    salesProfit: 0,
    invoiceExpenses: 0,
    rentRevenue: 0,
    missingCostCount: 0,
    missingItemInvoiceCount: 0,
    items: {},
    months: {},
  };

  for (const invoice of invoices) {
    const invoiceRevenue = Number(invoice.total_price || invoice.total_amount || 0);
    summary.revenue += invoiceRevenue;
    const paid = Math.min(Math.max(Number(invoice.paid_amount || 0), 0), invoiceRevenue);
    summary.collected += paid;
    summary.receivables += Math.max(invoiceRevenue - paid, 0);

    const monthKey = getMonthKey(invoice);
    if (monthKey && !summary.months[monthKey]) {
      summary.months[monthKey] = { salesRevenue: 0, costedSalesRevenue: 0, costs: 0, net: 0 };
    }
    summary.invoiceExpenses += sumInvoiceExpenses(getInvoiceExpenses(invoiceExpenses, invoice.id));

    const items = getInvoiceItems(invoice);
    if (!items.length) summary.missingItemInvoiceCount += 1;
    items.forEach((item) => {
      const name = String(item.title || item.item_name || item.name || 'خدمت نامشخص').trim();
      const details = getInvoiceItemDetails(item);
      const rent = details.category === 'rent';
      const costDetails = getInvoiceItemCost(item, details.quantity);
      const revenue = details.total;

      if (rent) summary.rentRevenue += revenue;
      else {
        summary.salesRevenue += revenue;
        if (monthKey) summary.months[monthKey].salesRevenue += revenue;
        if (costDetails.totalCost !== null) {
          summary.costedSalesRevenue += revenue;
          if (monthKey) summary.months[monthKey].costedSalesRevenue += revenue;
          summary.costOfGoods += costDetails.totalCost;
          summary.salesProfit += revenue - costDetails.totalCost;
          if (monthKey) summary.months[monthKey].costs += costDetails.totalCost;
        } else {
          summary.missingCostCount += 1;
        }
      }

      const itemKey = `${rent ? 'rent' : 'sale'}:${name}`;
      if (!summary.items[itemKey]) {
        summary.items[itemKey] = {
          key: itemKey,
          name,
          quantity: 0,
          revenue: 0,
          profit: 0,
          isRent: rent,
          hasUnknownCost: false,
        };
      }
      const aggregate = summary.items[itemKey];
      aggregate.quantity += details.quantity;
      aggregate.revenue += revenue;
      if (rent) return;
      if (costDetails.totalCost !== null) aggregate.profit += revenue - costDetails.totalCost;
      else aggregate.hasUnknownCost = true;
    });
  }

  Object.values(summary.months).forEach((month) => {
    month.net = month.costedSalesRevenue - month.costs;
  });
  return summary;
};

export const summarizeInvoiceBreakdown = (invoice, invoiceExpenses = []) => {
  const summary = {
    total: Number(invoice.total_price || invoice.total_amount || 0),
    salesRevenue: 0,
    costedSalesRevenue: 0,
    costOfGoods: 0,
    profit: 0,
    invoiceExpenses: getInvoiceExpenses(invoiceExpenses, invoice.id),
    rentRevenue: 0,
    missingCostCount: 0,
    items: [],
  };
  summary.invoiceExpenseTotal = sumInvoiceExpenses(summary.invoiceExpenses);

  getInvoiceItems(invoice).forEach((item, index) => {
    const details = getInvoiceItemDetails(item);
    const rent = details.category === 'rent';
    const itemCost = getInvoiceItemCost(item, details.quantity);
    const cost = !rent ? itemCost.totalCost : null;
    const profit = cost === null || rent ? null : details.total - cost;
    if (rent) summary.rentRevenue += details.total;
    else {
      summary.salesRevenue += details.total;
      if (cost !== null) {
        summary.costedSalesRevenue += details.total;
        summary.costOfGoods += cost;
        summary.profit += profit;
      } else summary.missingCostCount += 1;
    }
    summary.items.push({
      key: `${invoice.id}-${index}`,
      title: item.title || item.item_name || item.name || 'خدمت نامشخص',
      type: rent ? 'اجاره‌ای' : 'فروشی',
      rent,
      quantity: details.quantity,
      unitPrice: details.unitPrice,
      unitCost: itemCost.unitCost,
      revenue: details.total,
      cost,
      profit,
    });
  });
  return summary;
};

export const summarizeInvoiceRevenue = (invoices) => {
  const summary = {
    totalRevenue: 0,
    rentRevenue: 0,
    saleRevenue: 0,
    unclassifiedRevenue: 0,
  };

  for (const invoice of invoices) {
    const invoiceTotal = Number(invoice.total_price ?? invoice.total_amount ?? 0);
    if (Number.isFinite(invoiceTotal)) summary.totalRevenue += invoiceTotal;

    const items = getInvoiceItems(invoice);
    if (!Array.isArray(items) || items.length === 0) {
      summary.unclassifiedRevenue += Number.isFinite(invoiceTotal) ? invoiceTotal : 0;
      continue;
    }

    for (const item of items) {
      const { category, total } = getInvoiceItemDetails(item);
      if (category === 'rent') summary.rentRevenue += total;
      else if (category === 'sale') summary.saleRevenue += total;
      else summary.unclassifiedRevenue += total;
    }
  }

  return summary;
};

const positiveAmount = (value) => {
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 ? amount : 0;
};

export const summarizeCeremonyProfit = (events, invoices, invoiceExpenses, transactions) => {
  const eventRows = new Map(events.map((event) => [String(event.id), {
    eventId: event.id,
    eventName: event.customer_name || event.event_type || 'مراسم بدون نام',
    eventType: event.event_type || '',
    eventDate: event.event_date || '',
    invoiceCount: 0,
    revenue: 0,
    invoiceExpenses: 0,
    otherExpenses: 0,
    goodsCost: 0,
  }]));
  const invoiceExpenseById = new Map();
  const invoiceExpenseTransactionIds = new Set();
  const unassigned = { revenue: 0, expenses: 0 };

  for (const expense of invoiceExpenses) {
    const amount = positiveAmount(expense.amount);
    const invoiceId = String(expense.invoice_id);
    invoiceExpenseById.set(invoiceId, (invoiceExpenseById.get(invoiceId) || 0) + amount);
    if (expense.cash_transaction_id !== null && expense.cash_transaction_id !== undefined) {
      invoiceExpenseTransactionIds.add(String(expense.cash_transaction_id));
    }
  }

  let invoiceRevenue = 0;
  let invoiceExpenseTotal = 0;
  let goodsCostTotal = 0;
  for (const invoice of invoices) {
    const revenue = positiveAmount(invoice.total_price ?? invoice.total_amount);
    const expense = invoiceExpenseById.get(String(invoice.id)) || 0;
    const goodsCost = getInvoiceSalesCost(invoice);
    const eventRow = invoice.event_id === null || invoice.event_id === undefined
      ? null
      : eventRows.get(String(invoice.event_id));

    invoiceRevenue += revenue;
    invoiceExpenseTotal += expense;
    goodsCostTotal += goodsCost;
    if (eventRow) {
      eventRow.invoiceCount += 1;
      eventRow.revenue += revenue;
      eventRow.invoiceExpenses += expense;
      eventRow.goodsCost += goodsCost;
    } else {
      unassigned.revenue += revenue;
      unassigned.expenses += expense + goodsCost;
    }
  }

  let otherIncomeTotal = 0;
  let otherExpenseTotal = 0;
  for (const transaction of transactions) {
    const amount = positiveAmount(transaction.amount);
    const isInvoiceExpense = invoiceExpenseTransactionIds.has(String(transaction.id));
    if (transaction.transaction_type === 'expense' && isInvoiceExpense) continue;

    const eventRow = transaction.event_id === null || transaction.event_id === undefined
      ? null
      : eventRows.get(String(transaction.event_id));
    if (transaction.transaction_type === 'income' && !transaction.invoice_id) {
      otherIncomeTotal += amount;
      if (eventRow) eventRow.revenue += amount;
      else unassigned.revenue += amount;
    } else if (transaction.transaction_type === 'expense') {
      otherExpenseTotal += amount;
      if (eventRow) eventRow.otherExpenses += amount;
      else unassigned.expenses += amount;
    }
  }

  const rows = [...eventRows.values()]
    .map((row) => {
      const totalExpenses = row.invoiceExpenses + row.otherExpenses + row.goodsCost;
      return {
        ...row,
        totalExpenses,
        profit: row.revenue - totalExpenses,
      };
    })
    .filter((row) => row.revenue > 0 || row.totalExpenses > 0)
    .sort((first, second) => (
      String(first.eventDate).localeCompare(String(second.eventDate))
      || String(first.eventName).localeCompare(String(second.eventName), 'fa')
    ));

  const totals = {
    revenue: invoiceRevenue + otherIncomeTotal,
    expenses: invoiceExpenseTotal + goodsCostTotal + otherExpenseTotal,
  };
  totals.profit = totals.revenue - totals.expenses;
  unassigned.profit = unassigned.revenue - unassigned.expenses;

  return { rows, totals, unassigned };
};
