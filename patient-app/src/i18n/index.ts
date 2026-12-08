import { useMemo } from 'react';

import { useOnboarding } from '@/state/OnboardingState';

import { translate, type Values } from './translate';

export { setActiveLanguage, tr, translate, type Values } from './translate';

/** `t('Book an appointment')` in the language the person chose. Pass values for `{name}` placeholders. */
export function useT() {
  const { language } = useOnboarding();
  return useMemo(() => ({ language, t: (text: string, values?: Values) => translate(language, text, values) }), [language]);
}
