import { relative } from "node:path";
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

// Top 30 by isolated worker CPU (user + system, rounded seconds), 0652b4c0.
// These are weights only. Discovery always comes from Vitest, including new files.
const cpuSeconds = new Map([
  ["src/scenario/bank-transfer-scenarios.test.ts", 71],
  ["src/scenario/window-gap-sweep-journal.test.ts", 49],
  ["src/scenario/window-gap-sweep-pair-lhv.test.ts", 45],
  ["src/scenario/window-gap-sweep-pair-wise.test.ts", 44],
  ["src/scenario/window-gap-sweep-other.test.ts", 40],
  ["src/scenario/bank-transfer-pair-lhv-a-to-lhv-b.test.ts", 39],
  ["src/scenario/bank-transfer-pair-lhv-a-to-wise.test.ts", 39],
  ["src/scenario/bank-transfer-pair-lhv-b-to-lhv-a.test.ts", 38],
  ["src/scenario/g1-wise-already-booked-transfer.test.ts", 36],
  ["src/receipt-cent-tolerances.test.ts", 36],
  ["src/replay-mutation.test.ts", 36],
  ["src/scenario/bank-transfer-pair-wise-to-lhv-a.test.ts", 34],
  ["src/scenario/threshold-probes-receipt-amounts.test.ts", 26],
  ["src/tools/annual-report.test.ts", 20],
  ["src/ledger-markers/description-codec.test.ts", 13],
  ["src/scenario/window-gap-sweep.test.ts", 12],
  ["src/scenario/threshold-probes-money.test.ts", 12],
  ["src/scenario/transfer-leg-acknowledgement.test.ts", 12],
  ["src/scenario/threshold-inventory.test.ts", 11],
  ["src/receipts/batch-operations.test.ts", 11],
  ["src/scenario/checker-mutation.test.ts", 11],
  ["src/camt/cross-source-import.test.ts", 9],
  ["src/tools/accounting-inbox.test.ts", 9],
  ["src/tools/lightyear-investments.test.ts", 8],
  ["src/tools/lightyear-pool-trades.test.ts", 7],
  ["src/receipts/classification-operations.test.ts", 7],
  ["src/tools/owner-expense-deduction-cents.test.ts", 7],
  ["src/architecture-rik-writes.test.ts", 7],
  ["src/internal-mcp-delegation.contract.test.ts", 7],
  ["src/tools/crud-tools.test.ts", 6],
]);

class LongFilesFirst extends BaseSequencer {
  private pathOf(file: TestSpecification) {
    return relative(this.ctx.config.root, file.moduleId).replaceAll("\\", "/");
  }

  override async shard(files: TestSpecification[]) {
    const shard = this.ctx.config.shard;
    if (shard?.count !== 4) return super.shard(files);

    // Same longest-first assignment on every runner, independent of discovery
    // order, absolute checkout path and each runner's local Vitest cache.
    const ranked = files.map(file => {
      const path = this.pathOf(file);
      return { file, path, weight: cpuSeconds.get(path) ?? 1 };
    });
    ranked.sort((a, b) => b.weight - a.weight || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const loads = [0, 0, 0, 0];
    const selected: TestSpecification[] = [];
    for (const { file, weight } of ranked) {
      const lightest = loads.indexOf(Math.min(...loads));
      loads[lightest] = loads[lightest]! + weight;
      if (lightest === shard.index - 1) selected.push(file);
    }
    return selected;
  }

  override async sort(files: TestSpecification[]) {
    const sorted = await super.sort(files);
    if (this.ctx.config.shard?.count !== 4) return sorted.sort((a, b) => rank(a) - rank(b));
    // The two subprocess-heavy suites also need an early start despite low fork CPU.
    const duration = (path: string) => {
      if (path === "src/prompt-tool-surface.test.ts") return 44;
      if (path === "src/server/purchase-pdf-confirm.protocol.test.ts") return 15;
      return cpuSeconds.get(path) ?? 1;
    };
    return sorted.sort((a, b) => duration(this.pathOf(b)) - duration(this.pathOf(a)));
  }
}

// Vitest also reads this variable with parseInt, so "50%" could start 50 workers.
const budget = process.env.VITEST_MAX_WORKERS ?? "4";
if (!/^[1-4]$/.test(budget)) throw new Error("VITEST_MAX_WORKERS must be 1, 2, 3 or 4");

export default defineConfig({
  envDir: false,
  test: {
    projects: [
      { extends: true, test: { name: "fast", include: ["src/**/*.test.ts"], exclude: [integration, ...slow] } },
      { extends: true, test: { name: "slow", include: slow, exclude: [integration] } },
    ],
    sequence: { sequencer: LongFilesFirst },
    // Per-file temp root (os.tmpdir() points into it, removed after the file),
    // then a per-test global config dir: tests never touch the real ~/.config
    // store and never leave directories in /tmp.
    setupFiles: ["src/__fixtures__/vitest-temp-root.ts", "src/__fixtures__/vitest-isolated-storage.ts", "src/__fixtures__/vitest-lightyear-names.ts"],
    maxWorkers: Number(budget),
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
