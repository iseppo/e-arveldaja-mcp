import { afterAll, vi } from "vitest";
import { MovementGolden } from "../__fixtures__/scenario-movements.js";
import { LHV_A, LHV_B } from "../__fixtures__/bank-scenario-world.js";
import { definePairMatrix, restoreAllowedPathsAfterEach } from "../__fixtures__/bank-transfer-scenarios.js";

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

restoreAllowedPathsAfterEach();

// The one-pair matrix of the lhvA->lhvB route, split out of bank-transfer-scenarios.test.ts
// (shared code and the reason for the split: __fixtures__/bank-transfer-scenarios.ts).
const golden = new MovementGolden(new URL("./bank-transfer-scenarios.movements.json", import.meta.url));
afterAll(() => golden.flush());

definePairMatrix(golden, LHV_A, LHV_B);
