import * as SecureStore from 'expo-secure-store';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Platform } from 'react-native';

import { dictionaries, setActiveLanguage } from '@/i18n/translate';

export const languages = [
  { code: 'en', badge: 'EN', name: 'English', greeting: 'Default · International' },
  { code: 'hi', badge: 'हि', name: 'हिन्दी', greeting: 'Namaste · हिंदी' },
  { code: 'ta', badge: 'த', name: 'தமிழ்', greeting: 'Vanakkam · தமிழ்' },
  { code: 'te', badge: 'తె', name: 'తెలుగు', greeting: 'Namaskaram · తెలుగు' },
  { code: 'kn', badge: 'ಕ', name: 'ಕನ್ನಡ', greeting: 'Namaskara · ಕನ್ನಡ' },
  { code: 'bn', badge: 'বা', name: 'বাংলা', greeting: 'Nomoshkar · বাংলা' },
  { code: 'mr', badge: 'म', name: 'मराठी', greeting: 'Namaskar · मराठी' },
] as const;

export type LanguageCode = (typeof languages)[number]['code'];

/** The languages a person can choose: English, and each language that has its translations in place. */
export const availableLanguages = languages.filter((item) => item.code === 'en' || Object.keys(dictionaries[item.code] ?? {}).length > 0);

// The chosen language is kept on the phone so the app opens in it next time. It is not a secret; the secure
// store is simply what the app already uses for settings. A web build has none, so it starts in English.
const LANGUAGE_KEY = 'clinicos.patient.language';
const isLanguage = (value: string | null): value is LanguageCode => languages.some((item) => item.code === value);
export type AuthMode = 'signup' | 'signin';

type Onboarding = {
  language: LanguageCode;
  setLanguage: (code: LanguageCode) => void;
  mode: AuthMode;
  setMode: (mode: AuthMode) => void;
  /** Ten digits, without the country code. */
  phone: string;
  setPhone: (phone: string) => void;
  /** Proof that a new number was verified; creating the account needs it. */
  registrationToken: string | null;
  setRegistrationToken: (token: string | null) => void;
};

const OnboardingContext = createContext<Onboarding | null>(null);

export function OnboardingProvider({ children }: { children: ReactNode }) {
  const [language, setLanguageState] = useState<LanguageCode>('en');
  const [languageLoaded, setLanguageLoaded] = useState(Platform.OS === 'web');
  const [mode, setMode] = useState<AuthMode>('signup');
  const [phone, setPhone] = useState('');
  const [registrationToken, setRegistrationToken] = useState<string | null>(null);

  useEffect(() => {
    if (Platform.OS === 'web') return;
    SecureStore.getItemAsync(LANGUAGE_KEY)
      .then((saved) => {
        if (isLanguage(saved)) setLanguageState(saved);
      })
      .catch(() => {})
      .finally(() => setLanguageLoaded(true));
  }, []);

  const setLanguage = useCallback((code: LanguageCode) => {
    setLanguageState(code);
    if (Platform.OS !== 'web') SecureStore.setItemAsync(LANGUAGE_KEY, code).catch(() => {});
  }, []);

  const value = useMemo(
    () => ({ language, setLanguage, mode, setMode, phone, setPhone, registrationToken, setRegistrationToken }),
    [language, setLanguage, mode, phone, registrationToken],
  );
  setActiveLanguage(language);
  // Wait for the saved choice so the first screen does not flash in English.
  if (!languageLoaded) return null;
  return <OnboardingContext.Provider value={value}>{children}</OnboardingContext.Provider>;
}

export function useOnboarding(): Onboarding {
  const context = useContext(OnboardingContext);
  if (!context) throw new Error('useOnboarding must be used inside OnboardingProvider');
  return context;
}
