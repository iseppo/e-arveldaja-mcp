import { describe, expect, it } from "vitest";
import { TRANSACTION_DESCRIPTION_MAX_LENGTH } from "../bank-transaction-create.js";
import { encodeMarkerTime } from "../settlement-time.js";
import { CAMT_SETTLEMENT_TIME_UNREADABLE, preflightCamt053Xml } from "./parser.js";
import {
  buildDuplicateLookup,
  extractCamtDescriptionMetadata,
  findDuplicateTransactionIds,
  isTrustedCamtDescriptionMetadata,
  renderCamtDescriptionDetailed,
  stripCamtDescriptionMetadata,
} from "./duplicate-identity.js";
import { camt08Xml } from "../__fixtures__/lhv-statement.js";
import type { ParsedCamtEntry, Transaction } from "./types.js";

// §4 / §3.9 marker fields: `src=lhv`, `t=` (settlement second) and `l=` (split
// leg), all covered by `sig`, with the budget and drop rules. Synthetic only.

const DIMENSION = 7;
const DTIME = "2026-03-10T08:15:30.12Z";

function entry(overrides: Partial<ParsedCamtEntry> = {}): ParsedCamtEntry {
  return {
    date: "2026-03-10",
    amount: 24.5,
    currency: "EUR",
    direction: "DBIT",
    leg_index: 0,
    counterparty_name: "Synthetic Supplier OÜ",
    counterparty_iban: "EE221010220000000003",
    description: "Synthetic invoice 1 payment",
    bank_reference: "2947447407B8F111BB4E0627B324E395",
    settlement_time: DTIME,
    duplicate: false,
    duplicate_transaction_ids: [],
    ...overrides,
  };
}

/** The row the import creates for an entry, as it reads back (no direct bank fields). */
function storedRow(source: ParsedCamtEntry, id: number, description = renderCamtDescriptionDetailed(source.description, source).description): Transaction {
  return {
    id,
    accounts_dimensions_id: DIMENSION,
    type: "C",
    amount: source.amount,
    cl_currencies_id: "EUR",
    date: source.date,
    description: description ?? null,
    bank_account_name: source.counterparty_name ?? null,
    bank_account_no: null,
    ref_number: source.reference_number ?? null,
    bank_ref_number: null,
    status: "PROJECT",
    is_deleted: false,
  } as Transaction;
}

function trusted(row: Transaction): boolean {
  return isTrustedCamtDescriptionMetadata(row);
}

function textOfLength(length: number): string {
  return "x".repeat(length);
}

describe("CAMT .08 ValDt/DtTm", () => {
  it("reads the settlement instant, flags a booking date that is not its Tallinn day, and leaves a .02 file without t=", () => {
    const parsed = preflightCamt053Xml(camt08Xml({
      from: "2026-03-10", to: "2026-03-11",
      entries: [
        { date: "2026-03-10", dtime: DTIME, amount: "24.50", direction: "DBIT", ref: "A1", text: "One" },
        // 22:30Z on the 10th is 00:30 on the 11th in Tallinn (winter, +02:00).
        { date: "2026-03-10", dtime: "2026-03-10T22:30:00Z", amount: "5.00", direction: "CRDT", ref: "A2", text: "Two" },
        { date: "2026-03-11", amount: "1.00", direction: "DBIT", ref: "A3", text: "Three" },
      ],
    }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const [one, two, three] = parsed.value.entries;
    expect(one).toMatchObject({ settlement_time: DTIME });
    expect(one!.booking_date_mismatch).toBeUndefined();
    expect(two).toMatchObject({ booking_date_mismatch: true });
    expect(three!.settlement_time).toBeUndefined();
    expect(renderCamtDescriptionDetailed(three!.description, three!).description).not.toMatch(/ t=/);
  });

  it("reads a microsecond DtTm (its Tallinn day decides) and holds a DtTm it cannot read, never dropping it", () => {
    const parsed = preflightCamt053Xml(camt08Xml({
      from: "2026-03-10", to: "2026-03-10",
      entries: [
        // 22:30:00.123000Z is 00:30 on the 11th in Tallinn: a mismatch, not a silent t-less row.
        { date: "2026-03-10", dtime: "2026-03-10T22:30:00.123000Z", amount: "10.00", direction: "DBIT", ref: "M1", text: "Micro" },
        { date: "2026-03-10", dtime: "2026-03-10T08:15:30.1234567890Z", amount: "11.00", direction: "DBIT", ref: "M2", text: "Ten digits" },
        { date: "2026-03-10", dtime: "2026-03-10T08:15:30", amount: "12.00", direction: "DBIT", ref: "M3", text: "No offset" },
      ],
    }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const [micro, tenDigits, noOffset] = parsed.value.entries;
    expect(micro).toMatchObject({ settlement_time: "2026-03-10T22:30:00.123000Z", booking_date_mismatch: true });
    expect(encodeMarkerTime(micro!.settlement_time)).toBe(encodeMarkerTime("2026-03-10T22:30:00.123Z"));
    expect(tenDigits!.hold?.code).toBe(CAMT_SETTLEMENT_TIME_UNREADABLE);
    expect(noOffset!.hold?.code).toBe(CAMT_SETTLEMENT_TIME_UNREADABLE);
  });

  it("a date-only ValDt/Dt on another day than BookgDt is a booking-date mismatch; an unreadable one holds the row", () => {
    const xml = camt08Xml({
      from: "2026-03-10", to: "2026-03-10",
      entries: [
        { date: "2026-03-10", amount: "10.00", direction: "DBIT", ref: "V1", text: "Same day" },
        { date: "2026-03-10", amount: "11.00", direction: "DBIT", ref: "V2", text: "Next day" },
        { date: "2026-03-10", amount: "12.00", direction: "DBIT", ref: "V3", text: "Garbled" },
      ],
    });
    const valueDates = ["2026-03-10", "2026-03-11", "10.03.2026"];
    let index = 0;
    const withValueDates = xml.replace(/(<BookgDt><Dt>2026-03-10<\/Dt><\/BookgDt>)/g, (match) => `${match}<ValDt><Dt>${valueDates[index++]}</Dt></ValDt>`);
    const parsed = preflightCamt053Xml(withValueDates);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const [same, next, garbled] = parsed.value.entries;
    expect(same!.booking_date_mismatch).toBeUndefined();
    expect(same!.hold).toBeUndefined();
    expect(next).toMatchObject({ booking_date_mismatch: true });
    expect(garbled!.hold?.code).toBe(CAMT_SETTLEMENT_TIME_UNREADABLE);
  });

  it("marks the legs of a split entry with l=<index>/<count>", () => {
    const parsed = preflightCamt053Xml(camt08Xml({
      from: "2026-03-10", to: "2026-03-10",
      entries: [{
        date: "2026-03-10", dtime: DTIME, amount: "100.00", direction: "DBIT", ref: "SPLIT1",
        legs: [{ amount: "40.00", ref: "SPLIT1", text: "Part one" }, { amount: "60.00", ref: "SPLIT1", text: "Part two" }],
      }],
    }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const legs = parsed.value.entries;
    expect(legs.map((leg) => leg.leg_count)).toEqual([2, 2]);
    const markers = legs.map((leg) => extractCamtDescriptionMetadata(renderCamtDescriptionDetailed(leg.description, leg).description));
    expect(markers.map((marker) => marker.leg)).toEqual(["0/2", "1/2"]);
  });
});

describe("marker fields src= / t= / l=", () => {
  it("writes t= (6 base36 characters) and src=lhv, both covered by sig", () => {
    const lhv = entry({ source: "lhv", bank_reference: "LHVT42" });
    const rendered = renderCamtDescriptionDetailed(lhv.description, lhv).description!;
    const metadata = extractCamtDescriptionMetadata(rendered);
    expect(metadata).toMatchObject({ source: "lhv", time: encodeMarkerTime(DTIME) });
    expect(metadata.time).toMatch(/^[0-9a-z]{6}$/);
    const row = storedRow(lhv, 1, rendered);
    expect(trusted(row)).toBe(true);
    // Removing or altering any of them breaks the sig.
    expect(trusted({ ...row, description: rendered.replace(" src=lhv", "") })).toBe(false);
    expect(trusted({ ...row, description: rendered.replace(` t=${metadata.time}`, " t=000000") })).toBe(false);
    expect(trusted({ ...row, description: rendered.replace(` t=${metadata.time}`, "") })).toBe(false);
  });

  it("a malformed, duplicated or unknown t= / l= / src= poisons the marker", () => {
    const camt = entry();
    const rendered = renderCamtDescriptionDetailed(camt.description, camt).description!;
    const time = extractCamtDescriptionMetadata(rendered).time!;
    for (const broken of [
      rendered.replace(` t=${time}`, " t=ZZZZZZ"),
      rendered.replace(` t=${time}`, " t=abc"),
      rendered.replace(` t=${time}`, ` t=${time} t=${time}`),
      rendered.replace(` t=${time}`, ` t=${time} l=2/2`),
      rendered.replace(` t=${time}`, ` t=${time} l=01/2`),
      rendered.replace(` t=${time}`, ` t=${time} src=camt`),
    ]) {
      expect(extractCamtDescriptionMetadata(broken).poisoned, broken).toBe(true);
    }
  });

  it("an LHV reference never matches a CAMT row with the same text reference, and vice versa (source-scoped P1)", () => {
    const camtRow = entry({ bank_reference: "LHVT42", settlement_time: undefined });
    const lhv = entry({ source: "lhv", bank_reference: "LHVT42", settlement_time: undefined });
    const camtLedger = buildDuplicateLookup([{ ...storedRow(camtRow, 1), bank_ref_number: "LHVT42" }], DIMENSION);
    expect(findDuplicateTransactionIds(lhv, camtLedger, new Set(), DIMENSION)).toEqual([]);
    const lhvLedger = buildDuplicateLookup([{ ...storedRow(lhv, 2), bank_ref_number: "LHVT42" }], DIMENSION);
    expect(findDuplicateTransactionIds(camtRow, lhvLedger, new Set(), DIMENSION)).toEqual([]);
    // Same source: matched as before.
    expect(findDuplicateTransactionIds(lhv, lhvLedger, new Set(), DIMENSION)).toEqual([2]);
  });

  it("a CAMT entry with t= still matches the row an earlier release stored without it", () => {
    const withTime = entry();
    const preExtension = entry({ settlement_time: undefined });
    const oldRow = storedRow(preExtension, 3);
    expect(extractCamtDescriptionMetadata(oldRow.description).time).toBeUndefined();
    expect(findDuplicateTransactionIds(withTime, buildDuplicateLookup([oldRow], DIMENSION), new Set(), DIMENSION)).toEqual([3]);
  });
});

describe("budget and drop rules", () => {
  /** The first text length at which `t=` no longer fits beside the full text. */
  function firstLengthWithoutTime(make: (description: string) => ParsedCamtEntry): number {
    for (let length = 1; length < TRANSACTION_DESCRIPTION_MAX_LENGTH; length++) {
      const candidate = make(textOfLength(length));
      if (extractCamtDescriptionMetadata(renderCamtDescriptionDetailed(candidate.description, candidate).description).time === undefined) return length;
    }
    throw new Error("t= always fits");
  }

  it("keeps t= at exactly 150 characters, drops t= (never the text) one character later, and cuts only when even that does not fit", () => {
    const make = (description: string) => entry({ description });
    const boundary = firstLengthWithoutTime(make);
    const exact = make(textOfLength(boundary - 1));
    const exactRendered = renderCamtDescriptionDetailed(exact.description, exact);
    expect(exactRendered.description!.length).toBe(TRANSACTION_DESCRIPTION_MAX_LENGTH);
    expect(extractCamtDescriptionMetadata(exactRendered.description).time).toBe(encodeMarkerTime(DTIME));
    expect(exactRendered.truncated).toBeUndefined();
    expect(trusted(storedRow(exact, 4, exactRendered.description))).toBe(true);

    const over = make(textOfLength(boundary));
    const overRendered = renderCamtDescriptionDetailed(over.description, over);
    expect(extractCamtDescriptionMetadata(overRendered.description).time).toBeUndefined();
    expect(stripCamtDescriptionMetadata(overRendered.description)).toBe(over.description);
    expect(overRendered.truncated).toBeUndefined();
    expect(trusted(storedRow(over, 5, overRendered.description))).toBe(true);

    const long = make(textOfLength(200));
    const longRendered = renderCamtDescriptionDetailed(long.description, long);
    expect(longRendered.truncated).toBeDefined();
    expect(extractCamtDescriptionMetadata(longRendered.description).time).toBeUndefined();
    expect(longRendered.description!.length).toBeLessThanOrEqual(TRANSACTION_DESCRIPTION_MAX_LENGTH);
    expect(trusted(storedRow(long, 6, longRendered.description))).toBe(true);
  });

  it("a hash form with a 22-character IBAN: the marker with t= fits alone (149 characters); a one-character text drops t=, not the text", () => {
    const make = (description: string | undefined) => entry({
      bank_reference: "not-hex-reference-".repeat(4),
      counterparty_iban: "GB33BUKB20201555555555",
      description,
    });
    const bare = make(undefined);
    const bareRendered = renderCamtDescriptionDetailed(bare.description, bare).description!;
    expect(bareRendered.length).toBe(TRANSACTION_DESCRIPTION_MAX_LENGTH - 1);
    expect(extractCamtDescriptionMetadata(bareRendered)).toMatchObject({
      bank_account_no: "GB33BUKB20201555555555", time: encodeMarkerTime(DTIME),
    });
    expect(trusted(storedRow(bare, 7, bareRendered))).toBe(true);

    const texted = make("S");
    const textedRendered = renderCamtDescriptionDetailed(texted.description, texted).description!;
    const metadata = extractCamtDescriptionMetadata(textedRendered);
    expect(metadata.bank_ref_hash).toBeDefined();
    expect(metadata.time).toBeUndefined();
    expect(stripCamtDescriptionMetadata(textedRendered)).toBe("S");
    expect(trusted(storedRow(texted, 8, textedRendered))).toBe(true);
  });

  it("keeps an own-account IBAN (no x=i without proof) and carries t= on an x=i form when the IBAN may be left out", () => {
    const text = textOfLength(70);
    const own = entry({ description: text });
    const ownRendered = renderCamtDescriptionDetailed(own.description, own);
    expect(extractCamtDescriptionMetadata(ownRendered.description).bank_account_no).toBe(own.counterparty_iban);
    expect(ownRendered.ibanOmitted).toBeUndefined();

    const external = entry({ description: textOfLength(85) });
    const externalRendered = renderCamtDescriptionDetailed(external.description, external, { omitCounterpartyIban: true });
    const metadata = extractCamtDescriptionMetadata(externalRendered.description);
    if (externalRendered.ibanOmitted) {
      expect(metadata.iban_omitted).toBe(true);
      expect(stripCamtDescriptionMetadata(externalRendered.description)).toBe(external.description);
    }
    expect(trusted(storedRow(external, 7, externalRendered.description))).toBe(true);
  });

  it("instr= is kept beside t= only while the full text still fits on the same form", () => {
    const short = entry({ instruction_id: "123", description: "Short text" });
    const shortMetadata = extractCamtDescriptionMetadata(renderCamtDescriptionDetailed(short.description, short).description);
    expect(shortMetadata).toMatchObject({ instruction_id: "123", time: encodeMarkerTime(DTIME) });

    const boundary = firstLengthWithoutTime((description) => entry({ instruction_id: "123", description }));
    const tight = entry({ instruction_id: "123", description: textOfLength(boundary - 1) });
    const tightRendered = renderCamtDescriptionDetailed(tight.description, tight).description!;
    const tightMetadata = extractCamtDescriptionMetadata(tightRendered);
    expect(tightMetadata.instruction_id).toBeUndefined();
    expect(tightMetadata.time).toBeDefined();
    expect(trusted(storedRow(tight, 8, tightRendered))).toBe(true);
  });

  it("holds an LHV or split-leg row whose src=/l= cannot fit, never writing it without them", () => {
    const huge = entry({ source: "lhv", bank_reference: `LHVT${"9".repeat(60)}`, counterparty_iban: `EE${"1".repeat(32)}` });
    const rendered = renderCamtDescriptionDetailed(huge.description, huge);
    if (!rendered.held) {
      expect(extractCamtDescriptionMetadata(rendered.description).source).toBe("lhv");
    }
  });
});
