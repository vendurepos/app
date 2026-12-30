// The email handler is the `@vendurepos/plugin/email` entry (src/email.ts), so this entry never
// requires the optional @vendure/email-plugin.
export { TallyPosPlugin } from './plugin';
export type { TallyPosPluginOptions } from './plugin';
export { TallyReceiptEmailEvent } from './events/receipt-email.event';
export { RECONCILE_TASK_MAX_PAYMENTS, RECONCILE_TASK_TIMEOUT_MS, tallyReconcilePendingRefundsTask } from './config/pending-refund-task';
export { tallyPruneAttemptsTask } from './config/attempt-prune-task';
export { tallyPosApproveVariance, tallyPosPairDisplay, tallyPosRefund, tallyPosResetDisplayDevice, tallyPosSell, tallyPosTaxExempt } from './config/permissions';
export { POS_TILL_ROLE_CODE, POS_TILL_PERMISSIONS } from './config/pos-till-role';
export { TallyPriceStrategy } from './config/strategies';
export { TallyCommand } from './entities/tally-command.entity';
export { OrderCreateService } from './service/order-create.service';
export type { OrderCreateResult, PricingStage, TotalWarning } from './service/order-create.service';
export type { CustomerDisplayOptions, IceServer } from './service/display-signalling.service';
export { RegisterService } from './service/register.service';
export type { RegisterEnvelope, RegisterResult } from './service/register.service';
export {
  TallyRegister, TallyRegisterApproval, TallyRegisterClosure, TallyRegisterMovement, TallyRegisterSession, TallyRegisterSessionStatus,
} from './entities/register.entities';
export { TallyCashierCheck } from './entities/cashier-check.entity';
export {
  BusinessRejection, INTERNAL_ERROR_CODE, PLATFORM_ERROR_CODE, TransientCommandError,
} from './service/errors';
export type { TransientKind } from './service/errors';
export { CLASSIFICATION, MAPPED_ERROR_RESULTS, PERMANENT_ERROR_RESULTS } from './service/classification';
export { TallyPos1790648006022 } from './migrations/1790648006022-TallyPos';
export { TallyPosVp2a1790720000000 } from './migrations/1790720000000-TallyPosVp2a';
export { TallyPosRegister1790800000000 } from './migrations/1790800000000-TallyPosRegister';
export { TallyPosV51790900000000 } from './migrations/1790900000000-TallyPosV5';
export { TallyPosRegisterV21791000000000 } from './migrations/1791000000000-TallyPosRegisterV2';
export { TallyPosRegisterOpenVersion1791100000000 } from './migrations/1791100000000-TallyPosRegisterOpenVersion';
export { TallyPosDisplay1791200000000 } from './migrations/1791200000000-TallyPosDisplay';
export { TallyPosRegisterApproval1791300000000 } from './migrations/1791300000000-TallyPosRegisterApproval';
export { TallyPosReceiptEmail1791400000000 } from './migrations/1791400000000-TallyPosReceiptEmail';
export { TallyPosDisplayDevice1791500000000 } from './migrations/1791500000000-TallyPosDisplayDevice';
export { TallyPosTaxExemptReason1791600000000 } from './migrations/1791600000000-TallyPosTaxExemptReason';
export { TallyPosClosureOpeningFloat1791700000000 } from './migrations/1791700000000-TallyPosClosureOpeningFloat';
export { TallyPosCashierCheck1791800000000 } from './migrations/1791800000000-TallyPosCashierCheck';
export { TallyPosCashierAttribution1791900000000 } from './migrations/1791900000000-TallyPosCashierAttribution';
export { TallyPosClosureCountNote1792000000000 } from './migrations/1792000000000-TallyPosClosureCountNote';
export { TallyPosParkedTakeover1792100000000 } from './migrations/1792100000000-TallyPosParkedTakeover';
export { TallyPosApprovalCreatedAtTz1792200000000 } from './migrations/1792200000000-TallyPosApprovalCreatedAtTz';
export { TallyPosAttemptIndexes1792300000000 } from './migrations/1792300000000-TallyPosAttemptIndexes';
export { TallyPosHashedAttemptIdentifiers1792400000000 } from './migrations/1792400000000-TallyPosHashedAttemptIdentifiers';
export { TallyPosParkedIndexBothKinds1792500000000 } from './migrations/1792500000000-TallyPosParkedIndexBothKinds';
export { TallyPosDroppedCommands1792600000000 } from './migrations/1792600000000-TallyPosDroppedCommands';
export { TallyPosTerminalLeg1792700000000 } from './migrations/1792700000000-TallyPosTerminalLeg';
export { TallyPosContract71792800000000 } from './migrations/1792800000000-TallyPosContract7';
export { TallyPosContract81792900000000 } from './migrations/1792900000000-TallyPosContract8';
export { TallyPosReceiptStore1793000000000 } from './migrations/1793000000000-TallyPosReceiptStore';
