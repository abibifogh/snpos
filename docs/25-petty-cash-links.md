# Petty cash links

Whoever holds a petty cash box can report what they spend from their phone, the way a float holder does in **Insight**. Each box can have one link. Opening it needs no login.

**A report is recorded the moment it is sent, with no manager's approval.** The server writes the spend exactly as the till's spend form would:

- the spend, approved, paid out of the box;
- the box's own record of the money going out;
- each item onto the side's store room, at the average cost;
- the books, which follow from the spend's own event, as for any spend.

If a report cannot be recorded (for example, the business has no payment method to file it under), it waits on **To do** instead. A manager then records it through the ordinary spend form, or refuses it with a reason the holder sees on their link.

## Making a link

On **Petty cash**, open a box. Whoever may fund boxes sees **Link for reporting spends**:

- **Make a link.** The end of the link is suggested as the first four letters of the box's name and two numbers, for example `…/#/box/barp42` for *Bar petty cash*. It can be edited before saving:
  - letters, numbers and hyphens, 4 to 40 of them;
  - capitals make no difference;
  - no two boxes can share one.
- **Saved.** The link stays on the box (`link_code`, with its SHA-256 in `link_hash`, which is what the server looks the box up by). It can be copied, or shared on WhatsApp, at any time.
- **Change the link.** The old one stops working.
- **Switch it off.** Anyone holding the link is told it no longer works.

A short link is easy to share and also easy to guess. Because reports are recorded straight away, anyone holding the link can record spends out of the box and see what is left in it. Make the link longer and harder to guess if that matters, and change it if it gets passed around. The panel says so when the link is being made.

A recorded spend can still be corrected or refused later on the spend screens, like any other spend.

The panel also shows how many reports from the box are waiting, and links to To do.

## What the holder sees

The address is `<admin app>/#/box/<code>`. It is answered before the sign-in screen (see `App.tsx`), and the page only talks to the server.

- **The box.** Its name, and what is in it after the reports still waiting.
- **Your name.** Remembered on that phone.
- **The vendor.** Required. Choose one from the supplier list, or pick *Not on the list* and type the name.
- **Day bought.** Today by default. It cannot be a future date.
- **What you bought.** One line per item from that side's stock list:
  - how many, in single units or in the item's pack (for example a crate of 24);
  - the price of one;
  - the line total and the overall total, worked out automatically.
  - Things not on the stock list (a taxi, a repair) go on a report of their own. Mixing them with stock items is refused, because a spend keeps either items or an un-itemised amount, not both.
- **Note.** Optional.
- **Receipt and other files.** Optional, up to five: the receipt, an invoice, a delivery note. Photos are shrunk to 1600 pixels before sending; PDFs also work. The first is kept as the spend's receipt, the rest as its attachments.
- **Sent from this box.** The last 15 reports, each marked waiting, recorded or refused with the reason.

A box that serves every side asks which side the spend was for.

## The server

Two paths on the notify function, in `functions/notify/src/box-links.js`. Both take `POST` with a JSON body naming the link's code as `token`.

- **`/box/open`** returns:
  - the box;
  - its balance, and the total of reports still waiting;
  - the currency;
  - the side's active stock items, and the active suppliers;
  - the box's last 15 reports.
- **`/box/report`** checks the report and keeps it as a `box_reports` row with `status: waiting`:
  - **Checks:** each item must be on that side's list and the supplier must be active. The rules are the page's own (`reportProblem`, in `packages/core/src/box-links.ts`), and a parity test holds the two together.
  - **Totals** are worked out on the server, whatever the page sent.
  - **Pressed twice:** the same box, vendor and total within two minutes is treated as the same report.
  - **The receipt**, when there is one, goes into the receipts bucket. It is readable by managers and admins only.

**The code is checked first.** A code that is missing, too short, unknown, or belongs to a box that has been switched off gets 404, *This link no longer works*, before anything else is read. The page calls the function through Appwrite as a guest. The notify function already takes executions from `any`, for the group hub's sign-in hand-off.

## Recording, and To do

`recordReport`, in `box-links.js`, writes the following, under `created_by: box_link`:

1. **The items first**, under the spend's id, so the books written from the spend see them. A pack is converted to counting units (two crates of 24 are 48 bottles), with the unit cost per bottle.
2. **The spend**:
   - `source: box`, `imprest_float_id` set to the box, `from_takings: false`;
   - `approval_status: approved`;
   - the first enabled cash method (or, failing that, the first enabled method) as how it was paid;
   - the category from the first item, the vendor, the receipt, and a note saying who reported it, from which link, and the day it was bought;
   - `spent_on` set to the day it was bought, which is what Money out lists, sorts and filters it by.
3. **The box's movement**: the total, going out.
4. **Each stocked item** to the side's store room (or its first place), with the level, the total and the average cost updated. The same rules as `receiveStock` and `adjustLevel` in core.

Once the spend is written, the report is marked `recorded` with the spend's id. This holds even if an item then fails to reach the shelf, so the report is never recorded twice; such a failure is noted on the report.

A report that could not be recorded at all stays `waiting` and is a row on To do under **Petty cash reported**:

- **Check and record** opens the spend form, paid from that box and filled in from the report. Saving records it as approved and marks the report recorded.
- **Refuse** asks for a reason, which the holder sees.

## Changing a spend already sent

On the holder's page, each spend under **Sent from this box** has an **Edit** button. It is there unless the spend was refused, or a change to it is already waiting.

**What the holder does:**
- The form fills in with the spend as sent: vendor, day, items and note. They change what is wrong.
- They must say **What changed, and why**.
- They can attach up to five **supporting documents** (photos or PDFs). Each is shrunk before sending and kept in the receipts bucket, which only managers and admins can read.
- A change must alter something, or add at least one document.

**Nothing moves until it is approved.** The server (`/box/edit`, `keepEdit`) checks the change with the same rules as a new report (`editProblem`; a parity test holds the page and the server together), then keeps it on the report:

- `edit_status: waiting`;
- the change itself in `edit_json`: the new lines and total, the reason, the documents, who sent it and when.

The holder sees the change waiting, then approved or refused. A refusal shows its reason.

**On To do** each waiting change is a row under **Petty cash changes**. Whoever may fund boxes reviews it:

- **The review window** shows what the spend was and what it would be, item by item, with the total, the vendor, the day and the note, plus the holder's reason and links to the documents.
- **Approve and correct** (`applyBoxEdit`) corrects the recorded spend in one go:
  - Each item line takes its new quantity and price, in counting units. A line that is no longer there is set to nothing; a new item gets a line.
  - The shelf moves by the difference in the side's store room, as a purchase marked as a correction. Buying more adds; buying less takes off.
  - The spend's amount, vendor and note follow, and the spend's history records who changed what and why.
  - The box's own record moves by the difference.
  - The books follow from the corrected spend.
  - The report takes the new figures and keeps the documents (`files`).
- **Refuse** asks for a reason the holder sees. Nothing moves.

A report not yet recorded (waiting on To do) only takes the new figures when its change is approved.

## Setting it up

**Run Provision Appwrite.** It adds:

- `link_code`, `link_hash`, `link_made_at` and `link_made_by` on `imprest_floats`, with an index on `link_hash`;
- the `box_reports` collection, which managers and admins can read and only the server can create, with its `files` and `edit_*` fields for changes.

Until Provision has run, *Make a link* says the database needs it.

**Code:**

- `packages/core/src/box-links.ts` (pure) and `box-links-store.ts`;
- `functions/notify/src/box-links.js`;
- `apps/admin/src/pages/BoxReport.tsx` and `components/BoxLink.tsx`;
- the `fromReport` prop on `ExpenseModal` in `packages/ui/src/till.tsx`;
- the `box_report` row in `waiting.ts`, `waiting-facts.ts` and `pages/Waiting.tsx`.

**Tests:**

- `functions/notify/box-links.test.mjs`;
- `packages/core/src/__tests__/box-links.test.ts`;
- e2e J4 in `scripts/e2e/shelves.ts`.
