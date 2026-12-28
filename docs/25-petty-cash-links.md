# Petty cash links

Whoever holds a petty cash box can report what they spend from their phone, the way a float holder does in **Insight**. Each box can have one link. Opening it needs no login.

Nothing moves when a report is sent. It waits on **To do**. A manager checks it there and records it through the ordinary spend form, which:

- puts the items on the shelf;
- takes the money out of the box;
- writes the books.

This is exactly what happens when a spend is typed at the till. The manager can also refuse a report, giving a reason that the holder then sees on their link.

## Making a link

On **Petty cash**, open a box. Whoever may fund boxes sees **Link for reporting spends**:

- **Make a link.** The end of the link is suggested as the first four letters of the box's name and two numbers, for example `…/#/box/barp42` for *Bar petty cash*. It can be edited before saving:
  - letters, numbers and hyphens, 4 to 40 of them;
  - capitals make no difference;
  - no two boxes can share one.
- **Saved.** The link stays on the box (`link_code`, with its SHA-256 in `link_hash`, which is what the server looks the box up by). It can be copied, or shared on WhatsApp, at any time.
- **Change the link.** The old one stops working.
- **Switch it off.** Anyone holding the link is told it no longer works.

A short link is easy to share and also easy to guess. A guess can only send a report for a manager to check, but it can see what is left in the box. Make the link longer if that matters. The panel says so when the link is being made.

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
- **Receipt photo.** Optional. It is shrunk to 1600 pixels before sending. A PDF also works.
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

## On To do

Each waiting report is a row under **Petty cash reported**, worth its total.

- **Check and record** opens the spend form, paid from that box and filled in from the report:
  - the supplier, or the typed vendor;
  - the items, with quantities and totals;
  - the category from the first item;
  - the receipt;
  - a note saying who reported it, from which link, and the day it was bought.

  The manager can change anything before saving. Saving records the spend as **approved**, since checking it is the approval, and marks the report `recorded` with the spend's id.
- **Refuse** asks for a reason. The report becomes `refused`, and nothing is recorded.

## Setting it up

**Run Provision Appwrite.** It adds:

- `link_code`, `link_hash`, `link_made_at` and `link_made_by` on `imprest_floats`, with an index on `link_hash`;
- the `box_reports` collection, which managers and admins can read and only the server can create.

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
