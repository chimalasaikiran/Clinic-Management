/**
 * Phone verification with Firebase Authentication. Firebase sends the SMS and checks the code; the app then gives the
 * resulting ID token to the ClinicOS API, which starts its own session. The Firebase sign-in is only that proof, so it
 * is dropped as soon as the API has accepted it.
 */
import type * as RNFirebaseAuth from '@react-native-firebase/auth';
import { TurboModuleRegistry } from 'react-native';

import { expoGoPhoneAuth } from './phoneAuthExpoGo';

/** Seconds before another code may be requested. */
export const RESEND_SECONDS = 30;

/**
 * Development only: use the "phone numbers for testing" set up in the Firebase console. Firebase's check that the
 * request comes from a genuine app is skipped, no SMS is sent, and real numbers do not work while this is on. Release
 * builds ignore it.
 */
const TEST_NUMBERS_ONLY = __DEV__ && process.env.EXPO_PUBLIC_FIREBASE_TEST_NUMBERS === 'true';

/** Development only: "host:port" of a local Firebase Authentication emulator. */
const EMULATOR = __DEV__ ? process.env.EXPO_PUBLIC_FIREBASE_AUTH_EMULATOR_HOST : undefined;

/** Asked before loading the library: React Native reports a failed load as a crash, even when the caller catches it. */
const hasNativeFirebase = () => Boolean(TurboModuleRegistry.get('NativeRNFBTurboApp'));

const API_KEY = process.env.EXPO_PUBLIC_FIREBASE_API_KEY;

/** Expo Go can sign in with Firebase test numbers, in development only. Installed apps always use the native library. */
const expoGo = TEST_NUMBERS_ONLY && API_KEY && !hasNativeFirebase() ? expoGoPhoneAuth({ apiKey: API_KEY, emulator: EMULATOR }) : null;

/** The Expo Go verification in progress, and its ID token once the code was right. */
let expoGoPending: { mobile: string; sessionInfo: string; idToken?: string } | null = null;

export class PhoneAuthError extends Error {
  constructor(
    readonly code: string,
    message: string = code,
  ) {
    super(message);
  }
}

let library: typeof RNFirebaseAuth | null = null;

/** Loaded when first needed: the native code exists only in a ClinicOS build, never in Expo Go. */
function firebase() {
  if (!library) {
    if (!hasNativeFirebase()) throw new PhoneAuthError('app/unavailable');
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const loaded = require('@react-native-firebase/auth') as typeof RNFirebaseAuth;
      const auth = loaded.getAuth();
      if (EMULATOR) loaded.connectAuthEmulator(auth, `http://${EMULATOR}`);
      if (TEST_NUMBERS_ONLY) auth.settings.appVerificationDisabledForTesting = true;
      library = loaded;
    } catch {
      throw new PhoneAuthError('app/unavailable');
    }
  }
  return { ...library, auth: library.getAuth() };
}

const e164 = (mobile: string) => `+91${mobile}`;

/** How the code the person types is checked: it depends on which Firebase call sent the SMS. */
let pending: { mobile: string; confirm: (code: string) => Promise<unknown> } | null = null;

/** A forced resend (Android reuses the earlier send's token). Resolves once the new code is on its way. */
function resendCode(mobile: string) {
  const { auth, verifyPhoneNumber, PhoneAuthProvider, signInWithCredential } = firebase();
  return new Promise<(code: string) => Promise<unknown>>((resolve, reject) => {
    const withId = (verificationId: string) => (code: string) =>
      signInWithCredential(auth, PhoneAuthProvider.credential(verificationId, code));
    verifyPhoneNumber(auth, e164(mobile), 60, true).on(
      'state_changed',
      (snapshot) => {
        if (snapshot.state === 'sent') resolve(withId(snapshot.verificationId));
        if (snapshot.state === 'verified' && snapshot.code) {
          // Android read the SMS itself.
          const confirm = withId(snapshot.verificationId);
          confirm(snapshot.code).then(() => resolve(confirm), reject);
        }
      },
      (failure) => reject(new PhoneAuthError(failure.code ?? 'auth/unknown', failure.message ?? undefined)),
    );
  });
}

export async function sendCode(mobile: string, { resend = false } = {}) {
  if (expoGo) {
    expoGoPending = null;
    expoGoPending = { mobile, sessionInfo: await expoGo.sendCode(e164(mobile)) };
    return;
  }
  const { auth, signOut, signInWithPhoneNumber } = firebase();
  // An earlier verification must not count for this one.
  if (auth.currentUser) await signOut(auth);
  if (resend && pending?.mobile === mobile) {
    pending = { mobile, confirm: await resendCode(mobile) };
    return;
  }
  pending = null;
  const confirmation = await signInWithPhoneNumber(auth, e164(mobile));
  pending = { mobile, confirm: (code) => confirmation.confirm(code) };
}

/** Checks the code and returns the ID token that proves this mobile number to the ClinicOS API. */
export async function confirmCode(mobile: string, code: string) {
  if (expoGo) {
    if (expoGoPending?.mobile !== mobile) throw new PhoneAuthError('auth/session-expired');
    // Kept after a right code, so the same proof is reused if the API could not be reached.
    expoGoPending.idToken ??= await expoGo.confirmCode(expoGoPending.sessionInfo, code);
    return expoGoPending.idToken;
  }
  const { auth, getIdToken } = firebase();
  // Already verified: Android read the SMS itself, or the API could not be reached after an earlier correct code.
  if (auth.currentUser?.phoneNumber !== e164(mobile)) {
    if (pending?.mobile !== mobile) throw new PhoneAuthError('auth/session-expired');
    await pending.confirm(code);
  }
  const user = auth.currentUser;
  if (user?.phoneNumber !== e164(mobile)) throw new PhoneAuthError('auth/session-expired');
  return getIdToken(user);
}

/** Calls `listener` if Android verifies this number without the person typing the code. */
export function onPhoneVerified(mobile: string, listener: () => void) {
  if (expoGo) return () => {};
  try {
    const { auth, onAuthStateChanged } = firebase();
    return onAuthStateChanged(auth, (user) => {
      if (user?.phoneNumber === e164(mobile)) listener();
    });
  } catch {
    // Sending the code already told the person why phone sign-in is unavailable.
    return () => {};
  }
}

/** Forgets the Firebase sign-in, once the API has accepted or refused its proof. */
export async function endPhoneVerification() {
  pending = null;
  expoGoPending = null;
  if (expoGo) return;
  try {
    const { auth, signOut } = firebase();
    if (auth.currentUser) await signOut(auth);
  } catch {
    // Nothing is kept that could be reused: the API refuses old proofs.
  }
}

const MESSAGES: Record<string, string> = {
  'app/unavailable': 'Phone sign-in needs the installed ClinicOS app. In Expo Go, only test mode works.',
  'app/test-number-only': 'In Expo Go only the Firebase test phone numbers work. Check the number.',
  'auth/invalid-verification-code': 'That code is incorrect. Check the SMS and try again.',
  'auth/code-expired': 'That code has expired. Request a new one.',
  'auth/session-expired': 'That code has expired. Request a new one.',
  'auth/invalid-verification-id': 'That code has expired. Request a new one.',
  'auth/invalid-phone-number': 'Enter a valid mobile number.',
  'auth/too-many-requests': 'Too many attempts from this phone. Please wait a while, then try again.',
  'auth/quota-exceeded': 'We cannot send more codes right now. Please try again later.',
  'auth/network-request-failed': 'Check your internet connection and try again.',
  'auth/user-disabled': 'This number cannot be used to sign in. Contact your clinic.',
  'auth/operation-not-allowed': 'SMS sign-in is not available for this number yet. Contact your clinic.',
  'auth/app-not-authorized': 'This copy of the app could not be confirmed. Update the app and try again.',
  'auth/missing-client-identifier': 'This copy of the app could not be confirmed. Update the app and try again.',
  'auth/invalid-app-credential': 'This copy of the app could not be confirmed. Update the app and try again.',
  'auth/captcha-check-failed': 'The security check did not finish. Please try again.',
  'auth/web-context-cancelled': 'The security check was closed before it finished. Please try again.',
};

const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code;

export const isWrongCode = (error: unknown) => codeOf(error) === 'auth/invalid-verification-code';

export function phoneAuthMessage(error: unknown) {
  const code = codeOf(error);
  return (typeof code === 'string' && MESSAGES[code]) || 'We could not verify your phone. Please try again.';
}
