import { minorToMajor } from '../vendored/money';
import type { StripeDispute, StripeRefund, StripeTerminalClient } from './stripe-terminal-client';

/** #1153: the lookup runs inside the sale's transaction, so it is bounded; a sale never waits longer for a note. */
export const STRIPE_RECORDING_LOOKUP_DEADLINE_MS = 5_000;

type Listed = { data: Array<StripeRefund | StripeDispute>; has_more: boolean };

// Never rejects: whatever goes wrong becomes `error`, so a note can never fail the sale of a charged card.
async function read(kind: 'refund' | 'dispute', currency: string, list: () => Promise<Listed>) {
  try {
    const { data, has_more } = await list();
    const shown = data.filter(entry => entry.object === 'dispute' || (entry.status !== 'failed' && entry.status !== 'canceled'));
    if (!shown.length && has_more) throw new Error(`Stripe lists more than ${data.length} ${kind}s`);
    // Stripe amounts reach the plugin in hundredths only; see STRIPE_AMOUNT_DECIMALS in pending-refund-reconciler.ts.
    const text = shown.map(entry => `${kind} ${entry.id} of ${minorToMajor(entry.amount, 2)} `
      + `${(entry.object === 'dispute' ? entry.currency : currency).toUpperCase()} (${entry.status})`).join('; ');
    return { kind, text: has_more ? `${text} and more` : text };
  } catch (error) {
    // No secret key in a note or the log, also when the error does not come from the client, which redacts its own.
    const message = String((error as Error | undefined)?.message ?? error).replace(/(?:sk|rk)_\S+/g, '[redacted]');
    return { kind, text: '', error: message.slice(0, 200) };
  }
}

/** #1153: what Stripe shows was given back on card payments it had captured before this sale; undefined when nothing. Never throws. */
export async function stripeRecordingNote(legs: Array<{ paymentIntentId: string; clientFor: () => StripeTerminalClient }>, currency: string): Promise<string | undefined> {
  const notes = await Promise.all(legs.map(async ({ paymentIntentId, clientFor }) => {
    const reads = await Promise.all([
      read('refund', currency, () => clientFor().listRefunds(paymentIntentId, STRIPE_RECORDING_LOOKUP_DEADLINE_MS)),
      read('dispute', currency, () => clientFor().listDisputes(paymentIntentId, STRIPE_RECORDING_LOOKUP_DEADLINE_MS)),
    ]);
    const shown = reads.map(({ text }) => text).filter(Boolean).join('; ');
    const failed = reads.filter(({ error }) => error !== undefined);
    const unread = `${failed.map(({ kind }) => `${kind}s`).join(' and ')} could not be read (${failed[0]?.error})`;
    const start = `Stripe had already captured card payment ${paymentIntentId} when the till recorded this sale,`;
    if (shown) return `${start} and Stripe shows: ${shown}. Vendure shows the payment as paid in full. Check it in Stripe before you give money back.${failed.length ? ` Its ${unread}.` : ''}`;
    return failed.length ? `${start} but its ${unread}. Check in Stripe whether money was given back.` : undefined;
  }));
  return notes.filter(Boolean).join(' ') || undefined;
}
