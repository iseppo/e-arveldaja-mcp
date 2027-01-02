import { describe, expect, it } from "vitest";
import { makeJournal, makePosting } from "../__fixtures__/accounting.js";
import { account } from "../__fixtures__/year-check.js";
import type { AccountFact, FeeMethodPeriod } from "../lightyear/account-facts.js";
import type { Journal } from "../types/api.js";
import { shareMethodCheck, type AnnualReportType } from "./share-method.js";

const micro = "efs_micro_abridged_cost", fair = "efs_fair_value";
const scope = { lightyear_account: "TESTACCT1", broker_account: 1120, broker_dimension_id: null };
const chart = [account(1120, "Maaklerikonto", "Varad"), account(1550, "Pikaajalised finantsinvesteeringud", "Varad"), account(1560, "Muud väärtpaberid", "Varad"),
  account(1800, "Kinnisvarainvesteeringud", "Varad"), account(1510, "Tütarettevõtja aktsiad", "Varad"), account(2900, "Osakapital või aktsiakapital", "Omakapital"),
  account(8330, "Kasum finantsinvesteeringutelt", "Tulud"), account(8335, "Kahjum finantsinvesteeringutelt", "Kulud"), account(8500, "Kahjum valuutakursi muutustest", "Kulud")];
const saved = (...periods: FeeMethodPeriod[]): AccountFact[] => [{ ...scope, kind: "fee_method", periods }];
type Line = [number, "D" | "C", number];
const entry = (id: number, number: string, title: string, lines: Line[], year = 2026, extra: Partial<Journal> = {}) =>
  makeJournal(`${year}-06-10`, lines.map(([id, type, amount]) => makePosting(id, type, amount)), { id, document_number: number, title, ...extra });
/** An order for euros: 100 of shares and a fee of 1. */
const atCost = (id: number, year?: number) => entry(id, `LY:OR-TEST${id}`, `Lightyear Buy: 1.000000 SAP [${micro}]`, [[1550, "D", 101], [1120, "C", 101]], year);
const expensed = (id: number, year?: number, title = "Lightyear Buy: 1.000000 SAP") => entry(id, `LY:OR-TEST${id}`, title, [[1550, "D", 100], [8335, "D", 1], [1120, "C", 101]], year);
const byHand = (id: number, number = 1550) => entry(id, "KD-1", "Aktsiate ost", [[number, "D", 500], [1120, "C", 500]]);
const check = (reportType: AnnualReportType | undefined, facts: AccountFact[] | null, journals: Journal[], year = 2026) =>
  shareMethodCheck({ reportType, period: { from: `${year}-01-01`, to: `${year}-12-31` }, accounts: chart, journals, facts });

describe("the share method against the annual report", () => {
  it("is silent without shares", () => {
    expect(check("micro", saved({ method: fair, from: "2026-01-01" }), [byHand(1, 1800), byHand(2, 1510)])).toBeUndefined();
    expect(check(undefined, [], [{ ...byHand(1), registered: false }, { ...byHand(2), is_deleted: true }])).toBeUndefined();
    // Sold before the period.
    expect(check("micro", [], [{ ...byHand(1), effective_date: "2025-02-01" },
      makeJournal("2025-03-01", [makePosting(1120, "D", 500), makePosting(1550, "C", 500)], { id: 2 })])).toBeUndefined();
  });

  it("agrees when the micro report has shares at cost, and a fuller one at fair value", () => {
    expect(check("micro", saved({ method: micro, from: "2026-01-01" }), [atCost(1)])).toMatchObject({ status: "compatible", attention: [], purchases: { count: 1, at_cost: 1, with_expensed_fee: 0 } });
    for (const type of ["small", "medium", "large"] as const)
      expect(check(type, saved({ method: fair, from: "2026-01-01" }), [expensed(1)])).toMatchObject({ status: "compatible", attention: [], next_et: expect.stringContaining("turuväärtus") });
  });

  it("finds fair value under the micro report", () => {
    const result = check("micro", saved({ method: fair, from: "2026-01-01" }), [entry(1, "LY:OR-T", "Lightyear Buy: 1.000000 SAP", [[1550, "D", 100], [1120, "C", 100]])])!;
    expect(result).toMatchObject({ status: "conflict", saved_methods: [{ lightyear_account: "TESTACCT1", reporting_method: fair, from: "2026-01-01", to: "2026-12-31" }] });
    expect(result.attention.join(" ")).toMatch(/RTJ 1 p 7.*TESTACCT1.*õiglane väärtus.*raamatupidaja.*RTJ 1 p 80–85/);
  });

  it("adds up the fees that earlier entries of the year expensed, each kind by itself", () => {
    const result = check("micro", saved({ method: micro, from: "2026-07-01", changed_from: fair, reason: "The abridged report requires cost" }), [
      expensed(1), expensed(2, undefined, `Lightyear Buy: 1.000000 SAP [${fair}]`), atCost(3),
      // The order fee is in the price, the fee of the exchange is not (through 0.82).
      entry(4, "LY:OR-P", `Lightyear Buy: 1.000000 SHEL (GBP FX 1.25) [${micro}]`, [[1550, "D", 80.8], [8335, "D", 0.3], [1120, "C", 81.1]]),
      // Two fees of one entry on one account: nothing tells them apart.
      entry(5, "LY:OR-Q", "Lightyear Buy: 1.000000 SHEL (GBP FX 1.25)", [[1550, "D", 80], [8335, "D", 0.3], [8335, "D", 0.8], [1120, "C", 81.1]]),
      // A sale and another year do not count.
      entry(6, "LY:OR-S", "Lightyear Sell: 1.000000 SAP", [[1120, "D", 119], [8335, "D", 7], [1550, "C", 100], [8330, "C", 26]]), expensed(7, 2025),
      { ...expensed(8), registered: false }])!;
    expect(result).toMatchObject({ status: "conflict", purchases: { count: 5, at_cost: 2, with_expensed_fee: 4, order_fees_eur: 2, exchange_fees_eur: 0.3, order_and_exchange_fees_eur: 1.1, entries_with_unknown_fee: 0, journal_ids: [1, 2, 4, 5] } });
    expect(result.attention.join(" ")).toMatch(/kaht meetodit.*tellimuse tasud 2,00 eurot.*valuutavahetuse tasud 0,30 eurot.*eristamata 1,10 eurot.*1, 2, 4, 5/);
  });

  it("does not take an exchange difference of a dollar purchase for a fee", () => {
    // 120 USD at 1.2 are 100 EUR, of which 1 is the fee. The balance was worth 1 more or 3 less.
    const title = "Lightyear Buy: 1.000000 NVDA (120.00 USD USD-st, ECB 1.2)";
    const result = check("micro", [], [
      entry(1, "LY:OR-A", title, [[1550, "D", 99], [8335, "D", 1], [8500, "D", 2], [1120, "C", 102]]),
      entry(2, "LY:OR-B", title, [[1550, "D", 99], [8335, "D", 1], [8500, "C", 3], [1120, "C", 97]]),
      entry(3, "LY:OR-C", `${title} [${micro}]`, [[1550, "D", 100], [8335, "D", 2], [1120, "C", 102]]),
      entry(4, "LY:OR-D", title, [[1550, "D", 90], [8335, "D", 5], [1120, "C", 95]])])!;
    expect(result.purchases).toMatchObject({ with_expensed_fee: 3, order_fees_eur: 2, exchange_fees_eur: 0, entries_with_unknown_fee: 1, journal_ids: [1, 2, 4] });
    expect(result.attention.join(" ")).toContain("1 kande tasu ei ole teada");
  });

  it("does not guess the purchase fees of a month that also has sales or exchanges", () => {
    const month = (id: number, method: string, lines: Line[]) => entry(id, `LY:MONTH:TESTACCT1:2026-0${id} 1 ${"a".repeat(12)}`, `Lightyear 2026-0${id} trades (2) ${method} ${"b".repeat(24)}`, lines);
    const buys: Line[] = [[1550, "D", 100], [8335, "D", 1.5], [1120, "C", 101.5]], mixed: Line[] = [[1120, "D", 50], [1550, "D", 100], [8335, "D", 3], [1550, "C", 50], [1120, "C", 103]];
    expect(check("micro", [], [month(1, fair, buys), month(2, fair, mixed)])!).toMatchObject({ status: "conflict", purchases: { order_and_exchange_fees_eur: 1.5, entries_with_unknown_fee: 1, journal_ids: [1, 2] } });
    // At cost the expense of such a month can be that of a sale.
    expect(check("micro", [], [month(2, micro, mixed)])).toMatchObject({ status: "compatible" });
    // The expense can be the fee of an exchange into dollars that no purchase caused, or the rest of a larger one.
    for (const lines of [buys, [[1550, "D", 101], [8335, "D", 0.3], [1120, "C", 101.3]] as Line[]]) {
      const result = check("micro", [], [month(1, micro, lines)])!;
      expect(result).toMatchObject({ status: "compatible", purchases: { with_expensed_fee: 0, exchange_fees_eur: 0, order_and_exchange_fees_eur: 0 },
        unexplained_expenses: { amount_eur: lines[1]![2], journal_ids: [1] } });
      expect(result.unexplained_expenses!.note_et).toContain(`${lines[1]![2].toFixed(2).replace(".", ",")} eurot`);
    }
  });

  const fee = (amount: number, account = 8335): Line[] => [[account, "D", amount], [1120, "C", amount]];
  const exchange = (id: number, lines: Line[], title = "Lightyear Conversion: 348.69 EUR → 390.95 USD (USD-sse)", year?: number) => entry(id, `LY:CN-TEST${id}`, title, lines, year);

  it("says which fees of dollar exchanges the entries cannot tie to a purchase, and does not call them a conflict", () => {
    const journals = [atCost(1), exchange(2, fee(1.22)), exchange(3, fee(0.5)),
      // In the cost already, dollars sold, another year and a draft do not count.
      exchange(8, fee(0.4, 1550)), exchange(4, fee(4), "Lightyear Conversion: 100.00 USD → 90.00 EUR (USD-st, kursivahe 1 EUR)"), exchange(5, fee(1.22), undefined, 2025), { ...exchange(6, fee(1.22)), registered: false }];
    const result = check("micro", saved({ method: micro, from: "2026-01-01" }), journals)!;
    expect(result).toMatchObject({ status: "compatible", attention: [], purchases: { count: 1, with_expensed_fee: 0, exchange_fees_eur: 0 },
      dollar_exchanges: { count: 2, fees_eur: 1.72, of_one_purchase: { count: 0, fees_eur: 0 }, entries_that_cannot_show_it: 2, entries_with_unknown_fee: 0 } });
    expect(result.dollar_exchanges!.note_et).toMatch(/1,72 eurot.*2 kannet ei näita.*ühe ostu/);
    // Beside a real conflict it stays out of the sums and the list.
    expect(check("micro", [], [...journals, expensed(7)])).toMatchObject({ status: "conflict", purchases: { order_fees_eur: 1, exchange_fees_eur: 0, journal_ids: [7] }, dollar_exchanges: { fees_eur: 1.72 } });
    // At fair value every such fee is an expense, so there is nothing to explain.
    expect(check("small", [], [expensed(1), exchange(2, fee(1.22))])).not.toHaveProperty("dollar_exchanges");
    expect(check("micro", [], [atCost(1), exchange(2, fee(0.4, 1550))])).not.toHaveProperty("dollar_exchanges");
  });

  describe("the fee of an exchange made for one dollar purchase", () => {
    const swap = (id: number, time: string, usd: string, lines = fee(0.3)) => entry(id, `LY:CN-20260610T${time}-CONVERSION-EUR-USD`, `Lightyear Conversion: 80.30 EUR → ${usd} USD (USD-sse)`, lines);
    const order = (id: number, time: string, usd = "100.00", ticker = "AMD") => entry(id, `LY:OR-20260610T${time}-BUY-USD-${ticker}-1`, `Lightyear Buy: 1.000000 ${ticker} (${usd} USD USD-st, ECB 1.25) [${micro}]`, [[1550, "D", 80], [1120, "C", 80]]);
    const found = (...journals: Journal[]) => { const { status, attention, purchases, dollar_exchanges } = check("micro", saved({ method: micro, from: "2026-01-01" }), journals)!;
      return { status, text: attention.join(" "), ids: purchases.journal_ids, expensed: purchases.with_expensed_fee, one: dollar_exchanges?.of_one_purchase, rest: dollar_exchanges?.fees_eur, hidden: dollar_exchanges?.entries_that_cannot_show_it }; };
    const none = { status: "compatible", text: "", ids: [], expensed: 0, one: { count: 0, fees_eur: 0 } };

    it.each([["100000"], ["100001"]])("is a question in expenses when the purchase follows at %s, because a free exchange has no entry", time => {
      expect(found(swap(1, "100000", "100.00"), order(2, time))).toEqual({ status: "needs_answer", ids: [1], expensed: 0, one: { count: 1, fees_eur: 0.3 }, rest: 0, hidden: 0,
        text: expect.stringMatching(/0,30 eurot.*kanded 1\..*Kas vahetus tehti/) });
    });

    it("counts only the part of the purchase, and only what is not in the cost", () => {
      expect(found(swap(1, "100000", "150.00"), order(2, "100001"))).toMatchObject({ status: "needs_answer", one: { count: 1, fees_eur: 0.2 }, rest: 0.1, hidden: 0 });
      expect(found(swap(1, "100000", "150.00", [[1550, "D", 0.2], [8335, "D", 0.1], [1120, "C", 0.3]]), order(2, "100001"))).toMatchObject({ ...none, rest: 0.1, hidden: 0 });
      expect(found(swap(1, "100000", "0.01"), order(2, "100001"))).toMatchObject({ status: "needs_answer", one: { count: 1, fees_eur: 0.3 } });
    });

    it("is none at another time, or with two purchases or two exchanges", () => {
      const swapped = swap(1, "100000", "100.00");
      for (const journals of [[swapped, order(2, "100002")], [swapped, order(2, "095959")], [swapped, order(2, "100000"), order(3, "100001", "50.00", "MSFT")],
        [swapped, swap(3, "100001", "100.00"), order(2, "100001")]]) expect(found(...journals)).toMatchObject({ ...none, hidden: 0 });
    });

    it("counts drafts beside it, and only movements of its own account at the broker", () => {
      const swapped = swap(1, "100000", "100.00"), second = order(3, "100001", "50.00", "MSFT");
      expect(found(swapped, order(2, "100000"), { ...second, registered: false })).toMatchObject({ ...none, hidden: 0 });
      expect(found(swapped, order(2, "100000"), { ...second, registered: false, is_deleted: true })).toMatchObject({ status: "needs_answer" });
      const on = (journal: Journal, dimension: number) => ({ ...journal, postings: journal.postings!.map(p => p.accounts_id === 1120 ? { ...p, accounts_dimensions_id: dimension } : p) });
      expect(found(on(swapped, 6), on(order(2, "100000"), 7))).toMatchObject(none);
      expect(found(on(swapped, 6), on(order(2, "100000"), 6), on(second, 7))).toMatchObject({ status: "needs_answer" });
    });

    it("says when a purchase of the same day shows no time", () => {
      expect(found(swap(1, "100000", "100.00"), { ...order(2, "100001"), document_number: "OR-ABC1234567" })).toMatchObject({ ...none, rest: 0.3, hidden: 1 });
      expect(found(swap(1, "100000", "100.00"), byHand(2))).toMatchObject({ ids: [], rest: 0.3, hidden: 1 });
    });
  });

  it("finds cost under a fuller report", () => {
    const result = check("small", saved({ method: micro, from: "2026-01-01" }), [atCost(1), expensed(2)])!;
    expect(result).toMatchObject({ status: "conflict", purchases: { journal_ids: [1] } });
    expect(result.attention.join(" ")).toMatch(/RTJ 3 p 11, 14, 33.*soetusmaksumus.*Noteerimata.*Moving to the other method/);
  });

  it("asks for the report type, for shares without a Lightyear record and for a method that cannot be read", () => {
    expect(check(undefined, saved({ method: micro, from: "2026-01-01" }), [atCost(1)])).toMatchObject({ status: "needs_answer", report_type: null, attention: [expect.stringMatching(/Millise aastaaruande/)] });
    expect(check("micro", [], [byHand(1)])).toMatchObject({ status: "needs_answer", attention: [expect.stringMatching(/1550.*soetusmaksumuses või õiglases väärtuses/)] });
    // Beside a Lightyear account whose method agrees.
    expect(check("micro", saved({ method: micro, from: "2026-01-01" }), [atCost(1), byHand(2, 1560)])).toMatchObject({ status: "needs_answer", attention: [expect.stringContaining("1560")] });
    expect(check("micro", saved({ method: fair, from: "2026-01-01" }), [expensed(1), byHand(2, 1560)])).toMatchObject({ status: "conflict", attention: [expect.anything(), expect.stringContaining("1560")] });
    expect(check("micro", null, [atCost(1)])).toMatchObject({ status: "needs_answer", attention: [expect.stringContaining("ei saanud lugeda")] });
  });

  it("asks about entries made by hand on the account of these tools", () => {
    const own = saved({ method: micro, from: "2026-01-01" }), hand = (id: number, ...lines: Line[]) => entry(id, `KD-${id}`, "Käsitsi kanne", lines);
    const revalued = hand(2, [1550, "D", 300], [8330, "C", 300]), bought = hand(3, [1550, "D", 500], [8335, "D", 5], [1120, "C", 505]);
    const both = check("micro", own, [atCost(1), revalued, bought])!;
    expect(both).toMatchObject({ status: "needs_answer", attention: [expect.stringMatching(/tuluga.*kanne 2\./i), expect.stringMatching(/kulu.*kanne 3\./i)] });
    expect(check("micro", own, [atCost(1), revalued])!.attention).toHaveLength(1);
    // A fee moved into the cost, shares moved between accounts, a purchase, a sale and a write-down say nothing against cost.
    const silent = [hand(4, [1550, "D", 5], [8335, "C", 5]), hand(5, [1550, "D", 50], [1550, "C", 50]), hand(6, [1550, "D", 505], [1120, "C", 505]),
      hand(7, [1120, "D", 120], [1550, "C", 100], [8330, "C", 20]), hand(8, [8335, "D", 10], [1550, "C", 10])];
    expect(check("micro", own, [atCost(1), ...silent])).toMatchObject({ status: "compatible" });
    expect(check("small", saved({ method: fair, from: "2026-01-01" }), [expensed(1), revalued, bought])).toMatchObject({ status: "compatible" });
  });

  it("holds a saved choice against the report only when its account had shares", () => {
    const gone = [expensed(1, 2025), entry(2, "LY:OR-SELL", "Lightyear Sell: 1.000000 SAP", [[1120, "D", 100], [1550, "C", 100]], 2025)];
    expect(check("micro", saved({ method: fair, from: "2025-01-01" }), [...gone, byHand(3, 1560)])).toMatchObject({ status: "needs_answer", attention: [expect.stringContaining("1560")] });
    expect(check("small", saved({ method: micro, from: "2025-01-01" }), [byHand(3, 1560)])).toMatchObject({ status: "needs_answer", attention: [expect.stringContaining("1560")] });
    // Still held at the end of the year, without any movement in it.
    expect(check("micro", saved({ method: fair, from: "2025-01-01" }), [expensed(1, 2025)])).toMatchObject({ status: "conflict" });
  });

  it("asks when the account of an emptied Lightyear account also holds other shares", () => {
    const gone = (title: typeof expensed) => [title(1, 2025), entry(2, "LY:OR-SELL", "Lightyear Sell: 1.000000 SAP", [[1120, "D", 100], [1550, "C", 100]], 2025)];
    const unlisted = entry(3, "KD-1", "Osa ost", [[1550, "D", 500], [1020, "C", 500]]), asks = { status: "needs_answer", attention: [expect.stringMatching(/Kontol 1550/)] };
    expect(check("micro", saved({ method: fair, from: "2025-01-01" }), [...gone(expensed), unlisted])).toMatchObject(asks);
    expect(check("small", saved({ method: micro, from: "2025-01-01" }), [...gone(atCost), unlisted])).toMatchObject(asks);
    // The question says what is saved, because the shares can still be those of Lightyear.
    expect(check("micro", saved({ method: fair, from: "2025-01-01" }), [expensed(1, 2025), { ...unlisted, effective_date: "2024-05-05" }])).toMatchObject({ status: "needs_answer",
      attention: [expect.stringMatching(/Kontol 1550 .*Lightyeari kontol TESTACCT1 on 01\.01\.2026–31\.12\.2026 valitud õiglane väärtus/)] });
    expect(check("micro", saved({ method: fair, from: "2026-01-01" }), [byHand(3, 1560)])!.attention.join()).not.toContain("TESTACCT1");
    const on = (journal: Journal, dimension: number) => ({ ...journal, postings: journal.postings!.map(p => p.accounts_id === 1120 ? { ...p, accounts_dimensions_id: dimension } : p) });
    const facts = [{ ...scope, broker_dimension_id: 6, kind: "fee_method", periods: [{ method: fair, from: "2025-01-01" }] },
      { ...scope, lightyear_account: "TESTACCT2", broker_dimension_id: 7, kind: "fee_method", periods: [{ method: micro, from: "2026-01-01" }] }] as AccountFact[];
    expect(check("micro", facts, [...gone(expensed).map(journal => on(journal, 6)), on(atCost(4), 7)])).toMatchObject(asks);
    // A revaluation is no other holding, and a movement of this year keeps the conflict.
    expect(check("micro", saved({ method: fair, from: "2025-01-01" }), [expensed(1, 2025), entry(3, "KD-2", "Ümberhindlus", [[1550, "D", 5], [8330, "C", 5]])])).toMatchObject({ status: "conflict" });
    expect(check("micro", saved({ method: fair, from: "2025-01-01" }), [expensed(1), unlisted])).toMatchObject({ status: "conflict" });
  });

  it("reads both methods in the titles, also without a fee", () => {
    const free = (id: number, method: string) => entry(id, `LY:OR-TEST${id}`, `Lightyear Buy: 1.000000 SAP [${method}]`, [[1550, "D", 100], [1120, "C", 100]]);
    const result = check("micro", [], [free(1, micro), free(2, fair)])!;
    expect(result).toMatchObject({ status: "conflict", purchases: { journal_ids: [2] } });
    expect(result.attention.join(" ")).toMatch(/Õiglases väärtuses on 1 ostukanne.*Vaata üle kanded 2\./);
    expect(check("small", [], [free(1, micro), free(2, fair)])).toMatchObject({ status: "conflict", purchases: { journal_ids: [1] } });
  });

  it("ignores the cash funds, also in old entries", () => {
    const fund = (id: number, ticker: string) => entry(id, `LY:OR-TEST${id}`, `Lightyear Buy: 50.000000 ${ticker} [${micro}]`, [[1550, "D", 50], [1120, "C", 50]]);
    expect(check("small", [], [fund(1, "BRICEKSP"), fund(2, "ICSUSSDP")])).toBeUndefined();
    expect(check("small", [], [fund(1, "BRICEKSP"), expensed(2)])).toMatchObject({ status: "compatible", purchases: { count: 1 } });
  });

  it("judges each Lightyear account by its own choice", () => {
    const second = { lightyear_account: "TESTACCT2", broker_account: 1120, broker_dimension_id: 7 };
    const facts = [{ ...scope, broker_dimension_id: 6, kind: "fee_method", periods: [{ method: micro, from: "2026-01-01" }] }, { ...second, kind: "fee_method", periods: [{ method: fair, from: "2026-01-01" }] }] as AccountFact[];
    const on = (journal: Journal, dimension: number) => ({ ...journal, postings: journal.postings!.map(p => p.accounts_id === 1120 ? { ...p, accounts_dimensions_id: dimension } : p) });
    const result = check("micro", facts, [on(atCost(1), 6), on(expensed(2), 7)])!;
    expect(result).toMatchObject({ status: "conflict", purchases: { journal_ids: [2] } });
    expect(result.attention.join(" ")).toMatch(/kontol TESTACCT2 on .* õiglane väärtus/);
    expect(result.attention.join(" ")).not.toContain("TESTACCT1");
    // The second one held nothing this year.
    expect(check("micro", facts, [on(atCost(1), 6)])).toMatchObject({ status: "compatible" });
  });

  it("does not take the broker's cash account for shares because of its name", () => {
    const accounts = chart.map(row => row.id === 1120 ? account(1120, "Lightyear väärtpaberikonto", "Varad") : row);
    expect(shareMethodCheck({ reportType: "micro", period: { from: "2026-01-01", to: "2026-12-31" }, accounts, journals: [atCost(1)], facts: saved({ method: micro, from: "2026-01-01" }) })).toMatchObject({ status: "compatible" });
  });

  it("draws no conclusion under another standard", () => {
    const result = shareMethodCheck({ reportType: "medium", standard: "other", period: { from: "2026-01-01", to: "2026-12-31" }, accounts: chart, journals: [atCost(1)], facts: saved({ method: micro, from: "2026-01-01" }) })!;
    expect(result).toMatchObject({ status: "needs_answer", rules: null, attention: [expect.stringContaining("ei koosta aruannet Eesti finantsaruandluse standardi järgi")] });
  });

  it("names 20 entries and counts the rest", () => {
    for (const [count, more] of [[20, 0], [21, 1]] as const) {
      const result = check("micro", [], Array.from({ length: count }, (_, i) => expensed(i + 1)))!;
      expect(result.purchases.journal_ids).toHaveLength(20);
      expect(result.purchases.more_journals).toBe(more);
      expect(result.attention[0]!.includes("ja veel")).toBe(more > 0);
    }
  });

  it("uses only what applied in the period", () => {
    // The choice was made for the next year. This one has only an entry made by hand.
    expect(check("micro", saved({ method: fair, from: "2027-01-01" }), [byHand(1)])).toMatchObject({ status: "needs_answer", saved_methods: [] });
    expect(check("micro", saved({ method: fair, from: "2025-01-01" }, { method: micro, from: "2026-01-01", changed_from: fair, reason: "The abridged report requires cost" }), [atCost(1), expensed(2, 2025)])).toMatchObject({ status: "compatible" });
    const start = { ...scope, kind: "start", as_of: "2026-02-28", historical_review: { as_of: "2026-02-28", investment_account: 1550, reporting_method: fair } } as unknown as AccountFact;
    expect(check("micro", [start], [byHand(1)])).toMatchObject({ status: "conflict", saved_methods: [{ reporting_method: fair, from: "2026-03-01" }] });
  });

  it.each([[2025, "2020-10/RTJ%201"], [2026, "2020-10/RTJ%201"], [2027, "2026-09/RTJ%201"]])("judges %i by the rules of that year", (year, link) => {
    const result = check("micro", saved({ method: fair, from: "2024-01-01" }), [expensed(1, year)], year)!;
    expect(result.status).toBe("conflict");
    expect(result.rules!.links[0]).toContain(link);
    expect(result.rules!.applies_to).toBe(year === 2027 ? "2027-01-01–" : "2024-01-01–2026-12-31");
  });

  it.each([["2026-12-01", "2027-11-30", "2024-01-01–2026-12-31"], ["2023-12-01", "2024-11-30", undefined]])("goes by the first day of the financial year (%s)", (from, to, applies_to) => {
    const journals = [{ ...expensed(1), effective_date: to }];
    expect(shareMethodCheck({ reportType: "micro", period: { from, to }, accounts: chart, journals, facts: [] })!.rules?.applies_to).toBe(applies_to);
  });

  it("draws no conclusion for a period that began before 2024", () => {
    expect(check("micro", saved({ method: fair, from: "2023-01-01" }), [expensed(1, 2023)], 2023)).toMatchObject({ status: "needs_answer", rules: null, attention: [expect.stringMatching(/enne 01\.01\.2024.*järeldust ei tehta/)] });
    expect(check(undefined, [], [expensed(1, 2023)], 2023)).toMatchObject({ status: "needs_answer", rules: null, attention: [expect.stringContaining("enne 01.01.2024")] });
  });
});
