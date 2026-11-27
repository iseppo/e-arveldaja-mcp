import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, beforeAll } from "vitest";
import { LiteParse, type ParsedPage } from "@llamaindex/liteparse";
import {
  buildLeaderOverlayPdf,
  LEADER_ROWS,
  type LeaderOverlayOptions,
} from "../__fixtures__/document-reading/leader-overlay-pdf.js";
import { cropPng } from "../png-crop.js";
import { parseDocument } from "../document-parser.js";
import { buildReadingPacket } from "../document-reading-packet.js";
import { packetInputFromParse } from "../tools/document-text-hazards.js";

// Real liteparse on generated dot-leader PDFs (F-LITEPARSE-LEADER-OVERLAY):
// the tripwire for the upstream leader bug, and the page geometry the
// blank-leader proof's band crops rely on. Nothing here is skipped.
const SLOW = 180_000;
const DPI = 300;
const textParser = new LiteParse({ ocrEnabled: false, outputFormat: "text", preserveVerySmallText: true, quiet: true });
const renderer = new LiteParse({ ocrEnabled: false, dpi: DPI, quiet: true });

async function firstPage(options: LeaderOverlayOptions): Promise<ParsedPage> {
  const result = await textParser.parse(buildLeaderOverlayPdf(options));
  return result.pages[0]!;
}

describe("dot-leader rows: liteparse tripwire and page geometry", () => {
  let full: ParsedPage;

  beforeAll(async () => {
    full = await firstPage({ variant: "full" });
  }, SLOW);

  // Tripwire: liteparse < 2.21.2 dropped the value after a dot leader (Google Cloud invoices; upstream #622,
  // fixed in #623). The image-crop transcription path that worked around it was removed in 0.43.0; the
  // text_layer_value_lost hold still catches a lost value. If this fails, liteparse lost values again: the
  // documents are held and the owner types them, so check the dependency before anything else.
  it("keeps every leader-row value in full, no_label, label_first and short_leader", async () => {
    const others = await Promise.all((["no_label", "label_first", "short_leader"] as const).map((variant) => firstPage({ variant })));
    for (const row of LEADER_ROWS) {
      for (const page of [full, ...others]) expect(page.text).toContain(row.value);
    }
  }, SLOW);

  // The packet-level tripwire: the labelled variants (Google's pattern is `full`) raise no hold. `no_label` (no
  // label ever drawn) is left out: its values come back glued to the dots ("....example.org"), and the packet
  // conservatively holds a glued cell without a digit; that is the detector's choice, not a lost value.
  it("raises no text_layer_value_lost hold on the production parse of the labelled variants", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "leader-tripwire-")));
    for (const variant of ["full", "label_first", "short_leader"] as const) {
      const path = join(dir, `${variant}.pdf`);
      writeFileSync(path, buildLeaderOverlayPdf({ variant }));
      const parsed = await parseDocument(path);
      const packet = buildReadingPacket(packetInputFromParse(parsed, "a".repeat(64), "tripwire"));
      const codes = packet.holds.map((hold) => hold.code);
      for (const code of ["text_layer_value_lost", "ocr_document"] as const) expect({ variant, held: codes.includes(code) }).toEqual({ variant, held: false });
      // Each value on its own label's line, so swapped rows fail too.
      for (const row of LEADER_ROWS) {
        const line = packet.lines.find((entry) => entry.text.includes(row.label));
        expect({ variant, label: row.label, value: line?.text.includes(row.value) }).toEqual({ variant, label: row.label, value: true });
      }
    }
  }, SLOW);

  it("places items and pixels the same on a page whose MediaBox origin is not zero", async () => {
    const offsetOptions: LeaderOverlayOptions = { mediaBox: [100, 200, 695, 1042] };
    const offset = await firstPage(offsetOptions);
    const round = (n: number) => Math.round(n * 100) / 100;
    const strip = (page: ParsedPage) => page.textItems.map(({ text, x, y, width, height }) =>
      ({ text, x: round(x), y: round(y), width: round(width), height: round(height) }));
    expect(strip(offset)).toEqual(strip(full));
    const [a] = await renderer.screenshot(buildLeaderOverlayPdf({ variant: "full" }), [1]);
    const [b] = await renderer.screenshot(buildLeaderOverlayPdf(offsetOptions), [1]);
    const band = { x: 0, y: 1000, width: a!.width, height: 400 };
    expect((await cropPng(b!.imageBuffer, band)).equals(await cropPng(a!.imageBuffer, band))).toBe(true);
  }, SLOW);
});
