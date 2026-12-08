import type { LanguageCode } from '@/state/OnboardingState';

import { bn } from './bn';
import { hi } from './hi';
import { kn } from './kn';
import { mr } from './mr';
import { ta } from './ta';
import { te } from './te';

// The English text on screen is the key. English needs no dictionary, and any text a language has not
// translated yet (or that comes from the server, such as a doctor's name) is shown as it is.
export const dictionaries: Partial<Record<LanguageCode, Record<string, string>>> = { hi, ta, te, kn, bn, mr };

export type Values = Record<string, string | number>;

export function translate(language: LanguageCode, text: string, values?: Values): string {
  const template = dictionaries[language]?.[text] ?? text;
  return values ? template.replace(/\{(\w+)\}/g, (match, name: string) => (name in values ? String(values[name]) : match)) : template;
}

// Helpers outside any screen (dates, counts) cannot call hooks, so they read the language the provider last set.
let active: LanguageCode = 'en';
export const setActiveLanguage = (language: LanguageCode) => {
  active = language;
};

/** Translates in the language the person chose, for code that is not a component. */
export const tr = (text: string, values?: Values) => translate(active, text, values);
