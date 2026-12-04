import type { Payment } from '@vendure/core';
import { jsonbOf } from './sql-json';

/** app#622: a payment the Stripe Terminal handler took. Keep the marker equivalent to the one in unsettledStripePaymentSql. */
export function isTallyStripePayment(payment: Pick<Payment, 'transactionId' | 'metadata'>): boolean {
  return /^pi_[A-Za-z0-9]+$/.test(payment.transactionId) && payment.metadata?.stripe?.paymentIntentId === payment.transactionId &&
    payment.metadata?.tender?.reference === payment.transactionId;
}

/** Keep equivalent to isTallyStripePayment(payment) && payment.state !== 'Settled'. */
export function unsettledStripePaymentSql(alias: string): string {
  const id = `${alias}."transactionId"`, metadata = jsonbOf(`${alias}.metadata`);
  return `${alias}.state <> 'Settled' AND ${id} ~ '^pi_[A-Za-z0-9]+$'
    AND ${metadata} -> 'stripe' ->> 'paymentIntentId' = ${id} AND ${metadata} -> 'tender' ->> 'reference' = ${id}`;
}

/** An unsettled Stripe Terminal leg without confirmation that it took no charge. */
export function chargeMayHaveBeenTakenSql(alias: string): string {
  return `(${unsettledStripePaymentSql(alias)}) IS TRUE AND NOT (${alias}.state = 'Cancelled' OR (${alias}.state = 'Error' AND COALESCE(${jsonbOf(`${alias}.metadata`)} ->> 'stripeHold', '') = 'released'))`;
}
