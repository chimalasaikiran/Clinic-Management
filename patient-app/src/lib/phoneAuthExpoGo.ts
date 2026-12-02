/**
 * Expo Go only, for development with Firebase test phone numbers.
 *
 * Expo Go has no Firebase native code, so this calls the same Firebase Authentication service over HTTPS. It sends a
 * placeholder instead of an app-check token, which Firebase accepts only for the console's "phone numbers for testing"
 * (the web library's `appVerificationDisabledForTesting` does the same). A real number is refused, so this can never
 * send an SMS. The ID token it returns is a normal Firebase token, checked by the ClinicOS API like any other.
 */
type Options = {
  /** The Firebase project's API key. It identifies the project and is not a secret. */
  apiKey: string;
  /** "host:port" of a local Firebase Authentication emulator, instead of Firebase itself. */
  emulator?: string;
};

export class FirebaseRequestError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** Firebase's HTTP error names, as the codes the native library would use. */
const CODES: Record<string, string> = {
  INVALID_CODE: 'auth/invalid-verification-code',
  SESSION_EXPIRED: 'auth/code-expired',
  INVALID_SESSION_INFO: 'auth/invalid-verification-id',
  INVALID_PHONE_NUMBER: 'auth/invalid-phone-number',
  TOO_MANY_ATTEMPTS_TRY_LATER: 'auth/too-many-requests',
  QUOTA_EXCEEDED: 'auth/quota-exceeded',
  OPERATION_NOT_ALLOWED: 'auth/operation-not-allowed',
  USER_DISABLED: 'auth/user-disabled',
  // What a number that is not set up for testing gets: the placeholder is not a real app check.
  CAPTCHA_CHECK_FAILED: 'app/test-number-only',
  INVALID_APP_CREDENTIAL: 'app/test-number-only',
  INVALID_RECAPTCHA_TOKEN: 'app/test-number-only',
  MISSING_APP_CREDENTIAL: 'app/test-number-only',
  BILLING_NOT_ENABLED: 'app/test-number-only',
};

export function expoGoPhoneAuth({ apiKey, emulator }: Options) {
  const base = emulator
    ? `http://${emulator}/identitytoolkit.googleapis.com/v1`
    : 'https://identitytoolkit.googleapis.com/v1';

  async function call(method: string, body: object) {
    let response: Response;
    try {
      response = await fetch(`${base}/accounts:${method}?key=${encodeURIComponent(apiKey)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      throw new FirebaseRequestError('auth/network-request-failed');
    }
    const result = (await response.json().catch(() => null)) as {
      sessionInfo?: string;
      idToken?: string;
      error?: { message?: string };
    } | null;
    if (!response.ok || !result) {
      // "TOO_MANY_ATTEMPTS_TRY_LATER : more detail": the name comes first.
      const name = result?.error?.message?.split(/[\s:]/)[0] ?? '';
      throw new FirebaseRequestError(CODES[name] ?? 'auth/unknown');
    }
    return result;
  }

  return {
    /** Starts a verification and returns the id the code must be checked against. */
    async sendCode(phoneNumber: string) {
      const { sessionInfo } = await call('sendVerificationCode', {
        phoneNumber,
        recaptchaToken: 'expo-go-test-number',
        clientType: 'CLIENT_TYPE_WEB',
      });
      if (!sessionInfo) throw new FirebaseRequestError('auth/unknown');
      return sessionInfo;
    },
    /** Checks the code and returns the Firebase ID token. */
    async confirmCode(sessionInfo: string, code: string) {
      const { idToken } = await call('signInWithPhoneNumber', { sessionInfo, code });
      if (!idToken) throw new FirebaseRequestError('auth/unknown');
      return idToken;
    },
  };
}
