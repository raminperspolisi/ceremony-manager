export const getInvoiceItems = (invoice) => {
  const itemLists = [invoice?.items_data, invoice?.items_json, invoice?.items];
  return itemLists.find((items) => Array.isArray(items) && items.length > 0)
    || itemLists.find(Array.isArray)
    || [];
};

export const getInvoiceItemDetails = (item) => {
  const type = String(item?.item_type || item?.type || '').trim().toLocaleLowerCase('fa-IR');
  const category = type === 'rent' || type.includes('اجاره')
    ? 'rent'
    : type === 'sale' || type.includes('فروش')
      ? 'sale'
      : 'unclassified';
  const quantityValue = Number(item?.qty ?? item?.quantity ?? item?.requestedQuantity ?? 1);
  const quantity = Number.isFinite(quantityValue) && quantityValue > 0 ? quantityValue : 0;
  const level = String(item?.price_level || '1');
  const selectedPrice = level === '2' ? item?.p2 : level === '3' ? item?.p3 : item?.p1;
  const priceValue = Number(item?.unit_price ?? selectedPrice ?? item?.price ?? item?.p1 ?? 0);
  const unitPrice = Number.isFinite(priceValue) && priceValue >= 0 ? priceValue : 0;
  return { category, quantity, unitPrice, total: quantity * unitPrice };
};

const positiveNumber = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
};

export const getInvoiceItemCost = (item, quantity) => {
  const lineCost = positiveNumber(item?.total_cost);
  if (lineCost !== null) return { unitCost: lineCost / quantity, totalCost: lineCost };
  const unitCost = [item?.base_cost, item?.cost, item?.unit_cost]
    .map(positiveNumber)
    .find((value) => value !== null) ?? null;
  return {
    unitCost,
    totalCost: unitCost === null ? null : unitCost * quantity,
  };
};

export const calculateInvoiceItemsTotal = (items) => (
  (Array.isArray(items) ? items : []).reduce(
    (total, item) => total + getInvoiceItemDetails(item).total,
    0,
  )
);

export const getInvoiceSalesCost = (invoice) => getInvoiceItems(invoice).reduce((total, item) => {
  const details = getInvoiceItemDetails(item);
  if (details.category === 'rent' || details.quantity <= 0) return total;
  const { totalCost } = getInvoiceItemCost(item, details.quantity);
  return total + (totalCost ?? 0);
}, 0);
