import { Pressable, View } from 'react-native';

import { Text } from '@/components/ui/Text';
import { cn } from '@/lib/cn';
import { useT } from '@/i18n';

export type PayWith = 'online' | 'clinic';

const OPTIONS: { value: PayWith; title: string; caption: string }[] = [
  { value: 'online', title: 'Pay online now', caption: 'UPI, cards, net banking and more, through Razorpay' },
  { value: 'clinic', title: 'Pay at the clinic', caption: 'Pay at reception when you visit' },
];

export function PaymentChoice({ value, onChange }: { value: PayWith; onChange: (value: PayWith) => void }) {
  const { t } = useT();
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={t('How would you like to pay?')} className="gap-2 pt-1">
      <Text className="font-pj-bd text-[13px] leading-5 text-ink">{t('How would you like to pay?')}</Text>
      {OPTIONS.map((option) => {
        const active = option.value === value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="radio"
            accessibilityState={{ checked: active }}
            accessibilityLabel={`${t(option.title)}. ${t(option.caption)}`}
            onPress={() => onChange(option.value)}
            className={cn('flex-row items-center gap-3 rounded-2xl border bg-white p-3', active ? 'border-teal bg-teal-50' : 'border-line/50')}>
            <View className={cn('size-5 items-center justify-center rounded-full border-2', active ? 'border-teal' : 'border-line')}>
              {active ? <View className="size-2.5 rounded-full bg-teal" /> : null}
            </View>
            <View className="flex-1">
              <Text className="font-pj-sb text-[14px] leading-5 text-ink">{t(option.title)}</Text>
              <Text className="text-[12px] leading-[17px] text-slate">{t(option.caption)}</Text>
            </View>
          </Pressable>
        );
      })}
    </View>
  );
}
