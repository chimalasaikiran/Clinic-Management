import type { PillTone } from '@/components/ui/Pill';
import { tr } from '@/i18n/translate';
import { dateTime, fullDay } from '@/lib/dates';
import { clock, rupees } from '@/lib/visit';
import type { Payment } from '@/types';

const METHODS: Record<string, string> = { upi: 'UPI', card: 'Card', netbanking: 'Net banking', wallet: 'Wallet', emi: 'EMI', paylater: 'Pay later' };

export const methodText = (payment: Payment) => (payment.method ? [tr(METHODS[payment.method] ?? payment.method), payment.methodDetail].filter(Boolean).join(' · ') : '—');

/** Can still be paid: the clinic is holding the time. */
export const awaitingPayment = (payment: Payment, now = new Date()) =>
  payment.status !== 'paid' && payment.appointment.status === 'pending' && new Date(payment.expiresAt) > now;

export function paymentPill(payment: Payment): { label: string; tone: PillTone } {
  if (payment.refundState === 'full') return { label: tr('Refunded'), tone: 'sky' };
  if (payment.refundState === 'partial') return { label: tr('Partly refunded'), tone: 'sky' };
  if (payment.status === 'paid') return { label: tr('Paid'), tone: 'mint' };
  if (payment.status === 'pending') return { label: tr('Payment pending'), tone: 'amber' };
  return payment.status === 'failed' ? { label: tr('Payment failed'), tone: 'red' } : { label: tr('Not paid'), tone: 'plain' };
}

export const REFUND_TEXT = { pending: 'Refund on its way', processed: 'Refunded', failed: 'Refund failed' } as const;

export function receiptText(payment: Payment): string {
  const { appointment } = payment;
  return [
    `${payment.clinicName}, ${payment.branch.name}`,
    ...(payment.test ? [tr('Test payment: no real money moved.')] : []),
    `${tr('Receipt')}: ${payment.receiptNumber ?? payment.reference}`,
    `${tr('Patient')}: ${payment.patientName} (${payment.mrn})`,
    `${tr('Booking')}: ${appointment.reference}, ${fullDay(appointment.date)}, ${clock(appointment.time)}`,
    ...(appointment.serviceName ? [`${tr('Service')}: ${appointment.serviceName}`] : []),
    `${tr('Amount paid')}: ${rupees(payment.amount)}${payment.tax > 0 ? ` (${tr('includes {tax} GST', { tax: rupees(payment.tax) })})` : ''}`,
    ...(payment.refundedAmount > 0 ? [`${tr('Refunded')}: ${rupees(payment.refundedAmount)}`] : []),
    `${tr('Payment method')}: ${methodText(payment)}`,
    ...(payment.paidAt ? [`${tr('Paid on')}: ${dateTime(payment.paidAt)}`] : []),
    `${tr('Transaction ID')}: ${payment.reference}`,
    `${tr('Razorpay payment ID')}: ${payment.razorpayPaymentId ?? '—'}`,
  ].join('\n');
}
