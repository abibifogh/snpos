import { useEffect, useState } from 'react';
import { Button, Field, FormError, Input, Modal, Notice, Select, Textarea } from './components';
import {
  db, DB_ID, ID, saveDropping, formatMoney, parseMoney, toInput, loadIngredients, loadPaymentMethods, dayOf, spendFiles, SPEND_MAX_FILES,
  PAID_TO_KINDS, payeeLabel, legacyExpenseCategory, loadPaidToOptions, receiveStock, uploadFile,
  buyOptions, convertPurchase, describePurchase, hasPack, categoriesForSide, canSeePrivateExpenses,
  expenseMethodsFor, mayComeFromShift, recomputeClosedShift, recordHandover, handoversForShift, HANDOVER_DESTINATIONS, destinationLabel,
  fromTakings, settleBoxSpend, listAll, Query, spendKind, spendSource,
  expenseDraftKey, readExpenseDraft, saveExpenseDraft, clearExpenseDraft,
  loadFloats, balancesFor, recordBoxSpend, boxOverdrawn, boxHeadroom,
  checkPurchase, raiseAlerts, FLAG_WORDS, logSpendChange, spendSnapshot,
  openOrdersFor, receiveOrderFromSpend, readLines, stillToCome, paidFromFloat, floatPaidWords,
  loadLocations, openIn, purchaseLocation, ownedChoices, receivePieces, repeatsOf, repeatedItemsProblem,
} from '@snpos/core';
import type {
  PaymentMethod, Settings, StaffProfile, PaidToKind, Supplier, ExpenseCategoryDoc, Ingredient,
  CashHandover, HandoverDestination, Module, ShiftExpense, ImprestFloatDoc, CheckedLine, ExpenseDesk,
  PurchaseOrderDoc, StockLocation, RestockChoice, RestockItem, RestockSize,
} from '@snpos/core';

/**
 * The two things a person standing at a till does with cash that is not a sale:
 * pays something out of the drawer, and hands what is left to somebody else.
 *
 * Shared between the kitchen screen and the terminal. They were the kitchen's
 * alone, which meant the shop counter could take money all day and had nowhere
 * to record the taxi that took the delivery, so the drawer was short every
 * night for a reason nobody had written down.
 */

/**
 * One item on a shop run, while it is being typed.
 *
 * Quantity and what was PAID for it, which is what a market receipt says and
 * what the person remembers: "five kilos of rice, a hundred and twenty". The
 * price per kilo is arithmetic done afterwards, and asking for it up front
 * asked somebody standing at a till to do a division in their head and then
 * type the answer — which is how a hundred and twenty cedis of rice gets
 * recorded as six hundred.
 */
/**
 * `buyKey` says whether the quantity is packs or counting units — a bar buys a
 * bottle and pours shots, so "1" can mean one bottle and twenty-eight on the
 * shelf. Absent means the pack when the item has one. See packs.ts.
 */
interface DraftLine { ingredientId: string; qtyText: string; totalText: string; buyKey?: 'pack' | 'unit' }

/**
 * A line for one of the shop's own pieces rather than a stock item. Kept in
 * the same field as an ingredient id, marked, so a recovered draft and the
 * one item picker carry both without a second kind of line.
 */
const PIECE = 'piece:';
const isPiece = (key: string) => key.startsWith(PIECE);

/**
 * Said when the spend saved but the answer to "where did the money come from"
 * could not be kept, because the database has not been provisioned since that
 * question was added. Named rather than typed twice: it is the same sentence
 * whether an expense is being recorded or corrected.
 */
const CANNOT_STORE_SOURCE =
  'Spend recorded, but where the money came from could not be saved. '
  + 'Run "Provision Appwrite" in GitHub Actions, then set it again from the admin app.';

/**
 * Money out, recorded where it was spent rather than remembered until later.
 *
 * Asks the same "paid to" question the admin form asks, from the same shared
 * list. It used to ask for a name in a box and file everything as "other",
 * which meant the same purchase looked like two different things depending on
 * which screen it was entered from.
 */
export function ExpenseModal({
  module, venueId, shiftId, settings, userId, expense, askPaidFrom = true, fromFloatId, desk = 'till', receive = false, bill = false, forOrder, fromReport, onClose, onDone,
}: {
  module: Module;
  venueId: string;
  shiftId: string;
  settings: Settings;
  userId: string;
  /**
   * Whether to ask which drawer the money came out of.
   *
   * Off on the kitchen screen. A cook pays for a market run out of the cash in
   * front of them and out of nothing else, so the question has one answer, and
   * a field with one answer in the middle of a form is a thing people stop
   * reading — which is how the field below it stops being read too. The value
   * is still recorded; it is simply not asked for.
   *
   * On at the till and in the admin form, where somebody genuinely may have
   * paid a supplier by transfer.
   */
  askPaidFrom?: boolean;
  /**
   * Force this spend to come out of one petty cash box, and stop asking.
   *
   * Set when the form is opened from the box itself, where "whose money was
   * this" has already been answered by which screen somebody is standing on.
   * Asking again would be a question with one possible answer and a way to
   * give the wrong one — a spend recorded against the box you were looking at
   * but filed against the drawer.
   *
   * This is what lets a petty cash spend be itemised into ingredients: the
   * form that already knows how to turn a market run into stock is the same
   * form, rather than a second one written beside it that would eventually
   * disagree about how a purchase reaches the shelf.
   */
  fromFloatId?: string;
  /**
   * An expense already recorded, being corrected.
   *
   * A figure typed wrongly at eight o'clock used to stand until an admin
   * noticed, which is usually after the drawer has been counted against it.
   * The person who was there is the person who knows what the receipt said.
   *
   * Only offered while the shift is open. Once it has closed the number has
   * been counted against and changing it has consequences elsewhere, which is
   * a decision for an admin.
   */
  expense?: ShiftExpense | null;
  /**
   * Which desk this is: the till, or the office.
   *
   * THE SAME FORM, on both. The office used to have a second one, written
   * beside this and drifting from it: no "looks dear" warning, a different
   * default for whose money it was, corrections that reached the books from
   * one and not the other. What differs between the two desks is small and
   * is decided by the rules in expense-rules, not by a second form: the
   * office may pay by transfer, and a new office spend comes off no drawer.
   */
  desk?: ExpenseDesk;
  /**
   * Opened from a purchase order: that order is picked as soon as the form
   * has loaded, exactly as if somebody had chosen it under "For an order",
   * so its supplier and what is still to come fill in. See pickOrder.
   */
  forOrder?: string;
  /**
   * Opened as Receive stock: the same form, worded for a delivery. The items
   * come first and are required, and the place they go into is asked for.
   * Paying for it is one of four answers, one of them "not paid yet".
   */
  receive?: boolean;
  /**
   * Opened as Add a bill: an invoice to pay later, for anything (rent,
   * power, a repair), not only stock. Starts at "not paid yet" and asks when
   * it is due. See owed-spends.ts.
   */
  bill?: boolean;
  /**
   * Opened from a spend the box holder reported from their link: the form
   * fills in with what they sent, the manager checks it, and saving records
   * it the one way every spend is recorded, approved, since checking it is
   * the approval. `onSaved` marks the report recorded. See box-links.ts.
   */
  fromReport?: {
    /** The day the holder said it was bought. */
    boughtOn?: string;
    supplierId?: string;
    payee?: string;
    lines: DraftLine[];
    amountText: string;
    note: string;
    receiptFileId?: string;
    /** Supporting documents sent with it: kept beside the receipt. */
    files?: string[];
    onSaved: (expenseId: string) => Promise<void>;
  };
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const editing = expense ?? null;
  /** Lines already recorded against a spend being corrected. Shown, never re-entered. */
  const [savedLines, setSavedLines] = useState<{ name_snapshot: string; qty: number }[]>([]);
  const [categories, setCategories] = useState<ExpenseCategoryDoc[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [staff, setStaff] = useState<StaffProfile[]>([]);
  const [methods, setMethods] = useState<PaymentMethod[]>([]);
  const [ingredients, setIngredients] = useState<Ingredient[]>([]);
  /** The pieces the shop owns outright, which a purchase puts on the shelf. See sellsPieces. */
  const [pieces, setPieces] = useState<RestockChoice[]>([]);
  const [categoryKey, setCategoryKey] = useState(editing?.category_key || editing?.category || '');
  const [methodId, setMethodId] = useState(editing?.paid_from_method_id ?? '');
  /**
   * The petty cash boxes this side may spend out of, and what is in them.
   *
   * "From petty cash" used to mean only "do not take this off my drawer". The
   * money really did come from somewhere — a tin in the office with somebody's
   * name on it — and none of it reached that tin's records, so the box was
   * spent down all week and only its custodian knew.
   */
  const [boxes, setBoxes] = useState<ImprestFloatDoc[]>([]);
  const [boxBalances, setBoxBalances] = useState<Record<string, number>>({});
  const [boxId, setBoxId] = useState(editing?.imprest_float_id ?? '');
  const [amountText, setAmountText] = useState(
    editing ? toInput(editing.amount, settings.currency_decimals ?? 2) : '',
  );
  /**
   * Anything on the receipt that is not one of the items.
   *
   * Switched off at the owner's request, so nothing sets this and `extra` is
   * always nought. Kept rather than torn out: the arithmetic, the validation
   * and the note it writes are all correct and were tested, and putting the
   * box back is one input. Ripping it out would mean writing it again.
   */
  const [extraText] = useState('');
  const [paidToKind, setPaidToKind] = useState<PaidToKind>(editing?.paid_to_kind ?? (bill ? 'supplier' : 'open_market'));
  const [supplierId, setSupplierId] = useState(editing?.supplier_id ?? '');
  const [staffId, setStaffId] = useState(editing?.paid_to_staff_id ?? '');
  const [payee, setPayee] = useState(editing?.paid_to_kind === 'supplier' ? '' : editing?.payee ?? '');
  const [noteText, setNoteText] = useState(editing?.note ?? '');
  /**
   * The day the money was paid. Today unless somebody says otherwise: a market
   * run on Tuesday typed in on Thursday is Tuesday's. A correction keeps the
   * day it had, or the day it was recorded for a row from before the day was
   * asked. See spendAt.
   */
  const [spentOn, setSpentOn] = useState<string>(() => {
    const kept = (editing as { spent_on?: string } | null)?.spent_on;
    if (kept) return kept;
    const at = (editing as { $createdAt?: string } | null)?.$createdAt;
    return dayOf(at ? new Date(at) : new Date());
  });
  /**
   * Was this paid with money taken during the shift?
   *
   * Yes for anything out of the till, which is most of it and so the default.
   * No when it came from petty cash: the business still spent it, but this
   * shift never took it, and deducting it makes the count come up short by an
   * amount that was never there. Being chased over a shortage that did not
   * happen is exactly what teaches people to stop recording expenses.
   */
  /*
    Whose money, in three answers: the drawer, a petty cash box, or neither.

    Neither is a transfer from the bank or somebody's own pocket. The office
    defaults to it — an expense typed up on Thursday for a Tuesday market run
    comes out of no drawer being counted tonight — and the till defaults to
    the drawer, which is exactly what is happening there.
  */
  const officeNew = desk === 'office' && !editing;
  const [fromDrawer, setFromDrawer] = useState<boolean>(
    editing ? fromTakings(editing) : !officeNew,
  );
  const [noBox, setNoBox] = useState<boolean>(
    editing ? !fromTakings(editing) && !editing.imprest_float_id : officeNew,
  );
  /**
   * Received on account: owed to the supplier, paid later from Settle up.
   * Nothing leaves a drawer, a box or the bank today. See owed-spends.ts.
   */
  const [payLater, setPayLater] = useState<boolean>(editing ? editing.pay_later === true : bill);
  /** When a bill is due, for Bills to pay. Blank is "on receipt". */
  const [dueOn, setDueOn] = useState(editing?.due_on ?? '');
  /** This side's places, and which one the delivery is put down in. */
  const [places, setPlaces] = useState<StockLocation[]>([]);
  const [placeId, setPlaceId] = useState('');
  // What was actually bought. A shop run is rarely one thing, and an expense
  // recorded as a single number tells you money left without telling you what
  // came back with it.
  const [lines, setLines] = useState<DraftLine[]>([{ ingredientId: '', qtyText: '', totalText: '' }]);
  /**
   * The supplier order this spend receives, where it is one.
   *
   * Picking it fills the items in with what is still to come, so the delivery
   * is entered once: saving adds them to stock as any spend does, and the
   * order is marked part received or received. See purchase-orders.ts.
   */
  const [orders, setOrders] = useState<PurchaseOrderDoc[]>([]);
  const [orderId, setOrderId] = useState('');
  /** The suppliers and items have loaded, so an order can be filled in. */
  const [loaded, setLoaded] = useState(false);
  /**
   * The receipt and anything else that backs it up: an invoice, a delivery
   * note, a second page. The first becomes the receipt, the rest attachments.
   * See spendFiles.
   */
  const [receipts, setReceipts] = useState<{ file: File; name: string }[]>([]);
  /** Files the spend being corrected already has. Kept; more can be added. */
  const already = editing ? spendFiles(editing as { receipt_file_id?: string; attachments?: string }) : [];
  const [busy, setBusy] = useState(false);
  /**
   * Lines that looked dear, or larger than usual, waiting to be looked at.
   *
   * The moment to catch a slipped nought is while the person who was at the
   * market is still standing at the screen. Afterwards it is a number in a
   * report somebody has to reconstruct from memory — and a unit cost with an
   * extra nought does not merely record a wrong price, it revalues the shelf
   * and every dish the ingredient is in.
   *
   * Never a refusal. Prices genuinely triple, and a system that will not take
   * the truth gets a smaller number typed into it.
   */
  const [checked, setChecked] = useState<CheckedLine[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Set when this form opened onto work somebody had already started. */
  const [restored, setRestored] = useState(false);

  const decimals = settings.currency_decimals ?? 2;

  /**
   * Where a half-typed spend is kept while somebody deals with an order.
   *
   * Only for a NEW expense. A correction is opened from a row that already
   * exists and already holds the answers, so there is nothing to recover and
   * restoring over it would replace a real record's figures with a stale draft.
   */
  const draftKey = expenseDraftKey(venueId, shiftId, userId);
  const store = typeof window === 'undefined' ? null : window.localStorage;

  useEffect(() => {
    if (editing || fromReport) return;
    const draft = readExpenseDraft(store, draftKey);
    if (!draft) return;
    if (draft.categoryKey) setCategoryKey(draft.categoryKey);
    if (draft.methodId) setMethodId(draft.methodId);
    if (draft.amountText !== undefined) setAmountText(draft.amountText);
    if (draft.paidToKind) setPaidToKind(draft.paidToKind as PaidToKind);
    if (draft.supplierId !== undefined) setSupplierId(draft.supplierId);
    if (draft.staffId !== undefined) setStaffId(draft.staffId);
    if (draft.payee !== undefined) setPayee(draft.payee);
    if (draft.noteText !== undefined) setNoteText(draft.noteText);
    if (draft.fromDrawer !== undefined) setFromDrawer(draft.fromDrawer);
    if (draft.lines?.length) setLines(draft.lines);
    setRestored(true);
    // Opening is the only moment this runs. Re-reading on every keystroke would
    // fight the person typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * Written on every change rather than on the way out.
   *
   * A modal has more exits than it has buttons: the ✕, Escape, the tab being
   * closed, the tablet going to sleep, the browser deciding to reload a page it
   * has been sitting on all evening. Saving on close covers one of those.
   */
  useEffect(() => {
    if (editing || fromReport) return;
    saveExpenseDraft(store, draftKey, {
      categoryKey, methodId, amountText, paidToKind, supplierId, staffId,
      payee, noteText, fromDrawer, lines,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [categoryKey, methodId, amountText, paidToKind, supplierId, staffId, payee, noteText, fromDrawer, lines]);

  /**
   * Start again, deliberately.
   *
   * Cancel does NOT clear the draft, which is the whole point: the commonest
   * way out of this form is somebody leaving to accept an order, and a Cancel
   * that threw the work away would put them back where they started. So
   * throwing it away is its own act, offered next to the message that says
   * work was recovered.
   */
  const startAgain = () => {
    clearExpenseDraft(store, draftKey);
    setCategoryKey(categories[0]?.key ?? 'other');
    setAmountText('');
    setPaidToKind('open_market');
    setSupplierId('');
    setStaffId('');
    setPayee('');
    setNoteText('');
    setFromDrawer(true);
    setLines([{ ingredientId: '', qtyText: '', totalText: '' }]);
    setReceipts([]);
    setError(null);
    setRestored(false);
  };

  /**
   * Whether spending can be itemised into stock.
   *
   * Each side's own items only (see loadIngredients below), so a craft
   * cashier is never offered the kitchen's larder. The shop's pieces arrive
   * from makers through Goods received, not out of the drawer; what it buys
   * itself — bags, wrapping, labels — is its own stock, and is offered once
   * any such item exists. With none, the shop's form has no item list at all.
   *
   * And never while correcting an expense. Its items were delivered into stock
   * when it was recorded, and re-listing them here would deliver them a second
   * time; unpicking that properly is a reversal, which is an admin's job and
   * not a cook's. A correction changes the figures on the expense, and what
   * already reached the shelf stays reached.
   */
  const canStock = !editing;
  /*
    The shop's own pieces, on the office's form only.

    A shop that buys a box of cards to sell owns them: no maker brought them
    and nobody is credited when they sell, so they come in through a purchase
    rather than Goods received. Only in the office, because the shelf count is
    kept on the product and only a manager may change a product; the counter
    would save the spend and then fail to put a single card on the shelf.
  */
  const sellsPieces = canStock && module === 'craft' && desk === 'office';
  const stocks = canStock && (module !== 'craft' || ingredients.length > 0 || pieces.length > 0);
  const pieceOf = (key: string) => (isPiece(key) ? pieces.find((x) => x.key === key.slice(PIECE.length)) ?? null : null);

  /** Fill the spend from an order: its supplier, and what is still to arrive. */
  const pickOrder = (id: string) => {
    setOrderId(id);
    const o = orders.find((x) => x.$id === id);
    if (!o) return;
    const left = stillToCome(readLines(o.lines)).filter((l) => l.qty > 0);
    /*
      Bought out of a float in Insight: the money has already gone, from
      there. Not owed, not out of a drawer or a box. See byFloat below.
    */
    if (paidFromFloat(o)) {
      setPayLater(false);
      setFromDrawer(false);
      setNoBox(true);
    }
    if (o.supplier_id && suppliers.some((x) => x.$id === o.supplier_id)) {
      setPaidToKind('supplier');
      setSupplierId(o.supplier_id);
    } else if (o.supplier_name) {
      setPaidToKind('other');
      setPayee(o.supplier_name);
    }
    setLines(left.length > 0
      ? left.map((l) => {
        const qty = Number((l.qty - (l.received_qty || 0)).toFixed(4));
        return {
          ingredientId: l.ingredient_id,
          qtyText: String(qty),
          totalText: toInput(Math.round(qty * l.unit_cost), decimals),
          buyKey: l.buy_key,
        };
      })
      : [{ ingredientId: '', qtyText: '', totalText: '' }]);
    setChecked(null);
  };

  /*
    Opened from an order: pick it once its list and the suppliers are in, so
    the supplier lands on the right one rather than as a typed name. Once,
    so somebody who changes it to "Not for an order" is not overruled.
  */
  const [usedForOrder, setUsedForOrder] = useState(false);
  useEffect(() => {
    if (!forOrder || usedForOrder || !loaded || !orders.some((o) => o.$id === forOrder)) return;
    setUsedForOrder(true);
    pickOrder(forOrder);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [forOrder, usedForOrder, loaded, orders]);

  /*
    Opened from a box holder's report: what they sent, once the suppliers and
    items are in, so the vendor lands on the right one rather than as a name.
  */
  const [usedReport, setUsedReport] = useState(false);
  useEffect(() => {
    if (!fromReport || usedReport || !loaded) return;
    setUsedReport(true);
    if (fromReport.supplierId && suppliers.some((x) => x.$id === fromReport.supplierId)) {
      setPaidToKind('supplier');
      setSupplierId(fromReport.supplierId);
    } else if (fromReport.payee) {
      setPaidToKind('other');
      setPayee(fromReport.payee);
    }
    if (fromReport.lines.length) setLines([...fromReport.lines, { ingredientId: '', qtyText: '', totalText: '' }]);
    // As picking the item would: rice is always Supplies. See pickIngredient.
    const first = ingredients.find((i) => i.$id === fromReport.lines[0]?.ingredientId);
    if (first?.expense_category_key) setCategoryKey(first.expense_category_key);
    if (fromReport.amountText) setAmountText(fromReport.amountText);
    setNoteText(fromReport.note);
    if (fromReport.boughtOn) setSpentOn(fromReport.boughtOn);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fromReport, usedReport, loaded]);

  useEffect(() => {
    (async () => {
      const [opts, m, ing] = await Promise.all([
        loadPaidToOptions(),
        loadPaymentMethods(venueId),
        /*
          This side's larder only.

          A bartender recording a crate of tonic was scrolling past the
          kitchen's rice, tomatoes and gas to find it, and the list a cook sees
          had the bar's forty bottles in it. Worse than slow: the wrong Soda is
          one tap away from the right one, and a delivery booked against the
          other side's shelf is a shortage on one and a surplus on the other,
          discovered weeks later at a count.
        */
        canStock
          ? loadIngredients(venueId, module).catch(() => [] as Ingredient[])
          : Promise.resolve([] as Ingredient[]),
      ]);
      if (canStock) void openOrdersFor(venueId, module).then(setOrders).catch(() => undefined);
      if (sellsPieces) {
        void Promise.all([
          listAll<RestockItem>('menu_items', [Query.equal('module', 'craft')]),
          listAll<RestockSize>('product_variants'),
        ]).then(([items, sizes]) => setPieces(ownedChoices(items, sizes))).catch(() => undefined);
      }
      if (canStock) {
        void loadLocations(venueId).then((all: StockLocation[]) => {
          const mine = openIn(all, module);
          setPlaces(mine);
          setPlaceId((cur: string) => cur || purchaseLocation(mine, module)?.$id || '');
        }).catch(() => undefined);
      }
      /*
        This side's spending only, plus the ones that belong to everybody.
        A bartender should not scroll past "Kitchen gas" to find tonic.

        And nothing marked admin only, unless this is an admin or somebody an
        admin has let in. Rent and the owner's drawings are real spending that
        has to be recorded; they are not something the floor should read off a
        dropdown while a customer waits.
      */
      const me = opts.staff.find((s) => s.user_id === userId);
      const mine = categoriesForSide(opts.categories, module, {
        canSeePrivate: canSeePrivateExpenses(me),
      });
      setCategories(mine);
      setSuppliers(opts.suppliers);
      setStaff(opts.staff);
      /*
        Only chosen when there is nothing there already.

        An edit knows its own answers, and so does a restored draft — this
        loads after the form has opened, so setting a default outright would
        wait a beat and then quietly refile somebody's recovered market run
        under whatever happens to be first in the list. Functional, so it reads
        the value as it is at that moment rather than as it was on mount.
      */
      // A recovered draft can name a category that has since been retired; a
      // new spend is filed under one still on offer, not under the old one.
      if (!editing) setCategoryKey((cur) => (cur && mine.some((c) => c.key === cur) ? cur : mine[0]?.key || 'other'));
      // Only what an expense is allowed to be paid out of ever reaches the
      // form, so the restriction cannot be got round by leaving the dropdown
      // where it was.
      const allowed = expenseMethodsFor(m, settings, desk);
      setMethods(allowed);
      // Same reason as the category above: a restored draft already has one.
      if (!editing) {
        setMethodId((cur) => cur || allowed.find((x) => x.kind === 'cash')?.$id || allowed[0]?.$id || '');
      }
      setIngredients(ing.filter((i) => i.active).sort((a, b) => a.name.localeCompare(b.name)));
      setLoaded(true);
      // What a spend being corrected already put on the shelf, so nobody
      // re-enters it and raises the stock twice.
      if (editing) {
        setSavedLines(
          await listAll<{ name_snapshot: string; qty: number }>('expense_items', [Query.equal('expense_id', editing.$id)])
            .catch(() => []),
        );
      }

      /*
        The petty cash boxes this side may spend from.

        A box with no side on it serves everybody, which is how a single
        office tin works in practice. Loaded here with the rest of the form
        rather than when the dropdown is touched: the balance decides whether
        a spend can even be recorded, and finding that out after somebody has
        filled in the whole form is finding it out too late.
      */
      const tins: ImprestFloatDoc[] = (await loadFloats(venueId).catch(() => [] as ImprestFloatDoc[]))
        .filter((f: ImprestFloatDoc) => f.active !== false && (!f.module || f.module === module));
      setBoxes(tins);
      setBoxBalances(await balancesFor(tins).catch(() => ({})));
      if (!editing) setBoxId((cur: string) => cur || tins[0]?.$id || '');
    })().catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [venueId, settings.expense_paid_from, canStock, module]);

  /**
   * The box this spend is coming out of, if it is coming out of one.
   *
   * Only when "from petty cash" is the answer. Choosing a box and then saying
   * the money came from the drawer would credit a tin that never paid for
   * anything, and the drawer would still be counted short.
   */
  /*
    Opened from a box, so the box is settled before the form is drawn.

    `fromFloatId` wins over whatever the drawer question says, because on that
    screen the question was never asked — leaving it to the default would file
    a spend somebody made from the tin against the till.
  */
  /*
    Paid out of a float somebody holds in Insight, the group hub.

    An order that came from there was bought with the float's money before
    it reached this form, so the answer to "where did the money come from"
    is already known and is not the drawer: asking would only offer ways to
    give the wrong one, and a drawer counted short for it would be somebody
    accused of losing money that never passed through their hands. The
    books credit it to 2310 Paid from floats. See docs/21-insight-floats.md.
  */
  const floatOrder = orderId ? orders.find((o) => o.$id === orderId && paidFromFloat(o)) ?? null : null;
  const byFloat = editing ? editing.source === 'float' : !!floatOrder;
  const chosenBox = byFloat ? null : fromFloatId
    ? boxes.find((b) => b.$id === fromFloatId) ?? null
    : fromDrawer || noBox ? null : boxes.find((b) => b.$id === boxId) ?? boxes[0] ?? null;
  /** What is being spent, as the form currently stands, for the warning below. */
  const boxSpend = parseMoney(amountText, settings.currency_decimals ?? 2) ?? 0;
  /*
    What this tin can cover, for the warning below.

    A spend already charged to this box has already been taken out of its
    balance, so on a correction the full amount must not be measured against
    it a second time. Only for the box it is already on. See boxHeadroom.
  */
  const boxRoom = boxHeadroom(
    chosenBox ? boxBalances[chosenBox.$id] ?? 0 : 0,
    editing && chosenBox && editing.imprest_float_id === chosenBox.$id ? editing.amount ?? 0 : 0,
  );

  const filledLines = stocks ? lines.filter((l) => l.ingredientId && Number(l.qtyText) > 0) : [];
  /** For each line, the earlier line that already has its item. See repeated-items.ts. */
  const repeats = repeatsOf(lines.map((l) => l.ingredientId));
  const lineName = (id: string): string =>
    pieceOf(id)?.label ?? ingredients.find((i) => i.$id === id)?.name ?? 'An item';

  /**
   * Lines add up to the total, so nobody types it twice.
   *
   * Kept editable when there are no lines at all, plenty of spending (a taxi,
   * a gas refill) has nothing to put into stock.
   */
  const linesTotal = filledLines.reduce((sum, l) => sum + (parseMoney(l.totalText, decimals) ?? 0), 0);

  /**
   * The price per unit, worked back from what was paid.
   *
   * This is the figure stock keeps, because a recipe costs a portion of rice
   * and not a trip to the market. Nobody types it: it is a division, and a
   * division at a counter at nine o'clock at night is a mistake waiting to
   * happen.
   */
  const unitCostOf = (l: DraftLine): number => {
    const qty = Number(l.qtyText);
    const total = parseMoney(l.totalText, decimals) ?? 0;
    return qty > 0 ? Math.round(total / qty) : 0;
  };

  /**
   * Which unit a line is being bought in. Defaults to the pack, because
   * setting a pack size up is somebody saying "this is how it arrives".
   */
  const buyOptionFor = (ing: { unit: string; pack_size?: number; pack_name?: string }, key?: 'pack' | 'unit') => {
    const opts = buyOptions(ing);
    return opts.find((o) => o.key === key) ?? opts[0];
  };

  /** The remainder, and only ever a positive one. */
  const extra = Math.max(0, parseMoney(extraText, decimals) ?? 0);

  const setLine = (index: number, patch: Partial<DraftLine>) =>
    setLines((rows) => rows.map((r, i) => (i === index ? { ...r, ...patch } : r)));

  /**
   * Choosing an ingredient answers the category question by itself.
   *
   * Rice is always Supplies. Asking somebody to say so on every delivery is how
   * you end up with half the shop runs filed under "other".
   */
  const pickIngredient = (index: number, ingredientId: string) => {
    const ing = ingredients.find((i) => i.$id === ingredientId);
    // Nothing is prefilled. What was paid at the market today is not something
    // this system knows, and a figure it guessed at would be a figure somebody
    // saved without reading.
    setLine(index, { ingredientId });
    if (ing?.expense_category_key) setCategoryKey(ing.expense_category_key);
    // Always keep one blank row at the end, so adding another is just typing.
    setLines((rows) =>
      rows.some((r, i) => i !== index && !r.ingredientId)
        ? rows
        : [...rows, { ingredientId: '', qtyText: '', totalText: '' }],
    );
  };

  /**
   * Look over the shop run before saving it.
   *
   * Between the button and the write, and only once: answering the question
   * and pressing save again goes straight through. A prompt that reappears
   * after somebody has said "yes, it really was that dear" is a prompt they
   * learn to dismiss without reading, which costs the one that matters.
   */
  const lookOver = async (): Promise<boolean> => {
    if (checked || editing || filledLines.length === 0) return true;
    setChecking(true);
    try {
      const rows = await checkPurchase(
        filledLines.filter((l) => !isPiece(l.ingredientId)).map((l) => {
          const ing = ingredients.find((x) => x.$id === l.ingredientId);
          const opt = buyOptionFor(ing ?? { unit: 'unit' }, l.buyKey);
          const converted = convertPurchase({
            qty: Number(l.qtyText) || 0,
            costPerBought: unitCostOf(l),
            per: opt.per,
          });
          return {
            ingredientId: l.ingredientId,
            name: ing?.name ?? 'this',
            unit: ing?.unit,
            // In the unit it is COUNTED in, not the unit it was bought in — a
            // case of twenty-four against a history kept in bottles would read
            // as twenty-four times too little and never flag anything.
            qty: converted.qty,
            unitCost: converted.unitCost,
          };
        }),
      );
      const surprises = rows.filter((r) => r.flags.length > 0);
      if (surprises.length === 0) return true;
      setChecked(rows);
      return false;
    } catch {
      // A check that could not run must not stop a purchase being recorded.
      return true;
    } finally {
      setChecking(false);
    }
  };

  const save = async () => {
    // The lines win when there are any: they are the itemised truth, and a
    // total that disagrees with them is a total somebody mistyped. Plus
    // whatever was on the receipt and not in the bag, which is money that
    // genuinely left the drawer and has to be recorded as such.
    const amount = filledLines.length > 0 ? linesTotal + extra : parseMoney(amountText, decimals);
    if (amount === null || amount <= 0) { setError('Enter the amount spent.'); return; }
    if (filledLines.length > 0 && extraText.trim() !== '' && parseMoney(extraText, decimals) === null) {
      setError('The extra amount is not a number. Clear it or correct it.');
      return;
    }
    if (receive && filledLines.length === 0) { setError('Add what came in: the item, how many and what it cost.'); return; }
    // One item, one line: the same item twice is two prices for one trip.
    const repeated = repeatedItemsProblem(lines.filter((l) => l.ingredientId).map((l) => ({ id: l.ingredientId, name: lineName(l.ingredientId) })));
    if (repeated) { setError(repeated); return; }
    if (!methodId && !payLater && !byFloat) { setError('Choose how it was paid.'); return; }
    if (payLater && !byFloat && paidToKind !== 'supplier') { setError('Not paid yet means it is owed to a supplier. Choose which one under Paid to.'); return; }
    if (paidToKind === 'supplier' && !supplierId) { setError('Choose which supplier was paid.'); return; }
    // Either the person from the list, or their name typed in. Somebody who
    // has left, or a casual hand for the day, is still somebody the money went
    // to, and refusing to record that is how it becomes an unexplained
    // shortage instead.
    if (paidToKind === 'staff' && !staffId && !payee.trim()) {
      setError('Choose which member of staff took the money, or type their name.');
      return;
    }
    for (const l of filledLines) {
      if (parseMoney(l.totalText, decimals) === null) {
        setError('One of the items does not have a valid amount paid.');
        return;
      }
      if (pieceOf(l.ingredientId) && !Number.isInteger(Number(l.qtyText))) {
        setError(`${pieceOf(l.ingredientId)?.label ?? 'A piece'} is counted in whole pieces. Enter how many came in.`);
        return;
      }
    }

    setBusy(true);
    setError(null);
    try {
      // The files go up first. If an upload fails the expense is still
      // recorded, a missing photo is a nuisance, a missing expense is a hole
      // in the drawer nobody can explain.
      const uploaded: string[] = [];
      for (const r of receipts) {
        const id = (await uploadFile(r.file, 'receipt', settings).catch(() => null))?.fileId;
        if (id) uploaded.push(id);
      }
      const lostFiles = receipts.length - uploaded.length;
      const receiptFileId = uploaded[0] ?? '';

      const fields = {
        // Which side's books this comes out of. Carried on the row rather than
        // read back from the shift, because an expense outlives the shift it
        // was recorded in and still belongs to one side.
        module,
        category: legacyExpenseCategory(categoryKey),
        category_key: categoryKey,
        paid_to_kind: paidToKind,
        supplier_id: paidToKind === 'supplier' ? supplierId : '',
        paid_to_staff_id: paidToKind === 'staff' ? staffId : '',
        payee: payeeLabel(paidToKind, {
          supplierName: suppliers.find((s) => s.$id === supplierId)?.name,
          staffName: staff.find((s) => s.$id === staffId)?.display_name,
          payee,
        }),
        amount,
        // Required on every spend, and not asked for one not paid yet: the
        // first method stands in, and pay_later is what the books read.
        paid_from_method_id: methodId || methods[0]?.$id || '',
        /**
         * The remainder explains itself, in the record rather than in
         * somebody's memory.
         *
         * The items are stored line by line and the total is stored once. Left
         * unsaid, an extra makes those two disagree, and whoever checks the
         * books in a month finds a total three cedis above the things it is
         * made of and no way to tell a taxi from a typing mistake.
         */
        note: [
          noteText.trim(),
          extra > 0 && filledLines.length > 0
            ? `Includes ${formatMoney(extra, settings)} not itemised.`
            : '',
        ].filter(Boolean).join(' · ').slice(0, 500), // the column's own limit
        from_takings: byFloat || payLater ? false : chosenBox ? false : fromDrawer,
        // Owed to the supplier rather than paid. The books credit Accounts
        // payable; see books-post.js spendFromAccount.
        pay_later: byFloat ? false : payLater,
        due_on: payLater && !byFloat ? dueOn : '',
        // What it was and where the money came from, in a word each, so no
        // screen has to work it out again. See spend-kind.ts.
        kind: spendKind(filledLines.flatMap((l) => {
          if (pieceOf(l.ingredientId)) return [{ stocked: true }];
          const ing = ingredients.find((i) => i.$id === l.ingredientId);
          return ing ? [{ stocked: ing.counted_at_close !== false }] : [];
        })),
        source: byFloat ? 'float' : payLater ? 'own' : spendSource({
          imprest_float_id: chosenBox?.$id ?? '',
          from_takings: chosenBox ? false : fromDrawer,
          methodKind: methods.find((m) => m.$id === methodId)?.kind ?? 'cash',
        }),
        /*
          The tin it came out of, so the money leaves the right place.

          This is what turns "not off my drawer" into an actual record. It
          decides the account the expense is credited against — see
          postExpense — and it is what the box's own balance is rebuilt from.
        */
        imprest_float_id: payLater || byFloat ? '' : chosenBox?.$id ?? '',
        spent_on: spentOn,
      };

      /**
       * A correction changes the figures and leaves everything else alone.
       *
       * Not the receipt photo, not who recorded it, and not the approval it is
       * waiting on: none of those are what somebody is fixing when they notice
       * the amount is wrong, and quietly resetting them would lose work that
       * was done properly the first time.
       */
      if (editing) {
        // Added, never replacing: the receipt taken when the money changed hands stays first.
        const files = uploaded.length ? {
          receipt_file_id: already[0] || uploaded[0],
          attachments: JSON.stringify([...already, ...uploaded].filter((f, i, all) => f !== (already[0] || uploaded[0]) && all.indexOf(f) === i)),
        } : {};
        const { dropped } = await saveDropping('shift_expenses', editing.$id, { ...fields, ...files });
        // Who changed what, from what, so the spend's details can say. See
        // spend-history.ts.
        void logSpendChange({
          venueId,
          expenseId: editing.$id,
          shiftId: editing.shift_id,
          actorId: userId,
          action: 'spend_edited',
          before: spendSnapshot(editing as unknown as Record<string, unknown>),
          after: spendSnapshot(fields as unknown as Record<string, unknown>),
        });
        /*
          The books follow from the row: the server reads the corrected spend
          and brings its entry into line. See functions/notify/src/books-post.js.
          The tin's own record moves by the difference here, or not at all.
        */
        await settleBoxSpend({
          venueId,
          expenseId: editing.$id,
          boxId: chosenBox?.$id ?? null,
          amount,
          userId,
          note: noteText.trim() || payee,
        }).catch(() => undefined);
        /*
          A shift that has already closed is worked out again. Its expected
          figures were written when it closed and do not recompute
          themselves; without this a correction leaves the shift reporting a
          shortage nobody caused. An open shift needs nothing.
        */
        const recomputed = shiftId ? (await recomputeClosedShift(shiftId).catch(() => null)) !== null : false;
        onDone(dropped.includes('from_takings')
          ? CANNOT_STORE_SOURCE
          : recomputed ? 'Spend corrected, and that shift has been worked out again' : 'Spend corrected');
        return;
      }

      /**
       * Saved even if the database has not caught up with the form.
       *
       * `from_takings` is newer than some projects, and Appwrite refuses a
       * whole write for one attribute it does not recognise — so recording a
       * taxi failed outright with "unknown attribute", which is the form
       * refusing to do its job over a detail. The spend matters more than the
       * detail: it is written without the field, and the message says the
       * answer to that one question could not be kept.
       */
      const { id: expenseId, dropped } = await saveDropping('shift_expenses', null, {
        venue_id: venueId,
        shift_id: shiftId,
        ...fields,
        // The float holder's own photo, sent with the order, when none was taken here.
        receipt_file_id: receiptFileId || floatOrder?.receipt_file_id || fromReport?.receiptFileId || '',
        // Everything else that backs it up, after the receipt. See spendFiles.
        attachments: JSON.stringify([
          ...uploaded.slice(1),
          ...(receiptFileId && fromReport?.receiptFileId ? [fromReport.receiptFileId] : []),
          ...(fromReport?.files ?? []),
        ].filter((f, i, all) => f && f !== (receiptFileId || fromReport?.receiptFileId) && all.indexOf(f) === i)),
        created_by: userId,
        // A manager checking a box holder's report is the approval.
        approval_status: fromReport ? 'approved' : 'pending',
        ...(fromReport ? { approved_by: userId } : {}),
      });
      const expense = { $id: expenseId };
      const lostSource = dropped.includes('from_takings');
      // Not paid yet, on a database that cannot hold the answer yet: the
      // books would treat it as somebody's own money, so it is said.
      const lostOwed = payLater && dropped.includes('pay_later');

      /*
        Write down that somebody was asked, whatever they answered.

        After the expense, never instead of it, and best effort: the purchase
        is the record that matters and must not fail because a note about it
        could not be written. A prompt nobody records is a prompt that teaches
        nothing — the same wrong price gets typed every month and no report can
        say so.
      */
      if (checked?.some((c) => c.flags.length > 0)) {
        void raiseAlerts({
          venueId,
          userId,
          expenseId,
          module,
          lines: checked.filter((c) => c.flags.length > 0),
        }).catch(() => undefined);
      }

      /*
        The books are written by the server, from this row, the moment it is
        saved — see functions/notify/src/books-post.js. What it is charged to
        comes from the lines: a bottle that went on the shelf is stock; the
        taxi and the part nobody itemised are spent.

        The box's own record is written here, pointing at the spend, so the
        tin and the books can be walked from either end.
      */
      if (chosenBox && !payLater) {
        await recordBoxSpend({
          venueId,
          boxId: chosenBox.$id,
          amount,
          userId,
          expenseId,
          note: noteText.trim() || payee,
        }).catch(() => undefined);
      }

      // Each line is recorded and then delivered into stock. From where the
      // person is standing these are one action, so a line that fails to stock
      // says so rather than disappearing quietly.
      let stockFailures = 0;
      for (const l of filledLines) {
        const piece = pieceOf(l.ingredientId);
        if (piece) {
          // On the spend, and on the shelf with the movement that says where
          // they came from. See shop-purchase.ts for why it is not stock in the books.
          try {
            await receivePieces({
              venueId,
              expenseId: expense.$id,
              piece,
              qty: Number(l.qtyText),
              lineTotal: parseMoney(l.totalText, decimals) ?? 0,
              unitCost: unitCostOf(l),
              shiftId,
              userId,
              note: payee.trim() ? `Bought from ${payee.trim()}` : undefined,
            });
          } catch {
            stockFailures += 1;
          }
          continue;
        }
        const ing = ingredients.find((i) => i.$id === l.ingredientId);
        if (!ing) continue;
        /*
          Typed in what they bought, stored in what it is counted in. The price
          converts as well as the quantity, and the price is the half that
          matters: a GHS 300 bottle recorded as GHS 300 a shot values the shelf
          at twenty-eight times what is on it. No pack means a conversion of
          one, which is every kitchen ingredient there has ever been.
        */
        const opt = buyOptionFor(ing, l.buyKey);
        // Worked out from what was paid, not typed. See unitCostOf.
        const perBought = unitCostOf(l);
        const converted = convertPurchase({
          qty: Number(l.qtyText),
          costPerBought: perBought,
          per: opt.per,
        });
        const qty = converted.qty;
        const unitCost = converted.unitCost;
        const lineTotal = parseMoney(l.totalText, decimals) ?? 0;
        /**
         * Overheads are spent the moment they are bought.
         *
         * Anything nobody counts at the end of a shift — transport, a delivery
         * fee, gas for the van, a repair — is used up in the buying. There is
         * no shelf for it, so raising a stock quantity would create a balance
         * that only ever goes up: nothing depletes it, no recipe draws on it,
         * and the value sits in the books as though the restaurant owned four
         * hundred cedis of taxi rides.
         *
         * The line is still written, so the shop run still breaks down into
         * what it was actually spent on, and it is marked as not stocked so
         * anybody reading it later can see which of the two it was.
         */
        const overhead = ing.counted_at_close === false;
        try {
          await db.createDocument(DB_ID, 'expense_items', ID.unique(), {
            expense_id: expense.$id,
            ingredient_id: ing.$id,
            name_snapshot: ing.name,
            qty,
            unit_cost: unitCost,
            // What was actually handed over, not the rounded unit price
            // multiplied back up: those differ by a pesewa or two on anything
            // that does not divide evenly, and the receipt is the truth.
            line_total: lineTotal,
            stocked: !overhead,
          });
          if (!overhead) {
            await receiveStock({
              venueId,
              ingredient: ing,
              qty,
              unitCost,
              refType: 'expense',
              refId: expense.$id,
              shiftId,
              createdBy: userId,
              note: payee.trim() ? `Bought from ${payee.trim()}` : 'Expense',
              locationId: placeId || undefined,
            });
          }
        } catch {
          stockFailures += 1;
        }
      }

      /*
        What this spend received of a supplier order. What went into stock,
        in counting units, moves the order on; the spend is noted on it, and
        it on the spend. Best effort: the spend and the stock are the record
        that matters, and a failure here leaves the order to be marked by hand.
      */
      let orderWords = '';
      if (orderId) {
        const got = filledLines.flatMap((l) => {
          const ing = ingredients.find((i) => i.$id === l.ingredientId);
          if (!ing) return [];
          const opt = buyOptionFor(ing, l.buyKey);
          return [{ ingredient_id: ing.$id, qty: Number(l.qtyText) * opt.per }];
        });
        try {
          const st = await receiveOrderFromSpend({ orderId, expenseId, got });
          await saveDropping('shift_expenses', expenseId, { purchase_order_id: orderId }).catch(() => undefined);
          const po = orders.find((o) => o.$id === orderId)?.po_no ?? 'The order';
          orderWords = st === 'received' ? ` ${po} is now received.` : ` ${po} is part received; the rest is still to come.`;
        } catch {
          orderWords = ' The order could not be updated; mark it on Purchase orders.';
        }
      }

      // Saved for real, so the unfinished copy has nothing left to protect.
      clearExpenseDraft(store, draftKey);

      // The report it came from is recorded now. Best effort: the spend is the record.
      if (fromReport) await fromReport.onSaved(expenseId).catch(() => undefined);

      const into = places.length > 1 ? places.find((p) => p.$id === placeId)?.name : '';
      // Said, not swallowed: the spend is safe, a photo is not.
      const lostWords = lostFiles > 0 ? ` ${lostFiles} file${lostFiles > 1 ? 's' : ''} could not be kept: add ${lostFiles > 1 ? 'them' : 'it'} again from Edit.` : '';
      onDone((
        lostOwed
          ? 'Received, but this database cannot mark it as not paid yet, so the books treat it as own money. Run Provision, then correct the spend.'
          : lostSource
          ? CANNOT_STORE_SOURCE
          : stockFailures > 0
          ? `Spend recorded, but ${stockFailures} item${stockFailures > 1 ? 's' : ''} did not reach stock`
          : filledLines.length
            ? `${receive ? 'Received' : 'Spend recorded and'} ${filledLines.length} item${filledLines.length > 1 ? 's' : ''} ${receive ? 'into' : 'added to'} ${into || 'stock'}${payLater ? ', owed to the supplier' : ''}.${orderWords}`
            : 'Spend recorded'
      ) + lostWords);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not record that.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={editing ? 'Correct this spend' : receive ? 'Receive stock' : bill ? 'Add a bill' : 'Record spend'}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            loading={busy || checking}
            onClick={() => void (async () => { if (await lookOver()) await save(); })()}
          >
            {editing
              ? 'Save the correction'
              : receive
                ? `Receive into ${places.find((p) => p.$id === placeId)?.name ?? 'stock'}`
                : 'Save'}
          </Button>
        </>
      }
    >
      <FormError message={error} />
      {/*
        Said, not silent.

        Recovered work that appears without explanation reads as the form
        having gone wrong — somebody opens it expecting blank boxes and finds
        an amount and a payee already in them, and the safe assumption is that
        it belongs to somebody else. Naming it, and putting the way out beside
        it, is what makes the figures trustworthy enough to save.
      */}
      {restored && (
        <div style={{ marginBottom: '0.8rem' }}>
          <Notice tone="info">
            Picked up where you left off.{' '}
            <button
              type="button"
              onClick={startAgain}
              style={{
                background: 'none', border: 'none', padding: 0, font: 'inherit',
                color: 'inherit', textDecoration: 'underline', cursor: 'pointer',
              }}
            >
              Start again
            </button>
          </Notice>
        </div>
      )}
      <p className="small dim" style={{ marginTop: 0 }}>
        {editing
          ? 'Fix what was typed wrongly. What was added to stock stays as it is.'
          : bill
            ? 'An invoice to pay later: rent, power, a repair, a delivery on account. It waits under Bills to pay until it is paid, in full or in parts.'
          : receive && module === 'craft'
            ? 'Pieces the shop bought to sell, or supplies such as bags and wrapping: what came in and how it was paid. Puts them on the shelf and records the spend in one go.'
          : receive
            ? 'A delivery, a market run or a top-up: what came in, where it went and how it was paid. Adds to stock and records the spend in one go.'
            : 'Money paid out now, so the drawer still balances at the end of the night.'}
      </p>

      {/* What was bought, before what it cost. A shop run is several things,
          and listing them here is what puts them into stock, otherwise
          somebody has to enter the same delivery twice.

          Not on the shop counter: see `stocks` above. */}
      {savedLines.length > 0 && (
        <p className="small dim" style={{ marginTop: 0 }}>
          Already added to stock from this spend:{' '}
          {savedLines.map((l) => `${l.qty} × ${l.name_snapshot}`).join(', ')}. Adding more below adds to stock again.
        </p>
      )}
      {/* A delivery that answers an order: picking it fills in what is still
          to come, from that supplier. Only offered where there is one. */}
      {stocks && orders.length > 0 && (
        <Field label="For an order" hint="Pick the order this delivery is for. Its items fill in below; change any that came differently.">
          <Select value={orderId} onChange={(e) => pickOrder(e.target.value)}>
            <option value="">Not for an order</option>
            {orders.map((o) => (
              <option key={o.$id} value={o.$id}>
                {o.po_no} · {o.supplier_name || 'supplier'}{o.status === 'part' ? ' (part received)' : ''}
              </option>
            ))}
          </Select>
        </Field>
      )}
      {stocks && <Field
        label="What was bought"
        hint="Leave empty for spending with nothing to stock: transport, gas, repairs."
      >
        <div className="stack" style={{ gap: '0.45rem' }}>
          {lines.map((l, i) => {
            const picked = ingredients.find((x) => x.$id === l.ingredientId);
            const unit = picked?.unit ?? (isPiece(l.ingredientId) ? 'piece' : 'unit');
            const opt = buyOptionFor(picked ?? { unit }, l.buyKey);
            const per = unitCostOf(l);
            return (
              <div key={i}>
                <div className="row" style={{ gap: '0.35rem', alignItems: 'flex-start' }}>
                  <Select
                    value={l.ingredientId}
                    onChange={(e) => pickIngredient(i, e.target.value)}
                    style={{ flex: 2 }}
                  >
                    <option value="">Item</option>
                    {pieces.length > 0 ? (
                      <>
                        <optgroup label="The shop's own pieces">
                          {pieces.map((x) => (
                            <option key={x.key} value={`${PIECE}${x.key}`}>{x.label} ({x.onHand} on the shelf)</option>
                          ))}
                        </optgroup>
                        {ingredients.length > 0 && (
                          <optgroup label="Supplies">
                            {ingredients.map((ing) => (
                              <option key={ing.$id} value={ing.$id}>{ing.name} ({ing.unit})</option>
                            ))}
                          </optgroup>
                        )}
                      </>
                    ) : ingredients.map((ing) => (
                      <option key={ing.$id} value={ing.$id}>{ing.name} ({ing.unit})</option>
                    ))}
                  </Select>
                  <Input
                    value={l.qtyText}
                    inputMode="decimal"
                    placeholder={`How many ${opt.label}`}
                    style={{ flex: 1 }}
                    onChange={(e) => setLine(i, { qtyText: e.target.value })}
                  />
                  {/* Only shown for something bought in packs. A picker with
                      one option is a question with no information in it, and
                      this form is used standing up under time pressure. */}
                  {picked && hasPack(picked) && (
                    <Select
                      value={opt.key}
                      style={{ flex: 1 }}
                      onChange={(e) => setLine(i, { buyKey: e.target.value as 'pack' | 'unit' })}
                    >
                      {buyOptions(picked).map((o) => (
                        <option key={o.key} value={o.key}>{o.label}</option>
                      ))}
                    </Select>
                  )}
                  {/* What was handed over for this item. The market's own
                      figure, which is the one the person remembers. */}
                  <Input
                    value={l.totalText}
                    inputMode="decimal"
                    placeholder="Paid"
                    style={{ flex: 1 }}
                    onChange={(e) => setLine(i, { totalText: e.target.value })}
                  />
                  {lines.length > 1 && (
                    <Button size="sm" variant="ghost" onClick={() => setLines((r) => r.filter((_, x) => x !== i))}>
                      ×
                    </Button>
                  )}
                </div>
                {/* Picked twice: said on the line, and the save refuses it. */}
                {repeats[i] !== null && (
                  <div className="small" style={{ marginTop: '0.15rem', color: 'var(--danger)', fontWeight: 550 }}>
                    {lineName(l.ingredientId)} is already on line {(repeats[i] ?? 0) + 1}. Add these to that line instead, and remove this one.
                  </div>
                )}
                {/* The division, done and shown. Stock is costed per unit, so
                    this figure is what the recipes will use, and a price that
                    looks wrong to somebody who was at the market is caught
                    here rather than in a costing report next month. */}
                {per > 0 && (
                  <div className="small dim" style={{ marginTop: '0.15rem' }}>
                    {formatMoney(per, settings)} per {opt.label.replace(/s$/, '') || unit}
                  </div>
                )}
                {/* Two bottles becoming fifty-six shots is the one thing that
                    can go badly wrong here, so it is said rather than done
                    quietly. A sentence that reads wrong means the pack size is
                    wrong, which is much cheaper to find now than at a count. */}
                {picked && (() => {
                  const said = describePurchase({
                    qty: Number(l.qtyText) || 0,
                    option: opt,
                    ing: picked,
                    money: (m) => formatMoney(m, settings),
                    unitCost: per > 0 ? Math.round(per / opt.per) : undefined,
                  });
                  return said ? (
                    <div className="small" style={{ marginTop: '0.15rem', fontWeight: 550 }}>{said}</div>
                  ) : null;
                })()}
              </div>
            );
          })}
          {/*
            Said with a button, not left to be discovered.

            A blank row has always appeared as soon as an item is picked, so
            several things could always be listed — but nothing on screen said
            so, and a shop run with four things in the bag was being recorded
            as one line with one total. What the form could do and what people
            knew it could do were different, which is the same as it not doing
            it.
          */}
          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <Button
              size="sm"
              onClick={() => setLines((r) => [...r, { ingredientId: '', qtyText: '', totalText: '' }])}
            >
              Add another item
            </Button>
            {filledLines.length > 0 && (
              <span className="small dim">
                {filledLines.length} {filledLines.length === 1 ? 'item' : 'items'} ·{' '}
                {formatMoney(linesTotal, settings)}
              </span>
            )}
          </div>
        </div>
      </Field>}

      {/* Which place it was put down in. Only asked where there is a choice:
          a side with one place puts everything there. */}
      {stocks && places.length > 1 && (
        <Field label="Into" hint="Where it was put down. Counts and the stock list follow from this.">
          <Select value={placeId} onChange={(e) => setPlaceId(e.target.value)}>
            {places.map((p) => <option key={p.$id} value={p.$id}>{p.name}</option>)}
          </Select>
        </Field>
      )}

      {/* Not asked once items are chosen. Each ingredient already carries the
          category it belongs to, set when an admin added it, so asking again
          is asking the same question twice and inviting two answers.
          Still asked for spending with nothing to stock: a taxi, gas, a
          repair, because there is nothing to take the answer from. */}
      {/* A piece of the shop's carries no category of its own, so a purchase of
          nothing but pieces is still asked what it was for. */}
      {filledLines.every((l) => isPiece(l.ingredientId)) && (
        <Field label="What for">
          <Select value={categoryKey} onChange={(e) => setCategoryKey(e.target.value)}>
            {categories.map((c) => <option key={c.key} value={c.key}>{c.name}</option>)}
            {/* An expense filed under a category that has since been archived
                keeps showing it. The list here is only what is still on offer,
                and a select whose value is not among its options displays the
                first one instead — so opening somebody's old expense to fix
                the amount would quietly refile it. */}
            {categoryKey && !categories.some((c) => c.key === categoryKey) && (
              <option value={categoryKey}>{categoryKey} (no longer used)</option>
            )}
          </Select>
        </Field>
      )}
      {filledLines.some((l) => !isPiece(l.ingredientId)) && (
        <p className="small dim">
          Filed under <strong>{categories.find((c) => c.key === categoryKey)?.name ?? categoryKey}</strong>, from the
          items above.
        </p>
      )}

      {filledLines.length > 0 ? (
        <Field
          label={`Amount (${settings.currency_symbol ?? ''})`}
          hint="Added up from the items above."
        >
          {/* Blank while it is nothing. "0.00" in a box reads as a figure
              somebody entered, and this one is worked out; showing zero where
              nothing has been added yet says the form did the sum and got
              nought, which is not what happened.

              There was a small box beside this for anything on the receipt
              that was not one of the items — a taxi, a tip to the boy who
              carried it. Switched off at the owner's request; the code for it
              is still here, minus its box, so putting it back is a matter of
              rendering one input again. Until then `extra` is always nought
              and the total is the items and nothing else. */}
          <Input value={linesTotal > 0 ? toInput(linesTotal, decimals) : ''} disabled />
        </Field>
      ) : (
        <Field label={`Amount (${settings.currency_symbol ?? ''})`}>
          {/*
            No autoFocus.

            Opening a form used to open the keyboard with it, before anybody
            had decided what they were recording, and on a landscape till that
            is half the screen gone at the moment somebody is trying to read
            the form. The amount is rarely the first thing typed anyway; it is
            near the bottom of what a person actually chooses. The keyboard
            arrives when a box is touched, which is when it is wanted.
          */}
          <Input value={amountText} inputMode="decimal" onChange={(e) => setAmountText(e.target.value)} />
        </Field>
      )}
      {/* One option is not a choice. When the restaurant pays for shop runs out
          of the drawer and nothing else, the default, a dropdown with a
          single line in it is a question that wastes a tap and implies there is
          something to decide. It says what happened instead. */}
      {/* Not asked on the kitchen screen: see askPaidFrom. The answer is still
          recorded — it defaults to the cash drawer, which is where a cook's
          market money comes from — it is just not put in front of somebody
          who has no other answer to give. */}
      {/* Bought out of a float in Insight: said, not asked. See byFloat. */}
      {byFloat && (
        <Notice tone="info">
          {floatPaidWords(floatOrder?.insight_from)} &mdash; not from the drawer. Nothing is taken off any drawer or
          petty cash box for it.
        </Notice>
      )}
      {askPaidFrom && !payLater && !byFloat && (methods.length === 1 ? (
        <Field label="Paid from" hint="Set by an admin under Settings.">
          <Input value={methods[0].name} disabled />
        </Field>
      ) : (
        <Field label="Paid from">
          <Select value={methodId} onChange={(e) => setMethodId(e.target.value)}>
            {methods.map((m) => <option key={m.$id} value={m.$id}>{m.name}</option>)}
          </Select>
        </Field>
      ))}
      {/*
        Whose money it was.

        Asked plainly and asked every time, because the two cases look
        identical on a form and are completely different at closing time.
        Money from the drawer must come off what the drawer should hold. Money
        from somebody's own pocket must not: the till never had it, and
        deducting it makes the count come up short by an amount that was never
        there, which is somebody being accused of losing money they actually
        lent the business.

        Yes is the default and the common case. Answering no records the spend
        exactly as before; it only stops it being taken off the count.
      */}
      <Field
        hidden={!!fromFloatId || byFloat}
        label="Where did the money come from"
        hint={payLater
          ? 'Owed to the supplier. Nothing leaves a drawer, a box or the bank until it is paid, under Accounting, Bills to pay.'
          : fromDrawer
          ? 'Taken off what the drawer should hold at the end of the shift.'
          : !noBox && boxes.length > 0
            ? 'Comes out of the petty cash box, not a drawer. The box is counted on its own.'
            : 'A transfer from the bank, or somebody\u2019s own money to be paid back. Not taken off any drawer.'}
      >
        <Select
          value={payLater ? 'owed' : fromDrawer ? 'shift' : noBox || boxes.length === 0 ? 'other' : 'petty'}
          onChange={(e) => {
            setPayLater(e.target.value === 'owed');
            setFromDrawer(e.target.value === 'shift');
            setNoBox(e.target.value === 'other' || e.target.value === 'owed');
          }}
        >
          {/* The drawer is only an answer where there is a drawer: the till,
              or the office correcting a row that already says so. */}
          {mayComeFromShift(desk, !!editing) && !!shiftId && <option value="shift">From the shift\u2019s drawer</option>}
          {boxes.length > 0 && <option value="petty">From a petty cash box</option>}
          <option value="other">Bank transfer, or own money</option>
          {/* Stock only: a delivery on account. A taxi is never owed. */}
          {(stocks || payLater || desk === 'office') && <option value="owed">Not paid yet (owed to the supplier)</option>}
        </Select>
      </Field>
      {payLater && !byFloat && (
        <Field label="Due on (optional)" hint="When the supplier wants it paid. Blank means on receipt. Bills to pay sorts and ages by this.">
          <Input type="date" value={dueOn} onChange={(e) => setDueOn(e.target.value)} />
        </Field>
      )}

      {/*
        Which tin, and what is left in it.

        Only asked when there is more than one. A kitchen with a single box
        should not be made to choose it, and the line underneath says which
        one it is going to anyway — the balance is the part somebody standing
        there actually needs, because a box cannot pay out what it does not
        hold.
      */}
      {/*
        ASKED ON A CORRECTION TOO, which it was not.

        The source question above — drawer, tin, or somebody's own money — has
        always been editable. Only WHICH tin was locked to the moment the spend
        was first recorded, so an admin correcting one could move it out of the
        petty cash box and back in again, and never say which box. Two things
        followed. A spend charged to the wrong tin could not be moved to the
        right one at all, which is the only way a box that has been counted
        ever comes right. And switching an existing drawer spend to petty cash
        silently charged whichever tin happened to be first in the list, with
        nothing on screen naming it.

        Nothing downstream needed changing: settleBoxSpend already puts back
        what the old box was charged and takes it from the new one, and the
        books repost when where the money came from has changed. The only
        thing missing was the question.
      */}
      {!fromFloatId && !byFloat && !fromDrawer && !noBox && !payLater && boxes.length > 0 && (
        <Field
          label={boxes.length > 1 ? 'Which petty cash box' : 'The petty cash box'}
          hint={
            chosenBox
              ? `${formatMoney(boxBalances[chosenBox.$id] ?? 0, settings)} in it, of ${formatMoney(chosenBox.fixed_amount, settings)}.`
              : undefined
          }
        >
          {boxes.length > 1 ? (
            // The chosen box rather than the raw state, so the name on screen
            // is the tin that will actually be charged. They differ on a spend
            // being corrected onto a box it never had, where the state is
            // still empty and the fallback has already picked the first tin.
            <Select value={chosenBox?.$id ?? ''} onChange={(e) => setBoxId(e.target.value)}>
              {boxes.map((b) => (
                <option key={b.$id} value={b.$id}>
                  {b.name} — {formatMoney(boxBalances[b.$id] ?? 0, settings)}
                </option>
              ))}
            </Select>
          ) : (
            <Input value={boxes[0].name} disabled />
          )}
        </Field>
      )}

      {/* Which tin, and what is in it, when the screen decided rather than the
          person. Said plainly rather than left implicit: a form that spends
          money without naming where it came from is one somebody has to trust
          rather than read. */}
      {fromFloatId && chosenBox && (
        <p className="small dim" style={{ marginTop: 0 }}>
          Coming out of <strong>{chosenBox.name}</strong>, which holds{' '}
          {formatMoney(boxBalances[chosenBox.$id] ?? 0, settings)}. Not off anybody&rsquo;s drawer.
        </p>
      )}
      {/* Judged on the box rather than on the drawer question, which is not
          asked at all when the box was chosen for us. */}
      {chosenBox && boxOverdrawn(boxSpend, boxRoom) && (
        <Notice tone="warn">
          That is more than {chosenBox.name} holds ({formatMoney(boxBalances[chosenBox.$id] ?? 0, settings)}).
          It will be recorded anyway and the box will show as overdrawn until somebody tops it up or corrects it.
        </Notice>
      )}

      <Field label="Paid to" hint="Not every purchase has a supplier behind it.">
        <Select value={paidToKind} onChange={(e) => setPaidToKind(e.target.value as PaidToKind)}>
          {PAID_TO_KINDS.map((k) => <option key={k.v} value={k.v}>{k.l}</option>)}
        </Select>
      </Field>
      {paidToKind === 'supplier' && (
        <Field label="Which supplier" hint="Suppliers are added by an admin under Stock.">
          <Select value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
            <option value="">Choose</option>
            {suppliers.map((s) => <option key={s.$id} value={s.$id}>{s.name}</option>)}
          </Select>
        </Field>
      )}
      {paidToKind === 'staff' && (
        <Field label="Which member of staff" hint="For money handed to someone to go and buy, or a staff advance.">
          <Select value={staffId} onChange={(e) => setStaffId(e.target.value)}>
            <option value="">Choose</option>
            {staff.map((s) => <option key={s.$id} value={s.$id}>{s.display_name}</option>)}
          </Select>
        </Field>
      )}
      {/* Only where a name is the thing that is missing.
          A supplier and a member of staff have both already been picked from a
          list, and the open market has no name to give: asking for one there
          was asking a question with no answer, which is how a form teaches
          people to skip past its boxes. */}
      {(paidToKind === 'other' || paidToKind === 'staff') && (
        <Field
          label="Name"
          hint={paidToKind === 'staff'
            ? 'Optional. Only if the person is not in the list above.'
            : 'Whoever received the money.'}
        >
          <Input value={payee} onChange={(e) => setPayee(e.target.value)} />
        </Field>
      )}
      {/* Photographed here, at the moment the money changes hands. A receipt
          "attached later from the admin app" is a receipt in somebody's
          pocket at the end of the night. */}
      {/* Not offered on a correction: the photo already attached is the one
          taken when the money changed hands, and replacing it from a form
          headed "correct this" is how the original disappears. */}
      <Field
        label={editing ? 'Add files' : 'Receipt and other files'}
        hint={editing
          ? `Optional. ${already.length ? `It has ${already.length} already, which stay.` : 'It has none yet.'} Add an invoice, a delivery note, another page.`
          : `Optional. Take a photo of the receipt now if there is one, and add an invoice or a delivery note too. Up to ${SPEND_MAX_FILES}.`}
      >
        {receipts.length > 0 && (
          <div style={{ display: 'grid', gap: '0.25rem', marginBottom: '0.4rem' }}>
            {receipts.map((r, i) => (
              <div key={`${r.name}-${i}`} className="row" style={{ justifyContent: 'space-between' }}>
                <span className="small">{i === 0 && !already.length ? 'Receipt: ' : ''}{r.name}</span>
                <Button size="sm" variant="ghost" onClick={() => setReceipts((all) => all.filter((_, j2) => j2 !== i))}>Remove</Button>
              </div>
            ))}
          </div>
        )}
        {already.length + receipts.length < SPEND_MAX_FILES && (
          <input
            key={receipts.length}
            type="file"
            multiple
            accept="image/*,application/pdf"
            onChange={(e) => {
              const picked = [...(e.target.files ?? [])];
              if (picked.some((f) => f.size > 10 * 1024 * 1024)) { setError('A file is over 10MB. Take a smaller photo.'); return; }
              setReceipts((all) => [...all, ...picked.map((file) => ({ file, name: file.name }))].slice(0, SPEND_MAX_FILES - already.length));
            }}
          />
        )}
      </Field>

      {/*
        The question, asked once and then got out of the way of.

        Not a modal and not a refusal — it appears above the button that was
        just pressed, says what looks odd and why, and pressing that button
        again saves. Somebody who was at the market knows whether tomatoes
        really did triple this week; this system does not, and pretending
        otherwise would only teach them to type a smaller number.
      */}
      {checked?.some((c) => c.flags.length > 0) && (
        <Notice tone="warn">
          <strong>Worth a second look before you save.</strong>
          <div className="stack" style={{ gap: '0.4rem', marginTop: '0.45rem' }}>
            {checked.filter((c) => c.flags.length > 0).map((c) => (
              <div key={c.ingredientId}>
                {c.flags.map((f) => (
                  <div key={f.kind} className="small">
                    <strong>{FLAG_WORDS[f.kind]}:</strong>{' '}
                    {f.message
                      .replace('%TYPICAL%', formatMoney(f.typical, settings))
                      .replace('%TYPICALQTY%', `${f.typical}${c.unit ? ` ${c.unit}` : ''}`)}
                    <span className="dim"> Based on {f.seen} past purchases.</span>
                  </div>
                ))}
              </div>
            ))}
          </div>
          <div className="small dim" style={{ marginTop: '0.45rem' }}>
            Change it if it is wrong. If it is right, press save again — it goes through, and an admin sees that
            the question was asked.
          </div>
        </Notice>
      )}

      <Field label="Day paid" hint="The day the money went out, if it was not today.">
        <Input type="date" value={spentOn} max={dayOf(new Date())} onChange={(e) => setSpentOn(e.target.value || dayOf(new Date()))} style={{ maxWidth: '12rem' }} />
      </Field>
      <Field label="Note" hint="Optional.">
        <Textarea value={noteText} onChange={(e) => setNoteText(e.target.value)} />
      </Field>
    </Modal>
  );
}
/**
 * Cash leaving one person's hands.
 *
 * Opened by whoever is handing over, on the screen they are already standing
 * at, because the moment cash moves is the only moment anybody will write it
 * down. A form somebody has to find later is a form that gets filled in from
 * memory, or not at all.
 *
 * Both names are asked for. One name is a claim; two is a record, and the
 * conversation this is meant to settle is always between two people.
 */
export function HandoverModal({
  venueId, shiftId, settings, who, onClose, onDone,
}: {
  venueId: string;
  shiftId?: string;
  settings: Settings;
  who: StaffProfile | null;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const decimals = settings.currency_decimals ?? 2;
  const [staff, setStaff] = useState<StaffProfile[]>([]);
  const [methods, setMethods] = useState<PaymentMethod[]>([]);
  const [amountText, setAmountText] = useState('');
  const [methodId, setMethodId] = useState('');
  const [destination, setDestination] = useState<HandoverDestination>('manager');
  const [receivedById, setReceivedById] = useState('');
  const [note, setNote] = useState('');
  const [mine, setMine] = useState<CashHandover[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      const [opts, m] = await Promise.all([loadPaidToOptions(), loadPaymentMethods(venueId)]);
      setStaff(opts.staff.filter((s) => s.active !== false));
      const cash = m.filter((x) => x.kind === 'cash');
      setMethods(cash.length ? cash : m);
      setMethodId((cash[0] ?? m[0])?.$id ?? '');
      if (shiftId) {
        // What this person has already handed over on this shift. Shown so a
        // second trip to the safe is obviously a second trip, rather than
        // somebody wondering whether the first one saved.
        const rows = await handoversForShift(shiftId).catch(() => [] as CashHandover[]);
        setMine(rows.filter((r) => r.staff_id === (who?.$id ?? '')));
      }
    })().catch(() => undefined);
  }, [venueId, shiftId, who?.$id]);

  const save = async () => {
    const amount = parseMoney(amountText, decimals);
    if (amount === null || amount <= 0) { setError('Enter how much you are handing over.'); return; }
    if (!who) { setError('This device does not know who you are. Sign in again.'); return; }
    // "A manager" with no manager named is the entry nobody can follow up.
    if ((destination === 'manager' || destination === 'owner') && !receivedById) {
      setError('Say who is taking it.');
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const method = methods.find((m) => m.$id === methodId);
      const taker = staff.find((s) => s.$id === receivedById) ?? null;
      await recordHandover({
        venueId,
        shiftId,
        staff: who,
        amount,
        methodId,
        methodName: method?.name,
        destination,
        receivedBy: taker,
        note: note.trim(),
      });
      onDone(
        `${formatMoney(amount, settings)} handed to ${taker?.display_name ?? destinationLabel(destination).toLowerCase()}`,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not record that.');
      setBusy(false);
    }
  };

  const already = mine.filter((r) => r.status !== 'corrected').reduce((s, r) => s + r.amount, 0);

  return (
    <Modal
      title="Hand over cash"
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={save} loading={busy}>Record it</Button>
        </>
      }
    >
      <FormError message={error} />

      <p className="small dim" style={{ marginTop: 0 }}>
        This writes down that you handed the money over. It does not move anything and it does not close the
        shift; it is so there is a record of what you finished with, in your name.
      </p>

      {already > 0 && (
        <Notice tone="info">
          You have already handed over {formatMoney(already, settings)} on this shift. This adds to that.
        </Notice>
      )}

      <Field label={`How much (${settings.currency_symbol ?? ''})`}>
        <Input value={amountText} inputMode="decimal" autoFocus onChange={(e) => setAmountText(e.target.value)} />
      </Field>

      {methods.length > 1 && (
        <Field label="Out of">
          <Select value={methodId} onChange={(e) => setMethodId(e.target.value)}>
            {methods.map((m) => <option key={m.$id} value={m.$id}>{m.name}</option>)}
          </Select>
        </Field>
      )}

      <Field label="Where is it going?">
        <Select value={destination} onChange={(e) => setDestination(e.target.value as HandoverDestination)}>
          {HANDOVER_DESTINATIONS.map((d) => <option key={d.v} value={d.v}>{d.l}</option>)}
        </Select>
      </Field>

      <Field
        label="Who is taking it?"
        hint="The person receiving it, so both sides of the handover are on the record."
      >
        <Select value={receivedById} onChange={(e) => setReceivedById(e.target.value)}>
          <option value="">Nobody, it went to the safe</option>
          {staff.filter((s) => s.$id !== who?.$id).map((s) => (
            <option key={s.$id} value={s.$id}>{s.display_name}</option>
          ))}
        </Select>
      </Field>

      <Field label="Anything to add">
        <Textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
    </Modal>
  );
}
