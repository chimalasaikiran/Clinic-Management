import Constants, { ExecutionEnvironment } from 'expo-constants';

import type { Checkout } from '@/types';

export type CheckoutResult = { razorpayPaymentId: string; signature: string };

/** This version of the app has no native Razorpay code, as in Expo Go; the web checkout is used instead. */
export class CheckoutUnavailable extends Error {}

/**
 * Opens Razorpay's own payment screen. Resolves to its signed result, or to null when it closed without one: cancelled,
 * failed or interrupted. Null says nothing about the money, so the caller always asks the server what happened.
 */
export async function openCheckout(checkout: Checkout): Promise<CheckoutResult | null> {
  if (Constants.executionEnvironment === ExecutionEnvironment.StoreClient) throw new CheckoutUnavailable();
  let open;
  try {
    const { default: razorpay } = await import('react-native-razorpay');
    open = razorpay.open;
  } catch {
    throw new CheckoutUnavailable();
  }
  const { name, email, contact } = checkout.prefill;
  try {
    const result = await open({
      key: checkout.keyId,
      order_id: checkout.orderId,
      amount: checkout.amount,
      currency: checkout.currency,
      name: checkout.name,
      description: checkout.description,
      prefill: { name, ...(email ? { email } : {}), ...(contact ? { contact } : {}) },
      theme: { color: '#006a61' },
    });
    return result.razorpay_signature ? { razorpayPaymentId: result.razorpay_payment_id, signature: result.razorpay_signature } : null;
  } catch {
    return null;
  }
}
