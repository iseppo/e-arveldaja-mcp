// Only server-generated numeric repair details belong in approval warnings.
// Other extraction notes can contain untrusted document and supplier text.
const repairNote = /^ocr_decimal_shift_(?:gross|net|vat)_\d+(?:\.\d+)?_(?:read_as_\d+(?:\.\d+)?_confirmed_by_net_vat_gross|set_aside_for_labelled_total_\d+(?:\.\d+)?_equal_to_net_plus_vat)$/;

export function decimalShiftNotes(fields?: { extraction_notes?: readonly string[] }): string[] {
  return fields?.extraction_notes?.filter(note => repairNote.test(note)) ?? [];
}

export function decimalShiftWarning(fields?: { extraction_notes?: readonly string[] }) {
  const notes = decimalShiftNotes(fields);
  if (!notes.length) return undefined;
  return {
    code: "ocr_decimal_shift",
    message: `OCR decimal correction. Check the original net, VAT and gross before approval. ${notes.join(", ")}`,
  };
}
