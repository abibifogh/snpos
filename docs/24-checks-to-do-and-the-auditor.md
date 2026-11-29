# Checks, To do, and the auditor

The admin is grouped by the job being done: **Today**, **Sales**, **Stock**, **Checks**, **Money**, **Books**, **Setup**. Every key in `ADMIN_SECTIONS` is what it was, so every permission already granted carries over. Old addresses redirect to their new place.

## What moved

| What | Was | Now |
|---|---|---|
| Approvals | Its own group and page | **Today › To do**, the To decide tab. Key `waiting`, unchanged. |
| Count | Stock › Count | **Checks › Counts** (`/counts`): Count log, Count now, Missed counts |
| Staff owing | A tab of Shifts | **Checks › Differences**, the Owing tab |
| Count differences | A card on Approvals | **Checks › Differences**, the To review tab. To decide shows a summary and a link. |
| HIVE file | On Staff owing | **Differences › Deductions & HIVE** |
| HIVE matching | Foot of Staff › People | **Staff › HIVE matching** |
| Cleaning | Setup | **Checks › Cleaning** |
| Discounts | Its own link | A tab of **Products** |
| Pre-orders | Only on the till | **Sales › Bookings**, beside Group bookings |
| Accountant tools | Its own link | One **Accounting** link with a Day to day / Accountant tools switch |
| Accounts on Money out | A tab | Only for somebody who cannot reach the chart of accounts in Accounting |

## The count log

`count-log.ts` (pure) and `count-log-store.ts`. One row per count:

- stock counted at the start or end of a shift (`shift_stock_checks`, grouped by shift and phase; `stock_counts` with a shift for the shop);
- a stocktake of a store room or the shop floor;
- the cash drawer at both ends of every shift, from `opening_floats`, `expected`, `counted` and `variance` on the shift;
- **Missed**: a shift on a side that counts at that end (`countsInAtOpen` / `countsOutAtClose`) with no count, an hour after opening or once closed.

Read for the dates chosen, with no limit on how far back. Filtered by side, kind, person and "only with a difference". Downloads as a spreadsheet.

## The auditor

A role (`auditor`) and a team (`auditors`). Default pages: To do, Counts (log and missed, never Count now), Differences, Cleaning, and read-only Shifts, Orders and Stock. The database enforces read-only: `AUDITOR_READS` in `schema.mjs` adds `team:auditors` to the read permission of what they trace a difference through. Their only writes are follow-ups, notes, `charge_replies` and the audit log.

They decide a count difference alone up to `auditor_limit` on the `count_charges` feature (minor units; 100 of the currency until set). Above it they send a `recommend` reply, which the function writes onto the charge as `recommended_*` and which an admin or a manager confirms. Nobody, of any role, decides a difference on their own account. The same rules are in `core/auditor.ts` and in `functions/notify/src/count-charges.js`.

## Follow-ups

Collection `follow_ups`: `kind` task or note. Notes are written on a difference and kept. Tasks have a due day and whose they are (a role or one person).

The hourly sweep (`functions/notify/src/follow-ups.js`) raises and closes these by `auto_key`:

| Key | When | For |
|---|---|---|
| `review:<charge>` | Pending, and explained, offered back or reopened | auditor |
| `confirm:<charge>` | An auditor's recommendation waits | manager |
| `putback:<charge>` | A put-back agreed two days ago, not yet in a drawer | auditor |
| `nocount:<shift>:open\|close` | A shift opened or closed without its count | auditor |
| `approval:<count>` | A count waiting on approval for more than a day | manager |
| `overtime:<shift>` | A shift open past its limit | manager |
| `hive:<YYYY-MM>` | Final deductions not sent to HIVE: last month, and this month from the 25th | admin |

One a person closed stays closed. One the system closed comes back if its reason does.

Each morning at `remind_hour`, whoever has something due or overdue gets one email. Anything two days overdue also goes to the admins. With no auditor on the staff, theirs go to the managers and admins.

## Stock movements

- **Transfers** (Stock › Transfers) lists every move between places for any dates: what, how much, from where, to where, who and when, with a spreadsheet. It reads the leaving half of each transfer pair in `stock_movements`. See `transfer-log.ts`. An item's own history (the trail on Stock and Places) now names who made each movement.
- **Add-ons pour.** An option with stock behind it (a double, an extra shot, a mixer) comes off the drink's counter with the drink, at payment (`pourFromBottles` in order-guard) and in the close catch-up (`pourMissedSales`). Both use the same rule: `pourRowsFor` and `lineAddonIds` in `variant-recipes.ts`, with `functions/order-guard/src/addons.js` kept in step by the parity suite.
- **The shelf is caught up before counting out.** The till pours every sale on the shift that has not come off yet (open bills and tabs included) before the closing count, on the bar as on the kitchen. A count no longer reads an unpaid drink as missing and charges it to the bartender.
- **Purchases** (Stock › Purchases) lists every delivery put into stock for any dates: product, quantity, price per unit, total, supplier, the place it was put down in and who received it, as lines or totalled by product or by supplier, with a spreadsheet. The supplier is read from the spend behind the delivery (its supplier, then its payee), falling back to the "Bought from" note. See `purchase-log.ts`. A product's Prices window links to it, opened on that product for the last year.
- **The Shelf history takes dates.** From and To instead of a fixed 30 days. It is read from the first day chosen up to today, so "then held" stays true, and shown up to the last day chosen.

## Suspense: a bar count's surplus

A bar shift count that finds more than expected sets the bar to what was counted, as before, and parks the surplus in **Suspense** (`suspense_bar`, a place of kind `suspense`) as a negative level, so the business total does not grow. See `suspense.ts` and `suspense-store.ts`.

- **Parked** on save (`saveBarCount`), on approval (`approveBarCount`), and taken back with the count (`undoBarCount`). Each is a `suspense` movement keyed to the count line (`ref_type` `count_surplus`, or `count_surplus_undo`), so a line is parked once. A till parks before the Suspense place exists; an admin or manager opening Stock › Suspense creates its row.
- **Traced** on Stock › Suspense. "Came from the store room" is a transfer from the store room into Suspense, so the total is unchanged. "Keep as found stock" is an adjustment with a reason, so the total goes up. More traced than found can be sent back.
- **Never** sold from, delivered into, counted in or offered as a place: `openIn` leaves it out, and so does the server's pour.
- **No netting.** A surplus is no longer set against a shortage on the same count. The shortage is charged in full (`nettedCount`, on both sides, and the deductions report).
- **After the fact.** "Park an earlier month's surpluses" lists every unparked surplus on the bar's shift counts that month (November 2026 by default). It leaves out, unless ticked, any item the store room was counted for afterwards, since that count already corrected the store room. It is safe to run twice. Charges already raised do not change.

Also fixed in `adjustLevel` and the server's pour: the first stock at a new place was counted twice in the business total.
