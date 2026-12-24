import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';

import { ApiError, errorMessage } from '@/lib/api';
import { useLiveSubscribe } from '@/state/LiveState';
import { useSession } from '@/state/SessionState';
import type { Checkout, PaymentDetail } from '@/types';
import { tr } from '@/i18n/translate';

import { CheckoutUnavailable, openCheckout } from './checkout';

const POLL_FIRST_MS = 5_000;
const POLL_MAX_MS = 60_000;
// Android can bring the app back without ever saying how checkout ended.
const RETURN_GRACE_MS = 2_500;

const unsettled = (payment: PaymentDetail) => payment.status === 'pending' || payment.checkout !== null;

/**
 * One payment and what can be done with it. The server is the only source of truth: after checkout, on coming back to
 * the app and while the bank is deciding, it is asked again, and it asks Razorpay.
 */
export function usePayment(id: string) {
  const { call } = useSession();
  const subscribe = useLiveSubscribe();
  const [payment, setPayment] = useState<PaymentDetail | null>(null);
  /** Razorpay could not be asked, so whether money moved is not known yet. */
  const [unknown, setUnknown] = useState(false);
  const [error, setError] = useState<{ code: string; message: string } | null>(null);
  const [busy, setBusy] = useState<'checkout' | 'checking' | 'cancelling' | null>(null);
  /** Set while the web checkout is on screen. */
  const [webCheckout, setWebCheckout] = useState<Checkout | null>(null);
  const endWebCheckout = useRef<((loaded: boolean) => void) | null>(null);
  const inCheckout = useRef(false);
  const latest = useRef(0);
  const path = `/v1/patient/payments/${encodeURIComponent(id)}`;

  const show = useCallback((next: PaymentDetail) => {
    latest.current += 1;
    setPayment(next);
    setUnknown(false);
    setError(null);
  }, []);

  const load = useCallback(
    async (ask = false) => {
      const request = (latest.current += 1);
      const current = () => request === latest.current;
      let known: PaymentDetail | null = null;
      try {
        known = await call<PaymentDetail>(path);
        // Nothing can change any more, or not without news from the server.
        if (!ask && !unsettled(known)) {
          if (current()) show(known);
          return;
        }
        const checked = await call<PaymentDetail>(`${path}/sync`, { method: 'POST' });
        if (current()) show(checked);
      } catch (failure) {
        if (!current()) return;
        if (known) setPayment(known);
        setUnknown(true);
        setError({ code: failure instanceof ApiError ? failure.code : 'UNKNOWN', message: errorMessage(failure) });
      }
    },
    [call, path, show],
  );

  useEffect(() => {
    load();
    return subscribe(['payments', 'appointments'], () => load());
  }, [load, subscribe]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      if (!inCheckout.current) {
        load();
      } else if (Platform.OS === 'android' && !endWebCheckout.current) {
        // Checkout is its own Android screen, so being active again means it has closed.
        timer = setTimeout(() => {
          if (!inCheckout.current) return;
          inCheckout.current = false;
          setBusy(null);
          load();
        }, RETURN_GRACE_MS);
      }
    });
    return () => {
      subscription.remove();
      clearTimeout(timer);
    };
  }, [load]);

  // While the bank decides, ask again, less often each time.
  const waiting = payment !== null && (payment.processing || unknown);
  useEffect(() => {
    if (!waiting) return;
    let delay = POLL_FIRST_MS;
    let timer: ReturnType<typeof setTimeout>;
    const next = () => {
      timer = setTimeout(async () => {
        if (AppState.currentState === 'active' && !inCheckout.current) await load();
        next();
      }, delay);
      delay = Math.min(delay * 2, POLL_MAX_MS);
    };
    next();
    return () => clearTimeout(timer);
  }, [waiting, load]);

  // The time is released when the hold runs out; show that without waiting for news.
  const expiresAt = payment?.checkout ? payment.expiresAt : null;
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setTimeout(() => load(), Math.max(new Date(expiresAt).getTime() - Date.now(), 0) + 1_000);
    return () => clearTimeout(timer);
  }, [expiresAt, load]);

  const closeWebCheckout = useCallback((loaded: boolean) => {
    endWebCheckout.current?.(loaded);
    endWebCheckout.current = null;
    setWebCheckout(null);
  }, []);

  const pay = useCallback(async () => {
    if (!payment?.checkout || inCheckout.current) return;
    inCheckout.current = true;
    setBusy('checkout');
    setError(null);
    try {
      const result = await openCheckout(payment.checkout);
      if (result) show(await call<PaymentDetail>(`${path}/verify`, { method: 'POST', body: result }));
      else await load();
    } catch (failure) {
      if (failure instanceof CheckoutUnavailable) {
        const { checkout } = payment;
        const loaded = await new Promise<boolean>((resolve) => {
          endWebCheckout.current = resolve;
          setWebCheckout(checkout);
        });
        await load();
        if (!loaded) setError({ code: 'CHECKOUT_UNAVAILABLE', message: tr('Razorpay could not be opened. Check your connection and try again.') });
      }
      // The result could not be delivered or was refused. Razorpay still knows the truth.
      else await load();
    } finally {
      inCheckout.current = false;
      setBusy(null);
    }
  }, [call, load, path, payment, show]);

  const check = useCallback(async () => {
    setBusy('checking');
    await load(true);
    setBusy(null);
  }, [load]);

  const cancel = useCallback(async () => {
    setBusy('cancelling');
    try {
      show(await call<PaymentDetail>(`${path}/cancel`, { method: 'POST' }));
    } catch (failure) {
      await load();
      setError({ code: failure instanceof ApiError ? failure.code : 'UNKNOWN', message: errorMessage(failure) });
    } finally {
      setBusy(null);
    }
  }, [call, load, path, show]);

  return { payment, unknown, error, busy, webCheckout, closeWebCheckout, pay, check, cancel, reload: load };
}
