import { router } from 'expo-router';
import { useState } from 'react';
import { Pressable, View } from 'react-native';

import { AppHeader } from '@/components/layout/AppHeader';
import { Screen } from '@/components/layout/Screen';
import { Button } from '@/components/ui/Button';
import { Pill } from '@/components/ui/Pill';
import { EmptyState, ErrorState, LoadingState } from '@/components/ui/States';
import { Text } from '@/components/ui/Text';
import { paymentPill } from '@/features/payments/paymentView';
import { useList } from '@/hooks/useResource';
import { dateTime } from '@/lib/dates';
import { rupees } from '@/lib/visit';
import type { Payment } from '@/types';
import { useT } from '@/i18n';

const PAGE = 20;
// The API sends at most this many at once.
const MOST = 50;

export default function Payments() {
  const { t } = useT();
  const [size, setSize] = useState(PAGE);
  const payments = useList<Payment>(`/v1/patient/payments?pageSize=${size}`, ['payments']);
  const rows = payments.data?.data ?? [];
  const total = payments.data?.meta.total ?? 0;

  return (
    <Screen className="bg-sky-50" header={<AppHeader title={t('Payments')} subtitle={t('What you paid online, with receipts')} />} contentClassName="gap-3 pt-4 pb-6">
      {!payments.data ? (
        payments.error ? <ErrorState message={payments.error.message} onAction={payments.reload} /> : <LoadingState label={t('Loading your payments…')} />
      ) : rows.length === 0 ? (
        <EmptyState title={t('No online payments yet')} message={t('When you pay for a visit in the app, the payment and its receipt are kept here.')} />
      ) : (
        rows.map((payment) => {
          const pill = paymentPill(payment);
          return (
            <Pressable
              key={payment.id}
              accessibilityRole="button"
              onPress={() => router.push(`/payments/${payment.id}`)}
              className="gap-2 rounded-2xl border border-line/40 bg-white p-4 active:opacity-80">
              <View className="flex-row items-center justify-between gap-3">
                <Text className="font-pj-bd text-[18px] leading-6 text-ink">{rupees(payment.amount)}</Text>
                <Pill label={pill.label} tone={pill.tone} />
              </View>
              <Text className="font-pj-sb text-[13px] leading-[18px] text-ink">{payment.appointment.serviceName ?? t('Appointment')}</Text>
              <Text className="text-[12px] leading-[18px] text-slate">
                {payment.clinicName} · #{payment.appointment.reference}
              </Text>
              <View className="flex-row justify-between gap-3 border-t border-line/20 pt-2">
                <Text className="text-[12px] leading-[18px] text-slate">{payment.reference}</Text>
                <Text className="text-[12px] leading-[18px] text-slate">{dateTime(payment.paidAt ?? payment.createdAt)}</Text>
              </View>
            </Pressable>
          );
        })
      )}
      {total > rows.length && size < MOST ? <Button label={t('Show more')} variant="outline" size="md" loading={payments.loading} onPress={() => setSize(MOST)} /> : null}
    </Screen>
  );
}
