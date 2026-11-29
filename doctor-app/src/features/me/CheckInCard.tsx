import { useState } from 'react';
import { Pressable, View } from 'react-native';

import { Glyph } from '@/components/staff/ui';
import { Sheet } from '@/components/ui/Sheet';
import { Text } from '@/components/ui/Text';
import { useToast } from '@/components/ui/Toast';
import { ATTENDANCE, duration, minutesOnShift, type AttendanceDay, type AttendanceRecord, type DayBranch } from '@/features/me/records';
import { Card, Figure, MeButton, Notice, Pill, Txt } from '@/features/me/ui';
import { clinicMinute, clock, dayLabel, minuteOf, useNow } from '@/features/reception/desk';
import type { Resource } from '@/hooks/useResource';
import { errorMessage } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useSession } from '@/state/SessionState';

type Action = { kind: 'in'; branch: DayBranch } | { kind: 'out'; record: AttendanceRecord };

/** 09:00 plus 15 minutes → 09:15. */
const later = (time: string, minutes: number) => {
  const total = (minuteOf(time) + minutes) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
};

/** Today's check-in and check-out. The server sets every time; the app only says which branch or shift. */
export function CheckInCard({ day, onChanged }: { day: Resource<AttendanceDay>; onChanged: () => void }) {
  const { call } = useSession();
  const toast = useToast();
  const now = useNow();
  const [chosen, setChosen] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<Action | null>(null);
  const [saving, setSaving] = useState(false);
  const data = day.data;

  if (!data) {
    return (
      <Card className="border-[#e0e3e5]">
        <Txt className="text-[#45464d]">{day.error ? day.error.message : 'Checking today’s attendance…'}</Txt>
        {day.error ? <MeButton label="Try Again" icon="refresh" tone="line" onPress={day.reload} /> : null}
      </Card>
    );
  }

  const openToday = data.open.find((record) => record.date === data.date);
  const earlier = data.open.find((record) => record.date !== data.date);
  const branch =
    data.branches.find((item) => item.id === chosen) ??
    data.branches.find((item) => item.id === openToday?.branch.id) ??
    data.branches.find((item) => item.record) ??
    data.branches[0];
  const record = branch?.record ?? null;
  const isOpen = !!record && data.open.some((item) => item.id === record.id);
  const minute = clinicMinute(now, data.timeZone);
  const onShift = (shift: AttendanceRecord) => {
    const minutes = minutesOnShift(shift, minute);
    return minutes === null ? '' : ` · ${duration(minutes)} so far`;
  };

  const run = async (action: Action) => {
    setConfirming(null);
    setSaving(true);
    try {
      await call(`/v1/me/attendance/check-${action.kind}`, { method: 'POST', body: action.kind === 'in' ? { branchId: action.branch.id } : { recordId: action.record.id } });
      toast(action.kind === 'in' ? 'Checked in.' : 'Checked out.');
    } catch (error) {
      toast(errorMessage(error));
    } finally {
      setSaving(false);
      // Reload either way: the server may have saved a request whose answer never arrived.
      onChanged();
    }
  };

  return (
    <Card className="border-[#e0e3e5]">
      <View className="flex-row items-start justify-between gap-2">
        <View className="flex-1">
          <View className="flex-row items-center gap-1.5">
            <Glyph name="schedule" size={13} color="#45464d" />
            <Txt className="font-in-sb text-[#45464d]">Today</Txt>
          </View>
          <Txt className="font-in-bd text-[18px] leading-6">{dayLabel(data.date, true)}</Txt>
        </View>
        {openToday ? <Pill label="Checked In" tone="green" dot /> : record ? <Pill label={ATTENDANCE[record.status].label} tone={ATTENDANCE[record.status].tone} dot /> : <Pill label="Not recorded" />}
      </View>

      {day.error ? <Notice text={`This may be out of date. ${day.error.message}`} icon="error-outline" /> : null}

      {earlier ? (
        <View className="gap-2 rounded-lg border border-[#fde68a] bg-[#fffbeb] p-3">
          <Txt className="font-in-sb text-[#b45309]">
            Still checked in since {dayLabel(earlier.date)}, {clock(earlier.time)} at {earlier.branch.name}
          </Txt>
          <Txt className="text-[#45464d]">Check out only if you are still on that shift. If you forgot, ask your administrator to add the time you left.</Txt>
          <MeButton label="Check Out of That Shift" icon="logout" tone="line" disabled={saving} onPress={() => setConfirming({ kind: 'out', record: earlier })} />
        </View>
      ) : null}

      {!data.linked ? <Notice text="Your account is not linked to a staff record, so you cannot check in. Ask your administrator." /> : null}
      {data.linked && !data.active ? <Notice text="Your staff record is not active, so you cannot check in. Ask your administrator." /> : null}
      {data.linked && data.active && !branch ? <Notice text="No open branch is assigned to you. Ask your administrator to assign one." /> : null}

      {data.active && branch ? (
        <>
          {data.branches.length > 1 ? (
            <View accessibilityRole="radiogroup" className="flex-row flex-wrap gap-2">
              {data.branches.map((item) => (
                <Pressable key={item.id} accessibilityRole="radio" accessibilityState={{ checked: item.id === branch.id }} onPress={() => setChosen(item.id)} className={cn('rounded-full border px-3 py-1.5', item.id === branch.id ? 'border-black bg-black' : 'border-[#c6c6cd] bg-white')}>
                  <Text className={cn('font-in-sb text-[11px] leading-4', item.id === branch.id ? 'text-white' : 'text-[#45464d]')}>{item.name}</Text>
                </Pressable>
              ))}
            </View>
          ) : (
            <Txt className="text-[#45464d]">{branch.name}</Txt>
          )}

          {!record ? (
            <>
              {branch.expectedStart ? (
                <Txt className="text-[#45464d]">
                  Your hours start at {clock(branch.expectedStart)}. After {clock(later(branch.expectedStart, data.lateAfterMinutes))} a check-in is marked Late.
                </Txt>
              ) : null}
              {openToday ? <Notice text={`Check out at ${openToday.branch.name} before checking in here.`} /> : null}
              <MeButton label={saving ? 'Saving…' : 'Check In'} icon="login" disabled={saving || !!openToday} onPress={() => setConfirming({ kind: 'in', branch })} />
            </>
          ) : isOpen ? (
            <>
              <Txt className="font-in-md text-[13px]">
                Checked in at {clock(record.time)}
                {onShift(record)}
              </Txt>
              <MeButton label={saving ? 'Saving…' : 'Check Out'} icon="logout" disabled={saving} onPress={() => setConfirming({ kind: 'out', record })} />
            </>
          ) : record.time ? (
            <>
              <View className="flex-row gap-2">
                <Figure label="Check-in" value={clock(record.time)} />
                <Figure label="Check-out" value={record.checkOutTime ? clock(record.checkOutTime) : '—'} />
                <Figure label="Hours" value={record.workedMinutes === null ? '—' : duration(record.workedMinutes)} />
              </View>
              {record.checkOutTime ? null : <Notice text="This record has no check-out. Ask your administrator to add it if you have left." />}
            </>
          ) : (
            <Notice text={`Your administrator recorded ${ATTENDANCE[record.status].label} for today. Ask them to correct it if that is wrong.`} />
          )}
        </>
      ) : null}

      <Sheet visible={!!confirming} onClose={() => setConfirming(null)} title={confirming?.kind === 'out' ? 'Check out?' : 'Check in?'}>
        {confirming ? (
          <View className="gap-3 pb-2">
            <Txt className="text-[13px] leading-[19px]">
              {confirming.kind === 'in'
                ? `You are checking in at ${confirming.branch.name}. The clinic’s current time is recorded.`
                : `You are ending your shift at ${confirming.record.branch.name}, which started at ${clock(confirming.record.time)}. The clinic’s current time is recorded.`}
            </Txt>
            <Txt className="text-[#45464d]">You cannot undo this in the app. Your administrator can correct a mistake.</Txt>
            <MeButton label={confirming.kind === 'in' ? 'Confirm Check In' : 'Confirm Check Out'} icon="check" onPress={() => run(confirming)} />
            <MeButton label="Cancel" tone="line" onPress={() => setConfirming(null)} />
          </View>
        ) : null}
      </Sheet>
    </Card>
  );
}
