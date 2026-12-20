import { Injectable } from '@nestjs/common';
import { ShippingMethod, TransactionalConnection, TranslatorService } from '@vendure/core';
import type { RequestContext } from '@vendure/core';
import { IsNull } from 'typeorm';
import { TALLY_SHIPPING_METHOD_CODE } from '../config/strategies';

export type ListedShippingMethod = { id: string; name: string };
const MAX_METHOD_ID_LENGTH = 64; // valueRangeErrors in value-ranges.ts enforces this for shipping[].methodId.
const MAX_METHOD_NAME_LENGTH = 255; // valueRangeErrors in value-ranges.ts enforces this for shipping[].name.

@Injectable()
export class ShippingMethodsService {
  constructor(private connection: TransactionalConnection, private translator: TranslatorService) {}

  async listed(ctx: RequestContext): Promise<ListedShippingMethod[]> {
    const methods = await this.connection.getRepository(ctx, ShippingMethod).find({
      where: { deletedAt: IsNull(), channels: { id: ctx.channelId } },
      relations: ['translations'], order: { id: 'ASC' },
    });
    const codes = methods.map(method => method.code);
    const shared = new Set(codes.filter((code, index) => codes.indexOf(code) !== index));
    return methods
      .filter(({ code }) => code.length > 0 && code.length <= MAX_METHOD_ID_LENGTH && code !== TALLY_SHIPPING_METHOD_CODE && !shared.has(code))
      .filter(({ translations }) => translations.length > 0)
      .map(method => ({ id: method.code, name: this.translator.translate(method, ctx).name }))
      .filter(({ name }) => name.length > 0 && name.length <= MAX_METHOD_NAME_LENGTH);
  }
}
