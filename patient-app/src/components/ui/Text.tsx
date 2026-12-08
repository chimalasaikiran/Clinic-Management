import { Children, type ReactNode } from 'react';
import { Text as NativeText, type TextProps } from 'react-native';

import { translate } from '@/i18n/translate';
import { cn } from '@/lib/cn';
import { useOnboarding, type LanguageCode } from '@/state/OnboardingState';

// A piece of text may have spaces around it where it sits beside a value ("Token ", token), so the words are
// looked up without them and the spaces put back.
function localise(language: LanguageCode, node: ReactNode): ReactNode {
  if (language === 'en') return node;
  if (typeof node === 'string') {
    const words = node.trim();
    if (!words) return node;
    const start = node.indexOf(words);
    return node.slice(0, start) + translate(language, words) + node.slice(start + words.length);
  }
  return Array.isArray(node) ? Children.map(node, (child: ReactNode) => localise(language, child)) : node;
}

/** Text in the app typeface. Pass a `font-pj-*` class to change the weight. Plain English text is shown in the chosen language. */
export function Text({ className, children, ...props }: TextProps & { className?: string }) {
  const { language } = useOnboarding();
  const hasFamily = /(^|\s)font-pj/.test(className ?? '');
  return (
    <NativeText
      maxFontSizeMultiplier={1.3}
      {...props}
      className={cn(!hasFamily && 'font-pj', className)}>
      {localise(language, children)}
    </NativeText>
  );
}
