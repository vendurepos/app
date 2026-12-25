# 9.5e supersedes D-3: Standard prints the template, not the screen

Status: Accepted, amended 2026-12-25 (a thermal template in the dialog prints a thermal body)
Date: 2026-12-09

## Context

Receipt templates arrived in 9.5c (spec `spec-9.5c-receipt-templates.md`, 2026-11-22). That spec's decision D-3 reads: "Standard has no body. ... Standard prints the on-screen receipt as today. A Mustache Standard is TallyUI's job." D-4 extends this to a thermal template routed to the print dialog, which prints the on-screen receipt in the same way. A dialog print is a `window.print()` of the till's page, and TallyUI's print style (`injectPrintStyle`, `data-print="hide"`) hides everything except the receipt.

This has two costs:

- **The printed page depends on print CSS.** Every new element on the till needs a `print: 'hide'`, or it ends up on the customer's receipt.
- **The printed page depends on what covers the till.** The print sheet's D-2 gates (`print-cover.ts`, the marker check in `receipt-print-sheet.tsx`) exist so that a dialog print does not print the till's next sale, a panel or an overlay.

WCPOS v2 prints its Standard receipt from a logicless HTML template. TallyUI 6.21.0 ships that body as `DEFAULT_RECEIPT_HTML_TEMPLATE`. It renders over `receiptTemplateData` with `renderLogiclessTemplate`, and `createSystemPrintTransport` prints it from its own hidden frame.

## Decision

The front desk ruled on 2026-12-09 (option (a)).

1. Every receipt that goes to the print dialog prints TallyUI's `DEFAULT_RECEIPT_HTML_TEMPLATE`, unchanged, rendered from the receipt's `receiptTemplateData` and sent through `createSystemPrintTransport`. This covers:
   - Print on the print sheet;
   - Print after each sale with no direct printer;
   - "Print with the dialog" after a direct print fails;
   - the order reprint.

   A thermal template routed to the dialog prints this body too, which supersedes D-4. A thermal body in the dialog is R12's job. (Done 2026-12-25; see the amendment.)
2. **One render path.** The print sheet's preview shows the same HTML. It comes from the same function with the same data, so the preview and the paper are the same HTML.
3. **No app copy.** The app keeps no copy or fork of the HTML. If the body lacks something the receipt must carry, it is fixed in TallyUI.
4. **The unpaid bill keeps the page print, for this slice only.** Order details › Print still uses `window.print()` and the print style. Moving it to a template is the next item on CHECKLIST 9.5, so that two print paths do not become permanent.
5. **The D-2 gates are unchanged.** A dialog print still goes only once the sheet has left and the receipt is still shown.

Why: the printed page must not depend on print CSS or on what covers the till, and this is v2's shape.

## Consequences

- A paper receipt carries what TallyUI's body carries, with TallyUI's labels ("Cash" and "Card terminal" where the screen says "Cash tendered" and "Card"). Against the screen it adds the date, "Copy N" on a reprint, payment references, tax IDs, the note, and the cash rounding row among the charges.
- The address and register rows print only when the app passes `storeAddress` and `registerName`. Today it passes neither, so neither prints, as on the old paper.
- Where 6.20.0's body printed less than the screen did, TallyUI fixed it (Decision point 3, desk 2026-12-09; the list is in app#793), and the paper is on 6.21.0:
  - **Order row (G1).** The live receipt passes `orderNumber` from `liveReceiptOrderNumber` (`lib/standard-receipt.ts`): the store's order code once the store has numbered the sale, else the screen's short reference (`orderReference`), never the full local id. A reprint prints the stored order's code as before.
  - **Tender labels (G2).** A tender prints a listed method's title only when its payment method is that listed code, which in practice is a reprinted non-till order (`storedReceiptData`), or a till order whose `tallyPayments` is missing or unreadable and whose payment has no `metadata.tender`, which also falls back to `payment.method` (`stored-receipt.ts`).
    - Every till leg is `cash` or `external` with the listed code in `methodId`, and TallyUI labels it "Cash" or "Card terminal", on the live receipt and on the reprint. A voucher tile therefore prints "Card terminal".
    - An unlisted id-shaped method is humanised ("tally-pos" prints "Tally pos").
    - Whether a till leg should print its listed title is TallyUI's to decide (as in G5).
  - **Tax total (G3).** A "Total tax" row ("incl. Tax" on inclusive prices) prints above the rate rows, which are indented, when the charged rate rows alone do not show the tax; one charged rate equal to the tax prints as before.
  - **Document mode (G4).** The print frame renders in standards mode, as the preview does, so its table cells take the same font size.
- Direct thermal paper prints the same receipt object, so on 6.21.0 its Order row also prints the store code or the short reference, and a reprinted non-till tender prints the listed title or the humanised id rather than the raw code.
- **Till label (G5).** On TallyUI 6.22.0 a till session's live paper (Standard and thermal) labels the cashier row "Till" with the till's name (`cashierKind` from `liveReceiptCashierKind`, `lib/standard-receipt.ts`); a staff session's says "Cashier". The on-screen receipt is TallyUI#2063.
- Native has no receipt print path today: Print receipt is drawn only on the web. The template transport is web-only here, so nothing on native changes.
- Tests that recorded `window.print()` for receipts read TallyUI's print frame (`#tallyui-print-frame`) instead.

## Amendment, 2026-12-25: a thermal template prints its thermal body in the dialog (R12)

The print sheet and the order reprint now print the template the cashier picked. With Thermal receipt 80 mm or 58 mm and the print dialog, the paper is TallyUI's thermal template for that width (`DEFAULT_RECEIPT_TEMPLATES`), rendered as HTML from the same `receiptTemplateData` and sent through the same print frame. The preview is the same HTML (Decision 2), at that paper's width. The app still keeps no copy of a body (Decision 3).

- **Unchanged:** Standard; the unpaid bill; every direct print to an Epson or Star printer, unless the receipt holds a character XML does not allow (below); and the prints no template was picked for, which stay Standard: Print after each sale with no direct printer, and "Print with the dialog" after a direct print fails.
- **What the thermal body says differently from Standard:** it lists each line's SKU, and it has no tax total row ("Total tax", or "incl. Tax" on tax-inclusive prices). Direct thermal paper is the same in both.
- **The app adds print CSS in front of the body** (`PRINT_CSS`, `lib/standard-receipt.ts`): page margins of 4 mm on 80 mm paper and 5 mm on 58 mm, and type sized so the 48 or 32 columns fill what is left. TallyUI's body is wider than the paper, and with the browser's default margins its amounts were cut off. If a printer driver reports the page as 72 mm or 48 mm wide, the fit relies on the browser shrinking the page, which Chromium does; Safari and Firefox are not checked. The preview on screen is not affected. This is an addition to Decision 3, to be dropped once TallyUI's body does it.
- **Characters XML does not allow are removed** from the receipt's text, option names included, before either thermal render, dialog or direct (`lib/xml-safe.ts`). A vertical tab pasted into a note made the parser throw: the preview took the whole till down, and a direct print failed. Also TallyUI's to take over.
- **Preview and direct paper can differ.** The preview writes the currency symbol, where a printer whose code page lacks it prints the ISO code; the printer writes "-" and "x" for "−" and "×". A direct printer uses its own column count (42 by default) and, when picked for one print, its own paper width, not the template's. No amount differs.
- The body ends with TallyUI's cut mark, a dashed line with scissors. The dialog prints it too, with most of the scissors clipped at the paper's edge.
