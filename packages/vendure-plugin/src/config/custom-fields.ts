import { CustomOrderFields, LanguageCode } from '@vendure/core';
import type { CustomFieldConfig } from '@vendure/core';
import { Index, getMetadataArgsStorage } from 'typeorm';

declare module '@vendure/core/dist/entity/custom-entity-fields' {
  interface CustomChannelFields {
    tallyReceiptName?: string | null;
    tallyReceiptAddress?: string | null;
    tallyReceiptPhone?: string | null;
  }
  interface CustomOrderFields {
    tallyClientOrderId?: string | null;
    tallySaleAt?: Date | null;
    tallyRegisterId?: string | null;
    tallySessionId?: string | null;
    tallyCashierRef?: string | null;
    tallyCashierAdministratorId?: string | null;
    tallyCashierCheckId?: string | null;
    tallyPayments?: string | null;
    tallyShipping?: string | null;
    tallySnapshot?: string | null;
    tallyRejectedClientOrderId?: string | null;
    tallyRejected?: boolean | null;
    tallyTaxExemptReason?: string | null;
    tallyTaxExemptCertificateId?: string | null;
  }
  interface CustomOrderLineFields {
    tallyUnitPrice?: number | null;
    tallyClientLineId?: string | null;
    tallyPriceIncludesTax?: boolean | null;
    tallyCustomName?: string | null;
    tallyCustomSku?: string | null;
  }
}

// ADR 0002 §3: read-only in the Admin API; the plugin writes them directly. Never on the Shop API (public: false): they hold the till's figures, payments, cashier and register ids. `unique` gives
// tallyClientOrderId its index; registerOrderIndexes gives the register and session ids theirs.
export const orderCustomFields: CustomFieldConfig[] = [
  { name: 'tallyClientOrderId', type: 'string', unique: true, readonly: true, public: false, nullable: true },
  { name: 'tallySaleAt', type: 'datetime', readonly: true, public: false, nullable: true },
  { name: 'tallyRegisterId', type: 'string', readonly: true, public: false, nullable: true },
  { name: 'tallySessionId', type: 'string', readonly: true, public: false, nullable: true },
  { name: 'tallyCashierRef', type: 'string', readonly: true, public: false, nullable: true },
  { name: 'tallyCashierAdministratorId', type: 'string', length: 64, readonly: true, public: false, nullable: true },
  { name: 'tallyCashierCheckId', type: 'string', length: 64, readonly: true, public: false, nullable: true },
  { name: 'tallyPayments', type: 'text', readonly: true, public: false, nullable: true },
  // The v5 shipping charge as JSON, read by the tally-in-store calculator (ADR 0005).
  { name: 'tallyShipping', type: 'text', readonly: true, public: false, nullable: true },
  { name: 'tallySnapshot', type: 'text', readonly: true, public: false, nullable: true },
  // Re-rulings 1 and 2: an admin-rejected order keeps its released client id here, and counts as never placed.
  { name: 'tallyRejectedClientOrderId', type: 'string', readonly: true, public: false, nullable: true },
  { name: 'tallyRejected', type: 'boolean', readonly: true, public: false, nullable: true },
  // #542: the staff-only exemption reason (order.create 13); never on the Shop API, a receipt or public history.
  { name: 'tallyTaxExemptReason', type: 'string', length: 200, readonly: true, public: false, nullable: true },
  { name: 'tallyTaxExemptCertificateId', type: 'string', length: 64, readonly: true, public: false, nullable: true },
];

export const orderLineCustomFields: CustomFieldConfig[] = [
  { name: 'tallyUnitPrice', type: 'int', readonly: true, public: false, nullable: true },
  { name: 'tallyClientLineId', type: 'string', readonly: true, public: false, nullable: true },
  { name: 'tallyPriceIncludesTax', type: 'boolean', readonly: true, public: false, nullable: true },
  // A v5 custom line's name and SKU (ADR 0005 ruling (a); used from job 4).
  { name: 'tallyCustomName', type: 'string', length: 255, readonly: true, public: false, nullable: true },
  { name: 'tallyCustomSku', type: 'string', length: 64, readonly: true, public: false, nullable: true },
];

// 9.5: an admin fills these in on the dashboard's channel page; /tally/v1/info gives them to the till. Never on the Shop API (public: false).
export const channelCustomFields: CustomFieldConfig[] = [
  { name: 'tallyReceiptName', type: 'string', public: false, nullable: true, label: [{ languageCode: LanguageCode.en, value: 'Receipt name' }] },
  { name: 'tallyReceiptAddress', type: 'text', public: false, nullable: true, label: [{ languageCode: LanguageCode.en, value: 'Receipt address' }] },
  { name: 'tallyReceiptPhone', type: 'string', public: false, nullable: true, label: [{ languageCode: LanguageCode.en, value: 'Receipt phone' }] },
];

// Custom fields have no index option, so the plain indexes go on the CustomOrderFields embeddable
// as TypeORM metadata, as Vendure itself indexes unique custom fields on MySQL (ruling 2). TypeORM
// then knows them: schema sync creates them, and generateMigration neither drops nor re-adds them.
const orderIndexes = [
  { name: 'IDX_tally_order_register_id', field: 'tallyRegisterId' },
  { name: 'IDX_tally_order_session_id', field: 'tallySessionId' },
  { name: 'IDX_tally_order_payment_session', field: 'tallySessionId', where: `"customFieldsTallypayments" LIKE '%"sessionId":%'` },
];

/** Idempotent: Vendure runs plugin configuration once for runMigrations and again for bootstrap. */
export function registerOrderIndexes() {
  const { indices } = getMetadataArgsStorage();
  for (const { name, field, where } of orderIndexes) {
    if (!indices.some(index => index.name === name)) Index(name, [field], { where })(CustomOrderFields);
  }
}
