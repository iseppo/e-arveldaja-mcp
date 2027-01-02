import { vi, type Mock } from "vitest";
import { journalTitleLengthMessage } from "../api/journals.api.js";
import { HttpError } from "../http-client.js";
import { createTestRuntimeSafetyContext } from "./runtime-safety.js";
import { parseToolPayload } from "./mcp-response.js";
import type { ApiContext } from "../tools/crud/shared.js";
import type { Journal } from "../types/api.js";
import type { EcbFetch, EcbFetchResponse, EcbRateDeps } from "../fx/ecb-rates.js";
import { addUtcDays } from "../date-utils.js";
import { accountFacts, type AccountFact, type StartFact } from "../lightyear/account-facts.js";
import { earlierPoolStore, type EarlierPoolRecord } from "../lightyear/earlier-records.js";
import { movementStore } from "../lightyear/movement-list.js";
import { registerLightyearTools } from "../tools/lightyear-investments.js";

/**
 * Offline harness for the USD-pool Lightyear tools (synthetic data only).
 * The calling test file mocks ../bounded-read.js, ../file-validation.js,
 * ../progress.js and ../audit-log.js and feeds the statement through
 * readFileCapped.
 */
export const POOL_CONNECTION = "lightyear-pool-harness-connection";
export const POOL_STATEMENT_PATH = "/tmp/AccountStatement-LY-TESTACCT1-2025-12-18_2026-10-30_en.csv";
export const POOL_KEY = { connection_fingerprint: POOL_CONNECTION, lightyear_account: "TESTACCT1", broker_account: 1120, broker_dimension_id: null as number | null, currency: "USD" };
const ECB_HEADER = "KEY,FREQ,CURRENCY,CURRENCY_DENOM,EXR_TYPE,EXR_SUFFIX,TIME_PERIOD,OBS_VALUE,OBS_STATUS";

export function ecbResponse(body: string, status = 200): EcbFetchResponse {
  return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => body };
}

export type FetchMock = ReturnType<typeof vi.fn> & EcbFetch;

/** One observation per calendar day before 2026-10-31; `rates` maps a day to its rate, else `fallback`. */
export function rateFetch(fallback = "1.1225", rates: Record<string, string> = {}): FetchMock {
  return vi.fn(async (url: string) => {
    const params = new URL(url).searchParams;
    const days: string[] = [];
    for (let day = new Date(`${params.get("startPeriod")}T00:00:00Z`); day <= new Date(`${params.get("endPeriod")}T00:00:00Z`); day.setUTCDate(day.getUTCDate() + 1)) {
      const iso = day.toISOString().slice(0, 10);
      if (iso < "2026-10-31") days.push(iso);
    }
    return ecbResponse([ECB_HEADER, ...days.map(day => `EXR.D.USD.EUR.SP00.A,D,USD,EUR,SP00,A,${day},${rates[day] ?? fallback},A`)].join("\n") + "\n");
  }) as FetchMock;
}

/** Effective date of every {@link poolJournal}. */
export const FIXTURE_JOURNAL_DATE = "2026-01-01";

/** The confirmed start of the test account. */
export function poolOpening(usd: number, eur: number, rate: string, asOf = "2025-12-31", { lightyear_account, broker_account, broker_dimension_id }: Pick<StartFact, "lightyear_account" | "broker_account" | "broker_dimension_id"> = POOL_KEY): StartFact {
  return { kind: "start", lightyear_account, broker_account, broker_dimension_id, as_of: asOf, usd_cents: usd, eur_cents: eur, basis: "ecb", rate, rate_date: asOf, last_journal_id: 0, seen_from: addUtcDays(asOf, 1), before: [] };
}

export function poolJournal(id: number, ref: string, eurCents: number, incomeAccount = 8320): Journal {
  return {
    id, document_number: `LY:${ref}`, effective_date: FIXTURE_JOURNAL_DATE, registered: true, is_deleted: false,
    postings: [{ accounts_id: 1120, type: "D", amount: eurCents / 100 }, { accounts_id: incomeAccount, type: "C", amount: eurCents / 100 }],
  };
}

/** A bank payment that has nothing to do with Lightyear and, as most bank journals, no document number. In every test ledger. */
export const BANK_JOURNAL: Journal = {
  id: 8999, document_number: null, title: "Kontoriteenus", operation_type: "TRANSACTION", effective_date: "2026-03-10", registered: true, is_deleted: false,
  postings: [{ accounts_id: 5000, type: "D", amount: 12.5 }, { accounts_id: 1020, type: "C", amount: 12.5 }],
};

export interface CreatedJournal { effective_date?: string; document_number?: string; title?: string; postings?: Array<{ accounts_id: number; type: string; amount: number; accounts_dimensions_id?: number }> }

type ToolResult = { content: Array<{ text: string }>; isError?: boolean };

/** The saved facts of the test company. Handing it to the next tool keeps them; without it a tool starts with no records. */
export interface FactStore { readonly records: AccountFact[]; read(): AccountFact[] }
const factStore: FactStore = { get records() { return factStore.read(); }, read: () => { accountFacts.reset(); return accountFacts.read() ?? []; } };

export interface PoolToolEnv<P> {
  api: {
    readonly: { getAccounts: Mock; getAccountDimensions: Mock; getBankAccounts: Mock };
    journals: {
      connectionFingerprint: string;
      invalidateListCache: Mock;
      listAll: Mock<() => Promise<Journal[]>>;
      listAllWithPostings: Mock<() => Promise<Journal[]>>;
      get: Mock<(id: number) => Promise<Journal>>;
      create: Mock<(payload: CreatedJournal) => Promise<{ created_object_id: number }>>;
    };
  };
  ledger: Map<number, Journal>;
  create: Mock<(payload: CreatedJournal) => Promise<{ created_object_id: number }>>;
  created: CreatedJournal[];
  fetch: FetchMock;
  ecbCache: NonNullable<EcbRateDeps["cache"]>;
  store: FactStore;
  context: ReturnType<typeof createTestRuntimeSafetyContext>;
  run: (args?: Record<string, unknown>) => Promise<{ result: ToolResult; payload: P }>;
  /** The answer of a preview as it stands. */
  text: (args?: Record<string, unknown>) => Promise<string>;
  book: (args?: Record<string, unknown>) => Promise<{ dry: { result: ToolResult; payload: P }; exec: { result: ToolResult; payload: P } }>;
}

export function setupPoolTool<P>(toolName: string, defaults: Record<string, unknown>, options: { fetch?: FetchMock; pool?: AccountFact[]; earlier?: EarlierPoolRecord[]; journals?: Journal[]; store?: FactStore; bareList?: true } = {}): PoolToolEnv<P> {
  const server = { registerTool: vi.fn() };
  const ledger = new Map<number, Journal>([BANK_JOURNAL, ...(options.journals ?? [])].map(j => [j.id!, structuredClone(j)]));
  const created: CreatedJournal[] = [];
  const create: PoolToolEnv<P>["create"] = vi.fn(async (payload: CreatedJournal) => {
    const message = journalTitleLengthMessage(payload.title);
    if (message) throw new HttpError(message, 400, "POST", "/journals");
    created.push(payload);
    // Above every id already in the ledger, so that a ledger carried over from another tool keeps its journals. Never reused after a deletion.
    const id = Math.max(9000 + created.length, Math.max(0, ...ledger.keys()) + 1);
    ledger.set(id, { id, registered: false, is_deleted: false, ...payload } as unknown as Journal);
    return { created_object_id: id };
  });
  const accounts: Array<Record<string, unknown>> = [1120, 1550, 1551, 8320, 8330, 8335, 8400, 8500, 8610].map(id => ({ id, is_deleted: false, is_valid: true, code: String(id), title_est: `Konto ${id}`, name_est: `Konto ${id}` }));
  accounts.push({ id: 1390, is_deleted: false, is_valid: true, code: "1390", name_est: "Intressinõue", account_type_est: "Varad" }, { id: 1020, is_deleted: false, is_valid: true, code: "1020", name_est: "Arvelduskonto pangas", account_type_est: "Varad" });
  const api = {
    readonly: { getAccounts: vi.fn().mockResolvedValue(accounts), getAccountDimensions: vi.fn().mockResolvedValue([{ id: 71, accounts_id: 1020, title_est: "Pank", is_deleted: false }]),
      getBankAccounts: vi.fn().mockResolvedValue([{ id: 1, accounts_dimensions_id: 71 }]) },
    journals: {
      connectionFingerprint: POOL_CONNECTION,
      invalidateListCache: vi.fn(),
      // e-arveldaja lists journals without their postings. Most tests hold a ledger that is kinder than that.
      listAll: vi.fn(async (): Promise<Journal[]> => [...ledger.values()].map(({ postings, ...journal }) => (options.bareList ? journal : { ...journal, postings }) as Journal)),
      listAllWithPostings: vi.fn(async (): Promise<Journal[]> => [...ledger.values()]),
      get: vi.fn(async (id: number): Promise<Journal> => ledger.get(id)!),
      create,
    },
  };
  const fetch = options.fetch ?? rateFetch();
  const ecbCache: NonNullable<EcbRateDeps["cache"]> = new Map();
  if (!options.store && toolName !== "lightyear_portfolio_summary") {
    for (const saved of [accountFacts, movementStore]) { saved.reset(); if (saved.read()?.length) saved.replace([]); }
    // The owner saw the entries up to the start that were there.
    const seen = (start: StartFact) => Math.max(0, ...(options.journals ?? []).filter(journal => journal.effective_date <= start.as_of).map(journal => journal.id!));
    if (options.pool?.length) accountFacts.upsert(options.pool.map(fact => fact.kind === "start" && !fact.last_journal_id ? { ...fact, last_journal_id: seen(fact) } : fact));
    if (options.earlier?.length) earlierPoolStore.upsert(options.earlier);
  }
  const context = createTestRuntimeSafetyContext();
  registerLightyearTools(server as unknown as Parameters<typeof registerLightyearTools>[0], api as unknown as ApiContext, context, {
    ecb: { fetch, today: () => "2026-10-31", now: () => new Date("2026-10-31T08:00:00Z"), cache: ecbCache },
  });
  const registration = server.registerTool.mock.calls.find(call => call[0] === toolName);
  if (!registration) throw new Error(`${toolName} not registered`);
  const handler = registration[2] as (args: Record<string, unknown>) => Promise<ToolResult>;
  const run = async (args: Record<string, unknown> = {}) => {
    const result = await handler({ file_path: POOL_STATEMENT_PATH, ...defaults, ...args });
    return { result, payload: parseToolPayload<P>(result.content[0]!.text) };
  };
  const book = async (args: Record<string, unknown> = {}) => {
    const dry = await run({ ...args, dry_run: true });
    const exec = await run({ ...args, dry_run: false, plan_handle: (dry.payload as { plan_handle?: string }).plan_handle });
    return { dry, exec };
  };
  const text = async (args: Record<string, unknown> = {}) => (await handler({ ...defaults, ...args })).content.map(part => part.text).join("\n");
  return { text, api, ledger, create, created, fetch, ecbCache, store: factStore, context, run, book };
}
