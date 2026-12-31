import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Client } from "../types/api.js";
import type { ApiContext } from "./crud-tools.js";
import { fetchRegistryData, resolveSupplierInternal } from "./supplier-resolution.js";
import { logAudit } from "../audit-log.js";
import { HttpError } from "../http-client.js";
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
import { ARIREGISTER_AUTOCOMPLETE_DELETED, ARIREGISTER_AUTOCOMPLETE_TELIA } from "../__fixtures__/ariregister-autocomplete.js";

// resolveSupplierInternal calls fetchRegistryData() when the resolution falls
// through to "create" mode for an EE supplier with a reg_code. The tests below
// pick inputs that either match an existing client first or use non-EE
// suppliers, so the network branch is never hit. dryRun (`execute=false`)
// also short-circuits before the api.clients.create call.
const stubApi = {
  clients: {
    listAll: () => Promise.resolve([]),
    create: () => {
      throw new Error("api.clients.create should not be called in these tests");
    },
    get: () => {
      throw new Error("api.clients.get should not be called in these tests");
    },
  },
} as unknown as ApiContext;

function makeClient(overrides: Partial<Client>): Client {
  return {
    id: 1,
    is_client: false,
    is_supplier: true,
    name: overrides.name ?? "Stub Client OÜ",
    cl_code_country: overrides.cl_code_country ?? "EST",
    is_member: false,
    send_invoice_to_email: false,
    send_invoice_to_accounting_email: false,
    is_deleted: false,
    invoice_vat_no: overrides.invoice_vat_no ?? null,
    code: overrides.code ?? null,
    ...overrides,
  };
}

describe("resolveSupplierInternal — own-VAT guard (#14)", () => {
  it("returns the matching client by VAT when ownCompanyVat is not set", async () => {
    const ownCompany = makeClient({
      id: 100,
      name: "Seppo AI OÜ",
      invoice_vat_no: "EE102809963",
      code: "17133416",
    });

    const result = await resolveSupplierInternal(
      stubApi,
      [ownCompany],
      { supplier_vat_no: "EE102809963" },
      false,
      { operatorSuppliedName: true },
    );

    expect(result.found).toBe(true);
    expect(result.client?.id).toBe(100);
  });

  it("falls through to a different real supplier (name_fuzzy) when supplier_vat_no equals ownCompanyVat", async () => {
    const ownCompany = makeClient({
      id: 100,
      name: "Seppo AI OÜ",
      invoice_vat_no: "EE102809963",
      code: "17133416",
    });
    const realSupplier = makeClient({
      id: 200,
      name: "Anthropic, PBC",
      invoice_vat_no: null,
      code: null,
      cl_code_country: "USA",
    });

    const result = await resolveSupplierInternal(
      stubApi,
      [ownCompany, realSupplier],
      { supplier_vat_no: "EE102809963", supplier_name: "Anthropic, PBC" },
      false,
      { operatorSuppliedName: true, ownCompanyVat: "EE102809963" },
    );

    // VAT match against ourselves is blocked, but a name match still
    // resolves the legitimate supplier (here via the normalized-name
    // tier — both names reduce to "anthropic"). self_match_blocked is
    // intentionally NOT set on found:true returns: the returned client
    // is not suspect. The own-VAT-on-page note is surfaced separately
    // at the receipt-inbox layer via detectSelfVatOnly.
    expect(result.found).toBe(true);
    expect(result.match_type).toBe("name_normalized");
    expect(result.client?.id).toBe(200);
    expect(result.self_match_blocked).toBeUndefined();
  });

  it("returns found=false with self_match_blocked when only the active company exists and VAT matches", async () => {
    const ownCompany = makeClient({
      id: 100,
      name: "Seppo AI OÜ",
      invoice_vat_no: "EE102809963",
      code: "17133416",
    });

    const result = await resolveSupplierInternal(
      stubApi,
      [ownCompany],
      { supplier_vat_no: "EE102809963" },
      false,
      { operatorSuppliedName: true, ownCompanyVat: "EE102809963" },
    );

    expect(result.found).toBe(false);
    expect(result.self_match_blocked).toBe(true);
    expect(result.client?.id).not.toBe(100);
  });

  it("refuses to return the active company when matched by registry code", async () => {
    const ownCompany = makeClient({
      id: 100,
      name: "Seppo AI OÜ",
      invoice_vat_no: "EE102809963",
      code: "17133416",
    });

    const result = await resolveSupplierInternal(
      stubApi,
      [ownCompany],
      { supplier_reg_code: "17133416", supplier_name: "Seppo AI OÜ" },
      false,
      { operatorSuppliedName: true, ownCompanyVat: "EE102809963" },
    );

    expect(result.found).toBe(false);
    expect(result.self_match_blocked).toBe(true);
    expect(result.client?.id).not.toBe(100);
  });

  it("excludes the active company from fuzzy-name candidates so it cannot be picked", async () => {
    const ownCompany = makeClient({
      id: 100,
      name: "Seppo AI OÜ",
      invoice_vat_no: "EE102809963",
      code: "17133416",
    });

    const result = await resolveSupplierInternal(
      stubApi,
      [ownCompany],
      { supplier_name: "Seppo AI OÜ" },
      false,
      { operatorSuppliedName: true, ownCompanyVat: "EE102809963" },
    );

    // No other clients to match → fuzzy match is filtered out, no fallback
    // creation happens (no name in registry, no reg_code) → not found.
    expect(result.found).toBe(false);
    expect(result.client).toBeUndefined();
  });

  it("clears the buyer's own VAT from the previewed new client (cannot persist as a duplicate of self)", async () => {
    const ownCompany = makeClient({
      id: 100,
      name: "Seppo AI OÜ",
      invoice_vat_no: "EE102809963",
    });

    const result = await resolveSupplierInternal(
      stubApi,
      [ownCompany],
      {
        supplier_name: "Anthropic, PBC",
        supplier_vat_no: "EE102809963",
      },
      false, // dry run — must not call api.clients.create
      { operatorSuppliedName: true, ownCompanyVat: "EE102809963" },
    );

    expect(result.found).toBe(false);
    expect(result.preview_client?.name).toBe("Anthropic, PBC");
    // Critical: the previewed new client must not carry the buyer's own VAT.
    expect(result.preview_client?.invoice_vat_no).toBeUndefined();
  });

  it("never previews the company's own IBAN as the new supplier's bank account", async () => {
    const result = await resolveSupplierInternal(
      stubApi,
      [],
      { supplier_name: "Hetzner Online GmbH", supplier_iban: "ee38 2200 2210 2014 5685" },
      false,
      { operatorSuppliedName: true, ownIbans: ["EE382200221020145685"] },
    );
    expect(result.preview_client?.name).toBe("Hetzner Online GmbH");
    expect(result.preview_client?.bank_account_no).toBeUndefined();
  });

  it("normalizes whitespace and case when comparing ownCompanyVat", async () => {
    const ownCompany = makeClient({
      id: 100,
      invoice_vat_no: "EE102809963",
    });

    const result = await resolveSupplierInternal(
      stubApi,
      [ownCompany],
      { supplier_vat_no: "ee 102 809 963" },
      false,
      { operatorSuppliedName: true, ownCompanyVat: "EE102809963" },
    );

    expect(result.found).toBe(false);
    expect(result.self_match_blocked).toBe(true);
  });

  it("falls through to the fuzzy tier when the normalized name matches multiple clients (ambiguity bail-out)", async () => {
    // Two real clients normalize to the same key — picking one
    // arbitrarily would silently miscode the invoice. The new tier must
    // refuse to choose; the fuzzy tier's stricter inclusion check then
    // either picks the right one or leaves the supplier unresolved.
    const ownCompany = makeClient({
      id: 100,
      name: "Seppo AI OÜ",
      invoice_vat_no: "EE102809963",
    });
    const apple = makeClient({ id: 200, name: "Apple", cl_code_country: "USA" });
    const appleLp = makeClient({ id: 201, name: "Apple LP", cl_code_country: "USA" });

    const result = await resolveSupplierInternal(
      stubApi,
      [ownCompany, apple, appleLp],
      { supplier_name: "Apple" },
      false,
      { operatorSuppliedName: true, ownCompanyVat: "EE102809963" },
    );

    // Fuzzy tier picks the literal "Apple" (distance 0). The important
    // assertion is that match_type is NOT "name_normalized" — the new
    // tier refused to pick on its own.
    expect(result.match_type).not.toBe("name_normalized");
    expect(result.found).toBe(true);
    expect(result.client?.id).toBe(200);
  });

  it("does not use the normalized-name tier when the normalized key is shorter than 4 chars", async () => {
    // Floor mirrors the fuzzy tier's shorterLen >= 4 check so a
    // single common short word like "abc" can't bridge unrelated
    // suppliers. With a 3-char key, fuzzy is the only valid path.
    const ownCompany = makeClient({ id: 100, invoice_vat_no: "EE102809963" });
    const abcShort = makeClient({ id: 200, name: "ABC", cl_code_country: "USA" });

    const result = await resolveSupplierInternal(
      stubApi,
      [ownCompany, abcShort],
      { supplier_name: "ABC" },
      false,
      { operatorSuppliedName: true, ownCompanyVat: "EE102809963" },
    );

    // ABC ↔ ABC still matches via the fuzzy tier (distance 0,
    // similarity 1.0, but shorterLen 3 < 4 → fuzzy ALSO refuses) so
    // resolution falls through to "not found" / preview.
    expect(result.match_type).not.toBe("name_normalized");
    expect(result.found).toBe(false);
  });

  it("resolves to an existing client by normalized name when only the legal-form suffix differs", async () => {
    // The Anthropic case from PR #21: existing client is named just
    // "Anthropic"; the new invoice's supplier_name is "Anthropic, PBC".
    // Without the normalized-name tier, the fuzzy threshold (0.7) rejects
    // this pair (~0.62) and supplier_history misses 3 prior bookings.
    const ownCompany = makeClient({
      id: 100,
      name: "Seppo AI OÜ",
      invoice_vat_no: "EE102809963",
    });
    const anthropic = makeClient({
      id: 200,
      name: "Anthropic",
      invoice_vat_no: null,
      cl_code_country: "USA",
    });

    const result = await resolveSupplierInternal(
      stubApi,
      [ownCompany, anthropic],
      { supplier_name: "Anthropic, PBC" },
      false,
      { operatorSuppliedName: true, ownCompanyVat: "EE102809963" },
    );

    expect(result.found).toBe(true);
    expect(result.match_type).toBe("name_normalized");
    expect(result.client?.id).toBe(200);
  });

  it("blocks a registry-code self-match when the active company's record has no VAT (issue #22)", async () => {
    // Active company has VAT (recently registered) but the only client
    // record carrying its registry code was created before VAT registration
    // and has invoice_vat_no=null. The VAT-only self-match misses; the
    // reg-code-based self-match catches it.
    const ownStaleClient = makeClient({
      id: 100,
      name: "Seppo AI OÜ",
      invoice_vat_no: null,
      code: "17133416",
    });

    const result = await resolveSupplierInternal(
      stubApi,
      [ownStaleClient],
      { supplier_reg_code: "17133416", supplier_name: "Seppo AI OÜ" },
      false,
      { operatorSuppliedName: true, ownCompanyVat: "EE102809963", ownCompanyRegistryCode: "17133416" },
    );

    expect(result.found).toBe(false);
    expect(result.self_match_blocked).toBe(true);
    expect(result.client?.id).not.toBe(100);
  });

  it("blocks self-match when supplier_reg_code equals ownCompanyRegistryCode but no client carries that code", async () => {
    // The OCR mis-attributed our own reg code as the supplier code; even
    // without any matching client we must refuse to create a new supplier
    // with our own code.
    const result = await resolveSupplierInternal(
      stubApi,
      [],
      { supplier_reg_code: "17133416", supplier_name: "Anthropic, PBC" },
      false,
      { operatorSuppliedName: true, ownCompanyRegistryCode: "17133416" },
    );

    expect(result.found).toBe(false);
    expect(result.self_match_blocked).toBe(true);
    // The previewed new client must NOT carry our own reg code.
    expect(result.preview_client?.code).toBeUndefined();
  });

  it("treats any client carrying our own reg code as 'self' and filters it from name-based fallbacks", async () => {
    // Estonian reg codes are unique by design, so a *real* supplier sharing
    // our code is impossible in practice. The test pins the chosen
    // safe-by-default behaviour: the reg-code guard treats equality
    // strictly, even at the cost of refusing to resolve a synthetic
    // collision. If it ever happens for real, manual resolution is correct.
    const collidingSupplier = makeClient({
      id: 200,
      name: "Anthropic, PBC",
      code: "17133416",
      cl_code_country: "USA",
    });

    const result = await resolveSupplierInternal(
      stubApi,
      [collidingSupplier],
      { supplier_reg_code: "17133416", supplier_name: "Anthropic, PBC" },
      false,
      { operatorSuppliedName: true, ownCompanyRegistryCode: "17133416" },
    );

    expect(result.self_match_blocked).toBe(true);
    expect(result.found).toBe(false);
    expect(result.client).toBeUndefined();
    // Preview client must NOT carry our own reg code.
    expect(result.preview_client?.code).toBeUndefined();
  });

  it("still resolves a real supplier when only the supplier's VAT is provided", async () => {
    const ownCompany = makeClient({
      id: 100,
      invoice_vat_no: "EE102809963",
    });
    const openai = makeClient({
      id: 200,
      name: "OpenAI OpCo, LLC",
      invoice_vat_no: "EU372041333",
      cl_code_country: "USA",
    });

    const result = await resolveSupplierInternal(
      stubApi,
      [ownCompany, openai],
      { supplier_vat_no: "EU372041333" },
      false,
      { operatorSuppliedName: true, ownCompanyVat: "EE102809963" },
    );

    expect(result.found).toBe(true);
    expect(result.match_type).toBe("vat_no");
    expect(result.client?.id).toBe(200);
    expect(result.self_match_blocked).toBeUndefined();
  });

  it("does not create a supplier when country cannot be inferred", async () => {
    const api = {
      clients: {
        create: vi.fn().mockResolvedValue({ created_object_id: 300 }),
        get: vi.fn().mockResolvedValue(makeClient({ id: 300, name: "Acme GmbH" })),
      },
    } as unknown as ApiContext;

    const result = await resolveSupplierInternal(
      api,
      [],
      {
        supplier_name: "Acme GmbH",
        raw_text: "Acme GmbH\nInvoice 123\nTotal 10.00",
      },
      true,
      { operatorSuppliedName: true },
    );

    expect(result).toMatchObject({
      found: false,
      created: false,
      preview_client: {
        name: "Acme GmbH",
        cl_code_country: undefined,
      },
    });
    expect(api.clients.create).not.toHaveBeenCalled();
  });
});

describe("resolveSupplierInternal — strong-identifier conflict (H13)", () => {
  it("does not name-match a client whose registry code conflicts", async () => {
    // Invoice carries reg code 87654321, but the only same-name client on
    // file has a DIFFERENT registry code (12345678). Booking against that
    // client would attach the invoice to the wrong legal entity. The strong
    // identifier must veto the name match and demand manual review.
    const result = await resolveSupplierInternal(
      stubApi,
      [makeClient({ id: 1, name: "Acme OÜ", code: "12345678" })],
      { supplier_name: "Acme OÜ", supplier_reg_code: "87654321" },
      false,
      { operatorSuppliedName: true },
    );

    expect(result).toMatchObject({
      found: false,
      match_type: "strong_identifier_conflict",
      requires_manual_review: true,
    });
    expect(result.client).toBeUndefined();
    expect(typeof result.reason).toBe("string");
  });

  it("vetoes a fuzzy name match when the registry code conflicts", async () => {
    // Names differ enough that the normalized-exact tier misses (different
    // normalized keys) but the fuzzy tier's 0.7-similarity + substring
    // inclusion still fires. The conflicting reg code must veto it at the
    // fuzzy return site, not just the normalized one.
    const client = makeClient({ id: 1, name: "Globex Trading House", code: "12345678" });
    // Sanity: without a conflicting identifier this pair resolves via fuzzy.
    const control = await resolveSupplierInternal(
      stubApi,
      [client],
      { supplier_name: "Globex Trading Hous" },
      false,
      { operatorSuppliedName: true },
    );
    expect(control.match_type).toBe("name_fuzzy");

    const result = await resolveSupplierInternal(
      stubApi,
      [client],
      { supplier_name: "Globex Trading Hous", supplier_reg_code: "87654321" },
      false,
      { operatorSuppliedName: true },
    );

    expect(result.found).toBe(false);
    expect(result.match_type).toBe("strong_identifier_conflict");
    expect(result.requires_manual_review).toBe(true);
  });

  it("vetoes a name match when the VAT number conflicts", async () => {
    const result = await resolveSupplierInternal(
      stubApi,
      [makeClient({ id: 1, name: "Acme OÜ", invoice_vat_no: "EE111111111" })],
      { supplier_name: "Acme OÜ", supplier_vat_no: "EE999999999" },
      false,
      { operatorSuppliedName: true },
    );

    expect(result.found).toBe(false);
    expect(result.match_type).toBe("strong_identifier_conflict");
    expect(result.requires_manual_review).toBe(true);
  });

  it("still resolves by registry code when the strong identifier MATCHES a client (no conflict)", async () => {
    // Control: a matching reg code is a positive strong match and must
    // short-circuit to registry_code — the conflict gate must not fire.
    const result = await resolveSupplierInternal(
      stubApi,
      [makeClient({ id: 1, name: "Acme OÜ", code: "87654321" })],
      { supplier_name: "Acme OÜ", supplier_reg_code: "87654321" },
      false,
      { operatorSuppliedName: true },
    );

    expect(result.found).toBe(true);
    expect(result.match_type).toBe("registry_code");
    expect(result.client?.id).toBe(1);
  });

  it("still name-matches when the client carries no conflicting identifier (absence is not conflict)", async () => {
    // The client has NO registry code on file, so the invoice's reg code
    // does not contradict anything — the name match should resolve and the
    // reg code can enrich the record later. Absence must not be treated as
    // a conflict (that would refuse legitimate suppliers).
    const result = await resolveSupplierInternal(
      stubApi,
      [makeClient({ id: 1, name: "Acme OÜ", code: null })],
      { supplier_name: "Acme OÜ", supplier_reg_code: "87654321" },
      false,
      { operatorSuppliedName: true },
    );

    expect(result.found).toBe(true);
    expect(result.match_type).toBe("name_normalized");
    expect(result.client?.id).toBe(1);
  });

  it("does not treat the buyer's own reg code (mis-scanned as supplier) as a conflict", async () => {
    // supplier_reg_code equals the active company's own code — a header
    // mis-scan, not a supplier signal. It must not veto a legitimate name
    // match against a real supplier whose own code differs.
    const result = await resolveSupplierInternal(
      stubApi,
      [makeClient({ id: 1, name: "Acme OÜ", code: "12345678" })],
      { supplier_name: "Acme OÜ", supplier_reg_code: "17133416" },
      false,
      { operatorSuppliedName: true, ownCompanyRegistryCode: "17133416" },
    );

    expect(result.found).toBe(true);
    expect(result.match_type).toBe("name_normalized");
    expect(result.client?.id).toBe(1);
  });
});

describe("resolveSupplierInternal — sandbox-marker canonicalization (write/match boundary)", () => {
  const nonce = "deadbeef";
  // Real wrapper framing (newlines around the content), so these exercise the
  // whole-value unwrap loop, not just residual-token removal.
  const wrap = (s: string) => `<<UNTRUSTED_OCR_START:${nonce}>>\n${s}\n<<UNTRUSTED_OCR_END:${nonce}>>`;

  it("strips markers from supplier_name before matching, so a wrapped name resolves the clean client", async () => {
    // A wrapped supplier_name round-tripped from a wrapped extract response must
    // resolve to the existing clean client. Without the strip, the normalized key
    // would include the UNTRUSTED_OCR token text and never match.
    const ownCompany = makeClient({ id: 100, invoice_vat_no: "EE102809963" });
    const supplier = makeClient({ id: 300, name: "Fragmented Tools OÜ", cl_code_country: "USA" });

    const result = await resolveSupplierInternal(
      stubApi,
      [ownCompany, supplier],
      { supplier_name: wrap("Fragmented Tools OÜ") },
      false,
      { operatorSuppliedName: true, ownCompanyVat: "EE102809963" },
    );

    expect(result.found).toBe(true);
    expect(result.client?.id).toBe(300);
  });

  it("strips markers from supplier_reg_code before the exact-code match", async () => {
    const supplier = makeClient({ id: 400, name: "Registry Co", code: "16899999", cl_code_country: "EST" });

    const result = await resolveSupplierInternal(
      stubApi,
      [supplier],
      { supplier_reg_code: wrap("16899999") },
      false,
      { operatorSuppliedName: true },
    );

    expect(result.found).toBe(true);
    expect(result.match_type).toBe("registry_code");
    expect(result.client?.id).toBe(400);
  });

  it("persists a marker-free client name when auto-creating from a wrapped supplier_name", async () => {
    // execute=true with a non-EE supplier (no registry lookup) reaches
    // api.clients.create. The created client name must carry no marker.
    // P17: a foreign legal entity now requires operator attestation to be
    // created, so this create-boundary test supplies foreign_identity_attested.
    const create = vi.fn().mockResolvedValue({ created_object_id: 900 });
    const get = vi.fn().mockResolvedValue({ id: 900, name: "Nonprofit Foreign LLC" });
    const api = {
      clients: { listAll: () => Promise.resolve([]), create, get },
    } as unknown as ApiContext;

    await resolveSupplierInternal(
      api,
      [],
      { supplier_name: wrap("Nonprofit Foreign LLC") },
      true,
      { operatorSuppliedName: true, _resolveSupplierOverrides: { country: wrap("USA"), is_physical_entity: false, foreign_identity_attested: true } },
    );

    expect(create).toHaveBeenCalledTimes(1);
    const created = create.mock.calls[0]![0] as { name: string; cl_code_country: string };
    expect(created.name).not.toContain("UNTRUSTED_OCR");
    expect(created.name).toContain("Nonprofit Foreign LLC");
    // The wrapped country override is stripped before reaching api.clients.create.
    expect(created.cl_code_country).toBe("USA");
  });
});

describe("resolveSupplierInternal — P17 legal-entity identity gate", () => {
  const nonce = "deadbeef";
  const wrap = (s: string) => `<<UNTRUSTED_OCR_START:${nonce}>>\n${s}\n<<UNTRUSTED_OCR_END:${nonce}>>`;

  // An EST reg_code triggers fetchRegistryData() (a network call) BEFORE the
  // gate, so stub fetch to a fast non-ok response — the registry lookup returns
  // null and the gate decision is exercised without hitting the network.
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, headers: { get: () => "0" }, text: () => Promise.resolve("") }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function makeCreateApi() {
    const create = vi.fn().mockResolvedValue({ created_object_id: 900 });
    const get = vi.fn().mockResolvedValue({ id: 900, name: "Created" });
    const api = {
      clients: { listAll: () => Promise.resolve([]), create, get },
    } as unknown as ApiContext;
    return { api, create };
  }

  it("creates an Estonian supplier with a checksum-valid reg code", async () => {
    const { api, create } = makeCreateApi();
    const result = await resolveSupplierInternal(
      api,
      [],
      { supplier_name: "Valid Co OÜ", supplier_reg_code: "17133416" },
      true,
      { operatorSuppliedName: true, _resolveSupplierOverrides: { country: "EST" } },
    );
    expect(create).toHaveBeenCalledTimes(1);
    expect(result.created).toBe(true);
    // Default (no role override): the created record is a SUPPLIER, not a
    // client — the purchase-side behavior must stay byte-identical.
    const created = create.mock.calls[0]![0] as { is_supplier: boolean; is_client: boolean };
    expect(created.is_supplier).toBe(true);
    expect(created.is_client).toBe(false);
  });

  it("honors an explicit role override — creating a client, not a supplier", async () => {
    const { api, create } = makeCreateApi();
    const result = await resolveSupplierInternal(
      api,
      [],
      { supplier_name: "Buyer Co OÜ", supplier_reg_code: "17133416" },
      true,
      { operatorSuppliedName: true, _resolveSupplierOverrides: { country: "EST", role: { is_client: true, is_supplier: false } } },
    );
    expect(result.created).toBe(true);
    const created = create.mock.calls[0]![0] as { is_supplier: boolean; is_client: boolean };
    expect(created.is_client).toBe(true);
    expect(created.is_supplier).toBe(false);
  });

  it("refuses to create an Estonian supplier with no reg code (name only), creating nothing", async () => {
    const { api, create } = makeCreateApi();
    const result = await resolveSupplierInternal(
      api,
      [],
      { supplier_name: "Nameonly OÜ" },
      true,
      { operatorSuppliedName: true, _resolveSupplierOverrides: { country: "EST" } },
    );
    expect(create).not.toHaveBeenCalled();
    expect(result.created).toBe(false);
    expect(result.code).toBe("legal_entity_identity_required");
  });

  it("refuses to create an Estonian supplier with a checksum-invalid reg code", async () => {
    const { api, create } = makeCreateApi();
    const result = await resolveSupplierInternal(
      api,
      [],
      { supplier_name: "Bad Checksum OÜ", supplier_reg_code: "12345679" },
      true,
      { operatorSuppliedName: true, _resolveSupplierOverrides: { country: "EST" } },
    );
    expect(create).not.toHaveBeenCalled();
    expect(result.code).toBe("legal_entity_identity_required");
  });

  it("refuses to create a VAT-only Estonian supplier", async () => {
    const { api, create } = makeCreateApi();
    const result = await resolveSupplierInternal(
      api,
      [],
      { supplier_name: "Vatonly OÜ", supplier_vat_no: "EE100731910" },
      true,
      { operatorSuppliedName: true, _resolveSupplierOverrides: { country: "EST" } },
    );
    expect(create).not.toHaveBeenCalled();
    expect(result.code).toBe("legal_entity_identity_required");
  });

  it("creates an explicit natural person with no reg code", async () => {
    const { api, create } = makeCreateApi();
    await resolveSupplierInternal(
      api,
      [],
      { supplier_name: "Jaan Tamm" },
      true,
      { operatorSuppliedName: true, _resolveSupplierOverrides: { country: "EST", is_physical_entity: true } },
    );
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("refuses to create a foreign supplier without operator attestation", async () => {
    const { api, create } = makeCreateApi();
    const result = await resolveSupplierInternal(
      api,
      [],
      { supplier_name: "Foreign Co LLC" },
      true,
      { operatorSuppliedName: true, _resolveSupplierOverrides: { country: "USA", is_physical_entity: false } },
    );
    expect(create).not.toHaveBeenCalled();
    expect(result.code).toBe("legal_entity_identity_required");
  });

  it("creates a foreign supplier with explicit operator attestation", async () => {
    const { api, create } = makeCreateApi();
    await resolveSupplierInternal(
      api,
      [],
      { supplier_name: "Foreign Co LLC" },
      true,
      { operatorSuppliedName: true, _resolveSupplierOverrides: { country: "USA", is_physical_entity: false, foreign_identity_attested: true } },
    );
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("rejects a forwarded attestation that carries OCR sandbox markers", async () => {
    const { api, create } = makeCreateApi();
    const result = await resolveSupplierInternal(
      api,
      [],
      { supplier_name: "Foreign Co LLC" },
      true,
      { operatorSuppliedName: true, _resolveSupplierOverrides: { country: "USA", is_physical_entity: false, foreign_identity_attested: wrap("true") as unknown as boolean } },
    );
    expect(create).not.toHaveBeenCalled();
    expect(result.code).toBe("legal_entity_identity_required");
  });
});

describe("resolveSupplierInternal — conflicting country evidence (Codex slice 4 #3)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("does not look up or create a Dutch supplier with an EE VAT number as an Estonian company", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: false, headers: { get: () => "0" }, text: () => Promise.resolve("") });
    vi.stubGlobal("fetch", fetchSpy);
    const create = vi.fn().mockResolvedValue({ created_object_id: 900 });
    const api = { clients: { listAll: () => Promise.resolve([]), create, get: vi.fn() } } as unknown as ApiContext;
    const result = await resolveSupplierInternal(api, [], {
      supplier_name: "Example Logistics B.V.",
      supplier_reg_code: "12345678",
      supplier_vat_no: "EE100931558",
      supplier_iban: "NL91ABNA0417164300",
      raw_text: "Example Logistics B.V.\n1015 BS Amsterdam\nNetherlands",
    }, true);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(result.created).toBe(false);
    expect(result.preview_client?.cl_code_country).toBeUndefined();
  });
});

describe("fetchRegistryData — live ariregister autocomplete shape (finding 8)", () => {
  function stubBody(body: unknown) {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body))));
  }
  afterEach(() => vi.unstubAllGlobals());

  it("parses json.data with an exact (numeric) reg_code match and surfaces the status", async () => {
    stubBody(ARIREGISTER_AUTOCOMPLETE_TELIA);
    await expect(fetchRegistryData("10234957")).resolves.toEqual({
      name: "Telia Eesti AS",
      reg_code: "10234957",
      address: "Harju maakond, Tallinn, Kristiine linnaosa, Mustamäe tee 3",
      status: "R",
      name_source: "registry",
    });
  });

  it("P2 E1: marks a name substituted for a missing registry name as fallback, never registry", async () => {
    const { name: _name, ...nameless } = ARIREGISTER_AUTOCOMPLETE_TELIA.data[0];
    stubBody({ status: "OK", data: [nameless] });
    await expect(fetchRegistryData("10234957", "EST", "PRINT")).resolves.toMatchObject({ name: "PRINT", name_source: "fallback" });
    stubBody({ status: "OK", data: [{ ...nameless, name: "  " }] });
    await expect(fetchRegistryData("10234957", "EST", "PRINT")).resolves.toMatchObject({ name_source: "fallback" });
  });

  it("skips non-exact prefix hits and flags a deleted company (status K)", async () => {
    stubBody(ARIREGISTER_AUTOCOMPLETE_DELETED);
    const data = await fetchRegistryData("10234957");
    expect(data?.name).toBe("Telia Eesti AS");
    expect(data?.status).toBe("K");
  });

  it("returns null when no entry matches the code exactly", async () => {
    stubBody({ status: "OK", data: [{ ...ARIREGISTER_AUTOCOMPLETE_TELIA.data[0], reg_code: 10234958 }] });
    await expect(fetchRegistryData("10234957")).resolves.toBeNull();
  });

  it("refuses to auto-create a supplier whose registry entry is deleted", async () => {
    stubBody(ARIREGISTER_AUTOCOMPLETE_DELETED);
    const create = vi.fn();
    const api = { clients: { listAll: () => Promise.resolve([]), create, get: vi.fn() } } as unknown as ApiContext;
    const result = await resolveSupplierInternal(api, [], { supplier_name: "Telia Eesti AS", supplier_reg_code: "10234957" }, true, { _resolveSupplierOverrides: { country: "EST" } });
    expect(result.created).toBe(false);
    expect(result.requires_manual_review).toBe(true);
    expect(result.reason).toMatch(/deleted/);
    expect(create).not.toHaveBeenCalled();
  });
});

describe("fetchRegistryData — body limits", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("aborts unused error responses instead of leaving their bodies open", async () => {
    const onAbort = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      init.signal!.addEventListener("abort", onAbort);
      return new Response(null, { status: 503 });
    }));
    await expect(fetchRegistryData("10234957")).resolves.toBeNull();
    expect(onAbort).toHaveBeenCalledOnce();
  });

  it("ends a body that stalls after the headers at the 10 s deadline", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => new Response(new ReadableStream<Uint8Array>({
      start(stream) {
        init.signal!.addEventListener("abort", () => stream.error(new DOMException("aborted", "AbortError")));
      },
    }))));
    let result: unknown = "pending";
    void fetchRegistryData("10234957").then((data) => { result = data; });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(result).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toBeNull();
  });

  it("stops reading an endless body without Content-Length just past 64 KiB", async () => {
    let sent = 0;
    const cancel = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      pull(stream) {
        // Closes at 1 MiB so that an uncapped reader fails the test instead of hanging.
        if (sent >= 1024 * 1024) return stream.close();
        sent += 8 * 1024;
        stream.enqueue(new Uint8Array(8 * 1024).fill(32));
      },
      cancel,
    }))));
    await expect(fetchRegistryData("10234957")).resolves.toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
    expect(sent).toBeLessThanOrEqual(80 * 1024);
  });
});

describe("resolveSupplierInternal — tied supplier names (finding 9)", () => {
  it("routes a name tie to manual review and never creates a new client", async () => {
    const create = vi.fn();
    const api = { clients: { listAll: () => Promise.resolve([]), create, get: vi.fn() } } as unknown as ApiContext;
    const clients = [makeClient({ id: 1, name: "Some Vendor Ltd" }), makeClient({ id: 2, name: "Some Vendor Ltd" })];
    const result = await resolveSupplierInternal(api, clients, { supplier_name: "Some Vendor Ltd" }, true);
    expect(result.found).toBe(false);
    expect(result.requires_manual_review).toBe(true);
    expect(result.client).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
  });
});

describe("resolveSupplierInternal — P2 E1 supplier-name proof at the client-create boundary", () => {
  // A Response body is read once, so every lookup gets a new one.
  const registryOk = async () => new Response(JSON.stringify(ARIREGISTER_AUTOCOMPLETE_TELIA));
  const REGISTRY_DOWN = { ok: false, headers: { get: () => "0" }, text: () => Promise.resolve("") };
  const provenance = (source: string, rationale?: string, confidence?: number) => [{
    field: "supplier_name" as const, value: "PRINT", source: source as never,
    ...(rationale ? { rationale } : {}), ...(confidence !== undefined ? { confidence } : {}),
  }];
  function recordingApi() {
    const create = vi.fn().mockResolvedValue({ created_object_id: 77 });
    const get = vi.fn().mockImplementation(async (id: number) => makeClient({ id, name: String(create.mock.calls.at(-1)?.[0]?.name) }));
    return { api: { clients: { listAll: () => Promise.resolve([]), create, get } } as unknown as ApiContext, create };
  }
  const fields = (field_provenance: ReturnType<typeof provenance> | undefined) => ({ supplier_name: "PRINT", supplier_reg_code: "10234957", field_provenance });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["filename token", provenance("fallback", "filename_token")],
    ["top line", provenance("ocr", "top_line")],
    ["OCR text item", provenance("coordinate", "layout", 0.9)],
    ["supplier label", provenance("label", "labeled")],
    ["layout logo", provenance("coordinate", "layout_marker")],
    ["no provenance", undefined],
  ])("%s name, registry lookup failed: refused at execute and at preview, zero writes", async (_label, field_provenance) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(REGISTRY_DOWN));
    const { api, create } = recordingApi();
    for (const execute of [false, true]) {
      const result = await resolveSupplierInternal(api, [], fields(field_provenance as never), execute, { _resolveSupplierOverrides: { country: "EST" } });
      expect(result).toMatchObject({ found: false, created: false, code: "supplier_name_unverified" });
      expect(result.preview_client).toBeUndefined();
      expect(result.registry_data).toBeUndefined();
    }
    expect(create).not.toHaveBeenCalled();
  });

  it("says no registry name is used when the supplier's country is unknown (live 2026-12-10: receipt photo with only a registry code)", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const { api, create } = recordingApi();
    const result = await resolveSupplierInternal(api, [], { supplier_name: "PEGASUS", supplier_reg_code: "11694773", raw_text: "PEGASUS\nReg. Nr: 11694773" }, false);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result).toMatchObject({ found: false, created: false, code: "supplier_name_unverified", registry_lookup: { found: false, performed: false } });
    expect(result.reason).toContain("no registry name is used for code 11694773");
    // The receipt's own registry cross-check may have asked the register: never claim it was not asked.
    expect(result.reason).not.toContain("not asked");
    expect(result.reason).not.toContain("the registry did not confirm a name");
    expect(create).not.toHaveBeenCalled();
  });

  it("says the registry gave no name when it was asked (registry down)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(REGISTRY_DOWN));
    const { api } = recordingApi();
    const result = await resolveSupplierInternal(api, [], fields(undefined), false, { _resolveSupplierOverrides: { country: "EST" } });
    expect(result).toMatchObject({ code: "supplier_name_unverified", registry_lookup: { found: false, performed: true } });
    expect(result.reason).toContain("the registry did not confirm a name");
  });

  it("a supplier with no registry id (a foreign supplier) is refused even with operator-style attestation flags", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const { api, create } = recordingApi();
    const result = await resolveSupplierInternal(api, [], { supplier_name: "Foreign Ltd", supplier_vat_no: "IE3668997OH" }, true,
      { _resolveSupplierOverrides: { country: "IRL", foreign_identity_attested: true } });
    expect(result.code).toBe("supplier_name_unverified");
    expect(create).not.toHaveBeenCalled();
  });

  it.each(["network", 409] as const)("retains the batch guard only for uncertain create failures (%s)", async status => {
    vi.stubGlobal("fetch", vi.fn(registryOk));
    vi.mocked(logAudit).mockClear().mockReturnValueOnce(true);
    const { api, create } = recordingApi();
    const error = new HttpError("failed", status, "POST", "/clients");
    create.mockRejectedValueOnce(error);
    const clients: Client[] = [];
    const run = () => resolveSupplierInternal(api, clients, fields(undefined), true, { _resolveSupplierOverrides: { country: "EST" } });
    await expect(run()).rejects.toBe(error);
    if (status === "network") {
      await expect(run()).rejects.toThrow("Do not create it again");
      expect(create).toHaveBeenCalledTimes(1);
      expect(logAudit).toHaveBeenCalledTimes(1);
      expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "MUTATION_INDETERMINATE", entity_type: "client" }));
    } else {
      expect(logAudit).not.toHaveBeenCalled();
      expect((await run()).created).toBe(true);
      expect(create).toHaveBeenCalledTimes(2);
    }
  });

  it("audits the created ID before read-back and blocks duplicate or unverified use", async () => {
    vi.stubGlobal("fetch", vi.fn(registryOk));
    vi.mocked(logAudit).mockClear();
    const { api, create } = recordingApi();
    vi.mocked(api.clients.get).mockRejectedValueOnce(new Error("503"));
    const clients: Client[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(resolveSupplierInternal(api, clients, fields(undefined), true, { _resolveSupplierOverrides: { country: "EST" } }))
        .rejects.toMatchObject({ created: true, created_object_id: 77, requires_manual_review: true });
    }
    expect(create).toHaveBeenCalledTimes(1);
    expect(logAudit).toHaveBeenCalledTimes(1);
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "CREATED", entity_id: 77 }));
    expect(logAudit).toHaveBeenCalledBefore(vi.mocked(api.clients.get));
    expect(clients).toEqual([]);
  });

  it("a top-line name with the registry's own name creates one client, named by the registry", async () => {
    vi.stubGlobal("fetch", vi.fn(registryOk));
    const { api, create } = recordingApi();
    const result = await resolveSupplierInternal(api, [], fields(provenance("ocr", "top_line")), true, { _resolveSupplierOverrides: { country: "EST" } });
    expect(result.created).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0]).toMatchObject({ name: "Telia Eesti AS", code: "10234957" });
  });

  it("refuses to create a client when the register names the active company for the supplier code", async () => {
    vi.stubGlobal("fetch", vi.fn(registryOk));
    const { api, create } = recordingApi();
    for (const execute of [false, true]) {
      const result = await resolveSupplierInternal(api, [], fields(provenance("ocr", "top_line")), execute,
        { _resolveSupplierOverrides: { country: "EST" }, ownCompanyName: "TELIA EESTI AS" });
      expect(result).toMatchObject({ found: false, created: false, requires_manual_review: true, code: "supplier_is_own_company" });
      expect(result.preview_client).toBeUndefined();
      expect(result.reason).toMatch(/own company/);
    }
    expect(create).not.toHaveBeenCalled();
  });

  it.each([["absent", undefined], ["blank", "  "]])("refuses to preview or create a client when the required own-company name is %s", async (_label, ownCompanyName) => {
    vi.stubGlobal("fetch", vi.fn(registryOk));
    const { api, create } = recordingApi();
    for (const execute of [false, true]) {
      const result = await resolveSupplierInternal(api, [], fields(provenance("ocr", "top_line")), execute, {
        _resolveSupplierOverrides: { country: "EST" }, ownCompanyNameRequired: true,
        ...(ownCompanyName !== undefined ? { ownCompanyName } : {}),
      });
      expect(result).toMatchObject({ found: false, created: false, requires_manual_review: true, code: "own_company_identity_unavailable" });
      expect(result.preview_client).toBeUndefined();
    }
    expect(create).not.toHaveBeenCalled();
  });

  it("an explicit operator-supplied name is created without a registry name (resolve_supplier, sales customer)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(REGISTRY_DOWN));
    const { api, create } = recordingApi();
    const result = await resolveSupplierInternal(api, [], { supplier_name: "PRINT", supplier_reg_code: "10234957" }, true,
      { operatorSuppliedName: true, _resolveSupplierOverrides: { country: "EST" } });
    expect(result.created).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0]).toMatchObject({ name: "PRINT" });
  });

  it("a confirmed operator name is persisted when the registry entry's name is whitespace/NBSP", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ status: "OK", data: [{ reg_code: 10234957, name: "\u00A0  ", legal_address: "Tallinn", status: "R" }] }),
    )));
    const { api, create } = recordingApi();
    const result = await resolveSupplierInternal(api, [], { supplier_name: "PRINT", supplier_reg_code: "10234957" }, true,
      { operatorSuppliedName: true, _resolveSupplierOverrides: { country: "EST" } });
    expect(result.created).toBe(true);
    expect(create.mock.calls[0]![0]).toMatchObject({ name: "PRINT" });
  });

  it("a blank or whitespace-only operator name is never created", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(REGISTRY_DOWN));
    const { api, create } = recordingApi();
    for (const supplier_name of ["   ", "\u00A0", "\t\n"]) {
      const result = await resolveSupplierInternal(api, [], { supplier_name, supplier_reg_code: "10234957" }, true,
        { operatorSuppliedName: true, _resolveSupplierOverrides: { country: "EST" } });
      expect(result.created).toBe(false);
    }
    expect(create).not.toHaveBeenCalled();
  });

  it("an existing client match is unaffected (no registry lookup, no create)", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const { api, create } = recordingApi();
    const result = await resolveSupplierInternal(api, [makeClient({ id: 5, name: "Printimiskeskus OÜ", code: "10234957" })],
      fields(provenance("ocr", "top_line")), true, { _resolveSupplierOverrides: { country: "EST" } });
    expect(result).toMatchObject({ found: true, client: { id: 5 } });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });
});

describe("resolveSupplierInternal — deactivated supplier (#12)", () => {
  it("a registry code matching only a deactivated client needs review and previews no new supplier", async () => {
    const result = await resolveSupplierInternal(
      stubApi,
      [makeClient({ id: 700, name: "Vana Tarnija OÜ", code: "16800007", is_active: false })],
      { supplier_reg_code: "16800007", supplier_name: "Vana Tarnija OÜ" },
      true,
    );
    expect(result).toMatchObject({
      found: false,
      created: false,
      requires_manual_review: true,
      code: "supplier_client_deactivated",
    });
    expect(result.client).toBeUndefined();
    expect(result.preview_client).toBeUndefined();
  });
});
