import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Linking, Pressable, Share, View } from 'react-native';

import { AppHeader, IconButton } from '@/components/layout/AppHeader';
import { Screen } from '@/components/layout/Screen';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { Pill } from '@/components/ui/Pill';
import { Sheet } from '@/components/ui/Sheet';
import { ErrorState, LoadingState } from '@/components/ui/States';
import { Text } from '@/components/ui/Text';
import { methodText, paymentPill, receiptText, REFUND_TEXT } from '@/features/payments/paymentView';
import { usePayment } from '@/features/payments/usePayment';
import { WebCheckout } from '@/features/payments/WebCheckout';
import { dateTime, fullDay } from '@/lib/dates';
import { clock, rupees } from '@/lib/visit';
import type { PaymentDetail } from '@/types';
import { useT } from '@/i18n';

const card = 'gap-2 rounded-2xl border border-line/40 bg-white p-4';
// Lets the review sheet finish closing: iOS cannot show checkout over a closing sheet.
const OPEN_DELAY_MS = 700;

/** Paying for a held booking, and afterwards its receipt. Opened with `pay=1` it goes straight to checkout, once. */
export default function PaymentScreen() {
  const { t } = useT();
  const { id, pay: startNow } = useLocalSearchParams<{ id: string; pay?: string }>();
  const { payment, unknown, error, busy, webCheckout, closeWebCheckout, pay, check, cancel, reload } = usePayment(id);
  const [leaving, setLeaving] = useState(false);
  const opened = useRef(false);
  const ready = !!payment?.checkout && !payment.processing && !unknown;

  useEffect(() => {
    if (!startNow || !ready || opened.current) return;
    const timer = setTimeout(() => {
      opened.current = true;
      pay();
    }, OPEN_DELAY_MS);
    return () => clearTimeout(timer);
  }, [startNow, ready, pay]);

  // Straight after booking, a verified payment leads to the usual confirmation.
  const booked = startNow && payment?.status === 'paid' && payment.appointment.status === 'confirmed' ? payment.appointment.id : null;
  useEffect(() => {
    if (booked) router.replace({ pathname: '/booking/confirmed', params: { id: booked } });
  }, [booked]);

  if (!payment || booked) {
    return (
      <Screen header={<AppHeader title={t('Payment')} />}>
        {error && !booked ? (
          <ErrorState title={error.code === 'NOT_FOUND' ? t('Payment not found') : undefined} message={error.message} onAction={() => reload()} />
        ) : (
          <LoadingState label={t('Loading your payment…')} />
        )}
      </Screen>
    );
  }

  const { appointment } = payment;
  const pill = paymentPill(payment);
  const paid = payment.status === 'paid';
  const phone = payment.branch.phone;

  return (
    <Screen
      className="bg-sky-50"
      header={
        <AppHeader
          title={paid ? t('Payment Receipt') : t('Payment')}
          right={paid ? <IconButton icon="share" label={t('Share receipt')} onPress={() => Share.share({ message: receiptText(payment) })} /> : undefined}
        />
      }
      contentClassName="gap-4 pt-4 pb-6">
      <View className="items-center gap-2 rounded-2xl border border-line/40 bg-white p-5">
        <Pill label={payment.processing ? t('Being confirmed') : pill.label} tone={payment.processing ? 'amber' : pill.tone} className="self-center" />
        <Text accessibilityRole="header" className="font-pj-bd text-[30px] leading-[38px] tracking-[-0.7px] text-ink">
          {rupees(payment.amount)}
        </Text>
        {payment.tax > 0 ? <Text className="text-[12px] leading-[18px] text-slate">{t('includes {tax} GST', { tax: rupees(payment.tax) })}</Text> : null}
        {payment.test ? <Pill label={t('Test payment')} tone="amber" className="self-center" /> : null}
        <StatusMessage payment={payment} unknown={unknown} opening={busy === 'checkout'} />
      </View>

      {error ? (
        <Text accessibilityRole="alert" className="text-center text-[13px] leading-[18px] text-[#ba1a1a]">
          {error.message}
        </Text>
      ) : null}

      {ready ? (
        <View className="gap-2">
          <Button label={payment.status === 'failed' ? t('Try payment again') : t('Pay {amount}', { amount: rupees(payment.amount) })} loading={busy === 'checkout'} disabled={busy !== null && busy !== 'checkout'} onPress={pay} />
          <Pressable accessibilityRole="button" disabled={busy !== null} onPress={() => setLeaving(true)} className="items-center py-2.5">
            <Text className="font-pj-sb text-[13px] leading-[18px] text-[#ba1a1a]">{t('Cancel this booking')}</Text>
          </Pressable>
        </View>
      ) : !paid ? (
        <Button label={t('Check payment status')} variant="outline" loading={busy === 'checking'} onPress={check} />
      ) : null}

      <View className={card}>
        <Lines
          rows={[
            [t('Clinic'), `${payment.clinicName}, ${payment.branch.name}`],
            [t('Service'), appointment.serviceName ?? '—'],
            [t('Therapist'), appointment.practitionerName],
            [t('When'), `${fullDay(appointment.date)} · ${clock(appointment.time)}`],
            [t('Patient'), `${payment.patientName} · ${payment.mrn}`],
            [t('Booking reference'), `#${appointment.reference}`],
          ]}
        />
      </View>

      <View className={card}>
        <Lines
          rows={[
            ...(paid ? [[t('Receipt'), payment.receiptNumber ?? '—'] as Line, [t('Paid on'), payment.paidAt ? dateTime(payment.paidAt) : '—'] as Line, [t('Payment method'), methodText(payment)] as Line] : []),
            [t('Transaction ID'), payment.reference],
            [t('Razorpay payment ID'), payment.razorpayPaymentId ?? '—'],
            [t('Razorpay order ID'), payment.razorpayOrderId ?? '—'],
          ]}
        />
      </View>

      {payment.refunds.length ? (
        <View className={card}>
          <Text className="font-pj-bd text-[15px] leading-5 text-ink">{t('Refunds')}</Text>
          {payment.refunds.map((refund) => (
            <View key={`${refund.requestedAt}-${refund.razorpayRefundId}`} className="flex-row justify-between gap-3 border-t border-line/20 pt-2">
              <View className="flex-1">
                <Text className="font-pj-sb text-[13px] leading-[18px] text-ink">{t(REFUND_TEXT[refund.status])}</Text>
                <Text className="text-[12px] leading-[18px] text-slate">{dateTime(refund.completedAt ?? refund.requestedAt)}</Text>
              </View>
              <Text className="font-pj-bd text-[14px] leading-5 text-ink">{rupees(refund.amount)}</Text>
            </View>
          ))}
          <Text className="text-[12px] leading-[18px] text-slate">{t('Your bank can take a few working days to show a refund.')}</Text>
        </View>
      ) : null}

      <View className="gap-2.5">
        {payment.processing || appointment.status === 'cancelled' ? null : (
          <Button label={t('View My Appointment')} variant="outline" onPress={() => router.push(`/appointments/${appointment.id}`)} />
        )}
        {!paid && appointment.status === 'cancelled' ? <Button label={t('Book Another Appointment')} iconLeft="calendar-add-white" onPress={() => router.push('/clinics')} /> : null}
        {phone && (payment.status !== 'pending' || payment.processing) ? (
          <Button label={t('Call Clinic')} iconLeft="call-small" variant="soft" onPress={() => Linking.openURL(`tel:${phone}`).catch(() => undefined)} />
        ) : null}
      </View>

      <WebCheckout checkout={webCheckout} onClose={closeWebCheckout} />

      <Sheet visible={leaving} onClose={() => setLeaving(false)} title={t('Cancel this booking?')}>
        <Text className="pb-4 text-[14px] leading-5 text-slate">{t('Nothing has been charged. The time is given back and someone else can book it.')}</Text>
        <View className="gap-2">
          <Button
            label={t('Cancel this booking')}
            variant="danger"
            onPress={() => {
              setLeaving(false);
              cancel();
            }}
          />
          <Button label={t('Keep it')} variant="outline" onPress={() => setLeaving(false)} />
        </View>
      </Sheet>
    </Screen>
  );
}

function StatusMessage({ payment, unknown, opening }: { payment: PaymentDetail; unknown: boolean; opening: boolean }) {
  const { t } = useT();
  const { appointment } = payment;
  const message = (text: string, extra?: ReactNode) => (
    <View accessibilityLiveRegion="polite" className="items-center gap-2 pt-1">
      {extra}
      <Text className="text-center text-[13px] leading-[19px] text-slate">{text}</Text>
    </View>
  );

  if (payment.status === 'paid') {
    if (appointment.status !== 'cancelled') return message(t('Paid. Your visit is booked.'), <Icon name="check-circle" color="#006a61" size={22} />);
    return message(
      payment.refundState === 'full'
        ? t('This visit is cancelled and your payment was refunded.')
        : t('We received your payment, but this visit is cancelled. The clinic decides on a refund or a new time; contact it if you do not hear back.'),
    );
  }
  if (opening) return message(t('Finish paying in the Razorpay window. Do not close the app.'), <ActivityIndicator color="#081e26" />);
  if (payment.processing) return message(t('Your bank is still confirming this payment. Please do not pay again. You can close the app; we will notify you.'), <ActivityIndicator color="#081e26" />);
  if (unknown) return message(t('We cannot see yet whether this payment went through. Please do not pay again. We keep checking.'), <ActivityIndicator color="#081e26" />);
  if (payment.checkout) {
    const until = dateTime(payment.expiresAt).slice(-5);
    return payment.status === 'failed'
      ? message(`${payment.error ?? t('The payment did not go through.')} ${t('Your time is still held until {time}.', { time: clock(until) })}`)
      : message(t('Your time is held until {time}. The visit is confirmed once you pay.', { time: clock(until) }));
  }
  return message(
    payment.status === 'pending'
      ? t('The time to pay has run out. We are checking with the bank before releasing your booking.')
      : t('This booking was not paid, so its time was released. If money left your account, it is found automatically; you can also check the status now.'),
  );
}

type Line = [string, string];

function Lines({ rows }: { rows: Line[] }) {
  return (
    <>
      {rows.map(([name, value]) => (
        <View key={name} className="flex-row justify-between gap-4">
          <Text className="text-[13px] leading-5 text-slate">{name}</Text>
          <Text selectable className="flex-1 text-right font-pj-sb text-[13px] leading-5 text-ink">
            {value}
          </Text>
        </View>
      ))}
    </>
  );
}
