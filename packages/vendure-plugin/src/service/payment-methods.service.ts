import { Injectable } from '@nestjs/common';
import { ConfigArgService, Logger, PaymentMethod, TransactionalConnection, TranslatorService } from '@vendure/core';
import type { Order, RequestContext } from '@vendure/core';
import { TALLY_PAYMENT_METHOD_CODE, cashRoundingOf, isTallyMethod, tallyPaymentChecker, tenderKind } from '../config/strategies';
import type { CashRounding } from '../config/strategies';
import type { OrderCreatePayment } from '../vendored/commands';
import { TALLY_STRIPE_TERMINAL_HANDLER_CODE } from './constants';
import { loggerCtx } from './errors';

/** order.create 10 adds methodId, which the vendored 4.1.0 type does not carry yet. */
export type TenderPayment = OrderCreatePayment & { methodId?: string };
export type TenderMethod = { code: string; name: string; kind: 'cash' | 'card' | 'other'; rounding?: CashRounding };
/** TallyUI#1741: readers is always empty because /info never calls Stripe. */
export type StripeTenderMethod = {
  code: string; name: string; kind: 'card';
  capture: { mode: 'server'; provider: 'stripe_terminal'; hardware: { discovery: 'server'; readers: []; defaultReader: null; lockToDefault: false } };
};
/** R3: a payment recorded under tally-pos because its method could not take it; the till ignores the code as unknown. */
export type MethodFallback = { code: 'payment_method_fallback'; clientPaymentId: string; methodId: string; reason: 'disabled' | 'ineligible' | 'unknown' | 'duplicate_code' };
/** The channel's Tally methods, and the codes two or more enabled methods of any handler share there: Vendure picks either one. */
export type TallyMethods = PaymentMethod[] & { shared: Set<string>; held: Map<string, string> };

export function handlerLabel(handlerCode: string): string {
  if (handlerCode === TALLY_PAYMENT_METHOD_CODE) return 'Tally POS';
  if (handlerCode === TALLY_STRIPE_TERMINAL_HANDLER_CODE) return 'Stripe Terminal';
  return handlerCode;
}

/** 3.2a: the channel's Tally POS payment methods, Vendure PaymentMethods on the plugin's own handler. */
@Injectable()
export class PaymentMethodsService {
  constructor(private connection: TransactionalConnection, private configArgs: ConfigArgService, private translator: TranslatorService) {}

  /** Every Tally method in ctx's channel, enabled or not, id ascending. The handler is a JSON column, so it is filtered here. */
  async tallyMethods(ctx: RequestContext): Promise<TallyMethods> {
    return this.methodsFor(ctx, isTallyMethod);
  }

  /** app#623: the channel's Stripe Terminal methods for refunding tenders taken by that handler. */
  async stripeTerminalMethods(ctx: RequestContext): Promise<TallyMethods> {
    return this.methodsFor(ctx, method => method.handler.code === TALLY_STRIPE_TERMINAL_HANDLER_CODE);
  }

  async stripeLegs(ctx: RequestContext, payments: TenderPayment[]): Promise<Array<PaymentMethod | 'unusable' | undefined>> {
    if (!payments.some(payment => payment.methodId !== undefined)) return payments.map(() => undefined);
    const methods = await this.stripeTerminalMethods(ctx);
    return payments.map(({ methodId }) => {
      if (!methods.some(method => method.code === methodId)) return undefined;
      return methods.shared.has(methodId!) ? 'unusable' : methods.find(method => method.code === methodId && method.enabled) ?? 'unusable';
    });
  }

  private async methodsFor(ctx: RequestContext, filter: (method: PaymentMethod) => boolean): Promise<TallyMethods> {
    const methods = await this.connection.getRepository(ctx, PaymentMethod).find({
      where: { channels: { id: ctx.channelId } }, relations: ['translations'], order: { id: 'ASC' },
    });
    const enabled = methods.filter(method => method.enabled).map(method => method.code);
    const held = new Map<string, string>();
    for (const method of methods) {
      if (method.enabled && !filter(method) && !held.has(method.code)) held.set(method.code, method.handler.code);
    }
    return Object.assign(methods.filter(filter), { shared: new Set(enabled.filter((code, index) => enabled.indexOf(code) !== index)), held });
  }

  heldBy(methods: TallyMethods, code: string): string | undefined {
    return methods.some(method => method.enabled && method.code === code) ? undefined : methods.held.get(code);
  }

  /** Why Vendure cannot resolve this code to exactly one enabled Tally method, or undefined when it can. */
  unusable(methods: TallyMethods, code: string): 'unknown' | 'duplicate_code' | 'disabled' | undefined {
    if (!methods.some(method => method.code === code)) return 'unknown';
    if (methods.shared.has(code)) return 'duplicate_code';
    return methods.some(method => method.code === code && method.enabled) ? undefined : 'disabled';
  }

  /** The methods a till may offer: usable, no checker or the plugin's own, never the plugin's own tally-pos row. */
  async listed(ctx: RequestContext, methods?: TallyMethods): Promise<TenderMethod[]> {
    const tally = methods ?? await this.tallyMethods(ctx);
    return tally.filter(method => method.enabled && !tally.shared.has(method.code) && method.code !== TALLY_PAYMENT_METHOD_CODE
        && (!method.checker || method.checker.code === tallyPaymentChecker.code))
      .map(method => {
        const rounding = cashRoundingOf(method);
        return { code: method.code, name: this.translator.translate(method, ctx).name, kind: tenderKind(method), ...(rounding ? { rounding } : {}) };
      });
  }

  async listedStripeTerminal(ctx: RequestContext): Promise<StripeTenderMethod[]> {
    const methods = await this.stripeTerminalMethods(ctx);
    return methods.filter(method => method.enabled && !methods.shared.has(method.code) && method.code !== TALLY_PAYMENT_METHOD_CODE
        && (!method.checker || method.checker.code === tallyPaymentChecker.code))
      .map(method => ({
        code: method.code, name: this.translator.translate(method, ctx).name, kind: 'card',
        capture: { mode: 'server', provider: 'stripe_terminal', hardware: { discovery: 'server', readers: [], defaultReader: null, lockToDefault: false } },
      }));
  }

  /** R2: each payment's method code (a methodId naming no Tally method falls back at payment time, R3), the shared codes and the listed methods. */
  async resolve(ctx: RequestContext, payments: TenderPayment[]): Promise<{ codes: string[]; shared: Set<string>; listed: TenderMethod[] }> {
    const methods = await this.tallyMethods(ctx);
    const listed = await this.listed(ctx, methods);
    const codes: string[] = [];
    for (const { method, methodId } of payments) {
      codes.push(methodId ?? (listed.some(tally => tally.code === method) ? method : TALLY_PAYMENT_METHOD_CODE));
    }
    return { codes, shared: methods.shared, listed };
  }

  /**
   * R3: why each resolved code (other than tally-pos) cannot take a payment now, decided before createPayment from the
   * channel's methods, never Vendure's getEligiblePaymentMethods, which runs every method's checker in the channel.
   */
  async fallbacks(ctx: RequestContext, order: Order, codes: string[]): Promise<Map<string, MethodFallback['reason']>> {
    const reasons = new Map<string, MethodFallback['reason']>();
    const own = [...new Set(codes)].filter(code => code !== TALLY_PAYMENT_METHOD_CODE);
    if (!own.length) return reasons;
    const methods = await this.tallyMethods(ctx);
    for (const code of own) {
      let reason: MethodFallback['reason'] | undefined = this.unusable(methods, code);
      const method = methods.find(tally => tally.code === code && tally.enabled);
      // Only the method's own checker runs, as Vendure runs it (payment-method.service.js:219-220); a throw is ineligible.
      if (!reason && method?.checker) {
        try {
          const eligible = await this.configArgs.getByCode('PaymentMethodEligibilityChecker', method.checker.code)
            .check(ctx, order, method.checker.args, this.translator.translate(method, ctx));
          if (eligible === false || typeof eligible === 'string') reason = 'ineligible';
        } catch (error) {
          Logger.warn(`Payment method ${code}: its eligibility checker threw (${error instanceof Error ? error.message : String(error)})`, loggerCtx);
          reason = 'ineligible';
        }
      }
      if (reason) reasons.set(code, reason);
    }
    return reasons;
  }
}
