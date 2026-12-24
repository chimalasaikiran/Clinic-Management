import { Image } from 'expo-image';
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState, type ReactNode } from 'react';
import { Pressable, View } from 'react-native';

import { TextField } from '@/components/form/TextField';
import { Screen } from '@/components/layout/Screen';
import { LoadingState } from '@/components/ui/States';
import { Text } from '@/components/ui/Text';
import { useToast } from '@/components/ui/Toast';
import {
  AADHAAR_INVALID,
  abhaAddressRules,
  ALREADY_LINKED,
  birthText,
  CLOSED_CODES,
  digits,
  GENDER_TEXT,
  isAadhaar,
  isAbhaAddress,
  isAbhaNumber,
  isMobile,
  isOtp,
  maskAadhaar,
  METHOD_TEXT,
  MOBILE_INVALID,
  RESEND_LIMIT_MESSAGE,
  shortDate,
  type AbhaConsent,
  type AbhaFlow,
  type AbhaKind,
  type ConsentAnswer,
} from '@/features/reception/abha';
import type { Patient } from '@/features/reception/desk';
import { ActionButton, Box, Chip, Glyph, ProfileButton, ReceptionHeader } from '@/features/reception/ui';
import { useResource } from '@/hooks/useResource';
import { API_URL, ApiError, errorMessage } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useSession } from '@/state/SessionState';
import colors from '@/theme/colors';

const ROUTES: { id: AbhaKind; title: string; detail: string }[] = [
  { id: 'create_aadhaar', title: 'Create a new ABHA with Aadhaar', detail: 'For a patient who has no ABHA. An OTP goes to the mobile linked to their Aadhaar.' },
  { id: 'login_aadhaar', title: 'Find the ABHA on an Aadhaar number', detail: 'An OTP goes to the Aadhaar-linked mobile; every ABHA on that Aadhaar is shown.' },
  { id: 'login_abha_number', title: 'Verify an ABHA number', detail: 'The patient tells you their 14-digit ABHA number.' },
  { id: 'login_abha_address', title: 'Verify an ABHA address', detail: 'The patient tells you an address such as name@abdm.' },
  { id: 'find_mobile', title: 'Find a forgotten ABHA by mobile number', detail: 'Lists the ABHAs on the patient’s mobile before any OTP is sent.' },
];
const OTP_STEPS = ['otp_sent', 'mobile_otp_sent', 'update_otp_sent'];
const ENDED: Record<string, string> = {
  completed: 'This ABHA is now linked.',
  replaced: 'This journey continued as an ABHA creation.',
  failed: 'ABDM did not complete this request.',
};
const field = 'border-sky-100 bg-sky-100';

type Runner = {
  busy: boolean;
  error: ApiError | Error | null;
  run: (action: () => Promise<unknown>) => Promise<unknown>;
};

/** Runs one ABHA call at a time, keeping the newest journey and ABDM's message as it came. */
function useRunner(setFlow: (flow: AbhaFlow) => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | Error | null>(null);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      const result = await action();
      const flow = result as Partial<AbhaFlow> | null;
      if (flow?.id && flow.step) setFlow(flow as AbhaFlow);
      return result;
    } catch (failure) {
      setError(failure instanceof Error ? failure : new Error(errorMessage(failure)));
      return null;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, setError, run };
}

function Problem({ text }: { text?: string | null }) {
  if (!text) return null;
  return (
    <Text accessibilityRole="alert" className="text-[12px] leading-4 text-danger">
      {text}
    </Text>
  );
}

const ErrorLine = ({ error }: { error: Runner['error'] }) => <Problem text={error ? errorMessage(error) : null} />;

function Notice({ tone = 'sky', title, children, action }: { tone?: 'sky' | 'amber' | 'mint'; title?: string; children: ReactNode; action?: ReactNode }) {
  const box = tone === 'amber' ? 'bg-[#fffbeb]' : tone === 'mint' ? 'bg-mint' : 'bg-sky-100';
  return (
    <View className={cn('gap-1.5 rounded-xl p-3', box)}>
      {title ? <Text className={cn('font-pj-bd text-[13px] leading-[18px]', tone === 'amber' ? 'text-[#b45309]' : 'text-ink')}>{title}</Text> : null}
      {typeof children === 'string' ? <Text className="text-[12px] leading-[17px] text-ink">{children}</Text> : children}
      {action}
    </View>
  );
}

function Choice({ checked, title, detail, onPress }: { checked: boolean; title: string; detail?: string; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={title}
      accessibilityState={{ checked }}
      onPress={onPress}
      className={cn('flex-row items-center gap-3 rounded-xl p-3', checked ? 'bg-mint' : 'bg-sky-100')}>
      <View className="flex-1">
        <Text className="font-pj-sb text-[14px] leading-5 text-ink">{title}</Text>
        {detail ? <Text className="text-[12px] leading-[17px] text-slate">{detail}</Text> : null}
      </View>
      <Glyph name={checked ? 'check-circle' : 'radio-button-unchecked'} color={checked ? '#000000' : colors.line} size={20} />
    </Pressable>
  );
}

function Tick({ checked, onPress, label, children, disabled }: { checked: boolean; onPress: () => void; label: string; children: ReactNode; disabled?: boolean }) {
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={label}
      accessibilityState={{ checked, disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      className={cn('flex-row gap-2.5', disabled && 'opacity-50')}>
      <Glyph name={checked ? 'check-box' : 'check-box-outline-blank'} size={22} color={checked ? '#000000' : colors.slate} />
      <View className="flex-1">{children}</View>
    </Pressable>
  );
}

// ─── Consent, read to the patient word for word before the Aadhaar number is sent ───

function ConsentStep({ beneficiary, busy, actionLabel, onBack, onAgree }: { beneficiary: string; busy: boolean; actionLabel: string; onBack: () => void; onAgree: (answer: ConsentAnswer) => void }) {
  const text = useResource<AbhaConsent>('/v1/abha/consent');
  const [terms, setTerms] = useState(false);
  const [ticks, setTicks] = useState<Record<string, boolean>>({});
  const [worker, setWorker] = useState(false);
  const [patientOk, setPatientOk] = useState(false);
  if (!text.data) return text.error ? <Problem text={text.error.message} /> : <LoadingState label="Loading the consent text…" />;
  const consent = text.data;
  const ready = terms && consent.declarations.filter((item) => item.required).every((item) => ticks[item.id]) && worker && patientOk && !!beneficiary;

  return (
    <View className="gap-3">
      <Text className="font-pj-bd text-[13px] leading-[18px] text-ink">Terms and conditions</Text>
      <View className="rounded-xl border border-sky-150 bg-white p-3">
        <Text className="text-[12px] leading-[18px] text-slate">{consent.terms}</Text>
      </View>
      <Tick checked={terms} onPress={() => setTerms(!terms)} label="I agree">
        <Text className="font-pj-sb text-[13px] leading-[19px] text-ink">I agree</Text>
      </Tick>
      <Text className="font-pj-bd text-[13px] leading-[18px] text-ink">Declarations</Text>
      {consent.declarations.map((item) => (
        <Tick key={item.id} checked={!!ticks[item.id]} disabled={!item.required} onPress={() => setTicks({ ...ticks, [item.id]: !ticks[item.id] })} label={item.text}>
          <Text className="text-[12px] leading-[18px] text-ink">{item.text}</Text>
          {!item.required ? <Text className="text-[11px] leading-4 text-slate">Not offered here: ABHA is created with Aadhaar only.</Text> : null}
        </Tick>
      ))}
      <Text className="font-pj-bd text-[13px] leading-[18px] text-ink">Confirmations</Text>
      <Tick checked={worker} onPress={() => setWorker(!worker)} label="Healthcare worker confirmation">
        <Text className="text-[12px] leading-[18px] text-ink">{consent.workerConfirmation.replace('{worker}', consent.worker)}</Text>
      </Tick>
      {beneficiary ? (
        <Tick checked={patientOk} onPress={() => setPatientOk(!patientOk)} label="Beneficiary confirmation">
          <Text className="text-[12px] leading-[18px] text-ink">{consent.beneficiaryConfirmation.replace('{beneficiary}', beneficiary)}</Text>
        </Tick>
      ) : (
        <Notice tone="amber">Enter the patient’s name on the registration form first; the consent names them.</Notice>
      )}
      <View className="flex-row gap-2">
        <ActionButton label="Back" tone="white" disabled={busy} onPress={onBack} />
        <ActionButton
          label={busy ? 'Sending…' : actionLabel}
          tone="dark"
          className="flex-1"
          disabled={!ready || busy}
          onPress={() =>
            onAgree({
              agreedToTerms: terms,
              declarations: Object.fromEntries(consent.declarations.map((item) => [item.id, !!ticks[item.id]])),
              workerConfirmed: worker,
              beneficiaryConfirmed: patientOk,
              language: 'en',
              beneficiaryName: beneficiary,
            })
          }
        />
      </View>
    </View>
  );
}

// ─── Start ───

function StartStep({ initialRoute, beneficiary, mobileOnFile, patientId, runner }: { initialRoute: AbhaKind; beneficiary: string; mobileOnFile: string; patientId: string | null; runner: Runner }) {
  const { call } = useSession();
  const [route, setRoute] = useState<AbhaKind>(initialRoute);
  const [aadhaar, setAadhaar] = useState('');
  const [abhaNumber, setAbhaNumber] = useState('');
  const [otpSystem, setOtpSystem] = useState<'abdm' | 'aadhaar'>('abdm');
  const [abhaAddress, setAbhaAddress] = useState('');
  const [mobile, setMobile] = useState(mobileOnFile);
  const [problem, setProblem] = useState<string | null>(null);
  const [consenting, setConsenting] = useState(false);
  const { busy, error, run } = runner;

  const start = (body: Record<string, unknown>) =>
    run(async () => {
      const flow = await call<AbhaFlow>('/v1/abha/flows', { method: 'POST', body: { patientId, ...body } });
      setAadhaar('');
      return flow;
    });

  const proceed = () => {
    setProblem(null);
    if (route === 'create_aadhaar' || route === 'login_aadhaar') {
      // Anything but 12 digits is refused on the screen, and no call is sent.
      if (!isAadhaar(aadhaar)) return setProblem(AADHAAR_INVALID);
      if (route === 'create_aadhaar') return setConsenting(true);
      return start({ kind: 'login_aadhaar', aadhaar });
    }
    if (route === 'login_abha_number') {
      if (!isAbhaNumber(abhaNumber)) return setProblem('An ABHA number has 14 digits.');
      return start({ kind: route, abhaNumber: digits(abhaNumber), otpSystem });
    }
    if (route === 'login_abha_address') {
      if (!isAbhaAddress(abhaAddress)) return setProblem('Enter the full ABHA address, for example name@abdm.');
      return start({ kind: route, abhaAddress: abhaAddress.trim() });
    }
    if (!isMobile(mobile)) return setProblem(MOBILE_INVALID);
    return start({ kind: 'find_mobile', mobile });
  };

  if (consenting) {
    return (
      <View className="gap-3">
        <Text className="text-[12px] leading-[17px] text-slate">
          Aadhaar {maskAadhaar(aadhaar)}. Read the consent to the patient. Nothing is sent to ABDM until it is recorded.
        </Text>
        <ConsentStep beneficiary={beneficiary} busy={busy} actionLabel="Agree and send OTP" onBack={() => setConsenting(false)} onAgree={(consent) => start({ kind: 'create_aadhaar', aadhaar, consent })} />
        <ErrorLine error={error} />
      </View>
    );
  }

  const label = busy ? 'Please wait…' : route === 'create_aadhaar' ? 'Continue to consent' : route === 'find_mobile' ? 'Search' : route === 'login_abha_address' ? 'Look up address' : 'Send OTP';
  return (
    <View className="gap-3">
      <Text className="font-pj-bd text-[13px] leading-[18px] text-ink">What would you like to do?</Text>
      <View accessibilityRole="radiogroup" className="gap-2">
        {ROUTES.map((option) => (
          <Choice
            key={option.id}
            checked={route === option.id}
            title={option.title}
            detail={option.detail}
            onPress={() => {
              setRoute(option.id);
              setProblem(null);
            }}
          />
        ))}
      </View>
      {route === 'create_aadhaar' || route === 'login_aadhaar' ? (
        <View className="gap-1">
          <TextField
            label="Aadhaar number"
            value={aadhaar}
            onChangeText={(value) => setAadhaar(digits(value))}
            secureTextEntry
            keyboardType="number-pad"
            autoComplete="off"
            maxLength={12}
            boxClassName={field}
            hint="12 digits. ClinicOS sends it to ABDM encrypted and never stores it."
          />
          {aadhaar.length >= 4 ? <Text className="font-pj-md text-[12px] leading-4 text-slate">{maskAadhaar(aadhaar)}</Text> : null}
        </View>
      ) : null}
      {route === 'login_abha_number' ? (
        <>
          <TextField label="ABHA number" value={abhaNumber} onChangeText={setAbhaNumber} keyboardType="number-pad" autoComplete="off" placeholder="91-0000-0000-0000" maxLength={17} boxClassName={field} />
          <Text className="font-pj-sb text-[13px] leading-4 text-ink">Send the OTP to</Text>
          <View accessibilityRole="radiogroup" className="gap-2">
            {(['abdm', 'aadhaar'] as const).map((value) => (
              <Choice key={value} checked={otpSystem === value} title={METHOD_TEXT[value]} onPress={() => setOtpSystem(value)} />
            ))}
          </View>
        </>
      ) : null}
      {route === 'login_abha_address' ? (
        <TextField label="ABHA address" value={abhaAddress} onChangeText={setAbhaAddress} autoCapitalize="none" autoComplete="off" placeholder="name@abdm" boxClassName={field} />
      ) : null}
      {route === 'find_mobile' ? (
        <TextField
          label="Mobile number"
          leading={<Text className="font-pj-md text-[15px] leading-5 text-ink">+91</Text>}
          value={mobile}
          onChangeText={(value) => setMobile(digits(value))}
          keyboardType="number-pad"
          maxLength={10}
          boxClassName={field}
        />
      ) : null}
      <Problem text={problem} />
      <ErrorLine error={error} />
      <ActionButton large tone="dark" label={label} disabled={busy} onPress={proceed} />
    </View>
  );
}

// ─── OTP: 60 seconds before a resend, two resends ───

function useSecondTick() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function OtpStep({ flow, mobileOnFile, runner }: { flow: AbhaFlow; mobileOnFile: string; runner: Runner }) {
  const { call } = useSession();
  const [otp, setOtp] = useState('');
  const [mobile, setMobile] = useState(mobileOnFile);
  const [problem, setProblem] = useState<string | null>(null);
  const now = useSecondTick();
  const { busy, error, run } = runner;
  const askMobile = flow.kind === 'create_aadhaar' && flow.step === 'otp_sent';
  const wait = flow.otp?.resendAvailableAt ? Math.max(0, Math.ceil((new Date(flow.otp.resendAvailableAt).getTime() - now) / 1000)) : 0;
  const sentTo = flow.message && /ending/i.test(flow.message) ? flow.message : flow.maskedMobile ? `OTP sent to mobile number ending with ${flow.maskedMobile}` : flow.message;

  const verify = () => {
    setProblem(null);
    if (!isOtp(otp)) return setProblem('Enter the 6-digit OTP.');
    if (askMobile && !isMobile(mobile)) return setProblem(MOBILE_INVALID);
    return run(async () => {
      const next = await call<AbhaFlow>(`/v1/abha/flows/${flow.id}/verify`, { method: 'POST', body: askMobile ? { otp, mobile } : { otp } });
      setOtp('');
      return next;
    });
  };
  const resend = () => {
    setProblem(null);
    // The third attempt calls nothing and shows the message the ABDM test cases quote.
    if (flow.otp && flow.otp.resendsLeft <= 0) return setProblem(RESEND_LIMIT_MESSAGE);
    return run(() => call<AbhaFlow>(`/v1/abha/flows/${flow.id}/resend`, { method: 'POST' }));
  };

  return (
    <View className="gap-3">
      {sentTo ? <Notice tone="mint">{sentTo}</Notice> : null}
      {flow.step === 'mobile_otp_sent' ? (
        <Text className="text-[12px] leading-[17px] text-slate">The communication mobile ending {flow.enrolMobileLast4} is not the Aadhaar-linked one, so it is verified with its own OTP.</Text>
      ) : null}
      {flow.step === 'update_otp_sent' ? (
        <Text className="text-[12px] leading-[17px] text-slate">Enter the OTP sent to the new mobile ending {flow.mobileUpdate?.last4} to update the ABHA.</Text>
      ) : null}
      <TextField label="OTP" value={otp} onChangeText={(value) => setOtp(digits(value))} keyboardType="number-pad" autoComplete="sms-otp" textContentType="oneTimeCode" maxLength={6} boxClassName={field} />
      {askMobile ? (
        <TextField
          label="Mobile number for ABHA communication"
          leading={<Text className="font-pj-md text-[15px] leading-5 text-ink">+91</Text>}
          value={mobile}
          onChangeText={(value) => setMobile(digits(value))}
          keyboardType="number-pad"
          maxLength={10}
          boxClassName={field}
          hint="If this is not the Aadhaar-linked mobile, it gets its own OTP next."
        />
      ) : null}
      <Problem text={problem} />
      <ErrorLine error={error} />
      <View className="flex-row items-center gap-2">
        <ActionButton label={wait > 0 ? `Resend OTP in ${wait}s` : 'Resend OTP'} tone="white" disabled={busy || wait > 0} onPress={resend} />
        {flow.otp ? (
          <Text className="flex-1 text-[12px] leading-4 text-slate">
            {flow.otp.resendsLeft} resend{flow.otp.resendsLeft === 1 ? '' : 's'} left
          </Text>
        ) : (
          <View className="flex-1" />
        )}
      </View>
      <ActionButton large tone="dark" label={busy ? 'Verifying…' : 'Verify OTP'} disabled={busy} onPress={verify} />
    </View>
  );
}

// ─── Choices before an OTP ───

function ChooseStep({ flow, runner }: { flow: AbhaFlow; runner: Runner }) {
  const { call } = useSession();
  const [picked, setPicked] = useState<string | number | null>(null);
  const { busy, error, run } = runner;
  if (flow.step === 'choose_method') {
    return (
      <View className="gap-2">
        <Text className="text-[12px] leading-[17px] text-slate">{`This ABHA address offers ${flow.methods.length === 1 ? 'one way' : 'these ways'} to sign in.`}</Text>
        {flow.methods.map((method) => (
          <ActionButton key={method} label={METHOD_TEXT[method]} tone="white" disabled={busy} onPress={() => run(() => call<AbhaFlow>(`/v1/abha/flows/${flow.id}/otp`, { method: 'POST', body: { otpSystem: method } }))} />
        ))}
        <ErrorLine error={error} />
      </View>
    );
  }
  // Find by mobile lists ABHAs by index and sends the OTP to the one chosen; a verification with several accounts asks
  // which one to continue with.
  const byIndex = flow.kind === 'find_mobile';
  const keyOf = (account: AbhaFlow['accounts'][number]) => (byIndex ? account.index : (account.abhaNumber ?? ''));
  const next = () =>
    run(() =>
      byIndex
        ? call<AbhaFlow>(`/v1/abha/flows/${flow.id}/otp`, { method: 'POST', body: { index: picked } })
        : call<AbhaFlow>(`/v1/abha/flows/${flow.id}/account`, { method: 'POST', body: { abhaNumber: picked } }),
    );
  return (
    <View className="gap-3">
      <Text className="text-[12px] leading-[17px] text-slate">
        {byIndex ? 'These ABHAs are on this mobile number. Ask the patient which one is theirs; the OTP goes only to that one.' : 'More than one ABHA answered. Choose the patient’s own.'}
      </Text>
      <View accessibilityRole="radiogroup" className="gap-2">
        {flow.accounts.map((account) => (
          <Choice
            key={String(keyOf(account))}
            checked={picked === keyOf(account)}
            title={account.name ?? 'Name not shown'}
            detail={[account.abhaNumber, account.abhaAddress, account.gender && GENDER_TEXT[account.gender]].filter(Boolean).join(' · ')}
            onPress={() => setPicked(keyOf(account))}
          />
        ))}
      </View>
      <ErrorLine error={error} />
      <ActionButton large tone="dark" label={byIndex ? 'Send OTP' : 'Continue'} disabled={picked === null || busy} onPress={next} />
    </View>
  );
}

// ─── Creation: the ABHA address ───

function AddressStep({ flow, runner }: { flow: AbhaFlow; runner: Runner }) {
  const { call } = useSession();
  const list = useResource<{ suggestions: string[] }>(`/v1/abha/flows/${flow.id}/address-suggestions`);
  const [chosen, setChosen] = useState('');
  const [own, setOwn] = useState('');
  const { busy, error, run } = runner;
  const rules = abhaAddressRules(own);
  const existing = flow.profile?.abhaAddress;
  const value = own || chosen;
  const save = (abhaAddress: string | null) => run(() => call<AbhaFlow>(`/v1/abha/flows/${flow.id}/address`, { method: 'POST', body: { abhaAddress } }));

  return (
    <View className="gap-3">
      <Notice tone="mint" title={flow.isNew === false ? 'This Aadhaar already has an ABHA' : 'ABHA number created'}>
        {`ABHA number ${flow.profile?.abhaNumber ?? ''}. ${existing ? `It already has the address ${existing}; you can keep it or add another.` : 'Now choose an ABHA address.'}`}
      </Notice>
      {!list.data ? (
        list.error ? <Problem text={list.error.message} /> : <LoadingState label="Loading suggestions…" />
      ) : (
        <>
          <Text className="font-pj-bd text-[13px] leading-[18px] text-ink">Suggested addresses</Text>
          {list.data.suggestions.length ? (
            <View accessibilityRole="radiogroup" className="gap-2">
              {list.data.suggestions.map((suggestion) => (
                <Choice
                  key={suggestion}
                  checked={!own && chosen === suggestion}
                  title={suggestion}
                  onPress={() => {
                    setChosen(suggestion);
                    setOwn('');
                  }}
                />
              ))}
            </View>
          ) : (
            <Text className="text-[12px] leading-[17px] text-slate">ABDM offered no suggestions. Enter one below.</Text>
          )}
        </>
      )}
      <TextField
        label="Or the patient’s own address"
        value={own}
        onChangeText={(text) => setOwn(text.trim())}
        autoCapitalize="none"
        autoComplete="off"
        maxLength={18}
        boxClassName={field}
        hint="ABDM adds the @abdm (or @sbx) ending."
      />
      <View accessibilityLabel="ABHA address rules" className="gap-1">
        {rules.map((rule) => (
          <View key={rule.id} className="flex-row items-center gap-1.5">
            <Glyph name={own && rule.ok ? 'check-circle' : 'radio-button-unchecked'} size={14} color={own ? (rule.ok ? '#047857' : '#93000a') : colors.slate} />
            <Text className={cn('flex-1 text-[12px] leading-4', own ? (rule.ok ? 'text-[#047857]' : 'text-danger') : 'text-slate')}>{rule.label}</Text>
          </View>
        ))}
      </View>
      <ErrorLine error={error} />
      {existing ? <ActionButton label={`Continue with ${existing}`} tone="white" disabled={busy} onPress={() => save(null)} /> : null}
      <ActionButton large tone="dark" label={busy ? 'Saving…' : 'Create address'} disabled={!value || (!!own && !rules.every((rule) => rule.ok)) || busy} onPress={() => save(value)} />
    </View>
  );
}

// ─── Verified ───

type Comparable = { fullName: string; gender: string; dateOfBirth: string; mobile: string };

function Compare({ flow, record, label }: { flow: AbhaFlow; record: Comparable; label: string }) {
  const profile = flow.profile!;
  const rows: [string, string | null, string | null][] = [
    ['Name', profile.name, record.fullName],
    ['Gender', profile.gender ? GENDER_TEXT[profile.gender] : null, GENDER_TEXT[record.gender as keyof typeof GENDER_TEXT] ?? record.gender],
    ['Date of birth', profile.dateOfBirth || profile.yearOfBirth ? birthText(profile) : null, record.dateOfBirth ? shortDate(record.dateOfBirth) : null],
    ['Mobile', profile.mobile, record.mobile],
  ];
  return (
    <View className="overflow-hidden rounded-xl border border-sky-150">
      <View className="flex-row bg-sky-100 px-3 py-2">
        <Text className="w-[28%] font-pj-bd text-[10px] leading-[15px] text-slate" />
        <Text className="flex-1 font-pj-bd text-[10px] leading-[15px] text-slate">ABHA</Text>
        <Text className="flex-1 font-pj-bd text-[10px] leading-[15px] text-slate">{label.toUpperCase()}</Text>
      </View>
      {rows.map(([name, left, right]) => {
        const differs = !!left && !!right && left.toLowerCase() !== right.toLowerCase();
        return (
          <View key={name} className={cn('flex-row border-t border-sky-100 px-3 py-2', differs && 'bg-[#fffbeb]')}>
            <Text className="w-[28%] font-pj-sb text-[12px] leading-4 text-slate">{name}</Text>
            <Text className="flex-1 text-[12px] leading-4 text-ink">{left || '—'}</Text>
            <Text className="flex-1 text-[12px] leading-4 text-ink">{right || '—'}</Text>
          </View>
        );
      })}
    </View>
  );
}

function ProfileCard({ flow }: { flow: AbhaFlow }) {
  const profile = flow.profile!;
  const facts: [string, string][] = [
    ['ABHA number', profile.abhaNumber ?? 'None (ABHA address only)'],
    ['ABHA address', profile.abhaAddress ?? '—'],
    ['Name', profile.name ?? '—'],
    ['Gender', profile.gender ? GENDER_TEXT[profile.gender] : '—'],
    ['Date of birth', birthText(profile)],
    ['Mobile', profile.mobile ? `+91 ${profile.mobile}` : '—'],
    ['Address', [profile.addressLine, profile.district, profile.state, profile.pinCode].filter(Boolean).join(', ') || '—'],
  ];
  return (
    <View className="gap-3 rounded-xl bg-sky-100 p-3">
      <View className="flex-row items-center gap-3">
        {profile.photo ? <Image source={{ uri: `data:image/jpeg;base64,${profile.photo}` }} style={{ width: 56, height: 56, borderRadius: 8 }} contentFit="cover" accessibilityIgnoresInvertColors /> : null}
        <View className="flex-1 gap-1">
          <Text className="font-pj-bd text-[16px] leading-[22px] text-ink">{profile.name ?? 'Name not given'}</Text>
          {profile.kycVerified ? <Chip label="KYC verified" tone="green" /> : profile.kycVerified === false ? <Chip label="Not KYC verified" tone="amber" /> : null}
        </View>
      </View>
      {facts.map(([label, value]) => (
        <View key={label}>
          <Text className="font-pj-bd text-[10px] leading-[15px] text-slate">{label.toUpperCase()}</Text>
          <Text className="text-[13px] leading-[18px] text-ink">{value}</Text>
        </View>
      ))}
    </View>
  );
}

/** The ABHA card, fetched with the staff sign-in. ABDM sends a picture; anything else is pointed to the admin panel. */
function Card({ flowId }: { flowId: string }) {
  const { authorization, orgId } = useSession();
  const [failed, setFailed] = useState(false);
  if (failed) {
    return <Notice tone="amber">The card could not be shown on this phone. Open the patient in the admin panel to view or download it.</Notice>;
  }
  return (
    <Image
      source={{ uri: `${API_URL}/v1/abha/flows/${flowId}/card`, headers: { ...authorization(), ...(orgId ? { 'X-Org-Id': orgId } : {}) } }}
      style={{ width: '100%', aspectRatio: 1.6, borderRadius: 12 }}
      contentFit="contain"
      cachePolicy="none"
      accessibilityLabel="ABHA card"
      onError={() => setFailed(true)}
    />
  );
}

function MobileOffer({ flow, recordMobile, runner }: { flow: AbhaFlow; recordMobile: string | null; runner: Runner }) {
  const { call } = useSession();
  const [declined, setDeclined] = useState(false);
  const { busy, run } = runner;
  const profile = flow.profile!;
  if (flow.mobileUpdate?.verified) return <Notice tone="mint">{`The ABHA’s mobile is now the one ending ${flow.mobileUpdate.last4}.`}</Notice>;
  if (!recordMobile || !profile.mobile || recordMobile === profile.mobile || declined) return null;
  if (flow.kind === 'login_abha_address') {
    return <Notice>The ABHA’s mobile differs from this record’s. ABDM offers no way to update it from an ABHA address sign-in; the patient can change it in their ABHA app.</Notice>;
  }
  return (
    <Notice
      tone="amber"
      title="The mobile on the ABHA differs from this record’s"
      action={
        <View className="flex-row gap-2">
          <ActionButton label="No" tone="white" onPress={() => setDeclined(true)} />
          <ActionButton
            label="Yes, update"
            tone="dark"
            disabled={busy}
            onPress={() => run(() => call<AbhaFlow>(`/v1/abha/flows/${flow.id}/mobile-update/otp`, { method: 'POST', body: { mobile: recordMobile } }))}
          />
        </View>
      }>
      {`Update the ABHA’s mobile to +91 ${recordMobile}? An OTP goes to that number.`}
    </Notice>
  );
}

function VerifiedStep({ flow, patient, recordMobile, fromRegister, runner }: { flow: AbhaFlow; patient: Patient | null; recordMobile: string | null; fromRegister: boolean; runner: Runner }) {
  const { call, can } = useSession();
  const toast = useToast();
  const [showCard, setShowCard] = useState(false);
  const { busy, error, run } = runner;
  const profile = flow.profile!;
  const noCard = flow.kind === 'login_abha_address' && !profile.abhaNumber;
  const elsewhere = flow.linkedTo && flow.linkedTo.id !== patient?.id ? flow.linkedTo : null;

  const link = (patientId: string) =>
    run(async () => {
      await call(`/v1/abha/flows/${flow.id}/link`, { method: 'POST', body: { patientId } });
      toast('ABHA linked to the record.');
      if (patient) router.back();
      else router.replace(`/reception/patient/${patientId}`);
      return null;
    });
  const useForRegistration = () => {
    const target = { pathname: '/reception/register' as const, params: { abhaFlow: flow.id } };
    // Back to the form the desk was filling in, which keeps what was typed; otherwise a fresh form.
    if (fromRegister) router.dismissTo(target);
    else router.replace(target);
  };

  return (
    <View className="gap-3">
      <ProfileCard flow={flow} />
      {noCard ? (
        <Text className="text-[12px] leading-[17px] text-slate">This ABHA address has no KYC-verified ABHA number, so ABDM issues no ABHA card for it.</Text>
      ) : showCard ? (
        <Card flowId={flow.id} />
      ) : (
        <ActionButton label="Show the ABHA card" icon="badge" tone="white" onPress={() => setShowCard(true)} />
      )}
      <MobileOffer flow={flow} recordMobile={recordMobile} runner={runner} />

      {elsewhere ? (
        // One ABHA, one record: an ABHA already linked elsewhere opens a comparison, never a second registration.
        <View className="gap-3">
          <Notice tone="amber" title={ALREADY_LINKED}>{`${elsewhere.fullName} · ${elsewhere.mrn}`}</Notice>
          <Compare flow={flow} record={elsewhere} label={`Record ${elsewhere.mrn}`} />
          <ActionButton large tone="dark" label={`Open ${elsewhere.mrn}`} onPress={() => router.replace(`/reception/patient/${elsewhere.id}`)} />
        </View>
      ) : !profile.abhaNumber ? (
        <Notice>An ABHA address without an ABHA number cannot be linked to a patient record.</Notice>
      ) : patient ? (
        <View className="gap-3">
          <Compare flow={flow} record={patient} label="This record" />
          {can('patients.edit') ? (
            <ActionButton large tone="dark" label={flow.linkedTo ? 'Update the link' : 'Link to this record'} disabled={busy} onPress={() => link(patient.id)} />
          ) : (
            <Text className="text-[12px] leading-[17px] text-slate">Linking needs permission to edit patients.</Text>
          )}
        </View>
      ) : (
        <View className="gap-3">
          {flow.matches.length ? (
            <View className="gap-2">
              <Text className="font-pj-bd text-[13px] leading-[18px] text-ink">Records with the same mobile</Text>
              {flow.matches.map((match) => (
                <View key={match.id} className="gap-2 rounded-xl bg-sky-100 p-3">
                  <Text className="text-[12px] leading-[17px] text-ink">
                    {match.fullName} · {match.mrn} · {GENDER_TEXT[match.gender]} · {shortDate(match.dateOfBirth)}
                  </Text>
                  {can('patients.edit') ? <ActionButton label="Link ABHA to this record" tone="white" disabled={busy} onPress={() => link(match.id)} /> : null}
                </View>
              ))}
            </View>
          ) : null}
          {can('patients.create') ? <ActionButton large tone="dark" label="Use for a new registration" iconRight="arrow-forward" onPress={useForRegistration} /> : null}
        </View>
      )}
      <ErrorLine error={error} />
    </View>
  );
}

// ─── The journey ───

/**
 * Creating or verifying an ABHA at the desk. Opened from a patient file (`patientId`) it ends in linking; opened from
 * registration (`name` and `mobile` typed so far) it hands the verified ABHA back to the form.
 */
export default function AbhaJourneyScreen() {
  const { call } = useSession();
  const params = useLocalSearchParams<{ patientId?: string; name?: string; mobile?: string; from?: string }>();
  const record = useResource<Patient>(params.patientId ? `/v1/patients/${params.patientId}` : null);
  const patient = record.data;
  const [flow, setFlow] = useState<AbhaFlow | null>(null);
  const runner = useRunner(setFlow);
  const [startRoute, setStartRoute] = useState<AbhaKind>('create_aadhaar');
  const beneficiary = (patient?.fullName ?? params.name ?? '').trim();
  const mobileOnFile = digits(patient?.mobile ?? params.mobile ?? '').slice(-10);

  const restart = (route: AbhaKind = startRoute) => {
    runner.setError(null);
    setStartRoute(route);
    setFlow(null);
  };
  const closed = runner.error instanceof ApiError && CLOSED_CODES.includes(runner.error.code);
  const header = (
    <ReceptionHeader
      title={patient ? `ABHA for ${patient.fullName}` : 'Create or verify ABHA'}
      subtitle="ABDM · Ayushman Bharat Health Account"
      subtitleIcon="badge"
      right={<ProfileButton initials />}
    />
  );

  if (params.patientId && !patient) {
    return (
      <Screen className="bg-sky-50" header={header} contentClassName="px-4 pt-3">
        {record.error ? <Problem text={record.error.message} /> : <LoadingState label="Loading patient…" />}
      </Screen>
    );
  }

  let body: ReactNode;
  if (!flow) {
    body = <StartStep key={startRoute} initialRoute={startRoute} beneficiary={beneficiary} mobileOnFile={mobileOnFile} patientId={patient?.id ?? null} runner={runner} />;
  } else if (OTP_STEPS.includes(flow.step)) {
    body = <OtpStep key={`${flow.id}-${flow.step}`} flow={flow} mobileOnFile={mobileOnFile} runner={runner} />;
  } else if (flow.step === 'choose_method' || flow.step === 'choose_account') {
    body = <ChooseStep key={`${flow.id}-${flow.step}`} flow={flow} runner={runner} />;
  } else if (flow.step === 'address') {
    body = <AddressStep flow={flow} runner={runner} />;
  } else if (flow.step === 'verified' && flow.profile) {
    body = <VerifiedStep flow={flow} patient={patient} recordMobile={mobileOnFile || null} fromRegister={params.from === 'register'} runner={runner} />;
  } else if (flow.step === 'not_found') {
    body = (
      <View className="gap-3">
        <Notice tone="amber">{flow.message ?? 'No ABHA was found.'}</Notice>
        <ActionButton large tone="dark" label="Create an ABHA instead" onPress={() => restart('create_aadhaar')} />
      </View>
    );
  } else if (flow.step === 'no_abha') {
    // Creation carries on from what this journey holds; the Aadhaar number is not asked again.
    body = (
      <View className="gap-3">
        <Notice tone="amber">{flow.message ?? 'This Aadhaar has no ABHA yet.'}</Notice>
        <ConsentStep
          beneficiary={beneficiary}
          busy={runner.busy}
          actionLabel="Agree and create ABHA"
          onBack={() => restart('login_aadhaar')}
          onAgree={(consent) => runner.run(() => call<AbhaFlow>(`/v1/abha/flows/${flow.id}/create`, { method: 'POST', body: consent }))}
        />
        <ErrorLine error={runner.error} />
      </View>
    );
  } else if (flow.step === 'no_method') {
    body = <Notice tone="amber">This ABHA address offers no OTP sign-in. The patient can verify with their ABHA number or Aadhaar instead.</Notice>;
  } else {
    body = <Notice tone={flow.step === 'completed' ? 'mint' : 'sky'}>{ENDED[flow.step] ?? 'This journey has ended.'}</Notice>;
  }

  return (
    <Screen className="bg-sky-50" header={header} contentClassName="gap-3 px-4 pt-3 pb-8">
      <View className="flex-row items-center gap-2 rounded-2xl bg-mint px-3 py-2.5">
        <Glyph name="verified-user" size={14} />
        <Text className="flex-1 font-pj-bd text-[11px] leading-4 text-ink">Use the patient’s own details only · Every step is recorded</Text>
      </View>
      {closed ? <Notice tone="amber" action={<ActionButton label="Start again" tone="white" onPress={() => restart()} />}>{errorMessage(runner.error)}</Notice> : null}
      <Box>{body}</Box>
      {flow ? <ActionButton large tone="steel" label="Start again" onPress={() => restart()} /> : null}
    </Screen>
  );
}
