# Register contract 4 stores the closure's opening float as the till sent it

Status: Accepted
Date: 2026-12-04

## Context

TallyUI 6.11.0 adds register contract version 4. It is version 3 plus one optional field on `register.closure.submit`:

```ts
openingFloat?: { countedMinor: number; expectedMinor?: number; varianceMinor?: number }
```

This is the till's own count of the opening float, its expected float and the difference between them, frozen when the till closes. The till sends version 4 only when the store's `/tally/v1/info` `contracts.register` lists 4. When a figure would break the rules below, the till leaves the whole `openingFloat` out rather than block the closure. TallyUI core checks version 4 as:
- `countedMinor`: a safe integer, 0 or more;
- `expectedMinor`: optional, a safe integer, 0 or more;
- `varianceMinor`: optional, a safe integer.

VendurePOS app#705 waits for this plugin to advertise register 4. That is the desk ruling of 2026-12-04: accept closure.submit v4, store `openingFloat`, advertise register 4.

The plugin already holds an opening float of its own: the session's `countedFloatMinor`, set at `register.session.open`. The server's expected cash and variance, and version 3's approval threshold, start from that value.

## Decision

- `REGISTER_VERSIONS` becomes `[1, 2, 3, 4]`. All five register commands accept version 4. Every rule that applies "from version 3" applies to version 4 too.
- `openingFloat` is checked strictly in `registerStrictErrors`, with the same rules as TallyUI core. Anything else is refused `invalid_payload` and not stored:
  - an unknown key;
  - a value that breaks its rule;
  - an `openingFloat` that is not a plain object;
  - an `openingFloat` at version 1 to 3.
- The closure row stores the three figures in nullable `bigint` columns, through migration `TallyPosClosureOpeningFloat1791700000000`. A figure the till left out is stored as `null`.
- The figures are informational:
  - the plugin does not compare them with the session's `countedFloatMinor`;
  - it does not check `varianceMinor = countedMinor − expectedMinor`;
  - they feed no expected figure, variance or approval.
- The register read (`GET /tally/v1/registers/:id`) does not return them yet. That is additive at version 1 and waits for a consumer.

## Consequences

- A till on TallyUI 6.11.0 or later sends its closures at version 4 once this version runs, and a store keeps the till's float count beside its own.
- A till older than 6.11.0 still sends version 3 or below. It never sends `openingFloat`, so nothing changes for it.
- A difference between the till's `countedMinor` and the session's `countedFloatMinor` is stored, never refused. Refusing a closure for an informational figure would leave the register unable to close.
- The migration's `down` deletes the recorded figures. A rollback can leave the columns in place, because the old version ignores them.
