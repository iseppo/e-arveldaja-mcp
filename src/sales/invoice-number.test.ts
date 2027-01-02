import { afterEach, describe, expect, it, vi } from "vitest";
import { invoiceSeries } from "../__fixtures__/invoice-series.js";
import { SALE_HEADER, setupSaleTools, type Row } from "../__fixtures__/sale-tools.js";
import { HttpError } from "../http-client.js";
import { runWithToolProfile } from "../tool-profile.js";
import type { ApiContext } from "../tools/crud/shared.js";
import type { InvoiceSeries } from "../types/api.js";
import { invoiceNumberPassed, invoiceNumberYearWarnings, nextInvoiceNumbers } from "./invoice-number.js";

vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
afterEach(() => vi.unstubAllGlobals());

const row = (number_prefix: string | null, number_suffix: string, extra: Row = {}) =>
  ({ number_prefix, number_suffix, number: `${number_prefix ?? ""}${number_suffix}`, ...extra });

describe("nextInvoiceNumbers", () => {
  const next = async (rows: ReturnType<typeof row>[], series: InvoiceSeries[] = [invoiceSeries()], prefix?: string) => {
    const result = await nextInvoiceNumbers({ readonly: { getInvoiceSeries: async () => series } } as unknown as ApiContext, rows, prefix);
    return result.ok ? [0, 1].map(offset => result.number_prefix + result.suffix(offset)) : result.error;
  };

  it.each<[string, ReturnType<typeof row>[], string[]]>([
    ["starts an unused series at its start value", [], ["2026_2", "2026_3"]],
    ["continues after the highest number, compared as a number, and fills no gap", [row("2026_", "9"), row("2026_", "10"), row("2026_", "3")], ["2026_11", "2026_12"]],
    ["counts drafts, VOID and deleted invoices", [row("2026_", "5", { status: "VOID" }), row("2026_", "7", { status: "PROJECT", is_deleted: true })], ["2026_8", "2026_9"]],
    ["ignores other prefixes and suffixes that are not numbers", [row("2026_", "30"), row("2026_", "31K"), row("2025_", "80"), row(null, "99"), row("2026_A", "90")], ["2026_31", "2026_32"]],
    ["keeps the zeros of the highest number", [row("2026_", "008"), row("2026_", "7")], ["2026_009", "2026_010"]],
    ["does not keep the zeros of a lower number", [row("2026_", "008"), row("2026_", "9")], ["2026_10", "2026_11"]],
    ["grows past the zeros", [row("2026_", "099")], ["2026_100", "2026_101"]],
  ])("%s", async (_name, rows, expected) => {
    expect(await next(rows)).toEqual(expected);
  });

  it("uses the given prefix instead of the default series", async () => {
    const series = [invoiceSeries(), invoiceSeries({ id: 8, is_default: false, number_prefix: "2025_", number_start_value: 5 })];
    expect(await next([row("2025_", "80")], series, "2025_")).toEqual(["2025_81", "2025_82"]);
    expect(await next([], series, "2025_")).toEqual(["2025_5", "2025_6"]);
    expect(await next([], series, "")).toEqual(["2026_2", "2026_3"]);
  });

  it.each<[string, InvoiceSeries[], string | undefined, RegExp]>([
    ["no default series", [invoiceSeries({ is_default: false })], undefined, /has no active default/],
    ["an inactive default series", [invoiceSeries({ is_active: false })], undefined, /has no active default/],
    ["two default series", [invoiceSeries(), invoiceSeries({ id: 8 })], undefined, /more than one active default/],
    ["a prefix that nothing uses", [invoiceSeries()], "X-", /has the number prefix "X-"/],
  ])("asks for a number with %s", async (_name, series, prefix, message) => {
    expect(await next([], series, prefix)).toMatch(message);
  });

  it("asks for a number when the next one is used under another prefix", async () => {
    expect(await next([row("2026_", "30"), row("", "2026_31")])).toMatch(/2026_31 is already used/);
  });

  it("knows when a proposed number has been passed", () => {
    const number = { number_prefix: "2026_", number_suffix: "31" };
    expect(invoiceNumberPassed([row("2026_", "30"), row("2025_", "90"), row("2026_", "31K")], number)).toBe(false);
    for (const taken of [row("2026_", "31"), row("2026_", "32"), row("", "2026_31")]) expect(invoiceNumberPassed([taken], number)).toBe(true);
  });

  it("warns about a series of another year", () => {
    expect(invoiceNumberYearWarnings("2025_", "2026-01-02")).toEqual([expect.stringContaining("another year")]);
    for (const prefix of ["2026_", "ARV", "", "20251-", "2025/2026-"]) expect(invoiceNumberYearWarnings(prefix, "2026-01-02")).toEqual([]);
  });
});

describe.each(["direct", "guided"] as const)("proposed invoice number, %s route", route => {
  const sent = (f: Awaited<ReturnType<typeof setupSaleTools>>) => f.create.mock.calls.map(([body]) => `${body.number_prefix ?? ""}${body.number_suffix}`);

  it("numbers two creates in a row and passes a given number through", async () => {
    const f = await setupSaleTools();
    for (const amount of [1, 2]) expect((await f.run[route]({ items: [f.line(amount)] })).error).toBeUndefined();
    await f.run[route]({ number_suffix: "031", items: [f.line(3)] });
    await f.run[route]({ number_prefix: "2026_", number_suffix: "50", items: [f.line(4)] });
    await f.run[route]({ number_suffix: "", items: [f.line(5)] });
    expect(sent(f)).toEqual(["2026_32", "2026_33", "031", "2026_50", "2026_51"]);
  });

  it("asks for a number without a default series, before any write", async () => {
    const f = await setupSaleTools();
    f.ledger.reference.series[0]!.is_default = false;
    expect(await f.run[route]({ items: [f.line(1)] })).toMatchObject({ category: "invoice_number_required", error: expect.stringContaining("number_suffix") });
    expect(f.create).not.toHaveBeenCalled();
  });

  it("shows the number and warns about a series of another year", async () => {
    const f = await setupSaleTools();
    f.ledger.reference.series[0]!.number_prefix = "2025_";
    const args = { items: [f.line(1)] };
    const answer = route === "direct" ? await f.run.direct(args) : (await f.guided(args)).prepared.projection!.invoice_number!;
    expect(answer).toMatchObject({ number: "2025_2", [route === "direct" ? "number_proposed" : "proposed"]: true, warnings: [expect.stringContaining("another year")] });
  });

  it("holds a retry after a lost response, and only the invoice with the sent number can settle it", async () => {
    const f = await setupSaleTools();
    const real = Object.getPrototypeOf(f.api.saleInvoices).create.bind(f.api.saleInvoices);
    f.create.mockImplementationOnce(async body => { await real(body); throw new HttpError("lost", "network", "POST", "/sale_invoices"); });
    const args = { items: [f.line(1)] };
    await f.run[route](args);
    const saved = [...f.ledger.invoices.sales.values()].find(invoice => invoice.number === "2026_32")!;
    expect((await f.run[route](args)).category).toBe("sale_invoice_create_indeterminate");
    const { recovery } = (await f.guided(args)).prepared;
    expect(sent(f)).toEqual(["2026_32"]);
    const settle = (id: unknown, unrelated: unknown[]) => f.call("manage_sale_invoice", { mode: "prepare", action: "create", release_indeterminate: recovery!.marker,
      adopt_invoice_id: id, ...(unrelated.length > 0 ? { unrelated_invoice_ids: unrelated } : {}), ...(route === "guided" ? { payload: { ...SALE_HEADER, ...args } } : {}) });
    // The same invoice under the next number, made by someone else, is not the lost one.
    const twin = await f.sale({ number_suffix: "33" }, false);
    expect((await settle(twin, [saved.id])).category).toBe("invalid_recovery_release");
    expect(await settle(saved.id, [twin])).toMatchObject({ status: "recovery_adopted" });
    await f.run[route](args);
    expect(sent(f).at(-1)).toBe("2026_34");
  });
});

it.each([["standard", true], ["custom", true], ["full", false]] as const)("an uncertain direct create on %s names a recovery route that exists there", async (profile, needsSwitch) => {
  const f = await setupSaleTools();
  f.create.mockRejectedValueOnce(new HttpError("lost", "network", "POST", "/sale_invoices"));
  const failed = await runWithToolProfile(profile, () => f.run.direct({ items: [f.line(1)] }));
  expect(failed.error).toContain("release_indeterminate=<recovery.marker>");
  expect(failed.error!.includes("EARVELDAJA_PROFILE=full")).toBe(needsSwitch);
  // A legacy exposure setting keeps the profile custom, so the switch alone would change nothing.
  expect(failed.error!.includes("remove the EARVELDAJA_DISABLE_* and EARVELDAJA_EXPOSE_* settings")).toBe(profile === "custom");
  const released = await f.call("manage_sale_invoice", { mode: "prepare", action: "create", release_indeterminate: failed.recovery!.marker });
  expect(released).toMatchObject({ status: "recovery_released", next_step: expect.stringContaining("action='recurring' for a recurring copy") });
});

describe("the reviewed number is bound", () => {
  it.each(["2026_32", "2026_40"])("guided: plan_drift when %s was taken after the preview", async number => {
    const f = await setupSaleTools();
    const { prepared, execute } = await f.guided({ items: [f.line(1)] });
    expect(prepared.projection!.invoice_number).toMatchObject({ number: "2026_32", proposed: true });
    await f.sale({ clients_id: 9, number_suffix: number.slice(5) }, false);
    f.create.mockClear();
    expect(await execute!()).toMatchObject({ category: "plan_drift", error: expect.stringContaining("number") });
    expect(f.create).not.toHaveBeenCalled();
  });

  const month = { source_month: "2026-03", target_date: "2026-04-01", target_journal_date: "2026-04-01" };
  const recurring = {
    standalone: (f: Awaited<ReturnType<typeof setupSaleTools>>) => ({
      preview: () => f.call("create_recurring_sale_invoices", month),
      execute: (plan_handle?: string) => f.call("create_recurring_sale_invoices", { ...month, dry_run: false, plan_handle }),
      rows: (answer: Row) => answer.results as Row[],
    }),
    guided: (f: Awaited<ReturnType<typeof setupSaleTools>>) => ({
      preview: () => f.call("manage_sale_invoice", { mode: "prepare", action: "recurring", payload: month }),
      execute: (plan_handle?: string) => f.call("manage_sale_invoice", { mode: "execute", action: "recurring", payload: month, plan_handle }),
      rows: (answer: Row) => ((answer.projection ?? answer.result) as Row).results as Row[],
    }),
  };

  describe.each(["standalone", "guided"] as const)("recurring, %s route", route => {
    it("keeps RIK's reason when a copy is refused", async () => {
      const f = await setupSaleTools();
      const { preview, execute, rows } = recurring[route](f);
      const answer = await preview();
      f.create.mockRejectedValue(new HttpError("refused", 409, "POST", "/sale_invoices", { upstream_detail: "Please fill required field" }));
      expect(rows(await execute(answer.plan_handle) as Row)).toMatchObject([{ status: "error", upstream_detail: "Please fill required field" }]);
    });

    it("numbers the copies one after another from the default series, not from the source's prefix", async () => {
      const f = await setupSaleTools();
      await f.sale({ clients_id: 9, number_prefix: "2025_", number_suffix: "80" });
      f.create.mockClear();
      const { preview, execute, rows } = recurring[route](f);
      const answer = await preview();
      expect(rows(answer as Row).map(result => result.proposed_number)).toEqual(["2026_32", "2026_33"]);
      expect(rows(await execute(answer.plan_handle) as Row)).toMatchObject([{ status: "created", number: "2026_32" }, { status: "created", number: "2026_33" }]);
      expect(f.create.mock.calls.map(([body]) => [body.clients_id, body.number_prefix, body.number_suffix])).toEqual(
        rows(answer as Row).map((result, index) => [f.ledger.invoices.sales.get(result.source_id as number)!.clients_id, "2026_", String(32 + index)]));
    });

    it("writes nothing when a number was taken after the preview", async () => {
      const f = await setupSaleTools();
      const { preview, execute } = recurring[route](f);
      const { plan_handle } = await preview();
      await f.sale({ clients_id: 9, create_date: "2026-05-01", number_suffix: "32" }, false);
      f.create.mockClear();
      expect(JSON.stringify(await execute(plan_handle))).toContain("plan_drift");
      expect(f.create).not.toHaveBeenCalled();
    });

    it("lists the invoices but gives no plan without a default series", async () => {
      const f = await setupSaleTools();
      f.ledger.reference.series[0]!.is_default = false;
      const { preview, rows } = recurring[route](f);
      const answer = await preview();
      expect(answer.plan_handle).toBeUndefined();
      expect(answer.error).toMatch(/default invoice series/);
      expect(rows(answer as Row)).toMatchObject([{ source_id: f.original, gross_price: 30, status: "invoice_number_required" }]);
    });

    it("shows each copy's currency; a source without one is not copied", async () => {
      const f = await setupSaleTools();
      const usd = await f.sale({ clients_id: 9 });
      f.ledger.invoices.sales.get(usd)!.cl_currencies_id = "USD";
      const { preview, rows } = recurring[route](f);
      expect(rows(await preview() as Row).map(result => [result.source_id, result.cl_currencies_id])).toEqual([[f.original, "EUR"], [usd, "USD"]]);
      expect(JSON.stringify(await preview())).toContain("Show the owner each gross_price with its currency (cl_currencies_id)");
      f.ledger.invoices.sales.get(usd)!.cl_currencies_id = "";
      expect(rows(await preview() as Row)[1]).toMatchObject({ source_id: usd, status: "error", error: expect.stringContaining("no currency") });
    });

    it("an invoice created by hand with the notes text the refusal names is not copied again", async () => {
      const f = await setupSaleTools();
      const series = f.ledger.reference.series[0]!;
      series.is_default = false;
      const { preview, rows } = recurring[route](f);
      const [, text] = /with (RECURRING_\S+) in its notes/.exec(String((await preview()).error))!;
      await f.run.direct({ create_date: month.target_date, journal_date: month.target_date, number_suffix: "77", items: [f.line(1)],
        notes: text!.replace("<source_id>", String(f.original)) });
      series.is_default = true;
      expect(rows(await preview() as Row)).toMatchObject([{ source_id: f.original, status: "would_skip_existing" }]);
    });

    it("warns when the default series is for another year", async () => {
      const f = await setupSaleTools();
      f.ledger.reference.series[0]!.number_prefix = "2025_";
      expect(JSON.stringify(await recurring[route](f).preview())).toContain("another year");
    });
  });

  it("recurring: a refused copy stops the later ones, so no number is skipped", async () => {
    const f = await setupSaleTools();
    await f.sale({ clients_id: 9 });
    const { preview, execute } = recurring.standalone(f);
    const { plan_handle } = await preview();
    f.create.mockClear();
    f.create.mockRejectedValueOnce(new HttpError("API request failed: POST /sale_invoices → 409", 409, "POST", "/sale_invoices"));
    expect((await execute(plan_handle)).results).toMatchObject([{ status: "error" }, { status: "error", error: expect.stringMatching(/Not attempted: number 2026_33/) }]);
    expect(f.create).toHaveBeenCalledTimes(1);
    const again = await preview();
    expect((await execute(again.plan_handle)).results).toMatchObject([{ status: "created", number: "2026_33" }, { status: "created", number: "2026_34" }]);
  });

  it("recurring: a number taken during the batch stops that copy", async () => {
    const f = await setupSaleTools();
    await f.sale({ clients_id: 9 });
    const { preview, execute } = recurring.standalone(f);
    const { plan_handle } = await preview();
    const real = Object.getPrototypeOf(f.api.saleInvoices).create.bind(f.api.saleInvoices);
    f.create.mockClear();
    f.create.mockImplementationOnce(async body => {
      const result = await real(body);
      await real({ ...body, clients_id: 9, notes: "", create_date: "2026-05-01", number_suffix: "34" });
      return result;
    });
    expect((await execute(plan_handle)).results).toMatchObject([{ status: "created", number: "2026_33" }, { status: "error", error: expect.stringContaining("plan_drift") }]);
    expect(f.create).toHaveBeenCalledTimes(1);
  });
});
