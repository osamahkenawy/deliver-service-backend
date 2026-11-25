/**
 * payment-methods.js: how an order is paid (orders.payment_method). Velora, Nov 16 2026: "Payment Method need to add options
 * Credit Card, Link or Bank Transfer on the Order". Only 'cod' means the driver collects cash at the door; every other
 * method is paid outside the driver (the cod-only branches across the code already treat it so).
 *   cod            cash on delivery
 *   prepaid        paid before (any way)
 *   credit         on the merchant's or customer's account (monthly)
 *   wallet         from the company wallet
 *   card           paid by credit or debit card
 *   payment_link   paid through a payment link sent to the customer
 *   bank_transfer  paid by bank transfer
 * The database column (an ENUM on orders and packages) is widened at start in lib/database.js.
 */
export const ORDER_PAY_METHODS = ['cod', 'prepaid', 'credit', 'wallet', 'card', 'payment_link', 'bank_transfer'];
export const NEW_PAY_METHODS = ['card', 'payment_link', 'bank_transfer'];

/** English words for the AWB label and files that are not translated */
export const PAY_LABEL_EN = {
  cod: 'Cash on delivery', prepaid: 'Prepaid', credit: 'Credit', wallet: 'Wallet',
  card: 'Paid by card', payment_link: 'Paid by payment link', bank_transfer: 'Paid by bank transfer',
};
export const payLabelEn = (m) => PAY_LABEL_EN[m] || String(m || '');
