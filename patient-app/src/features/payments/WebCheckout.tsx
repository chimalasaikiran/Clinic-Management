import { useMemo } from 'react';
import { ActivityIndicator, Linking, Modal, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';

import { IconButton } from '@/components/layout/AppHeader';
import { Text } from '@/components/ui/Text';
import { useT } from '@/i18n';
import type { Checkout } from '@/types';

import { PAGE_ORIGIN, RETURN_URL, webCheckoutPage } from './webCheckoutPage';

type Props = {
  checkout: Checkout | null;
  /** Checkout ended. `loaded` is false when Razorpay could not be opened at all; it never says whether money moved. */
  onClose: (loaded: boolean) => void;
};

/** Razorpay's web checkout, for versions of the app without its native one, such as Expo Go. */
export function WebCheckout({ checkout, onClose }: Props) {
  const { t } = useT();
  const { top, bottom } = useSafeAreaInsets();
  const html = useMemo(() => (checkout ? webCheckoutPage(checkout) : ''), [checkout]);

  return (
    <Modal visible={checkout !== null} animationType="slide" onRequestClose={() => onClose(true)}>
      <View className="flex-1 bg-white" style={{ paddingTop: top, paddingBottom: bottom }}>
        <View className="flex-row items-center gap-2 border-b border-line/30 px-4 py-2">
          <IconButton icon="arrow-back" label={t('Go back')} size={15} onPress={() => onClose(true)} />
          <Text className="font-pj-bd text-[17px] leading-6 text-ink">{t('Payment')}</Text>
        </View>
        {checkout ? (
          <WebView
            source={{ html, baseUrl: PAGE_ORIGIN }}
            originWhitelist={['*']}
            setSupportMultipleWindows={false}
            startInLoadingState
            renderLoading={() => (
              <View className="absolute inset-0 items-center justify-center bg-white">
                <ActivityIndicator color="#081e26" />
              </View>
            )}
            onMessage={({ nativeEvent }) => {
              if (nativeEvent.data === 'closed') onClose(true);
              if (nativeEvent.data === 'failed') onClose(false);
            }}
            onShouldStartLoadWithRequest={({ url }) => {
              if (url.startsWith(RETURN_URL)) {
                onClose(true);
                return false;
              }
              if (/^(https?|about|data|blob):/i.test(url)) return true;
              // A payment app, such as a UPI one.
              Linking.openURL(url).catch(() => undefined);
              return false;
            }}
            // Android does not ask before following a submitted form.
            onLoadStart={({ nativeEvent }) => {
              if (nativeEvent.url.startsWith(RETURN_URL)) onClose(true);
            }}
          />
        ) : null}
      </View>
    </Modal>
  );
}
