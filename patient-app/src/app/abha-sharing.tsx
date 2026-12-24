import { router } from 'expo-router';
import { View } from 'react-native';

import { AppHeader } from '@/components/layout/AppHeader';
import { Screen } from '@/components/layout/Screen';
import { Pill, type PillTone } from '@/components/ui/Pill';
import { EmptyState, ErrorState, LoadingState } from '@/components/ui/States';
import { Text } from '@/components/ui/Text';
import { HI_TYPE_LABEL, useRecordSharing, type RecordRequest, type SharedConsent } from '@/features/abha/abha';
import { useT } from '@/i18n';
import { shortDate } from '@/lib/dates';

const card = 'gap-3 rounded-2xl border border-line/40 bg-white p-4';

const CONSENT_STATUS: Record<SharedConsent['status'], [string, PillTone]> = {
  granted: ['Active', 'mint'],
  revoked: ['Revoked', 'sky'],
  expired: ['Expired', 'sky'],
  denied: ['Denied', 'sky'],
};

const REQUEST_STATUS: Record<RecordRequest['status'], [string, PillTone]> = {
  requested: ['Sent to ABDM', 'sky'],
  awaiting_patient: ['Waiting for your approval', 'amber'],
  granted: ['Approved', 'mint'],
  denied: ['Denied', 'sky'],
  revoked: ['Revoked', 'sky'],
  expired: ['Expired', 'sky'],
  failed: ['Not sent', 'red'],
};

function Label({ children }: { children: string }) {
  return <Text className="font-pj-bd text-[10px] leading-[15px] text-slate">{children}</Text>;
}

/** Records this clinic sent to another facility under a consent the patient gave. */
function Shared({ consent }: { consent: SharedConsent }) {
  const { t } = useT();
  const types = (list: string[]) => list.map((type) => t(HI_TYPE_LABEL[type] ?? type)).join(', ');
  const [status, tone] = CONSENT_STATUS[consent.status];
  return (
    <View className="gap-2 rounded-xl bg-sky-100 p-3">
      <View className="flex-row items-start gap-3">
        <View className="flex-1">
          <Text className="font-pj-bd text-[14px] leading-5 text-ink">{consent.hiuName ?? t('A facility on ABDM')}</Text>
          {consent.requesterName ? <Text className="text-[12px] leading-[18px] text-slate">{t('Asked by {name}', { name: consent.requesterName })}</Text> : null}
        </View>
        <Pill label={t(status)} tone={tone} />
      </View>
      <Text className="text-[12px] leading-[18px] text-ink">{types(consent.hiTypes)}</Text>
      <Text className="text-[12px] leading-[18px] text-slate">
        {t('Visits from {from} to {to}', { from: shortDate(consent.dateFrom), to: shortDate(consent.dateTo) })}
        {consent.purposeText ? ` · ${t(consent.purposeText)}` : ''}
      </Text>
      <Text className="text-[12px] leading-[18px] text-slate">
        {consent.endedAt
          ? t('Approved {date}, ended {ended}', { date: shortDate(consent.grantedAt), ended: shortDate(consent.endedAt) })
          : t('Approved {date}, open until {until}', { date: shortDate(consent.grantedAt), until: shortDate(consent.eraseAt) })}
      </Text>
      <View className="gap-1 border-t border-line/40 pt-2">
        <Label>{t('SENT')}</Label>
        {consent.sent.length ? (
          consent.sent.map((item, index) => (
            <Text key={index} className="text-[12px] leading-[18px] text-ink">
              {t(HI_TYPE_LABEL[item.hiType] ?? item.hiType)}
              {item.visitDate ? ` · ${t('visit of {date}', { date: shortDate(item.visitDate) })}` : ''}
              {` · ${shortDate(item.sentAt)}`}
              {item.status === 'errored' ? ` · ${t('could not be sent')}` : ''}
            </Text>
          ))
        ) : (
          <Text className="text-[12px] leading-[18px] text-slate">{t('Nothing has been sent under this consent.')}</Text>
        )}
      </View>
    </View>
  );
}

/** Records this clinic asked other facilities for. */
function Requested({ request }: { request: RecordRequest }) {
  const { t } = useT();
  const types = (list: string[]) => list.map((type) => t(HI_TYPE_LABEL[type] ?? type)).join(', ');
  const [status, tone] = REQUEST_STATUS[request.status];
  return (
    <View className="gap-2 rounded-xl bg-sky-100 p-3">
      <View className="flex-row items-start gap-3">
        <View className="flex-1">
          <Text className="font-pj-bd text-[14px] leading-5 text-ink">{t('Asked by {name}', { name: request.requesterName })}</Text>
          <Text className="text-[12px] leading-[18px] text-slate">
            {request.branch ? `${request.branch} · ` : ''}
            {shortDate(request.createdAt)}
          </Text>
        </View>
        <Pill label={t(status)} tone={tone} />
      </View>
      <Text className="text-[12px] leading-[18px] text-ink">{types(request.hiTypes)}</Text>
      <Text className="text-[12px] leading-[18px] text-slate">
        {t('Visits from {from} to {to}', { from: shortDate(request.dateFrom), to: shortDate(request.dateTo) })}
      </Text>
      {request.status === 'awaiting_patient' ? (
        <Text className="text-[12px] leading-[18px] text-ink">{t('Open your ABHA app to approve or deny this request.')}</Text>
      ) : null}
      {request.facilities.length ? (
        <View className="gap-1 border-t border-line/40 pt-2">
          <Label>{t('FROM')}</Label>
          {request.facilities.map((facility) => (
            <Text key={facility.id} className="text-[12px] leading-[18px] text-ink">
              {facility.hipName ?? t('A facility on ABDM')}
              {` · ${t('{count} records received', { count: facility.records })}`}
              {facility.status === 'granted' && facility.eraseAt ? ` · ${t('deleted on {date}', { date: shortDate(facility.eraseAt) })}` : ''}
              {facility.status === 'revoked' || facility.status === 'expired' ? ` · ${t('ended, records deleted')}` : ''}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}

export default function AbhaSharingScreen() {
  const { t } = useT();
  const sharing = useRecordSharing();

  return (
    <Screen className="bg-sky-50" header={<AppHeader title={t('Record sharing')} subtitle={t('Through ABDM')} />} contentClassName="gap-4 pt-4 pb-6">
      <Text className="text-[14px] leading-5 text-slate">
        {t('Who your clinic sent your records to, and the records it asked other facilities for. You approve, deny or revoke each consent in your ABHA app.')}
      </Text>
      {!sharing.data ? (
        sharing.error ? <ErrorState message={sharing.error.message} onAction={sharing.reload} /> : <LoadingState />
      ) : !sharing.data.length ? (
        <EmptyState title={t('No clinic connected yet')} message={t('Connect your clinic record first; an ABHA is linked to a clinic record.')} actionLabel={t('Go back')} onAction={() => router.back()} />
      ) : (
        sharing.data.map((clinic) => (
          <View key={clinic.orgId} className={card}>
            <Text className="font-pj-bd text-[15px] leading-5 text-ink">{clinic.clinic}</Text>
            <View className="gap-2">
              <Label>{t('YOUR RECORDS SENT TO OTHERS')}</Label>
              {clinic.shared.length ? (
                clinic.shared.map((consent) => <Shared key={consent.id} consent={consent} />)
              ) : (
                <Text className="text-[12px] leading-[18px] text-slate">{t('No records have been shared from this clinic.')}</Text>
              )}
            </View>
            <View className="gap-2">
              <Label>{t('RECORDS THIS CLINIC ASKED FOR')}</Label>
              {clinic.requested.length ? (
                clinic.requested.map((request) => <Requested key={request.id} request={request} />)
              ) : (
                <Text className="text-[12px] leading-[18px] text-slate">{t('This clinic has not asked other facilities for your records.')}</Text>
              )}
            </View>
          </View>
        ))
      )}
    </Screen>
  );
}
