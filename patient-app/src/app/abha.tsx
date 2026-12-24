import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';

import { TextField } from '@/components/form/TextField';
import { AppHeader } from '@/components/layout/AppHeader';
import { Screen } from '@/components/layout/Screen';
import { Button } from '@/components/ui/Button';
import { Icon } from '@/components/ui/Icon';
import { Pill } from '@/components/ui/Pill';
import { EmptyState, ErrorState, LoadingState } from '@/components/ui/States';
import { Text } from '@/components/ui/Text';
import { useToast } from '@/components/ui/Toast';
import {
  digits,
  isAbhaAddress,
  isAbhaNumber,
  RESEND_LIMIT_MESSAGE,
  useAbhaRecords,
  type AbhaJourney,
  type AbhaRecord,
} from '@/features/abha/abha';
import { useT } from '@/i18n';
import { errorMessage } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useAccount, useSession } from '@/state/SessionState';

type Route = 'login_abha_number' | 'login_abha_address' | 'find_mobile';

const card = 'gap-3 rounded-2xl border border-line/40 bg-white p-4';
const OTP_STEPS = ['otp_sent', 'mobile_otp_sent'];

function useSecondTick() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function Choice({ checked, title, detail, onPress }: { checked: boolean; title: string; detail?: string; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={title}
      accessibilityState={{ checked }}
      onPress={onPress}
      className={cn('flex-row items-center gap-3 rounded-xl border p-3', checked ? 'border-black bg-sky-100' : 'border-line/40 bg-white')}>
      <View className="flex-1">
        <Text className="font-pj-sb text-[14px] leading-5 text-ink">{title}</Text>
        {detail ? <Text className="text-[12px] leading-[18px] text-slate">{detail}</Text> : null}
      </View>
      <View className={cn('size-5 items-center justify-center rounded-full border-2', checked ? 'border-black' : 'border-line')}>
        {checked ? <View className="size-2.5 rounded-full bg-black" /> : null}
      </View>
    </Pressable>
  );
}

function Problem({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <Text accessibilityRole="alert" className="text-[12px] leading-[18px] text-[#ba1a1a]">
      {text}
    </Text>
  );
}

/** Verifies the patient's ABHA for one clinic record, then links it to that record. */
function Journey({ record, onDone, onCancel }: { record: AbhaRecord; onDone: () => void; onCancel: () => void }) {
  const { t } = useT();
  const toast = useToast();
  const { call } = useSession();
  const accountMobile = digits(useAccount()?.mobile ?? '').slice(-10);
  const [route, setRoute] = useState<Route>('login_abha_number');
  const [abhaNumber, setAbhaNumber] = useState('');
  const [abhaAddress, setAbhaAddress] = useState('');
  const [mobile, setMobile] = useState(accountMobile);
  const [otp, setOtp] = useState('');
  const [picked, setPicked] = useState<number | null>(null);
  const [flow, setFlow] = useState<AbhaJourney | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const now = useSecondTick();

  const run = async (path: string, body?: unknown) => {
    setBusy(true);
    setProblem(null);
    try {
      const next = await call<AbhaJourney>(path, { method: 'POST', body });
      setFlow(next);
      setOtp('');
      return next;
    } catch (failure) {
      setProblem(errorMessage(failure));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const start = () => {
    setProblem(null);
    if (route === 'login_abha_number') {
      if (!isAbhaNumber(abhaNumber)) return setProblem(t('An ABHA number has 14 digits.'));
      return run('/v1/patient/abha/flows', { orgId: record.orgId, kind: route, abhaNumber: digits(abhaNumber), otpSystem: 'abdm' });
    }
    if (route === 'login_abha_address') {
      if (!isAbhaAddress(abhaAddress)) return setProblem(t('Enter the full ABHA address, for example name@abdm.'));
      return run('/v1/patient/abha/flows', { orgId: record.orgId, kind: route, abhaAddress: abhaAddress.trim() });
    }
    if (!/^\d{10}$/.test(mobile)) return setProblem(t('Please enter a valid mobile number.'));
    return run('/v1/patient/abha/flows', { orgId: record.orgId, kind: route, mobile });
  };

  const link = async () => {
    if (!flow) return;
    setBusy(true);
    setProblem(null);
    try {
      await call(`/v1/patient/abha/flows/${flow.id}/link`, { method: 'POST' });
      toast(t('ABHA linked to your record at {clinic}.', { clinic: record.clinic }));
      onDone();
    } catch (failure) {
      setProblem(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  const heading = (
    <View className="gap-1">
      <Text className="font-pj-bd text-[11px] leading-4 text-slate">{t('VERIFYING FOR')}</Text>
      <Text className="font-pj-bd text-[15px] leading-5 text-ink">
        {record.fullName} · {record.mrn}
      </Text>
      <Text className="text-[12px] leading-[18px] text-slate">{record.clinic}</Text>
    </View>
  );

  let body;
  if (!flow) {
    const routes: { id: Route; title: string; detail: string }[] = [
      { id: 'login_abha_number', title: t('My ABHA number'), detail: t('The 14-digit number on your ABHA card. An OTP goes to the mobile linked to your ABHA.') },
      { id: 'login_abha_address', title: t('My ABHA address'), detail: t('An address such as name@abdm.') },
      { id: 'find_mobile', title: t('Find my ABHA by mobile number'), detail: t('Lists the ABHAs on your mobile number before any OTP is sent.') },
    ];
    body = (
      <View className="gap-3">
        <View accessibilityRole="radiogroup" className="gap-2">
          {routes.map((option) => (
            <Choice key={option.id} checked={route === option.id} title={option.title} detail={option.detail} onPress={() => { setRoute(option.id); setProblem(null); }} />
          ))}
        </View>
        {route === 'login_abha_number' ? (
          <TextField label={t('ABHA number')} value={abhaNumber} onChangeText={setAbhaNumber} keyboardType="number-pad" placeholder="91-0000-0000-0000" maxLength={17} autoComplete="off" />
        ) : null}
        {route === 'login_abha_address' ? (
          <TextField label={t('ABHA address')} value={abhaAddress} onChangeText={setAbhaAddress} autoCapitalize="none" placeholder="name@abdm" autoComplete="off" />
        ) : null}
        {route === 'find_mobile' ? (
          <TextField label={t('Mobile number')} value={mobile} onChangeText={(value) => setMobile(digits(value))} keyboardType="number-pad" maxLength={10} leading={<Text className="font-pj-md text-[15px] text-ink">+91</Text>} />
        ) : null}
        <Problem text={problem} />
        <Button label={route === 'find_mobile' ? t('Search') : route === 'login_abha_address' ? t('Look up address') : t('Send OTP')} loading={busy} disabled={busy} onPress={start} />
      </View>
    );
  } else if (OTP_STEPS.includes(flow.step)) {
    const wait = flow.otp?.resendAvailableAt ? Math.max(0, Math.ceil((new Date(flow.otp.resendAvailableAt).getTime() - now) / 1000)) : 0;
    const resend = () => {
      // The third attempt calls nothing and shows ABDM's limit message.
      if (flow.otp && flow.otp.resendsLeft <= 0) return setProblem(t(RESEND_LIMIT_MESSAGE));
      return run(`/v1/patient/abha/flows/${flow.id}/resend`);
    };
    body = (
      <View className="gap-3">
        <Text className="text-[13px] leading-5 text-ink">
          {flow.maskedMobile ? t('OTP sent to mobile number ending with {mobile}', { mobile: flow.maskedMobile }) : (flow.message ?? t('OTP sent.'))}
        </Text>
        <TextField label={t('OTP')} value={otp} onChangeText={(value) => setOtp(digits(value))} keyboardType="number-pad" maxLength={6} autoComplete="sms-otp" textContentType="oneTimeCode" />
        <Problem text={problem} />
        <View className="flex-row items-center gap-3">
          <Button label={wait > 0 ? t('Resend OTP in {seconds}s', { seconds: wait }) : t('Resend OTP')} variant="outline" size="sm" disabled={busy || wait > 0} onPress={resend} />
          {flow.otp ? <Text className="flex-1 text-[12px] leading-[18px] text-slate">{t('{count} resends left', { count: flow.otp.resendsLeft })}</Text> : null}
        </View>
        <Button
          label={t('Verify OTP')}
          loading={busy}
          disabled={busy}
          onPress={() => (/^\d{6}$/.test(otp) ? run(`/v1/patient/abha/flows/${flow.id}/verify`, { otp }) : setProblem(t('Enter the 6-digit OTP.')))}
        />
      </View>
    );
  } else if (flow.step === 'choose_method') {
    body = (
      <View className="gap-2">
        {flow.methods.map((method) => (
          <Button
            key={method}
            variant="outline"
            label={method === 'abdm' ? t('OTP to the ABHA-linked mobile') : t('OTP to the Aadhaar-linked mobile')}
            disabled={busy}
            onPress={() => run(`/v1/patient/abha/flows/${flow.id}/otp`, { otpSystem: method })}
          />
        ))}
        <Problem text={problem} />
      </View>
    );
  } else if (flow.step === 'choose_account') {
    const byIndex = flow.kind === 'find_mobile';
    body = (
      <View className="gap-3">
        <Text className="text-[13px] leading-5 text-ink">{byIndex ? t('These ABHAs are on this mobile number. Choose yours; the OTP goes only to that one.') : t('More than one ABHA answered. Choose your own.')}</Text>
        <View accessibilityRole="radiogroup" className="gap-2">
          {flow.accounts.map((account) => (
            <Choice
              key={account.index}
              checked={picked === account.index}
              title={account.name ?? t('Name not shown')}
              detail={[account.abhaNumber, account.abhaAddress].filter(Boolean).join(' · ')}
              onPress={() => setPicked(account.index)}
            />
          ))}
        </View>
        <Problem text={problem} />
        <Button
          label={byIndex ? t('Send OTP') : t('Continue')}
          loading={busy}
          disabled={picked === null || busy}
          onPress={() => {
            const account = flow.accounts.find((item) => item.index === picked);
            if (!account) return;
            return byIndex ? run(`/v1/patient/abha/flows/${flow.id}/otp`, { index: account.index }) : run(`/v1/patient/abha/flows/${flow.id}/account`, { abhaNumber: account.abhaNumber });
          }}
        />
      </View>
    );
  } else if (flow.step === 'verified' && flow.profile) {
    const profile = flow.profile;
    body = (
      <View className="gap-3">
        <View className="gap-2 rounded-xl bg-sky-100 p-3">
          {[
            [t('ABHA number'), profile.abhaNumber ?? t('None (ABHA address only)')],
            [t('ABHA address'), profile.abhaAddress ?? '—'],
            [t('Name'), profile.name ?? '—'],
            [t('Mobile'), profile.mobile ? `+91 ${profile.mobile}` : '—'],
          ].map(([label, value]) => (
            <View key={label}>
              <Text className="font-pj-bd text-[10px] leading-[15px] text-slate">{label}</Text>
              <Text className="font-pj-sb text-[13px] leading-[18px] text-ink">{value}</Text>
            </View>
          ))}
          {profile.kycVerified === false ? <Pill label={t('Not KYC verified')} tone="amber" /> : null}
        </View>
        {flow.linked === 'this_record' ? (
          <Text className="text-[13px] leading-5 text-ink">{t('This ABHA is already linked to your record. Linking again adds any new ABHA address.')}</Text>
        ) : null}
        {!profile.abhaNumber ? (
          <Text className="text-[13px] leading-5 text-ink">{t('An ABHA address without an ABHA number cannot be linked to a clinic record.')}</Text>
        ) : (
          <Button label={t('Link to my record')} loading={busy} disabled={busy} onPress={link} />
        )}
        <Problem text={problem} />
      </View>
    );
  } else if (flow.step === 'not_found' || flow.step === 'no_method') {
    body = (
      <View className="gap-3">
        <Text className="text-[13px] leading-5 text-ink">
          {flow.step === 'no_method' ? t('This ABHA address offers no OTP sign-in. Try your ABHA number instead.') : (flow.message ?? t('No ABHA was found.'))}
        </Text>
        <Text className="text-[12px] leading-[18px] text-slate">{t('No ABHA yet? The clinic desk can create one with your Aadhaar.')}</Text>
      </View>
    );
  } else {
    body = <Text className="text-[13px] leading-5 text-ink">{t('This verification has ended. Start again.')}</Text>;
  }

  return (
    <View className={card}>
      {heading}
      {body}
      <Button label={flow ? t('Start again') : t('Cancel')} variant="soft" onPress={flow ? () => { setFlow(null); setProblem(null); } : onCancel} />
    </View>
  );
}

export default function AbhaScreen() {
  const { t } = useT();
  const records = useAbhaRecords();
  const [verifying, setVerifying] = useState<string | null>(null);
  const active = records.data?.find((record) => record.orgId === verifying) ?? null;

  return (
    <Screen className="bg-sky-50" header={<AppHeader title={t('ABHA (Health ID)')} subtitle={t('Ayushman Bharat Health Account')} />} contentClassName="gap-4 pt-4 pb-6">
      <Text className="text-[14px] leading-5 text-slate">
        {t('Link the ABHA you already have to your record at each clinic. You verify it with an OTP from ABDM; ClinicOS keeps only the ABHA number and address.')}
      </Text>
      {active ? (
        <Journey
          key={active.orgId}
          record={active}
          onCancel={() => setVerifying(null)}
          onDone={() => {
            setVerifying(null);
            records.reload();
          }}
        />
      ) : null}
      {!records.data ? (
        records.error ? <ErrorState message={records.error.message} onAction={records.reload} /> : <LoadingState />
      ) : !records.data.length ? (
        <EmptyState title={t('No clinic connected yet')} message={t('Connect your clinic record first; an ABHA is linked to a clinic record.')} actionLabel={t('Go back')} onAction={() => router.back()} />
      ) : (
        records.data.map((record) => (
          <View key={record.orgId} className={card}>
            <View className="flex-row items-center gap-3">
              <View className="size-10 items-center justify-center rounded-xl bg-sky-100">
                <Icon name="abha-link" />
              </View>
              <View className="flex-1">
                <Text className="font-pj-bd text-[15px] leading-5 text-ink">{record.clinic}</Text>
                <Text className="text-[12px] leading-[18px] text-slate">
                  {record.fullName} · {record.mrn}
                </Text>
              </View>
              <Pill label={record.abha ? t('Verified') : t('Not linked')} tone={record.abha ? 'mint' : 'sky'} />
            </View>
            {record.abha ? (
              <View className="gap-0.5 rounded-xl bg-sky-100 p-3">
                <Text className="font-pj-bd text-[14px] leading-5 text-ink">{record.abha.abhaNumber}</Text>
                <Text className="text-[12px] leading-[18px] text-slate">{record.abha.abhaAddress ?? t('No ABHA address')}</Text>
              </View>
            ) : null}
            {verifying !== record.orgId ? (
              <Button label={record.abha ? t('Verify again') : t('Verify and link my ABHA')} variant={record.abha ? 'outline' : 'primary'} onPress={() => setVerifying(record.orgId)} />
            ) : null}
          </View>
        ))
      )}
      {records.data?.some((record) => record.abha) ? (
        <Button label={t('Who has seen my records')} variant="outline" onPress={() => router.push('/abha-sharing')} />
      ) : null}
      <Text className="text-[12px] leading-[18px] text-slate">
        {t('To remove an ABHA from a record, ask the clinic desk. Creating a new ABHA needs Aadhaar and is done at the clinic.')}
      </Text>
    </Screen>
  );
}
