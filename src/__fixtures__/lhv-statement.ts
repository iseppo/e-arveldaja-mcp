import { tallinnLocalTime } from "../lhv/statement-adapter.js";

// SYNTHETIC LHV MCP `get_account_statement` answers. Every name, IBAN, amount
// and id here is made up; the field names follow the LHV MCP output shape.

export const LHV_FIXTURE_IBAN = "EE997700000000000001";

export interface LhvFixtureRow {
  id: number;
  /** ISO instant with offset, e.g. "2026-03-10T08:15:30.120Z". */
  dtime: string;
  /** Signed: negative = DEBIT, positive = CREDIT (unless `direction` overrides). */
  amount: number;
  direction?: "DEBIT" | "CREDIT";
  description?: string | null;
  customerReference?: string | null;
  /** Counterparty name/IBAN; null = a card row (paymentData: null). */
  counterparty?: { name?: string; accountNo?: string } | null;
  currency?: string;
}

/** The UTC instant of a Europe/Tallinn local date + time (real DST rules). */
export function tallinnInstant(date: string, time: string): string {
  for (const offset of ["+02:00", "+03:00"]) {
    const iso = new Date(`${date}T${time}${offset}`).toISOString();
    if (tallinnLocalTime(Date.parse(iso)) === `${date} ${time}`) return iso;
  }
  throw new Error(`no Tallinn instant for ${date} ${time}`);
}

export function lhvTransaction(row: LhvFixtureRow): Record<string, unknown> {
  const direction = row.direction ?? (row.amount < 0 ? "DEBIT" : "CREDIT");
  const own = { name: "Synthetic Own OÜ", accountNo: LHV_FIXTURE_IBAN, regionId: "EE" };
  const other = row.counterparty === null
    ? undefined
    : { name: row.counterparty?.name ?? "Synthetic Partner OÜ", accountNo: row.counterparty?.accountNo ?? "EE111010220000000002", regionId: null };
  return {
    transactionType: row.counterparty === null
      ? { domain: "PMNT", family: "CCRD", subfamily: "POSD" }
      : { domain: "PMNT", family: "ICDT", subfamily: "OTHR" },
    settlementDtime: row.dtime,
    bankReference: 500000 + row.id,
    accountsTransactionId: row.id,
    cardTransactionId: null,
    customerReference: row.customerReference ?? null,
    description: row.description === undefined ? `Synthetic payment ${row.id}` : row.description,
    direction,
    paymentData: other === undefined
      ? null
      : direction === "DEBIT" ? { debtor: own, creditor: other } : { debtor: other, creditor: own },
    amount: row.amount,
    currency: row.currency ?? "EUR",
  };
}

export interface LhvFixtureOptions {
  iban?: string;
  from: string;
  to: string;
  rows: LhvFixtureRow[];
  /** Opening balance in EUR (default 1000). */
  opening?: number;
  /** Include STARTING/FINAL balances (default true). FINAL is left out when `to` is today. */
  balances?: boolean;
  /** Overrides the FINAL_BALANCE amount (to make an unbalanced statement). */
  finalOverride?: number;
  hasMore?: boolean;
  /** Wrap as `{ statement, success: true }` (the raw MCP answer). Default true. */
  wrapped?: boolean;
  today?: string;
}

export function lhvStatement(options: LhvFixtureOptions): Record<string, unknown> {
  const opening = options.opening ?? 1000;
  const openingCents = Math.round(opening * 100);
  const movement = options.rows.reduce((sum, row) => sum + Math.round(row.amount * 100), 0);
  const balances = options.balances === false
    ? []
    : [
        { balanceType: "STARTING_BALANCE", referenceDtime: tallinnInstant(options.from, "00:00:00.000").replace(".000Z", "Z"), currency: "EUR", amount: opening },
        ...(options.today !== undefined && options.to >= options.today
          ? []
          : [{
              balanceType: "FINAL_BALANCE",
              referenceDtime: tallinnInstant(options.to, "23:59:59.999"),
              currency: "EUR",
              amount: options.finalOverride ?? (openingCents + movement) / 100,
            }]),
      ];
  const statement = {
    iban: options.iban ?? LHV_FIXTURE_IBAN,
    transactions: options.rows.map(lhvTransaction),
    reservations: [],
    balances,
    hasMore: options.hasMore ?? false,
  };
  return options.wrapped === false ? statement : { statement, success: true };
}

export function lhvInline(statement: Record<string, unknown>): string {
  return `base64:json:${Buffer.from(JSON.stringify(statement), "utf8").toString("base64")}`;
}

export interface Camt08FixtureLeg {
  amount: string;
  counterparty?: { name?: string; iban?: string };
  text?: string;
  reference?: string;
  ref?: string;
  instrId?: string;
  endToEndId?: string;
}

export interface Camt08FixtureEntry {
  /** BookgDt/Dt. */
  date: string;
  /** ValDt/DtTm (omitted when undefined, as in camt.053.001.02). */
  dtime?: string;
  amount: string;
  direction: "CRDT" | "DBIT";
  /** Entry-level AcctSvcrRef ("" = none). */
  ref: string;
  /** One TxDtls per leg; default one leg of the entry amount. */
  legs?: Camt08FixtureLeg[];
  counterparty?: { name?: string; iban?: string };
  text?: string;
  reference?: string;
}

const xmlEscape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A SYNTHETIC camt.053.001.08 statement (LHV layout: ValDt/DtTm, Pty-wrapped parties). */
export function camt08Xml(options: {
  iban?: string;
  from: string;
  to: string;
  entries: Camt08FixtureEntry[];
  /** Signed EUR closing balance (CLBD dated `to`); none by default. */
  closing?: number;
}): string {
  const entries = options.entries.map((entry) => {
    const legs = entry.legs ?? [{ amount: entry.amount, counterparty: entry.counterparty, text: entry.text, reference: entry.reference, ref: entry.ref }];
    const details = legs.map((leg) => {
      const party = leg.counterparty === undefined ? { name: "Synthetic Partner OÜ", iban: "EE111010220000000002" } : leg.counterparty;
      const role = entry.direction === "DBIT" ? "Cdtr" : "Dbtr";
      return `
          <TxDtls>
            <Refs>${leg.ref ? `<AcctSvcrRef>${xmlEscape(leg.ref)}</AcctSvcrRef>` : ""}${leg.instrId ? `<InstrId>${leg.instrId}</InstrId>` : ""}${leg.endToEndId ? `<EndToEndId>${leg.endToEndId}</EndToEndId>` : ""}</Refs>
            <AmtDtls><TxAmt><Amt Ccy="EUR">${leg.amount}</Amt></TxAmt></AmtDtls>
            <RltdPties>${party.name ? `<${role}><Pty><Nm>${xmlEscape(party.name)}</Nm></Pty></${role}>` : ""}${party.iban ? `<${role}Acct><Id><IBAN>${party.iban}</IBAN></Id></${role}Acct>` : ""}</RltdPties>
            <RmtInf>${leg.text !== undefined ? `<Ustrd>${xmlEscape(leg.text)}</Ustrd>` : ""}${leg.reference ? `<Strd><CdtrRefInf><Ref>${leg.reference}</Ref></CdtrRefInf></Strd>` : ""}</RmtInf>
          </TxDtls>`;
    }).join("");
    return `
      <Ntry>
        <Amt Ccy="EUR">${entry.amount}</Amt>
        <CdtDbtInd>${entry.direction}</CdtDbtInd>
        <Sts><Cd>BOOK</Cd></Sts>
        <BookgDt><Dt>${entry.date}</Dt></BookgDt>${entry.dtime ? `
        <ValDt><DtTm>${entry.dtime}</DtTm></ValDt>` : ""}
        ${entry.ref ? `<AcctSvcrRef>${xmlEscape(entry.ref)}</AcctSvcrRef>` : ""}
        <NtryDtls>${details}
        </NtryDtls>
      </Ntry>`;
  }).join("");
  const closing = options.closing === undefined ? "" : `
      <Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">${Math.abs(options.closing).toFixed(2)}</Amt><CdtDbtInd>${options.closing < 0 ? "DBIT" : "CRDT"}</CdtDbtInd><Dt><Dt>${options.to}</Dt></Dt></Bal>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08">
  <BkToCstmrStmt>
    <Stmt>
      <Id>synthetic-stmt</Id>
      <FrToDt><FrDtTm>${options.from}T00:00:00</FrDtTm><ToDtTm>${options.to}T23:59:59</ToDtTm></FrToDt>
      <Acct><Id><IBAN>${options.iban ?? LHV_FIXTURE_IBAN}</IBAN></Id><Ccy>EUR</Ccy></Acct>${closing}${entries}
    </Stmt>
  </BkToCstmrStmt>
</Document>`;
}

/** The same movements as an LHV statement row and a CAMT .08 entry (one source of truth for parity tests). */
export interface CrossSourceMovement {
  id: number;
  /** ISO instant with Z. */
  dtime: string;
  /** Signed EUR amount (negative = out). */
  amount: number;
  text: string;
  counterparty?: { name: string; iban: string };
  reference?: string;
  /** The CAMT AcctSvcrRef (default a 32-hex string derived from id). */
  camtRef?: string;
}

export function movementAsLhvRow(movement: CrossSourceMovement): LhvFixtureRow {
  return {
    id: movement.id,
    dtime: movement.dtime,
    amount: movement.amount,
    description: movement.text,
    customerReference: movement.reference ?? null,
    counterparty: movement.counterparty ? { name: movement.counterparty.name, accountNo: movement.counterparty.iban } : null,
  };
}

export function movementAsCamtEntry(movement: CrossSourceMovement): Camt08FixtureEntry {
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Tallinn" }).format(new Date(movement.dtime));
  return {
    date,
    dtime: movement.dtime,
    amount: Math.abs(movement.amount).toFixed(2),
    direction: movement.amount < 0 ? "DBIT" : "CRDT",
    ref: movement.camtRef ?? movement.id.toString(16).toUpperCase().padStart(32, "A"),
    counterparty: movement.counterparty ? { name: movement.counterparty.name, iban: movement.counterparty.iban } : {},
    text: movement.text,
    ...(movement.reference ? { reference: movement.reference } : {}),
  };
}
