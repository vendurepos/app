import type { Payment } from '@vendure/core';

/** app#622: a payment the Stripe Terminal handler took; its transactionId is the PaymentIntent id, repeated in metadata.stripe and metadata.tender. */
export function isTallyStripePayment(payment: Pick<Payment, 'transactionId' | 'metadata'>): boolean {
  return /^pi_[A-Za-z0-9]+$/.test(payment.transactionId) && payment.metadata?.stripe?.paymentIntentId === payment.transactionId &&
    payment.metadata?.tender?.reference === payment.transactionId;
}
