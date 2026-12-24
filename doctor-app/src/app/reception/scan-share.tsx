import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';

import { Screen } from '@/components/layout/Screen';
import { Button } from '@/components/ui/Button';
import { FilterChips } from '@/components/ui/FilterChips';
import { SearchField } from '@/components/ui/SearchField';
import { Sheet } from '@/components/ui/Sheet';
import { EmptyState, ErrorState, LoadingState } from '@/components/ui/States';
import { Text } from '@/components/ui/Text';
import { useToast } from '@/components/ui/Toast';
import { GENDER_TEXT, shortDate, type Share, type ShareDetail, type ShareStatus } from '@/features/reception/abha';
import type { Patient } from '@/features/reception/desk';
import { ActionButton, Box, Chip, Glyph, Mono, ProfileButton, ReceptionHeader, type ChipTone } from '@/features/reception/ui';
import { useList, useResource } from '@/hooks/useResource';
import { errorMessage } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useSession } from '@/state/SessionState';
import colors from '@/theme/colors';

const PAGE_SIZE = 50;
// The queue is watched at the desk, so it refreshes on its own.
const REFRESH_MS = 20_000;

const FILTERS: { value: ShareStatus; label: string }[] = [
  { value: 'waiting', label: 'Waiting' },
  { value: 'held', label: 'Needs the desk' },
  { value: 'closed', label: 'Closed' },
];
const OUTCOME: Record<Share['outcome'], [string, ChipTone]> = {
  registered: ['New patient registered', 'mint'],
  matched: ['Returning patient', 'green'],
  address_added: ['Returning, new ABHA address', 'green'],
  held: ['Needs the desk', 'amber'],
  repeat: ['Scanned again', 'pale'],
};
const clockOf = (iso: string) => new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });

/** One choice, no typing: a held entry is matched to the record the desk picks (SHARE_PATIENT_PROFILE_702). */
function MatchSheet({ share, onClose, onDone }: { share: Share; onClose: () => void; onDone: () => void }) {
  const { call } = useSession();
  const detail = useResource<ShareDetail>(`/v1/abdm/shares/${share.id}`);
  const profile = detail.data?.profile ?? null;
  const [query, setQuery] = useState('');
  const search = query.trim() || profile?.mobile || '';
  const results = useList<Patient>(search ? `/v1/patients?pageSize=10&query=${encodeURIComponent(search)}` : null);
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const assign = async () => {
    if (!picked) return;
    setBusy(true);
    setProblem(null);
    try {
      await call(`/v1/abdm/shares/${share.id}/assign`, { method: 'POST', body: { patientId: picked } });
      onDone();
    } catch (failure) {
      setProblem(errorMessage(failure));
      setBusy(false);
    }
  };

  return (
    <Sheet visible onClose={onClose} title={`Token ${share.tokenNumber} · Match to a record`}>
      {share.heldReason ? <Text className="pb-2 text-[12px] leading-[17px] text-slate">{share.heldReason}</Text> : null}
      {profile ? (
        <View className="mb-3 gap-0.5 rounded-xl bg-sky-100 p-3">
          <Text className="font-pj-bd text-[10px] leading-[15px] text-slate">SHARED BY THE PATIENT</Text>
          <Text className="font-pj-bd text-[14px] leading-5 text-ink">{profile.name ?? 'No name shared'}</Text>
          <Text className="text-[12px] leading-[17px] text-slate">
            {[profile.gender && GENDER_TEXT[profile.gender], profile.dateOfBirth ? shortDate(profile.dateOfBirth) : profile.yearOfBirth && `Born ${profile.yearOfBirth}`, profile.mobile && `+91 ${profile.mobile}`]
              .filter(Boolean)
              .join(' · ')}
          </Text>
          <Mono className="text-[12px] leading-[17px] text-slate">{[profile.abhaNumber, profile.abhaAddress].filter(Boolean).join(' · ')}</Mono>
        </View>
      ) : null}
      <SearchField value={query} onChangeText={setQuery} placeholder={profile?.mobile ? `Records with +91 ${profile.mobile}; search to look further` : 'Search by name, mobile or MRN'} />
      <View className="mt-3 gap-2">
        {results.loading && !results.data ? <LoadingState label="Searching…" /> : null}
        {(results.data?.data ?? []).map((patient) => (
          <Pressable
            key={patient.id}
            accessibilityRole="radio"
            accessibilityState={{ checked: picked === patient.id }}
            onPress={() => setPicked(patient.id)}
            className={cn('flex-row items-center gap-3 rounded-xl p-3', picked === patient.id ? 'bg-mint' : 'bg-sky-100')}>
            <View className="flex-1">
              <Text className="font-pj-sb text-[14px] leading-5 text-ink">
                {patient.fullName} · {patient.mrn}
              </Text>
              <Text className="text-[12px] leading-[17px] text-slate">
                {[GENDER_TEXT[patient.gender], shortDate(patient.dateOfBirth), `+91 ${patient.mobile}`, patient.abhaNumber && `ABHA ${patient.abhaNumber}`].filter(Boolean).join(' · ')}
              </Text>
            </View>
            <Glyph name={picked === patient.id ? 'check-circle' : 'radio-button-unchecked'} color={picked === patient.id ? '#000000' : colors.line} size={20} />
          </Pressable>
        ))}
        {results.data && !results.data.data.length ? <Text className="text-[12px] leading-[17px] text-slate">No records found.</Text> : null}
      </View>
      {problem ? (
        <Text accessibilityRole="alert" className="mt-2 text-[12px] leading-4 text-danger">
          {problem}
        </Text>
      ) : null}
      <Button label={busy ? 'Matching…' : 'Match to this record'} className="mt-4" disabled={!picked || busy} onPress={assign} />
    </Sheet>
  );
}

/** Patients who scanned a counter's QR code in their ABHA app today, with the token each was given. */
export default function ScanShareQueue() {
  const toast = useToast();
  const { call, can } = useSession();
  const [status, setStatus] = useState<ShareStatus>('waiting');
  const [matching, setMatching] = useState<Share | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const list = useResource<{ items: Share[]; total: number }>(`/v1/abdm/shares?status=${status}&page=1&pageSize=${PAGE_SIZE}`);
  const { reload } = list;
  useEffect(() => {
    const timer = setInterval(reload, REFRESH_MS);
    return () => clearInterval(timer);
  }, [reload]);

  const close = async (share: Share) => {
    setBusyId(share.id);
    try {
      await call(`/v1/abdm/shares/${share.id}/close`, { method: 'POST' });
      reload();
    } catch (failure) {
      toast(errorMessage(failure));
    } finally {
      setBusyId(null);
    }
  };

  const items = list.data?.items ?? [];
  return (
    <Screen
      className="bg-sky-50"
      header={<ReceptionHeader title="Scan & Share" subtitle="Shared from the patient’s ABHA app" subtitleIcon="qr-code-scanner" right={<ProfileButton initials />} />}
      contentClassName="gap-3 px-4 pt-3 pb-8">
      <View className="flex-row gap-2.5 rounded-2xl bg-sky-100 p-3.5">
        <Glyph name="qr-code-2" size={17} />
        <Text className="flex-1 text-[12px] leading-[17px] text-slate">
          New patients are registered from what they shared. A returning patient is matched to their record. Book the visit from here.
        </Text>
      </View>
      <FilterChips options={FILTERS} value={status} onChange={setStatus} />
      {list.error && !list.data ? <ErrorState message={list.error.message} onAction={reload} /> : null}
      {!list.data && !list.error ? <LoadingState label="Loading the queue…" /> : null}
      {list.data && !items.length ? <EmptyState title={status === 'held' ? 'Nothing needs the desk' : 'No one here'} message="Entries appear when a patient shares their ABHA at a counter." /> : null}
      {items.map((share) => {
        const [label, tone] = OUTCOME[share.outcome] ?? [share.outcome, 'pale' as ChipTone];
        return (
          <Box key={share.id}>
            <View className="flex-row items-center gap-3">
              <View className="items-center rounded-xl bg-black px-3 py-2">
                <Text className="font-pj-bd text-[10px] leading-[15px] text-white/60">TOKEN</Text>
                <Mono className="text-[18px] leading-6 text-white">{share.tokenNumber}</Mono>
              </View>
              <View className="flex-1">
                <Text className="font-pj-bd text-[15px] leading-5 text-ink">{share.patient?.fullName ?? 'Not on a record yet'}</Text>
                {share.patient ? <Mono className="text-[12px] leading-[17px] text-slate">{share.patient.mrn}</Mono> : null}
                <Text className="text-[12px] leading-[17px] text-slate">
                  {share.counter.name} · {clockOf(share.createdAt)}
                </Text>
              </View>
            </View>
            <Mono className="text-[12px] leading-[17px] text-ink">{[share.abhaAddress, share.abhaNumber].filter(Boolean).join(' · ')}</Mono>
            <Chip label={label} tone={tone} />
            {share.status === 'held' && share.heldReason ? <Text className="text-[12px] leading-[17px] text-slate">{share.heldReason}</Text> : null}
            <View className="flex-row flex-wrap gap-2">
              {share.status === 'held' && can('patients.edit') ? <ActionButton label="Match to a record" tone="white" onPress={() => setMatching(share)} /> : null}
              {share.status === 'held' && can('patients.create') ? (
                <ActionButton label="Register" tone="dark" onPress={() => router.push({ pathname: '/reception/register', params: { share: share.id } })} />
              ) : null}
              {share.status === 'waiting' && share.patient && can('bookings.create') ? (
                <ActionButton label="Book visit" tone="dark" icon="calendar-month" onPress={() => router.push({ pathname: '/reception/book', params: { patientId: share.patient!.id } })} />
              ) : null}
              {share.patient ? <ActionButton label="Open record" tone="white" onPress={() => router.push(`/reception/patient/${share.patient!.id}`)} /> : null}
              {share.status !== 'closed' ? <ActionButton label="Close" tone="steel" disabled={busyId === share.id} onPress={() => close(share)} /> : null}
            </View>
          </Box>
        );
      })}
      {list.data && list.data.total > items.length ? (
        <Text className="text-center text-[12px] leading-[17px] text-slate">
          Showing the latest {items.length} of {list.data.total}. The admin panel lists them all.
        </Text>
      ) : null}
      {matching ? (
        <MatchSheet
          share={matching}
          onClose={() => setMatching(null)}
          onDone={() => {
            setMatching(null);
            toast('Matched to the record.');
            reload();
          }}
        />
      ) : null}
    </Screen>
  );
}
