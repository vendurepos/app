# What a barcode scan does

The rule (Front desk, 2026-09-30): **a scan is intent to sell and is never silent.**

- It adds visibly wherever a sale can be edited, closing panels or sheets to do so.
- It starts a sale where none is open.
- It shows a notice where adding is impossible (payment taken, register counting or closing).
- It reaches the cart only while the till is the screen in front (Front desk, 2026-11-12). The till screen stays
  mounted under a screen pushed over it (Settings), and its wedge listener stands down while it is not focused
  (`useFocusEffect` in `Sale`), so a scan never adds to a sale nobody can see.

A keyboard-wedge scan is caught by `useWedgeScanner` (`apps/pos/lib/use-wedge-scanner.ts`) wherever the focus is,
except in a non-money text field, and handled by the `useWedgeScanner` callback in `Sale` (`apps/pos/components/till-screen.tsx`). That
callback checks, in this order: close any open panel; an unknown code; the register counting or closing; a payment
taken; the receipt or a tender; then add. "Adds, line lit up" means the cart line for the item is highlighted
briefly (`cart-line-highlight-<SKU>`); "Cart tab lights up" means the narrow Cart tab's count and total tick up and
the tab is highlighted (`tab-cart-highlight`) while the Products tab stays shown. On a focused row, switch, tab or
button, the first character passes unless it arrives within a gap of Enter. The listener stops subsequent fast
characters on keydown and keyup so a space or letter cannot press the control (#798). Auto-repeats during the run
and composing characters pass. Both count towards the scan length.
A fast Tab (without Shift, Ctrl, Alt or Meta) ends a scan as Enter does and moves no focus (#1244). A Tab after fewer
characters than the shortest scan length is a normal Tab.
After a scan's Enter or Tab, the listener stops each consecutive Enter within a gap of the previous one on keydown and keyup.

A camera scan (web, the Products search's camera button, TallyUI's `CameraScannerPanel`) goes through the same
`onScan` in `Sale` as a wedge scan, so every row below applies. It is not affix-stripped. A partial read under the
shortest scan length is dropped silently. An item resting in view is added once (TallyUI `createScanSession`, continuous,
1.2 s), and an EAN/UPC read with a bad check digit is dropped. Scan sounds are the same. While the catalogue is hidden
(the narrow Cart tab, a wide tender), the panel is unmounted and the camera let go; showing the catalogue again reopens
it. On iOS and Android the same panel uses expo-camera's viewfinder (1.7b, not yet proven on a device: #319); where the camera module is absent the button is hidden.

A scanner connected directly (web, Settings › Barcode scanning › Direct connection: USB HID-POS over WebHID or USB
serial over Web Serial, TallyUI's `ScanHubProvider`) also goes through the same `onScan`, only while the till is in
front, so every row below applies. TallyUI drops a code under the shortest scan length, and on serial takes off the prefix and suffix (a HID-POS report
carries the bare code).
If the scanner also types the code as a keyboard, the copy from the other source within 500 ms is dropped
(`createScanDedupe`, `lib/device-scanner.ts`, TallyUI's rule) and plays no sound. Not yet proven on a real scanner.

| Surface | What a scan does | Where |
|---|---|---|
| Products tab (narrow), cart stage | Adds; the Cart tab lights up and Products stays shown. | `Sale`, `add(entry, !onProducts)` |
| Cart tab (narrow), cart stage | Adds, line lit up. | `Sale`, `add` |
| Wide layout, cart stage | Adds, line lit up. | `Sale`, `add` |
| Orders panel open | Closes the panel; on narrow switches to the Cart tab; adds, line lit up. | `Sale`, `panelOpen` → `onClosePanels`, `setTab('cart')` |
| Customers panel open, focus off its search | Closes the panel; on narrow switches to the Cart tab; adds, line lit up. | `Sale`, `panelOpen` → `onClosePanels`, `setTab('cart')` |
| Register panel open (session open, not counting) | Closes the panel; on narrow switches to the Cart tab; adds, line lit up. | `Sale`, `panelOpen` → `onClosePanels`; `RegisterPanel` mounts only while open |
| Cash-movement sheet open, focus off its fields | Closes the sheet and the Register panel under it (it does not come back when the panel is reopened), then as for the Register panel. | `Sale`, `onClosePanels`; `SignedInCatalogue` mounts `RegisterPanel` only while open |
| Cash-movement sheet open, focus in the reason | The field keeps the keys (the code is typed into it); nothing is added. | `useWedgeScanner` leaves non-money inputs alone |
| Focus in a money field (counted cash or a counted tender, cash tendered, the float, a movement amount, a discount value, a stock quantity in the Products panel, a refund quantity, the sync timing fields in Store health) | A scanner-fast burst that meets the shortest scan length and ends with a fast Enter or Tab is a scan (Front desk, 2026-09-30; Tab, #1244). The scan drops any keys still held, its Enter or Tab goes no further, and the row for the surface applies (counting gives `scan-finish-closing`, a tender with cash typed `scan-finish-sale`, an unknown code `scan-not-found`). A Tab after fewer characters than the shortest scan length is a normal Tab. If the page stalls or such a Tab is pressed in the field in the middle of a scan, digits already passed on stay in the field, but the scan's Enter still presses nothing. Typing at human speed, Enter included, stays typing. A money field is an `<input>` with `inputmode` `decimal` or `numeric`. TallyUI's amount inputs use `keyboardType="decimal-pad"` (or `inputMode="decimal"`) and quantity inputs use `keyboardType="number-pad"`. | `useWedgeScanner` holds each field's characters separately, including the first. Composing characters pass. Typing goes in at the caret after a gap, 24 ms unless Settings › Scanner says otherwise (native value setter, then an `input` event), provided the field is still connected and its value is unchanged. Backspace, Delete and the arrows put that field's held keys in first |
| The payment keypad (focus in the tender pane), a cart line's quantity or price keypad open, or the regular price, sale price or stock keypad of the Products panel's edit sheet open | The keypad holds digits, decimal points and commas typed without Alt, except during composition. A scan, ended by a fast Enter or Tab, drops any keys still held, its Enter or Tab goes no further, and the row for the surface applies. A cart line's keypads and the product edit sheet's price and stock keypads also tell a scan from typing on their own, using the same key gap and shortest barcode length from Settings. TallyUI's payment keypad also tells a scan from typing on its own and leaves the amount as it was, but it says that the number was read as a scan only for a scan the till's own scanner rule let through. Typing at human speed still types. A Tab after fewer characters than the shortest scan length is a normal Tab. If the page stalls or such a Tab is pressed on the keypad in the middle of a scan, digits already passed on stay in the keypad, but the scan's Enter still presses nothing. With one of the edit sheet's keypads open, the scan then closes the panel as for the Orders panel, and nothing is written. | `useWedgeScanner`, `keypad` |
| Register counting or closing (session `counting`, a close in flight or unwritten, or the Z sheet `ClosureSheet` showing) | Adds nothing; shows "Finish closing the register before scanning." (`scan-finish-closing`) until the register is done. The Z sheet stays open; while it shows, the notice shows over it (a `Portal`, below the sheet's `closure-unsynced` note). | `Sale`, `registerClosing` → `setScanNotice('finish-closing')`; `overSheet` → `Portal` |
| Tender, no payment | Goes back to the cart (Back to the cart), then adds, line lit up where the cart shows. | `Sale`, `sale.cancelTender()` |
| Tender with a payment (cash typed, a card tender started) or saving | Changes nothing; shows "Finish this sale before scanning the next item." (`scan-finish-sale`) until the tender ends. | `Sale`, `paying` → `setScanNotice('finish-sale')` |
| Receipt | Starts the next sale (New sale), then adds, line lit up where the cart shows. | `Sale`, `sale.newSale()` |
| No open register session | Adds as on the tab shown: only Pay waits for the register to open. | `Sale`, `add`; `OpenRegisterCard` in place of Pay |
| Focus in the Products search field | The search's own Enter looks the code up and adds it once; the wedge listener leaves it alone. The same holds for any other non-money text field (a movement reason, the sign-in fields, a note): the field keeps the keys. | `Catalogue` search; `useWedgeScanner` |
| Settings (pushed over the till) | Adds nothing to the sale. Settings › Scanner's "Barcode scanning test" shows the last key the scanner sent with its gap in ms (`scanner-test-key`) and the code detected after the prefix, suffix and shortest-length rules (`scanner-test-code`), with the scan sound as set. With the focus in one of its number fields a scan is still detected, but the last key is not updated. Back on the till, scans add again. | `Sale`, `useWedgeScanner(onScan, focused)`; `ScannerTestArea` in `lib/scanner-test-area.tsx` |
| Sign-in and the demo landing (no session) | Adds nothing; the till is not mounted, and no later sale picks the scan up. | No listener: `Sale` mounts only with a session |
| An unknown code (any surface) | Closes a panel or sheet as a found code would, then shows `No products match "<code>".` (`scan-not-found`); nothing else changes: the stage, cart and tab stay as they are. | `Sale`, `!entry` → `setScanNotice({ notFound })` |

Settings › Scanner's prefix and suffix are taken off a wedge scan after the shortest-length check and before the lookup, each only when it matches at the start or end exactly. Scan sounds (web, off by default) play WCPOS v2's high tone when the scan added a product and the low one for every other outcome on the rows above. Gap: a code entered through the Products search field goes through TallyUI's `Catalogue` search, which neither strips the prefix or suffix nor plays a sound, until TallyUI gives the search a scan hook.

## A new surface

A new surface inherits a row rather than getting its own ruling:

- **It is a screen of its own** (a route pushed over the till, or one that replaces it): the Settings row. The cart takes nothing while it is in front.
- Everything below is a surface on the till screen itself: the Orders panel, the Customers panel, the Register panel and its sheets, the customer picker, the Support sheet (it closes like the Orders panel), and any modal over the till.

- **It covers the sale and can be dismissed without losing anything** (a panel, a sheet, a dialog): the Orders panel
  row. Close it (add it to `panelOpen` / `onClosePanels`), then add with the line lit up.
- **The sale or the register is being finished on it** (money has moved, a count is in progress): the counting or
  tender-with-a-payment row. Add nothing and show a notice saying what to finish.
- **It has a text field with the focus:** the field keeps the keys, unless it is a money field. The money-field row applies
  to amounts (`keyboardType="decimal-pad"`, rendered as `inputmode="decimal"`) and quantities
  (`keyboardType="number-pad"`, rendered as `inputmode="numeric"`).
