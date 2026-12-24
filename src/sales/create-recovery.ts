import { assertLocalChangeAllowed, asUpkeep, noteLocalChange } from "../invocation-stop.js";
import { classifyMutationFailure } from "../mutation-outcome.js";
import type { CreateSaleInvoiceRequest } from "../types/mutations.js";
import { parseSaleInvoiceItems, totalWithAbsoluteDiscount, type ApiContext } from "../tools/crud/shared.js";
import { desandboxAllStrings } from "../external-text-renderer.js";
import type { SaleInvoice } from "../types/api.js";
import { readFileSync, renameSync, writeFileSync as writeFileSyncRaw } from "node:fs";
import { join } from "node:path";
import { getGlobalConfigDir } from "../config.js";
import { withOwnedFileLock } from "../file-lock.js";
import { saleInvoiceTypeKey } from "../money.js";
import { saleInvoiceNumber } from "../banking/reconciliation/document-reference.js";
import { createHash, randomUUID } from "node:crypto";
import { currentToolProfile, isToolVisibleForProfile } from "../tool-profile.js";
import type { RuntimeSafetyContext } from "../runtime-safety-context.js";
import type { PlanRecord } from "../plan-store.js";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import type { OperationRecoveryContext } from "../operation-outcome.js";

/** A call stopped before its first change leaves the files as they are. */
const writeFileSync: typeof writeFileSyncRaw = (...args) => {
  assertLocalChangeAllowed();
  writeFileSyncRaw(...args);
  noteLocalChange();
};

export interface SaleCreateScope {
  readonly connectionFingerprint: string;
  readonly baseUrl: string;
  readonly legacyFingerprint?: string;
  readonly identityRank?: number;
}
export interface SaleCreateIntent {
  readonly intentSha256: string;
  readonly recurringKey?: string;
  readonly standalone?: boolean;
  readonly lineEvidence?: readonly { keys: string[]; digest: string }[];
  readonly totals?: Record<string, number>;
  readonly invoicePayload: PlanRecord;
  readonly inlineIdentity?: PlanRecord;
  readonly clientsId?: number;
  /** The number that was sent, unless RIK changes it (credit note: original's number + K). */
  readonly number?: string;
}
export interface SaleCreateReservation { readonly token: string }
export interface SaleCreateRecoveryMarker {
  readonly knownIds?: number[];
  readonly publicContext: OperationRecoveryContext;
  readonly intent: SaleCreateIntent;
  readonly clientsId?: number;
  readonly createdClientId?: number;
}
export interface SaleCreateRecoveryEvidence {
  readonly clientsId?: number;
  readonly createdClientId?: number;
  readonly intent: SaleCreateIntent;
}
export interface SaleCreateRecoverySession {
  findByMarker(id: string): SaleCreateRecoveryMarker | undefined;
  findPending(intent: SaleCreateIntent): SaleCreateRecoveryMarker | undefined;
  findReleased(intent: SaleCreateIntent): SaleCreateRecoveryMarker[];
  reserve(intent: SaleCreateIntent): SaleCreateReservation;
  bindResolvedClient(reservation: SaleCreateReservation, clientsId: number): void;
  beforePost(reservation: SaleCreateReservation, evidence: SaleCreateRecoveryEvidence, knownIds: number[]): void;
  markIndeterminate(reservation: SaleCreateReservation, evidence: SaleCreateRecoveryEvidence): SaleCreateRecoveryMarker;
  complete(reservation: SaleCreateReservation, createdInvoiceId: number): void;
  abandonDefinitive(reservation: SaleCreateReservation): void;
  release(marker: string, intent: SaleCreateIntent, adoptedId?: number, unrelated?: readonly number[]): boolean;
  requiresFreshScan(intent: SaleCreateIntent): boolean;
}

/** Capture invocation identity before queueing; a generation change never erases a hold. */
export function captureSaleCreateScope(runtime: RuntimeSafetyContext): SaleCreateScope {
  const scope = runtime.getActiveScope();
  if (!scope.baseUrl || !scope.connectionFingerprint || scope.connectionFingerprint === "setup") {
    throw new Error("A configured connection is required for sale-invoice creation.");
  }
  return Object.freeze({ connectionFingerprint: scope.connectionFingerprint, baseUrl: scope.baseUrl });
}

/** Match booking-guard's stable ledger identifier across API keys on one server. */
export async function saleLedgerScope(runtime: RuntimeSafetyContext, api: ApiContext): Promise<SaleCreateScope> {
  const captured = captureSaleCreateScope(runtime);
  const scope = runtime.getActiveScope();
  const vat = await api.readonly?.getVatInfo?.();
  const tax = vat?.tax_refnumber?.trim();
  const vatNumber = vat?.vat_number?.trim();
  const company = tax || vatNumber || scope.verifiedCompanyIdentity;
  if (!company) return captured;
  return { baseUrl: captured.baseUrl, connectionFingerprint: "ledger:" + company,
    legacyFingerprint: captured.connectionFingerprint, identityRank: tax ? 3 : vatNumber ? 2 : 1 };
}

const digest = (value: unknown) => createHash("sha256").update(canonicalPlanJson(value)).digest("hex");
const lineKeys = ["products_id", "custom_title", "amount", "unit", "unit_net_price", "total_net_price",
  "vat_rate", "vat_amount", "sale_accounts_id", "sale_accounts_dimensions_id", "cl_sale_articles_id",
  "vat_accounts_id", "projects_project_id", "projects_location_id", "projects_person_id"];
function lineDigest(row: Record<string, unknown>, keys: readonly string[]) {
  return digest(keys.map(key => row[key] ?? null));
}

/** The owner selects the ID. Compare the supplied economic content independently. */
export function matchesSaleEvidence(intent: SaleCreateIntent, detail: SaleInvoice): boolean {
  const lines = intent.lineEvidence;
  if (intent.number !== undefined && saleInvoiceNumber(detail) !== intent.number) return false;
  return !!lines?.length && lines.length === detail.items?.length && lines.every(({ keys, digest }, i) =>
    keys.includes("products_id") && keys.includes("amount") && keys.includes("custom_title") &&
    (keys.includes("unit_net_price") || keys.includes("total_net_price")) &&
    lineDigest(detail.items![i] as unknown as Record<string, unknown>, keys) === digest) &&
    Object.entries(intent.totals ?? {}).every(([key, value]) => detail[key as keyof SaleInvoice] === value);
}

// Keep the original payload hash for recovery of older markers. Compare the
// parsed, effective lines that create sends, including percentage discounts.
function saleEvidence(normalized: PlanRecord): Pick<SaleCreateIntent, "lineEvidence" | "totals"> {
  const totals: Record<string, number> = Object.fromEntries(["net_price", "gross_price", "vat5_price", "vat9_price", "vat20_price"]
    .flatMap(key => typeof normalized[key] === "number" ? [[key, normalized[key]]] : []));
  if (normalized.items == null) return { totals };
  try {
    const items = desandboxAllStrings(parseSaleInvoiceItems(normalized.items));
    if (!items.length) return { totals };
    const lines = items.map(item => ({
      ...item,
      total_net_price: item.unit_net_price == null ? item.total_net_price :
        totalWithAbsoluteDiscount(item.amount, item.unit_net_price, item.discount_amount ?? 0),
    }));
    if (lines.every(item => Number.isFinite(item.total_net_price))) {
      const net = lines.reduce((sum, item) => sum + Math.round(100 * item.total_net_price!), 0);
      totals.net_price ??= net / 100;
      if (lines.every(item => Number.isFinite(item.vat_amount))) {
        totals.gross_price ??= lines.reduce((sum, item) => sum + Math.round(100 * item.vat_amount!), net) / 100;
      }
    }
    return { totals, lineEvidence: lines.map(line => {
      const row = line as Record<string, unknown>;
      const keys = lineKeys.filter(key => row[key] != null);
      return { keys, digest: lineDigest(row, keys) };
    }) };
  } catch {
    // Prepare may be inspecting a marker before input validation. Invalid
    // input must neither bypass a hold nor authorize adoption.
    return { totals };
  }
}

export function saleCreateIntent(normalized: PlanRecord, recurringKey?: string): SaleCreateIntent {
  const invoicePayload = { ...normalized };
  const inlineIdentity = invoicePayload.client as PlanRecord | undefined;
  const clientsId = typeof invoicePayload.clients_id === "number" ? invoicePayload.clients_id : undefined;
  delete invoicePayload.action;
  delete invoicePayload.client;
  delete invoicePayload.clients_id;
  return Object.freeze({
    ...(recurringKey ? { recurringKey } : {}),
    ...saleEvidence(normalized),
    intentSha256: createHash("sha256").update(canonicalPlanJson(normalized)).digest("hex"),
    // Persist only overlap keys and digests, never notes, names or line text.
    invoicePayload: {
      payload_sha256: createHash("sha256").update(canonicalPlanJson(invoicePayload)).digest("hex"),
      ...Object.fromEntries(Object.entries(invoicePayload).filter(([field]) =>
        ["create_date", "sale_invoice_type", "cl_currencies_id", "gross_price"].includes(field))),
    } as PlanRecord,
    ...(inlineIdentity?.reg_code ? { inlineIdentity: { reg_code: createHash("sha256").update(String(inlineIdentity.reg_code)).digest("hex") } } : {}),
    ...(clientsId ? { clientsId } : {}),
  });
}

/** Conservative economic overlap: changed cosmetics/rows cannot bypass an uncertain POST. */
export function saleCreateMayBeSameEvent(a: SaleCreateIntent, b: SaleCreateIntent, resolvedClient?: number): boolean {
  if (a.recurringKey && b.recurringKey) return a.recurringKey === b.recurringKey;
  const aid = resolvedClient ?? a.clientsId;
  if (aid !== undefined && b.clientsId !== undefined && aid !== b.clientsId) return false;
  if (a.inlineIdentity && b.inlineIdentity) {
    const ac = a.inlineIdentity.reg_code, bc = b.inlineIdentity.reg_code;
    if (ac && bc && ac !== bc) return false;
  }
  return saleHeadersMayMatch(a.invoicePayload, b.invoicePayload);
}

/**
 * Whether two sale headers may be the same invoice; a missing value never rules it out. RIK returns another spelling
 * of the credit-note type than earlier versions sent and a negative gross, so neither difference proves another invoice.
 */
export function saleHeadersMayMatch(a: object, b: object): boolean {
  const comparable = (header: object, field: string): unknown => {
    const value = (header as Record<string, unknown>)[field];
    if (field === "sale_invoice_type" && typeof value === "string") return saleInvoiceTypeKey(value);
    return field === "gross_price" && typeof value === "number" ? Math.abs(value) : value;
  };
  return ["create_date", "sale_invoice_type", "cl_currencies_id", "gross_price"].every(field => {
    const av = comparable(a, field), bv = comparable(b, field);
    return av == null || bv == null || av === bv;
  });
}

interface Partition {
  tail: Promise<void>;
  markers: SaleCreateRecoveryMarker[];
  reservations: Map<string, { intent: SaleCreateIntent; clientsId?: number }>;
  released: SaleCreateRecoveryMarker[];
}

type Records = Pick<Partition, "markers" | "released">;
type LedgerLink = { hash: string; rank: number };

function saveRecords(path: string, value: Records | { forward: LedgerLink }) {
  const temporary = path + "." + randomUUID();
  writeFileSync(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600, flush: true });
  renameSync(temporary, path);
}

// Start at the key on every invocation, even if company evidence disappeared.
// Locks are acquired in increasing identity strength (key, name, VAT, tax).
// When upgrading, first save both sets of holds, then redirect the old file
// so other keys already using that ledger also follow the upgrade.
async function withLedger<T>(
  current: LedgerLink, target: LedgerLink,
  run: (path: string, records: Records) => Promise<T>,
): Promise<T> {
  const path = join(getGlobalConfigDir(), "sale-recovery", current.hash + ".json");
  return withOwnedFileLock(path + ".lock", async () => {
    let data: Records | { forward: LedgerLink };
    try { data = JSON.parse(readFileSync(path, "utf8")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      data = { markers: [], released: [] };
    }
    if ("forward" in data) {
      const { hash, rank } = data.forward;
      if (!/^[\da-f]{64}$/.test(hash) || !Number.isInteger(rank) || rank <= current.rank || rank > 3) {
        throw new Error("Unreadable sale recovery ledger alias.");
      }
      return withLedger(data.forward, target, run);
    }
    if (!Array.isArray(data.markers) || !Array.isArray(data.released)) throw new Error("Unreadable sale recovery records");
    if (current.hash !== target.hash && target.rank === current.rank) {
      throw new Error("The verified sale recovery identity changed. Reconcile this connection before creating invoices.");
    }
    if (current.hash === target.hash || target.rank < current.rank) return run(path, data);
    const previous = data;
    return withLedger(target, target, async (destination, records) => {
      const seen = new Set([...records.markers, ...records.released].map(m => m.publicContext.marker));
      for (const kind of ["markers", "released"] as const) {
        for (const marker of previous[kind]) if (!seen.has(marker.publicContext.marker)) records[kind].push(marker);
      }
      asUpkeep(() => {
        saveRecords(destination, records);
        saveRecords(path, { forward: target });
      });
      return run(destination, records);
    });
  });
}

export class SaleCreateRecoveryGuard {
  private readonly partitions = new Map<string, Partition>();
  constructor(private readonly capacity = 128) {}

  async withLock<T>(scope: SaleCreateScope, run: (session: SaleCreateRecoverySession) => Promise<T>): Promise<T> {
    const key = canonicalPlanJson({ baseUrl: scope.baseUrl, connectionFingerprint: scope.connectionFingerprint });
    let partition = this.partitions.get(key);
    if (!partition) {
      partition = { tail: Promise.resolve(), markers: [], reservations: new Map(), released: [] };
      this.partitions.set(key, partition);
    }
    const previous = partition.tail;
    let unlock!: () => void;
    partition.tail = new Promise<void>(resolve => { unlock = resolve; });
    await previous;
    let active = true;
    const ensureActive = () => { if (!active) throw new Error("Recovery session is closed."); };
    const find = (intent: SaleCreateIntent) => {
      // The early clone check knows only the date and source/month key. A
      // same-day ordinary invoice must not hide the clone's recovery marker.
      const exact = intent.recurringKey
        ? partition.markers.find(m => m.intent.recurringKey === intent.recurringKey)
        : undefined;
      return exact ?? partition.markers.find(m => saleCreateMayBeSameEvent(m.intent, intent, m.clientsId));
    };
    const reservation = (r: SaleCreateReservation) => {
      ensureActive();
      const row = partition.reservations.get(r.token);
      if (!row) throw new Error("Unknown sale create reservation.");
      return row;
    };
    let path: string;
    const pending = new Map<string, SaleCreateRecoveryMarker>();
    const persist = () => {
      saveRecords(path, { markers: partition.markers, released: partition.released });
    };
    const finish = (r: SaleCreateReservation) => {
      const marker = pending.get(r.token);
      if (marker) {
        partition.markers = partition.markers.filter(m => m !== marker);
        persist();
      }
      partition.reservations.delete(r.token);
    };
    const session: SaleCreateRecoverySession = {
      findByMarker: id => {
        ensureActive();
        return [...partition.markers, ...partition.released].find(m => m.publicContext.marker === id);
      },
      findPending: intent => { ensureActive(); return find(intent); },
      findReleased: intent => {
        ensureActive();
        return partition.released.filter(released => saleCreateMayBeSameEvent(released.intent, intent, released.clientsId));
      },
      reserve: intent => {
        ensureActive();
        if (find(intent)) throw new Error("An earlier sale create is indeterminate.");
        if ([...partition.reservations.values()].some(row => saleCreateMayBeSameEvent(row.intent, intent, row.clientsId))) throw new Error("An overlapping sale create is already in flight.");
        if (partition.markers.length + partition.reservations.size >= this.capacity) {
          throw new Error("Sale create recovery capacity exceeded; no pending evidence was evicted.");
        }
        const token = randomUUID();
        partition.reservations.set(token, { intent, clientsId: intent.clientsId });
        return Object.freeze({ token });
      },
      bindResolvedClient: (r, id) => {
        const row = reservation(r);
        if (!Number.isSafeInteger(id) || id <= 0) throw new Error("Invalid resolved client ID.");
        const alias = { ...row.intent, clientsId: id };
        if (find(alias)) throw new Error("The resolved client has an indeterminate sale create.");
        row.clientsId = id;
      },
      beforePost: (r, evidence, knownIds) => {
        reservation(r);
        const marker = Object.freeze({
          knownIds, intent: evidence.intent, clientsId: evidence.clientsId,
          ...(evidence.createdClientId !== undefined ? { createdClientId: evidence.createdClientId } : {}),
          publicContext: Object.freeze({
            operation: "sale_invoice_create", marker: randomUUID(), business_key: evidence.intent.intentSha256,
            related_objects: evidence.clientsId ? [{ type: "client", id: evidence.clientsId }] : [],
          }),
        });
        partition.markers.push(marker);
        pending.set(r.token, marker);
        persist();
      },
      markIndeterminate: (r, evidence) => {
        reservation(r);
        if (!pending.has(r.token)) session.beforePost(r, evidence, []);
        partition.reservations.delete(r.token);
        return pending.get(r.token)!;
      },
      complete: (r, id) => {
        reservation(r);
        if (!Number.isSafeInteger(id) || id <= 0) throw new Error("Sale create returned no positive safe-integer invoice ID.");
        const row = reservation(r);
        for (const prior of partition.released) {
          if (saleCreateMayBeSameEvent(prior.intent, { ...row.intent, clientsId: row.clientsId }, prior.clientsId)) prior.knownIds?.push(id);
        }
        finish(r);
      },
      abandonDefinitive: r => { reservation(r); finish(r); },
      release: (marker, intent, adoptedId, unrelated = []) => {
        ensureActive();
        const records = (adoptedId !== undefined || unrelated.length > 0) && !partition.markers.some(m => m.publicContext.marker === marker)
          ? partition.released : partition.markers;
        const index = records.findIndex(m => m.publicContext.marker === marker
          && canonicalPlanJson(m.intent.invoicePayload) === canonicalPlanJson(intent.invoicePayload)
          && (m.intent.intentSha256 === intent.intentSha256 || intent.clientsId === m.clientsId));
        if (index < 0) return false;
        const [released] = records.splice(index, 1);
        // Overlap is deliberately broader than identity. Another attempt for
        // the same buyer and total can still surface after this one settles.
        if (adoptedId === undefined) {
          partition.released.push({ ...released!, knownIds: [...(released!.knownIds ?? []), ...unrelated] });
        } else {
          const adopted = { ...released!.intent, clientsId: released!.clientsId };
          for (const prior of partition.released) {
            if (saleCreateMayBeSameEvent(prior.intent, adopted, prior.clientsId) && !prior.knownIds?.includes(adoptedId)) {
              prior.knownIds?.push(adoptedId);
            }
          }
        }
        persist();
        return true;
      },
      requiresFreshScan: intent => {
        ensureActive();
        return partition.released.some(released => saleCreateMayBeSameEvent(released.intent, intent, released.clientsId));
      },
    };
    try {
      const target = { hash: createHash("sha256").update(key).digest("hex"), rank: scope.identityRank ?? 0 };
      const origin = scope.legacyFingerprint
        ? { hash: digest({ baseUrl: scope.baseUrl, connectionFingerprint: scope.legacyFingerprint }), rank: 0 }
        : target;
      return await withLedger(origin, target, async (destination, records) => {
        path = destination;
        partition.markers = records.markers;
        partition.released = records.released;
        return run(session);
      });
    } finally { active = false; partition.reservations.clear(); unlock(); }
  }
}

const guards = new WeakMap<RuntimeSafetyContext, SaleCreateRecoveryGuard>();
export function saleCreateRecoveryFor(runtime: RuntimeSafetyContext): SaleCreateRecoveryGuard {
  let guard = guards.get(runtime);
  if (!guard) { guard = new SaleCreateRecoveryGuard(); guards.set(runtime, guard); }
  return guard;
}

/** How the owner settles the marker of a direct or recurring create; the tool for it is hidden on the standard profile. */
export function saleCreateRecoveryRoute(): string {
  const profile = currentToolProfile();
  // A legacy exposure setting keeps the profile custom whatever EARVELDAJA_PROFILE says.
  const legacySettings = profile === "custom" ? "remove the EARVELDAJA_DISABLE_* and EARVELDAJA_EXPOSE_* settings (they override EARVELDAJA_PROFILE), " : "";
  const switchProfile = isToolVisibleForProfile("manage_sale_invoice", profile) ? ""
    : `The tool for this is not in the current profile: ${legacySettings}restart the server with EARVELDAJA_PROFILE=full and connect to the same company (the marker is kept). `;
  return `${switchProfile}Settle the marker with manage_sale_invoice mode='prepare' action='create', no payload, release_indeterminate=<recovery.marker>, ` +
    "and adopt_invoice_id when the owner found the invoice.";
}

/** Keep direct and recurring writes in the same recovery partition as guided creation. */
export function heldSaleCreate(session: SaleCreateRecoverySession, intent: SaleCreateIntent, rows: readonly SaleInvoice[]) {
  const pending = session.findPending(intent);
  if (pending) return pending;
  return session.findReleased(intent).find(released => rows.some(row => !released.knownIds?.includes(row.id!) &&
    (released.clientsId == null || row.clients_id == null || row.clients_id === released.clientsId) &&
    saleHeadersMayMatch(released.intent.invoicePayload, row)));
}

export async function postSaleWithRecovery(
  api: ApiContext, payload: CreateSaleInvoiceRequest, intent: SaleCreateIntent, rows: SaleInvoice[],
  session?: SaleCreateRecoverySession,
) {
  const held = session && heldSaleCreate(session, intent, rows);
  if (held) return { recovery: held.publicContext, attempted: false } as const;
  const knownIds = rows.filter(row => (row.clients_id == null || !intent.clientsId || row.clients_id === intent.clientsId) &&
    (!row.create_date || !payload.create_date || row.create_date === payload.create_date)).map(row => row.id!);
  if (knownIds.some(id => !Number.isSafeInteger(id) || id < 1)) throw new Error("Cannot establish invoice IDs before creation.");
  const reservation = session?.reserve(intent);
  const evidence = { clientsId: intent.clientsId, intent };
  if (session && reservation) session.beforePost(reservation, evidence, knownIds);
  try {
    const result = await api.saleInvoices.create(payload);
    const id = result.created_object_id;
    if (!Number.isSafeInteger(id) || id! < 1) throw new Error("Invoice creation did not return a valid ID.");
    if (session && reservation) session.complete(reservation, id!);
    return { result } as const;
  } catch (error) {
    if (classifyMutationFailure(error) === "indeterminate") {
      const recovery = session && reservation ? session.markIndeterminate(reservation, evidence).publicContext : undefined;
      return { recovery, attempted: true } as const;
    }
    if (session && reservation) session.abandonDefinitive(reservation);
    throw error;
  }
}
