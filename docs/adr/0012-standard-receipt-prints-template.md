# 9.5e supersedes D-3: Standard prints the template, not the screen

Status: Accepted
Date: 2026-12-09

## Context

Receipt templates arrived in 9.5c (spec `spec-9.5c-receipt-templates.md`, 2026-11-22). That spec's decision D-3 reads: "Standard has no body. ... Standard prints the on-screen receipt as today. A Mustache Standard is TallyUI's job." D-4 extends this to a thermal template routed to the print dialog, which prints the on-screen receipt in the same way. A dialog print is a `window.print()` of the till's page, and TallyUI's print style (`injectPrintStyle`, `data-print="hide"`) hides everything except the receipt.

This has two costs:

- **The printed page depends on print CSS.** Every new element on the till needs a `print: 'hide'`, or it ends up on the customer's receipt.
- **The printed page depends on what covers the till.** The print sheet's D-2 gates (`print-cover.ts`, the marker check in `receipt-print-sheet.tsx`) exist so that a dialog print does not print the till's next sale, a panel or an overlay.

WCPOS v2 prints its Standard receipt from a logicless HTML template. TallyUI 6.20.0 ships that body as `DEFAULT_RECEIPT_HTML_TEMPLATE`. It renders over `receiptTemplateData` with `renderLogiclessTemplate`, and `createSystemPrintTransport` prints it from its own hidden frame.

## Decision

The front desk ruled on 2026-12-09 (option (a)).

1. Every receipt that goes to the print dialog prints TallyUI's `DEFAULT_RECEIPT_HTML_TEMPLATE`, unchanged, rendered from the receipt's `receiptTemplateData` and sent through `createSystemPrintTransport`. This covers:
   - Print on the print sheet;
   - Print after each sale with no direct printer;
   - "Print with the dialog" after a direct print fails;
   - the order reprint.

   A thermal template routed to the dialog prints this body too, which supersedes D-4. A thermal body in the dialog is R12's job.
2. **One render path.** The print sheet's preview shows the same HTML. It comes from the same function with the same data, so what the cashier sees is what prints.
3. **No app copy.** The app keeps no copy or fork of the HTML. If the body lacks something the receipt must carry, it is fixed in TallyUI.
4. **The unpaid bill keeps the page print, for this slice only.** Order details › Print still uses `window.print()` and the print style. Moving it to a template is the next item on CHECKLIST 9.5, so that two print paths do not become permanent.
5. **The D-2 gates are unchanged.** A dialog print still goes only once the sheet has left and the receipt is still shown.

Why: the printed page must not depend on print CSS or on what covers the till, and this is v2's shape.

## Consequences

- A paper receipt now carries what TallyUI's body carries: the store's address lines, the cashier and the register, beside the lines, totals, payments and change shown on screen. Its wording follows TallyUI's labels, such as "Cash" and "Card terminal" where the screen says "Cash tendered" and "Card".
- Native has no receipt print path today: Print receipt is drawn only on the web. The template transport is web-only here, so nothing on native changes.
- Tests that recorded `window.print()` for receipts read TallyUI's print frame (`#tallyui-print-frame`) instead.
