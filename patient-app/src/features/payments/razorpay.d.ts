// The package ships its types in src/ without exposing them. Only what this app uses is described here.
declare module 'react-native-razorpay' {
  type Success = { razorpay_payment_id: string; razorpay_order_id?: string; razorpay_signature?: string };
  const RazorpayCheckout: { open(options: Record<string, unknown>): Promise<Success> };
  export default RazorpayCheckout;
}
