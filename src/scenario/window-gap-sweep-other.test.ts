import { afterAll, vi } from "vitest";
import { MovementGolden } from "../__fixtures__/scenario-movements.js";
import { defineCellTests, flushExpectedDecisions, crossSourceProbes, manualWiseRowProbes, postingScanProbes, wiseActivityProbes, restoreAllowedPathsAfterEach } from "../__fixtures__/window-gap-sweep-probes.js";

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

restoreAllowedPathsAfterEach();

// The cells of the cross-source, manual Wise row, Wise activity and posting-scan probes (C-F), split out of window-gap-sweep.test.ts
// (the sweep, its probes and the reason for the split: __fixtures__/window-gap-sweep-probes.ts).
// Each cell's per-movement outcome (window-gap-sweep.movements.json), stated before the run;
// the cell test compares it and runs the checker mutants.
const golden = new MovementGolden(new URL("./window-gap-sweep.movements.json", import.meta.url));
afterAll(() => golden.flush());
afterAll(flushExpectedDecisions);

defineCellTests(golden, [...crossSourceProbes, ...manualWiseRowProbes, ...wiseActivityProbes, ...postingScanProbes]);
