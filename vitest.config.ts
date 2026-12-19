import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

const slow = [
  "src/scenario/**/*.test.ts",
  "src/replay-mutation.test.ts",
  "src/ledger-markers/description-codec.test.ts",
  "src/tools/annual-report.test.ts",
  "src/prompt-tool-surface.test.ts",
  "src/receipt-cent-tolerances.test.ts",
  "src/bank-cent-tolerances.test.ts",
];
const integration = "src/__integration__/**";

// Without a timing cache Vitest sorts by size. The small wrappers of the
// transfer matrix and gap sweep are among the most expensive files.
const priority = [
  "/scenario/bank-transfer-scenarios.",
  "/scenario/window-gap-sweep-pair-", "/scenario/window-gap-sweep-journal.",
  "/scenario/bank-transfer-pair-", "/scenario/window-gap-sweep-other.",
  "/scenario/g1-wise-", "/scenario/transfer-leg-acknowledgement.",
  "/receipt-cent-tolerances.", "/scenario/threshold-probes-receipt-amounts.",
  "/scenario/checker-mutation.", "/replay-mutation.",
];
function rank(file: TestSpecification): number {
  const index = priority.findIndex(part => file.moduleId.includes(part));
  return index < 0 ? priority.length : index;
}

class LongFilesFirst extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    return (await super.sort(files)).sort((a, b) => rank(a) - rank(b));
  }
}

export default defineConfig({
  test: {
    projects: [
      { extends: true, test: { name: "fast", include: ["src/**/*.test.ts"], exclude: [integration, ...slow] } },
      { extends: true, test: { name: "slow", include: slow, exclude: [integration] } },
    ],
    sequence: { sequencer: LongFilesFirst },
    // Per-file temp root (os.tmpdir() points into it, removed after the file),
    // then a per-test global config dir: tests never touch the real ~/.config
    // store and never leave directories in /tmp.
    setupFiles: ["src/__fixtures__/vitest-temp-root.ts", "src/__fixtures__/vitest-isolated-storage.ts"],
    // Files run in parallel on every core, so on a loaded machine the 5 s/10 s
    // defaults turn slow-but-correct tests into flakes.
    // Several agents often run the suite at once in separate worktrees; with
    // one worker per core each, that saturates CPU and RAM. Override with
    // VITEST_MAX_WORKERS (a whole number; Vitest itself parseInt()s the
    // variable, so "50%" would mean 50 workers) when running alone.
    maxWorkers: process.env.VITEST_MAX_WORKERS ?? 4,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
