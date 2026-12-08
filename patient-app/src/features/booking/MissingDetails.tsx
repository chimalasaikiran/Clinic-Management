import { useState } from 'react';
import { Pressable, View } from 'react-native';

import { Select } from '@/components/form/Select';
import { TextField } from '@/components/form/TextField';
import { Button } from '@/components/ui/Button';
import { Text } from '@/components/ui/Text';
import { months, sexOptions, type Sex } from '@/data/patient';
import { useT } from '@/i18n';
import { errorMessage } from '@/lib/api';
import { cn } from '@/lib/cn';
import { ageFromBirthDate } from '@/lib/validation';
import { useSession, type Account } from '@/state/SessionState';
import type { ProfileField } from '@/types';

const dayOptions = Array.from({ length: 31 }, (_, i) => ({ value: i + 1, label: String(i + 1) }));
const monthOptions = months.map((label, value) => ({ value, label }));
const yearOptions = Array.from({ length: 110 }, (_, i) => {
  const year = new Date().getFullYear() - i;
  return { value: year, label: String(year) };
});

type Props = {
  /** What the clinic still needs, as the API names it. */
  missing: ProfileField[];
  onSaved: () => void;
};

/** Asks, inside the booking review, for just the profile details a clinic needs to register the patient. */
export function MissingDetails({ missing, onSaved }: Props) {
  const { t } = useT();
  const { call, updateAccount } = useSession();
  const [day, setDay] = useState<number | null>(null);
  const [month, setMonth] = useState<number | null>(null);
  const [year, setYear] = useState<number | null>(null);
  const [sex, setSex] = useState<Sex | null>(null);
  const [pin, setPin] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState('');

  const needs = (field: ProfileField) => missing.includes(field);
  const born = day !== null && month !== null && year !== null && ageFromBirthDate(day, month, year) !== null;
  const errors = {
    birthDate: needs('date of birth') && !born ? 'Choose your date of birth.' : '',
    sex: needs('gender') && !sex ? 'Select your biological sex.' : '',
    pin: needs('PIN code') && !/^[1-9]\d{5}$/.test(pin) ? 'Enter a 6-digit PIN code.' : '',
  };

  const save = async () => {
    setSubmitted(true);
    if (Object.values(errors).some(Boolean)) return;
    setSaving(true);
    setFailure('');
    try {
      const two = (value: number) => String(value).padStart(2, '0');
      const account = await call<Account>('/v1/patient/me', {
        method: 'PATCH',
        body: {
          ...(needs('date of birth') ? { dateOfBirth: `${year}-${two(month! + 1)}-${two(day!)}` } : {}),
          ...(needs('gender') ? { gender: sex!.toLowerCase() } : {}),
          ...(needs('PIN code') ? { pinCode: pin } : {}),
        },
      });
      updateAccount(account);
      onSaved();
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const alert = (message: string) =>
    submitted && message ? (
      <Text accessibilityRole="alert" className="text-[12px] leading-4 text-[#ba1a1a]">
        {message}
      </Text>
    ) : null;

  return (
    <View className="gap-3 pb-3">
      <Text className="text-[13px] leading-[18px] text-ink">
        {t('Add your {missing} before booking here. The clinic needs this to register you.', { missing: missing.map((field) => t(field)).join(', ') })}
      </Text>
      {needs('date of birth') ? (
        <View className="gap-1.5">
          <View className="flex-row gap-2.5">
            <Select label={t('Day')} value={day} options={dayOptions} onChange={setDay} className="w-[76px]" />
            <Select label={t('Month')} value={month} options={monthOptions} onChange={setMonth} className="flex-1" />
            <Select label={t('Year')} value={year} options={yearOptions} onChange={setYear} className="w-[100px]" />
          </View>
          <Text className="text-[12px] leading-[18px] text-slate">
            {t('Check it carefully. Clinic records are matched on it, so it cannot be changed here later.')}
          </Text>
          {alert(errors.birthDate)}
        </View>
      ) : null}
      {needs('gender') ? (
        <View className="gap-1.5">
          <Text className="font-pj-sb text-[13px] leading-4 text-ink">{t('Biological Sex')}</Text>
          <View accessibilityRole="radiogroup" className="flex-row rounded-xl bg-sky-100 p-1">
            {sexOptions.map((option) => {
              const active = sex === option.value;
              return (
                <Pressable
                  key={option.value}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: active }}
                  onPress={() => setSex(option.value)}
                  className={cn('flex-1 items-center rounded-lg py-2', active && 'bg-white')}>
                  <Text className={cn('text-[13px] leading-4', active ? 'font-pj-bd text-ink' : 'text-slate')}>{option.value}</Text>
                </Pressable>
              );
            })}
          </View>
          {alert(errors.sex)}
        </View>
      ) : null}
      {needs('PIN code') ? (
        <TextField
          label={t('PIN Code')}
          value={pin}
          onChangeText={(value) => setPin(value.replace(/\D/g, ''))}
          keyboardType="number-pad"
          maxLength={6}
          error={submitted ? errors.pin : ''}
        />
      ) : null}
      {failure ? (
        <Text accessibilityRole="alert" className="text-[13px] leading-[18px] text-[#ba1a1a]">
          {failure}
        </Text>
      ) : null}
      <Button label={t('Save and continue')} loading={saving} onPress={save} />
    </View>
  );
}
