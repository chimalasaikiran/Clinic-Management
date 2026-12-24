import type { Checkout } from '@/types';

// Never loaded: reserved names cannot resolve. Reaching the return address only means that checkout has ended.
const ORIGIN = 'https://clinicos.invalid';
export const RETURN_URL = `${ORIGIN}/payment-finished`;
export const PAGE_ORIGIN = ORIGIN;

/** Text placed in a script must not be able to end it. */
const inScript = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

/** A page that opens Razorpay's web checkout. Bank pages replace it instead of opening windows, which an app cannot show. */
export function webCheckoutPage(checkout: Checkout) {
  const { name, email, contact } = checkout.prefill;
  const options = {
    key: checkout.keyId,
    order_id: checkout.orderId,
    amount: checkout.amount,
    currency: checkout.currency,
    name: checkout.name,
    description: checkout.description,
    prefill: { name, ...(email ? { email } : {}), ...(contact ? { contact } : {}) },
    theme: { color: '#006a61' },
    redirect: true,
    callback_url: RETURN_URL,
  };
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1"></head>
<body><script>
  function tell(message) { window.ReactNativeWebView.postMessage(message); }
  function start() {
    try {
      var options = ${inScript(options)};
      options.modal = { ondismiss: function () { tell('closed'); } };
      new Razorpay(options).open();
    } catch (error) { tell('failed'); }
  }
</script>
<script src="https://checkout.razorpay.com/v1/checkout.js" onload="start()" onerror="tell('failed')"></script>
</body></html>`;
}
