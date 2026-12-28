// Start in the temporary audit root. Bind only the audit path there before
// importing config, which captures cwd for .env and relative key files.
import "../../dist/audit-log-directory.js";

process.chdir(process.argv[2]);
await import("../../dist/index.js");
