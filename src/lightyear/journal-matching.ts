import type { Journal } from "../types/api.js";

/** The live journals that carry a Lightyear reference as their number, as `LY:<ref>` or as the bare reference of early versions and of hand entries. */
export function matchJournalsByRef(
  allJournals: readonly Journal[],
  lookups: ReadonlyArray<{ reference: string; date: string }>,
): Array<{ reference: string; journal: Journal }> {
  if (lookups.length === 0) return [];

  const matches: Array<{ reference: string; journal: Journal }> = [];

  // Two document_number forms:
  // - `LY:{ref}` — our canonical prefix. Collision-free with hand-entered
  //   journals (the `LY:` namespace is ours), so a match is authoritative.
  // - Raw `{ref}` — legacy. Lightyear references use fixed prefixes (OR-, CN-,
  //   DT-, WL-, IN-, RW-) but a hand-entered journal could accidentally use
  //   the same string. Require the journal's effective_date to match the
  //   trade date before treating a raw match as a duplicate. Without the
  //   date cross-check, a pasted broker reference on an unrelated journal
  //   would silently suppress a real import.
  const prefixedTargets = new Set(lookups.map(l => `LY:${l.reference}`));
  // A reference can occur on several rows (and dates); keep every date so a
  // raw-ref journal matches whichever row it was booked for.
  const rawRefToDates = new Map<string, Set<string>>();
  for (const l of lookups) {
    const dates = rawRefToDates.get(l.reference) ?? new Set<string>();
    dates.add(l.date);
    rawRefToDates.set(l.reference, dates);
  }

  for (const journal of allJournals) {
    if (journal.is_deleted) continue;
    if (!journal.document_number) continue;
    const documentNumber = String(journal.document_number).trim();

    if (prefixedTargets.has(documentNumber)) {
      matches.push({ reference: documentNumber.substring(3), journal });
      continue;
    }

    const expectedDates = rawRefToDates.get(documentNumber);
    if (expectedDates !== undefined) {
      // Raw-ref match: require date alignment as a cross-check.
      if (journal.effective_date !== undefined && expectedDates.has(journal.effective_date)) {
        matches.push({ reference: documentNumber, journal });
      }
    }
  }

  return matches;
}
