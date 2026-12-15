// The marker reader regexes as they stood at 17d77f0f (v0.52.0), copied
// verbatim as the oracle for the description codec (refactor step B1). Each
// entry names its production site. Test-only: once B2 moves a reader onto the
// codec, this copy is what proves the move changed nothing.

const decode = (text: string) => text.replace(/&#(?:10|x0*a);/gi, "\n");

export const ORACLES = {
  /** bank-transaction-direction.ts:12-22 signedBankTransactionDirection (value before the incoming/outgoing mapping); applied after normalizeCamtDescriptionLineBreaks (0.52.1). */
  signedDirection(description: string): string | undefined {
    const wiseSourceDirection = description.match(/^WISE:(?:FEE:)?\S+[\s\S]*\[source_direction=(IN|OUT)\]\s*$/i)?.[1];
    const camtMarker = description.match(/(?:^|\n)\[e-arveldaja-mcp:camt\s+([^\]\r\n]+)\]\s*$/i)?.[1];
    const camtIsSigned = camtMarker !== undefined && /(?:^|\s)(?:sig|s)=[a-f0-9]{16,64}(?=\s|$)/i.test(camtMarker);
    const camtSourceDirection = camtIsSigned
      ? camtMarker.match(/(?:^|\s)(?:source_direction|dir|d)=(CRDT|DBIT)(?=\s|$)/i)?.[1]
      : undefined;
    return (wiseSourceDirection ?? camtSourceDirection)?.toUpperCase();
  },
  /** bank-transaction-direction.ts:14 (camt body, `/i`, raw). */
  camtBodyDirectionReader: (d: string) => d.match(/(?:^|\n)\[e-arveldaja-mcp:camt\s+([^\]\r\n]+)\]\s*$/i)?.[1],
  /** tools/crud/transactions.ts:77 CAMT_METADATA_MARKER (whole marker, `/i`, raw). */
  camtMarkerCrud: (d: string) => d.match(/(?:^|\n)(\[e-arveldaja-mcp:camt\s+[^\]\r\n]+\])\s*$/i)?.[1],
  /** banking/reconciliation/inter-account-matcher.ts:55-56 and camt/day-reconciliation.ts STORED_MARKER_LINE (since 0.52.1) (`/i`, decoded). */
  camtBodyInterAccount: (d: string) => decode(d).match(/(?:^|\n)\[e-arveldaja-mcp:camt\s+([^\]\r\n]+)\]\s*$/i)?.[1],
  /** camt/marker-identity.ts:200-201 extractCamtDescriptionMetadata (case-sensitive, decoded, trimEnd). */
  camtBodyMarkerIdentity: (d: string) => decode(d).trimEnd().match(/(?:^|\n)\[e-arveldaja-mcp:camt\s+([^\]\r\n]+)\]$/)?.[1],
  /** camt/duplicate-identity.ts:489-490 and :665-666 (whole marker, case-sensitive, decoded, trimEnd). */
  camtMarkerDuplicateIdentity: (d: string) => decode(d).trimEnd().match(/(?:^|\n)(\[e-arveldaja-mcp:camt\s+[^\]\r\n]+\])$/)?.[1],
  /** banking/transaction-material-snapshot.ts:115 camtPresent. */
  camtPresentSnapshot: (d: string) => /(?:^|\n)\[e-arveldaja-mcp:camt\s/i.test(d.replace(/&#(?:10|x0*a);/gi, "\n")),
  /** banking/transaction-material-snapshot.ts:122 at 64f8656b (both groups: wise_source_id and direction). */
  wiseSnapshot(d: string) {
    const match = d.match(/^WISE:((?:FEE:)?\S+)[\s\S]*\[source_direction=(IN|OUT)\]\s*$/i);
    return match ? { sourceId: match[1]!, direction: match[2]! } : undefined;
  },
  /** bank-transaction-create.ts:30 refNumberCarriesImporterMarker at 64f8656b (the marker half, after its decoding). */
  mentionsImporterMarker: (d: string) => /\[e-arveldaja-mcp:camt|\[source_direction=/i.test(d),
  /** wise/projection.ts:1674 at 64f8656b (storedWiseKeys). */
  startsWithWiseFeeCs: (d: string) => d.startsWith("WISE:FEE:"),
  /** wise/projection.ts:522 at 64f8656b (knownWiseLabelsFor, applied to a wiseTag result). */
  wiseTagIdPart: (tag: string) => tag.replace(/^WISE:(?:FEE:)?/, ""),
  /** wise/projection.ts:1677 at 64f8656b (storedWiseKeys). */
  wiseFeeTagOf: (tag: string) => tag.replace(/^WISE:/, "WISE:FEE:"),
  /** wise/activity-identity.ts:5-8 wiseActivityConflictKey at 64f8656b. */
  wiseActivityConflictKey(value: string): string | undefined {
    const match = /^(?:WISE:\s*)?(?:FEE:\s*)?(CARD_TRANSACTION|TRANSFER)-0*([1-9]\d*)(?::\S*)?$/.exec(value.trim().toUpperCase());
    return match && match[2]!.length <= 19 ? match[1] + "-" + match[2] : undefined;
  },
  /** wise/activity-identity.ts:25-31 withoutReviewedMarker at 64f8656b. */
  withoutReviewedMarker(text: string): string {
    const marker = /\[wise_reviewed\]/i;
    if (!marker.test(text)) return text;
    let cleaned = text;
    while (marker.test(cleaned)) cleaned = cleaned.replace(/\[wise_reviewed\]/gi, "");
    return cleaned.replace(/\s+/g, " ").trim();
  },
  /** banking/transaction-material-snapshot.ts:121 (direction group). */
  wiseDirectionSnapshot: (d: string) => d.match(/^WISE:((?:FEE:)?\S+)[\s\S]*\[source_direction=(IN|OUT)\]\s*$/i)?.[2],
  /** tools/crud/transactions.ts:76 WISE_DIRECTION_MARKER; wise/projection.ts:910. */
  wiseDirectionCi: (d: string) => d.match(/\[source_direction=(IN|OUT)\]\s*$/i)?.[1],
  /** wise/projection.ts:459 (case-sensitive). */
  wiseDirectionCs: (d: string) => /\[source_direction=(IN|OUT)\]\s*$/.exec(d)?.[1],
  /** wise/executor.ts:517 (case-sensitive, nothing after). */
  wiseFeeOutExact: (d: string) => /\[source_direction=OUT\]$/.test(d),
  /** wise/preflight.ts:790, tools/crud/transactions.ts:101 (second replace). */
  withoutDirection: (d: string) => d.replace(/\s*\[source_direction=(?:IN|OUT)\]\s*$/i, ""),
  /** banking/reconciliation/inter-account-matcher.ts:127. */
  withoutDirectionIn: (d: string) => d.replace(/\s*\[source_direction=IN\]\s*$/i, ""),
  /** tools/crud/transactions.ts:101 (first replace). */
  withoutCamtCrud: (d: string) => d.replace(/(?:^|\n)(\[e-arveldaja-mcp:camt\s+[^\]\r\n]+\])\s*$/i, ""),
  /** tools/crud/transactions.ts:75 WISE_IDENTITY_PREFIX. */
  wisePrefixPresent: (d: string) => /^WISE:(?:FEE:)?\S+/i.test(d),
  /** tools/crud/transactions.ts:171,221 (master): the prefix string the marker-preservation check compares. */
  wisePrefixCrud: (d: string) => d.match(/^WISE:(?:FEE:)?\S+/i)?.[0],
  /** wise/projection.ts:439-443 matchWiseLegTag (master), as matchesWiseLegIdentity (projection.ts:546) calls it. */
  wiseLegTagMatch(tag: string, prefix: string): { suffixCurrency: string | undefined } | undefined {
    if (tag === prefix) return { suffixCurrency: undefined };
    const match = tag.startsWith(`${prefix}:`) ? tag.slice(prefix.length + 1).match(/^([A-Z]{3})(?:-\d+)?$/) : null;
    return match ? { suffixCurrency: match[1] } : undefined;
  },
  /** wise/preflight.ts:789, tools/crud/transactions.ts:96 (before trim). */
  withoutWisePrefix: (d: string) => d.replace(/^WISE:(?:FEE:)?\S+\s*/i, ""),
  /** wise/preflight.ts:787-792 stripWisePrefix. */
  stripWisePrefix: (d: string) => d.replace(/^WISE:(?:FEE:)?\S+\s*/i, "").replace(/\s*\[source_direction=(?:IN|OUT)\]\s*$/i, "").trim(),
  /** wise/projection.ts:416 parseWiseTag, wise/executor.ts:424 activityTagKey. */
  lenientWiseTag(d: string) {
    const token = /^\s*WISE:\s*(FEE:\s*)?(\S+)/i.exec(d);
    return token ? { match: token[0], fee: token[1] !== undefined, id: token[2]! } : undefined;
  },
  /** wise/executor.ts:323 reviewedTag. */
  reviewedWiseTagId: (d: string) => /^\s*WISE:\s*(\S+)\s+\[wise_reviewed\](?:\s|$)/i.exec(d)?.[1],
  /** wise/projection.ts:455 otherWiseRegistration. */
  registrationWiseTag(d: string) {
    const tag = /^WISE:(FEE:)?((?:TRANSFER|CARD_TRANSACTION|BANK_DETAILS_PAYMENT_RETURN)-[1-9]\d*)(?::EUR(?:-\d+)?)?(?: |$)/.exec(d);
    return tag ? { fee: tag[1] !== undefined, id: tag[2]! } : undefined;
  },
  /** wise/executor.ts:445 strictOtherWiseTag. */
  strictOtherWiseTag: (d: string) =>
    /^WISE:(?:FEE:)?(?:CARD_TRANSACTION|TRANSFER|BANK_DETAILS_PAYMENT_RETURN)-[1-9]\d{0,18}(?::[A-Z]{3}(?:-\d+)?)? (?:.* )?\[source_direction=(?:IN|OUT)\]$/.test(d),
  /** wise/activity-identity.ts:31-34 reviewedFxOf. */
  reviewedFx(d: string) {
    const match = /^WISE:CARD_TRANSACTION-[1-9]\d* \[wise_reviewed\] fx=([A-Z]{3}):((?:0|[1-9]\d*)\.\d{2}) /.exec(d);
    return match && match[1] !== "EUR" ? { currency: match[1]!, amount: match[2]! } : undefined;
  },
  /** currency-equivalent-check.ts:93 WISE_OPPOSITE_SIDE_RE. */
  wiseOppositeSide(d: string) {
    const match = d.match(/^WISE:\S+[^\n]*?\[(\d+(?:\.\d+)?) ([A-Z]{3}) @ [^\]\n]{1,40}\]/);
    return match ? { amount: match[1]!, currency: match[2]! } : undefined;
  },
  /** bank-transaction-create.ts:11-12 TRAILING_DIRECTION_MARKER. */
  trailingImporterMarker(d: string) {
    const match = d.match(/\s*(?:\[source_direction=(?:IN|OUT)\]|\[e-arveldaja-mcp:camt[^\]\r\n]*\])\s*$/i);
    return match ? { index: match.index!, text: match[0] } : undefined;
  },
  /** bank-transaction-create.ts:57. */
  mentionsCamt: (d: string) => /\[e-arveldaja-mcp:camt/i.test(d),
  /** banking/account-binding-refusal.ts:55. */
  startsWithWiseCi: (d: string) => /^WISE:/i.test(d),
  /** wise/executor.ts:811, wise/projection.ts:1595, :2061, :2066, :2150 (`startsWith("WISE:")`). */
  startsWithWiseCs: (d: string) => d.startsWith("WISE:"),
  /** wise/executor.ts:357 (`key` = the row's conflict key). */
  reviewedDraftPrefix: (d: string, key: string) => d.startsWith("WISE:" + key + " [wise_reviewed]"),
  /** banking/reconciliation/inter-account-matcher.ts:122. */
  mainWiseTagStart: (d: string) => /^WISE:(?!FEE:)\S/i.test(d),
  /** wise/preflight.ts:772. */
  cardTransactionTag: (d: string) => /^WISE:CARD_TRANSACTION-/.test(d),
  /** wise/executor.ts:501, :505, :886 (`first(tx)`). */
  firstSpaceToken: (d: string) => d.split(" ", 1)[0],
  /** wise/projection.ts:414-422 parseWiseTag + :433-436 wiseTag (callers :470, :1595, :2569, counterpart.ts:170, executor.ts:1450). */
  wiseTag(description?: string | null) {
    const token = /^\s*WISE:\s*(FEE:\s*)?(\S+)/i.exec(description ?? "");
    if (!token) return undefined;
    const id = token[2]!;
    const kind = token[1] ? "fee" : "main";
    const tag = "WISE:" + (kind === "fee" ? "FEE:" : "") + id;
    return token[0] === tag ? tag : undefined;
  },
  /** bank-posting-duplicate-guard.ts:273-281 wiseTagIdentity, with wise/projection.ts:439-443 matchWiseLegTag. */
  wiseTagIdentity(tag: string | null | undefined) {
    const matchWiseLegTag = (tagValue: string, prefix: string): { suffixCurrency: string | undefined } | undefined => {
      if (tagValue === prefix) return { suffixCurrency: undefined };
      const match = tagValue.startsWith(`${prefix}:`) ? tagValue.slice(prefix.length + 1).match(/^([A-Z]{3})(?:-\d+)?$/) : null;
      return match ? { suffixCurrency: match[1] } : undefined;
    };
    const value = tag?.trim().split(/\s+/)[0] ?? "";
    const leg = value.startsWith("WISE:FEE:") ? "fee" : value.startsWith("WISE:") ? "main" : undefined;
    if (leg === undefined) return undefined;
    const prefix = leg === "fee" ? "WISE:FEE:" : "WISE:";
    const id = value.slice(prefix.length).split(":")[0] ?? "";
    if (id === "" || matchWiseLegTag(value, `${prefix}${id}`) === undefined) return undefined;
    return { leg, id };
  },
  /** camt/marker-identity.ts:79-85 stripCamtDescriptionMetadata. */
  stripCamtDescriptionMetadata(description: string | undefined): string | undefined {
    if (!description) return undefined;
    const stripped = description.replace(/&#(?:10|x0*a);/gi, "\n")
      .replace(/(?:^|\n)\[e-arveldaja-mcp:camt\s+[^\]\r\n]+\]\s*$/g, "")
      .trim();
    return stripped || undefined;
  },
  /** wise/executor.ts:444 markedWise. */
  mentionsWise: (d: string) => /WISE:/i.test(d),
  /**
   * tools/crud/transactions.ts stripImporterMarkers as of 0.52.1 (refreshed in
   * B2 cleanup): decode `&#10;` first, remove one trailing CAMT line or
   * direction marker per pass, directions via bankTransactionDirection
   * (= signedDirection of the decoded text, mapped).
   */
  stripImporterMarkers(text: string, options: { wisePrefix?: boolean } = {}) {
    const WISE_IDENTITY_PREFIX = /^WISE:(?:FEE:)?\S+/i;
    const WISE_DIRECTION_MARKER = /\[source_direction=(IN|OUT)\]\s*$/i;
    const CAMT_METADATA_MARKER = /(?:^|\n)(\[e-arveldaja-mcp:camt\s+[^\]\r\n]+\])\s*$/i;
    const direction = (description: string): "incoming" | "outgoing" | "unknown" => {
      const source = ORACLES.signedDirection(decode(description));
      return source === "CRDT" || source === "IN" ? "incoming" : source === "DBIT" || source === "OUT" ? "outgoing" : "unknown";
    };
    let stripped = text;
    const markerDirections: Array<"incoming" | "outgoing" | "unknown"> = [];
    for (;;) {
      if (options.wisePrefix && WISE_IDENTITY_PREFIX.test(stripped)) {
        stripped = stripped.replace(/^WISE:(?:FEE:)?\S+\s*/i, "").trim();
        continue;
      }
      const decoded = decode(stripped);
      const camt = CAMT_METADATA_MARKER.test(decoded);
      if (!camt && !WISE_DIRECTION_MARKER.test(decoded)) break;
      stripped = decoded;
      markerDirections.push(direction(stripped));
      stripped = (camt
        ? stripped.replace(CAMT_METADATA_MARKER, "")
        : stripped.replace(/\s*\[source_direction=(?:IN|OUT)\]\s*$/i, "")).trim();
    }
    return { text: stripped, markerDirections };
  },
};
