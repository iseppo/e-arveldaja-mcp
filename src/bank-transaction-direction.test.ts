import { describe, expect, it } from "vitest";
import { bankPostingSideForInvoiceMatch, bankTransactionDirection, signedBankTransactionDirection } from "./bank-transaction-direction.js";

describe("bankTransactionDirection", () => {
  it("prefers persisted CAMT and Wise source direction over API type C", () => {
    expect(bankTransactionDirection({ type: "C", description: "[e-arveldaja-mcp:camt dir=CRDT sig=abc123abc123abcd]" })).toBe("incoming");
    expect(bankTransactionDirection({ type: "C", description: "WISE:one Customer [source_direction=IN]" })).toBe("incoming");
    expect(bankTransactionDirection({ type: "C", description: "[e-arveldaja-mcp:camt dir=DBIT sig=abc123abc123abcd]" })).toBe("outgoing");
    expect(bankTransactionDirection({ type: "C", description: "WISE:two Vendor [source_direction=OUT]" })).toBe("outgoing");
    expect(bankTransactionDirection({ type: "C", description: "[e-arveldaja-mcp:camt h=abc i=EE1 d=CRDT s=abc123abc123abcd]" })).toBe("incoming");
  });

  it("does not trust source-direction lookalikes outside importer metadata", () => {
    expect(bankTransactionDirection({ type: "C", description: "invoice source_direction=IN" })).toBe("unknown");
    expect(bankTransactionDirection({ type: "C", description: "[e-arveldaja-mcp:camt dir=CRDT]" })).toBe("unknown");
  });

  it("takes a stored D without a marker as money in; a stored C proves nothing (MCP 0.22.0)", () => {
    expect(bankTransactionDirection({ type: "D" })).toBe("incoming");
    expect(bankTransactionDirection({ type: "C" })).toBe("unknown");
    expect(bankTransactionDirection({})).toBe("unknown");
    expect(signedBankTransactionDirection({ type: "D" } as { description?: string })).toBeUndefined();
  });

  it("lets the signed marker win over the stored type, both ways", () => {
    expect(bankTransactionDirection({ type: "D", description: "WISE:T1 Vendor [source_direction=OUT]" })).toBe("outgoing");
    expect(bankTransactionDirection({ type: "C", description: "WISE:T1 Customer [source_direction=IN]" })).toBe("incoming");
  });
});

describe("entity-encoded line breaks", () => {
  it("reads a CAMT marker after &#10; / &#xA; like every CAMT reader", () => {
    expect(bankTransactionDirection({ description: "x&#10;[e-arveldaja-mcp:camt dir=CRDT sig=abc123abc123abcd]" })).toBe("incoming");
    expect(bankTransactionDirection({ description: "x&#XA;[e-arveldaja-mcp:camt dir=DBIT sig=abc123abc123abcd]" })).toBe("outgoing");
    expect(bankTransactionDirection({ description: "x&#13;[e-arveldaja-mcp:camt dir=DBIT sig=abc123abc123abcd]" })).toBe("unknown");
  });

  it("signedBankTransactionDirection reads encoded CAMT and Wise rows after decoding (0.52.1)", () => {
    expect(signedBankTransactionDirection({ description: "x&#10;[e-arveldaja-mcp:camt dir=CRDT sig=abc123abc123abcd]" })).toBe("incoming");
    expect(signedBankTransactionDirection({ description: "x&#xa;[E-ARVELDAJA-MCP:CAMT d=DBIT s=abc123abc123abcd]" })).toBe("outgoing");
    expect(signedBankTransactionDirection({ description: "x&#10;[e-arveldaja-mcp:camt dir=CRDT]" })).toBeUndefined();
    expect(signedBankTransactionDirection({ description: "WISE:TRANSFER-1 a&#10;b [source_direction=IN]" })).toBe("incoming");
    expect(signedBankTransactionDirection({ description: "WISE:FEE:TRANSFER-1&#10;fee [source_direction=OUT]" })).toBe("outgoing");
    expect(signedBankTransactionDirection({ description: "x&#10;WISE:TRANSFER-1 [source_direction=IN]" })).toBeUndefined();
  });
});

describe("bankPostingSideForInvoiceMatch", () => {
  it("uses the signed direction when present", () => {
    expect(bankPostingSideForInvoiceMatch({ description: "x\n[e-arveldaja-mcp:camt dir=CRDT sig=abc123abc123abcd]" }, "purchase_invoice")).toBe("D");
    expect(bankPostingSideForInvoiceMatch({ description: "WISE:T1 Vendor [source_direction=OUT]" }, "sale_invoice")).toBe("C");
  });

  it("falls back to the invoice kind for an unsigned row", () => {
    expect(bankPostingSideForInvoiceMatch({ description: "payment" }, "sale_invoice")).toBe("D");
    expect(bankPostingSideForInvoiceMatch({ description: "payment" }, "purchase_invoice")).toBe("C");
  });
});
