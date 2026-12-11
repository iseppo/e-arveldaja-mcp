/**
 * One well-shaped VAT number per foreign prefix the reader supports (checksums not valid), and a
 * near miss of the same country that breaks its format (length, a fixed letter or a leading digit).
 */
export const FOREIGN_VAT_EXAMPLES: Readonly<Record<string, { valid: string; nearMiss: string }>> = {
  AD: { valid: "ADF123456A", nearMiss: "ADX123456A" },
  AT: { valid: "ATU12345678", nearMiss: "ATU1234567" },
  BE: { valid: "BE0123456789", nearMiss: "BE12345678" },
  BG: { valid: "BG123456789", nearMiss: "BG12345678" },
  BR: { valid: "BR12345678901234", nearMiss: "BR1234567890123" },
  CH: { valid: "CHE123456789MWST", nearMiss: "CHE12345678" },
  CY: { valid: "CY12345678L", nearMiss: "CY12345678" },
  CZ: { valid: "CZ12345678", nearMiss: "CZ1234567" },
  DE: { valid: "DE123456789", nearMiss: "DE023456789" },
  DK: { valid: "DK12345678", nearMiss: "DK1234567" },
  EL: { valid: "EL123456789", nearMiss: "EL12345678" },
  ES: { valid: "ESA12345678", nearMiss: "ES123456789" },
  EU: { valid: "EU123456789", nearMiss: "EU12345678" },
  FI: { valid: "FI12345678", nearMiss: "FI1234567" },
  FR: { valid: "FR12345678901", nearMiss: "FR1234567890" },
  GB: { valid: "GB123456789", nearMiss: "GB1234567" },
  GR: { valid: "GR123456789", nearMiss: "GR12345678" },
  HR: { valid: "HR12345678901", nearMiss: "HR1234567890" },
  HU: { valid: "HU12345678", nearMiss: "HU1234567" },
  IE: { valid: "IE1234567A", nearMiss: "IE1234567" },
  IT: { valid: "IT12345678901", nearMiss: "IT1234567890" },
  LT: { valid: "LT123456789", nearMiss: "LT1234567890" },
  LU: { valid: "LU12345678", nearMiss: "LU1234567" },
  LV: { valid: "LV12345678901", nearMiss: "LV1234567890" },
  MT: { valid: "MT12345678", nearMiss: "MT02345678" },
  NL: { valid: "NL123456789B01", nearMiss: "NL123456789C01" },
  NO: { valid: "NO123456789MVA", nearMiss: "NO12345678" },
  PL: { valid: "PL1234567890", nearMiss: "PL123456789" },
  PT: { valid: "PT123456789", nearMiss: "PT12345678" },
  RO: { valid: "RO12", nearMiss: "RO0123" },
  RS: { valid: "RS123456789", nearMiss: "RS12345678" },
  RU: { valid: "RU1234567890", nearMiss: "RU12345678901" },
  SE: { valid: "SE123456789001", nearMiss: "SE123456789002" },
  SI: { valid: "SI12345678", nearMiss: "SI02345678" },
  SK: { valid: "SK1234567890", nearMiss: "SK1254567890" },
  XI: { valid: "XI123456789", nearMiss: "XI1234567" },
};

/** The number with a dash after its prefix and a dot inside, as some invoices print it. */
export function punctuateVat(value: string): string {
  const rest = value.slice(2);
  return rest.length > 4 ? `${value.slice(0, 2)}-${rest.slice(0, 3)}.${rest.slice(3)}` : `${value.slice(0, 2)}-${rest}`;
}
