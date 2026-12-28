import { join } from "node:path";

// Bound at server startup. Vitest replaces only this path, keeping the real
// writer, label migrations and cross-process lock together in a temporary tree.
export const LOGS_DIR = join(process.cwd(), "logs");
