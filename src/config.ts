import { assertLocalChangeAllowed, noteLocalChange } from "./invocation-stop.js";
import dotenv from "dotenv";
import { createHash, randomBytes } from "node:crypto";
import { resolve, win32 } from "path";
import { readFileSync, existsSync, statSync, readdirSync, realpathSync, lstatSync, writeFileSync, mkdirSync, chmodSync, renameSync, unlinkSync, openSync, closeSync, fchmodSync, fsyncSync } from "fs";
import { homedir } from "os";
import { exposureForProfile, LEGACY_TOOL_EXPOSURE_ENV_KEYS, parseToolProfile, type ToolProfile } from "./tool-profile.js";
export interface Config {
  apiKeyId: string;
  apiPublicValue: string;
  apiPassword: string;
  baseUrl: string;
}

export interface NamedConfig {
  name: string;
  filePath?: string;
  /** Company name from credential metadata written only after API verification. */
  verifiedCompanyName?: string | null;
  config: Config;
}

export type CredentialStorageScope = "local" | "global";
export type CredentialImportAction = "created" | "appended" | "replaced" | "profile_updated" | "unchanged";

export interface CredentialSetupInfo {
  mode: "setup";
  message: string;
  working_directory: string;
  searched_directories: string[];
  env_vars: string[];
  credential_file_env_var: string;
  credential_file_pattern: string;
  credential_file_directory: string;
  global_config_directory: string;
  global_config_directory_env_var: string;
  global_env_file: string;
  file_format_example: string[];
  next_steps: string[];
}

export interface CredentialVerificationResult {
  companyName: string | null;
  verifiedAt?: string;
}

export interface ImportApiKeyCredentialsOptions {
  apiKeyFile: string;
  storageScope: CredentialStorageScope;
  overwrite?: boolean;
  workingDir?: string;
  globalConfigDir?: string;
  server?: "live" | "demo";
  profile?: Exclude<ToolProfile, "custom">;
  verify: (config: Config) => Promise<CredentialVerificationResult>;
}

export interface ImportApiKeyCredentialsResult {
  envFile: string;
  storageScope: CredentialStorageScope;
  companyName: string | null;
  verifiedAt: string;
  created: boolean;
  action: CredentialImportAction;
  sourceFile: string;
  target: "primary" | `connection_${number}`;
  profile?: Exclude<ToolProfile, "custom">;
  profileWarning?: string;
  legacyExposureKeysRemoved: readonly string[];
}

export interface StoredCredentialSummary {
  target: "primary" | `connection_${number}`;
  name: string;
  server: "live" | "demo";
  /** Masked key id for display only (see maskApiKeyId) — never the raw identifier. */
  apiKeyId: string;
  isDefault: boolean;
}

export interface StoredCredentialInventory {
  storageScope: CredentialStorageScope;
  envFile: string;
  credentials: StoredCredentialSummary[];
}

export interface RemoveStoredCredentialOptions {
  storageScope: CredentialStorageScope;
  target: "primary" | `connection_${number}`;
  workingDir?: string;
  globalConfigDir?: string;
}

export interface RemoveStoredCredentialResult {
  envFile: string;
  storageScope: CredentialStorageScope;
  removedTarget: "primary" | `connection_${number}`;
  remainingCredentials: number;
}

export const NO_API_CREDENTIALS_FOUND_MESSAGE = "No API credentials found.";

const SERVERS = {
  live: "https://rmp-api.rik.ee/v1",
  demo: "https://demo-rmp-api.rik.ee/v1",
} as const;

const APP_CONFIG_DIR_NAME = "e-arveldaja-mcp";
const GLOBAL_ENV_FILE_NAME = ".env";
const CONNECTION_DEFAULTS_FILE_NAME = "connection-defaults.json";
const CWD = process.cwd();
const API_CREDENTIAL_ENV_KEYS = [
  "EARVELDAJA_API_KEY_ID",
  "EARVELDAJA_API_PUBLIC_VALUE",
  "EARVELDAJA_API_PASSWORD",
] as const;
const ENV_CONNECTION_KEY_RE = /^EARVELDAJA_CONNECTION_(\d+)_(SERVER|API_KEY_ID|API_PUBLIC_VALUE|API_PASSWORD)$/;

type CredentialServer = keyof typeof SERVERS;

interface StoredCredentialBlock {
  target: "primary" | `connection_${number}`;
  name: string;
  server: CredentialServer;
  apiKeyId: string;
  apiPublicValue: string;
  apiPassword: string;
}

interface CredentialBlockMetadata {
  companyName?: string | null;
  verifiedAt?: string;
  sourceFile?: string;
}

type CredentialMetadataMap = Partial<Record<"primary" | `connection_${number}`, CredentialBlockMetadata>>;

function getBaseUrl(): string {
  const server = process.env.EARVELDAJA_SERVER || "live";
  return getBaseUrlForServer(server);
}

export function getBaseUrlForServer(server = process.env.EARVELDAJA_SERVER || "live"): string {
  if (!(server in SERVERS)) {
    throw new Error(`Invalid EARVELDAJA_SERVER="${server}". Must be "live" or "demo".`);
  }
  return SERVERS[server as keyof typeof SERVERS];
}

/**
 * Controls which optional tools are registered into `tools/list` (which is
 * loaded into the client context on every session). Disabling a feature group
 * here removes its tools from the list without affecting the rest of the server.
 */
export interface ToolExposureConfig {
  /**
   * Register the Lightyear investment tool group (`book_lightyear_*`,
   * `parse_lightyear_*`, `lightyear_portfolio_summary`). Enabled by default;
   * set `EARVELDAJA_DISABLE_LIGHTYEAR=1` to drop it when the company does not
   * track investments.
   */
  enableLightyear: boolean;
  /**
   * Also register the granular constituent tools whose functionality is fully
   * covered by a merged entry point (`reconcile_bank_transactions`,
   * `process_camt053`, `receipt_batch`, `classify_bank_transactions`,
   * `continue_accounting_workflow`): `reconcile_transactions`,
   * `auto_confirm_exact_matches`, `parse_camt053`, `import_camt053`,
   * `scan_receipt_folder`, `process_receipt_batch`,
   * `classify_unmatched_transactions`, `apply_transaction_classifications`,
   * `prepare_accounting_review_action`, `resolve_accounting_review_item`.
   * Hidden by default to cut the per-session tools/list token cost; the merged
   * tools keep routing to the same handlers internally. Set
   * `EARVELDAJA_EXPOSE_GRANULAR_TOOLS=1` to register them again.
   * (`reconcile_inter_account_transfers` is always registered — the merged
   * tool has no execute mode for inter-account transfers.)
   */
  exposeGranularTools: boolean;
  /**
   * Register the setup/credential-management tools (`import_apikey_credentials`,
   * `list_stored_credentials`, `remove_stored_credentials`) even when the server
   * already has configured connections. They are always registered in setup
   * mode (no connections); once credentials exist they are hidden by default to
   * cut the per-session tools/list cost, since they are only needed when adding
   * or rotating credentials. `get_setup_instructions` is never gated, so the
   * agent can always explain how to add a connection (its payload documents
   * these tools). Set `EARVELDAJA_EXPOSE_SETUP_TOOLS=1` to keep them registered
   * in configured mode too (e.g. to add a second company without a restart).
   */
  exposeSetupTools: boolean;
  /**
   * Register the Estonian tax helper tools (`check_vat_registration_threshold`,
   * `prepare_dividend_package`, `create_owner_expense_reimbursement`,
   * `check_tax_free_limits`, `limited_vat`, `check_foreign_tax_credit`). Enabled by default; set
   * `EARVELDAJA_DISABLE_TAX_TOOLS=1` to drop the group on a lean deployment that
   * never runs VAT-threshold/dividend/reimbursement/tax-free-limit workflows.
   * The statutory tax-rules advisory layer (used by `suggest_booking`) is
   * unaffected — only these user-facing tools are unregistered.
   */
  enableTaxTools: boolean;
  /**
   * Register the reference-data administration tools that create, update, or
   * delete configuration: `create/update/delete_bank_account`,
   * `create/update/delete_invoice_series`, `update_invoice_info`, and the
   * single-record `get_bank_account`/`get_invoice_series` reads (redundant with
   * the always-registered `list_bank_accounts`/`list_invoice_series`). Enabled
   * by default; set `EARVELDAJA_DISABLE_REFERENCE_ADMIN=1` to drop them when the
   * chart of accounts, bank accounts, and invoice series are already set up and
   * managed in the e-arveldaja UI. The `list_*`/`get_invoice_info`/`get_vat_info`
   * reads stay registered so the agent can still inspect the configuration.
   */
  enableReferenceAdmin: boolean;
  /**
   * Register the annual-report / year-end tools (`prepare_year_end_close`,
   * `generate_annual_report_data`, `execute_year_end_close`, `save_annual_report_account_rule`). Enabled by
   * default; set `EARVELDAJA_DISABLE_ANNUAL_REPORT=1` to drop the group for the
   * bulk of the year and re-enable it at closing time.
   */
  enableAnnualReport: boolean;
  /**
   * Register the sales-invoicing side: the sale-invoice tools
   * (`list/get/create/update/delete/confirm/invalidate_sale_invoice`,
   * `get_sale_invoice_delivery_options`, `send_sale_invoice`,
   * `get_sale_invoice_document`, `get_sale_invoice_xml`),
   * `create_recurring_sale_invoices`, and the accounts-receivable report
   * `compute_receivables_aging`. Enabled by default; set
   * `EARVELDAJA_DISABLE_SALES=1` on a purchase-side-only bookkeeping deployment
   * that never issues sale invoices. The accounts-payable report
   * `compute_payables_aging` and the purchase-invoice tools are unaffected.
   */
  enableSales: boolean;
  /**
   * Register the product-catalog tools (`list/get/create/update/deactivate/
   * reactivate/delete_product`). Enabled by default; set
   * `EARVELDAJA_DISABLE_PRODUCTS=1` when the catalog is managed in the
   * e-arveldaja UI. Products are chiefly the sale-invoice line-item catalog
   * (sale items require `products_id`; purchase items key on
   * `cl_purchase_articles_id`, though the purchase item type also accepts an
   * optional `products_id`), so a `DISABLE_SALES` deployment usually sets this
   * too. The flag only unregisters the catalog-management tools — it does not
   * affect creating either invoice type, which take product IDs as data — so it
   * stays independent from `DISABLE_SALES`.
   */
  enableProducts: boolean;
}

/** Every ToolExposureConfig flag, in declaration order. */
export const TOOL_EXPOSURE_KEYS = [
  "enableLightyear",
  "exposeGranularTools",
  "exposeSetupTools",
  "enableTaxTools",
  "enableReferenceAdmin",
  "enableAnnualReport",
  "enableSales",
  "enableProducts",
] as const satisfies ReadonlyArray<keyof ToolExposureConfig>;

// Compile-time exhaustiveness: a new ToolExposureConfig flag must be listed above.
type MissingToolExposureKey = Exclude<keyof ToolExposureConfig, typeof TOOL_EXPOSURE_KEYS[number]>;
const _toolExposureKeysExhaustive: [MissingToolExposureKey] extends [never] ? true : never = true;
void _toolExposureKeysExhaustive;

function envFlagEnabled(value: string | undefined): boolean {
  return value === "1" || value === "true";
}

/**
 * P2 D: the verified-draft document-reading modes (`read` / `verify`) on
 * process_accounting_document. Not a tool-exposure flag: it adds no tool, so the
 * profile stays what it is (guided stays 19 tools). Off by default.
 */
export function documentReadingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlagEnabled(env.EARVELDAJA_DOCUMENT_READING);
}

/** Local 429 log and slowdown (src/rate-limit-diagnostics.ts). Off by default. */
export function rateLimitDiagnosticsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlagEnabled(env.EARVELDAJA_RATE_LIMIT_DIAGNOSTICS);
}

/** Resolve the tool-exposure policy from environment variables. */
export function getToolExposureConfig(env: NodeJS.ProcessEnv = process.env): ToolExposureConfig {
  return {
    enableLightyear: !envFlagEnabled(env.EARVELDAJA_DISABLE_LIGHTYEAR),
    exposeGranularTools: envFlagEnabled(env.EARVELDAJA_EXPOSE_GRANULAR_TOOLS),
    exposeSetupTools: envFlagEnabled(env.EARVELDAJA_EXPOSE_SETUP_TOOLS),
    enableTaxTools: !envFlagEnabled(env.EARVELDAJA_DISABLE_TAX_TOOLS),
    enableReferenceAdmin: !envFlagEnabled(env.EARVELDAJA_DISABLE_REFERENCE_ADMIN),
    enableAnnualReport: !envFlagEnabled(env.EARVELDAJA_DISABLE_ANNUAL_REPORT),
    enableSales: !envFlagEnabled(env.EARVELDAJA_DISABLE_SALES),
    enableProducts: !envFlagEnabled(env.EARVELDAJA_DISABLE_PRODUCTS),
  };
}

export function getToolProfileConfig(env: NodeJS.ProcessEnv = process.env): { profile: ToolProfile; exposure: ToolExposureConfig } {
  const profile = parseToolProfile(env);
  return { profile, exposure: exposureForProfile(profile, getToolExposureConfig(env)) };
}

/**
 * Strip/escape control characters before interpolating a filename into a
 * log line. Filenames legally can contain \n, \r, ANSI escapes, etc.,
 * which would corrupt terminal output or spoof extra log lines.
 */
function escapeForLog(text: string): string {
  // Replace control chars (C0 + DEL + C1 + LINE/PARAGRAPH SEPARATORS) with
  // hex escapes so the raw bytes never reach the terminal unescaped.
  return text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

/**
 * Read-side security gate shared by credential loading and the connection-defaults
 * store: a private file is safe to READ only when it is a real (non-symlink) file,
 * owned by the current user, and NOT accessible by group/others (mode & 0o077 === 0).
 * Any I/O error (incl. ENOENT) → false. `kind` labels the file in warnings.
 */
export function isSecurePrivateFile(filePath: string, kind = "credential file"): boolean {
  try {
    const fileInfo = lstatSync(filePath);
    if (fileInfo.isSymbolicLink()) {
      process.stderr.write(`WARNING: Ignoring symlinked ${kind}: ${escapeForLog(filePath)}\n`);
      return false;
    }

    const stats = statSync(filePath);
    if (!stats.isFile()) {
      process.stderr.write(`WARNING: Ignoring non-file ${kind} path: ${escapeForLog(filePath)}\n`);
      return false;
    }

    if (typeof process.getuid === "function" && stats.uid !== process.getuid()) {
      process.stderr.write(
        `WARNING: Ignoring ${kind} not owned by the current user: ${escapeForLog(filePath)}\n`
      );
      return false;
    }

    if (stats.mode & 0o077) {
      process.stderr.write(
        `WARNING: Ignoring ${escapeForLog(filePath)} because it is accessible by group/others ` +
        `(mode ${(stats.mode & 0o777).toString(8)}). Run: chmod 600 ${escapeForLog(filePath)}\n`
      );
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

function validateCredentialFile(filePath: string): boolean {
  return isSecurePrivateFile(filePath, "credential file");
}

function toUniqueDirs(dirs: string[]): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();

  for (const dir of dirs) {
    const resolvedDir = resolve(dir);
    let dedupeKey = resolvedDir;
    try {
      dedupeKey = realpathSync(resolvedDir);
    } catch {
      // Keep the resolved path if the directory does not exist yet.
    }
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    unique.push(resolvedDir);
  }

  return unique;
}

function getWorkingDirSearchDirs(
  workingDir = CWD,
): string[] {
  return toUniqueDirs([workingDir]);
}

export function getConfigSearchDirs(
  workingDir = CWD,
  globalConfigDir = getGlobalConfigDir(),
): string[] {
  return toUniqueDirs([
    ...getWorkingDirSearchDirs(workingDir),
    globalConfigDir,
  ]);
}

export function getNativeGlobalConfigDir(
  platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  userHome = homedir(),
): string {
  if (platform === "win32") {
    const baseDir = env.APPDATA || win32.resolve(userHome, "AppData", "Roaming");
    return win32.resolve(baseDir, APP_CONFIG_DIR_NAME);
  }

  if (platform === "darwin") {
    return resolve(userHome, "Library", "Application Support", APP_CONFIG_DIR_NAME);
  }

  return resolve(env.XDG_CONFIG_HOME || resolve(userHome, ".config"), APP_CONFIG_DIR_NAME);
}

export function getGlobalConfigDir(): string {
  const configured = process.env.EARVELDAJA_CONFIG_DIR?.trim();
  return configured ? resolve(configured) : getNativeGlobalConfigDir();
}

export function getGlobalEnvFile(globalConfigDir = getGlobalConfigDir()): string {
  return resolve(globalConfigDir, GLOBAL_ENV_FILE_NAME);
}

/** Path to the connection-scoped persisted-defaults store. Lives under the same
 * per-user global config dir credentials use (honors EARVELDAJA_CONFIG_DIR) — NOT
 * the accounting-rules bundle, so it also works under single-file rules mode. */
export function getConnectionDefaultsFile(globalConfigDir = getGlobalConfigDir()): string {
  return resolve(globalConfigDir, CONNECTION_DEFAULTS_FILE_NAME);
}

/**
 * How to reach the credential-import tool when it is not registered. Any
 * explicitly present legacy exposure flag (EARVELDAJA_EXPOSE_SETUP_TOOLS
 * included, whatever its value) makes parseToolProfile normalize the profile to
 * `custom` and ignore EARVELDAJA_PROFILE, so on guided/guided-sales that flag
 * would silently replace the guided surface: recommend env/.env or a temporary
 * EARVELDAJA_PROFILE=full (whose exposure includes the credential tools) instead.
 */
export function credentialImportUnavailableAdvice(toolProfile?: ToolProfile): string {
  if (toolProfile === "guided" || toolProfile === "guided-sales") {
    return `The ${toolProfile} profile does not register the credential-import tools. Add the credentials through the environment variables or a local or shared .env file — no profile change is needed. `
      + `To import an apikey*.txt from a tool call instead, start the MCP server temporarily with EARVELDAJA_PROFILE=full (it includes the credential tools), import, then restart with EARVELDAJA_PROFILE=${toolProfile}. `
      + "Do not set EARVELDAJA_EXPOSE_SETUP_TOOLS for this: setting any legacy exposure flag switches the profile to custom and replaces the guided tool surface.";
  }
  return "This tool surface does not register the credential-import tools. To import an apikey*.txt from a tool call, restart the MCP server with EARVELDAJA_EXPOSE_SETUP_TOOLS=1 "
    + "(setting any legacy exposure flag normalizes the profile to custom: the standard tool set plus the credential tools) or with EARVELDAJA_PROFILE=full; otherwise use the environment variables or a .env file.";
}

/**
 * Setup next steps. The credential-management tools (import_apikey_credentials,
 * list/remove_stored_credentials) are named only when they are registered;
 * otherwise the steps point at the environment variables / .env file plus the
 * profile-correct way to expose the import tool (credentialImportUnavailableAdvice).
 */
export function buildCredentialSetupNextSteps(options: {
  globalConfigDirectory: string;
  globalEnvFile: string;
  credentialToolsAvailable: boolean;
  toolProfile?: ToolProfile;
  readOnlyMode?: boolean;
}): string[] {
  const { globalConfigDirectory, globalEnvFile, credentialToolsAvailable, readOnlyMode } = options;
  return [
    ...(credentialToolsAvailable && !readOnlyMode
      ? [
          "Set the EARVELDAJA_API_KEY_ID, EARVELDAJA_API_PUBLIC_VALUE, and EARVELDAJA_API_PASSWORD environment variables, set EARVELDAJA_API_KEY_FILE to an explicit credential file path, or place apikey*.txt in this folder and run import_apikey_credentials.",
          "If credentials are already stored, import_apikey_credentials can append another stored connection by default, and list_stored_credentials / remove_stored_credentials can inspect or delete stored .env connections.",
        ]
      : [
          "Set the EARVELDAJA_API_KEY_ID, EARVELDAJA_API_PUBLIC_VALUE, and EARVELDAJA_API_PASSWORD environment variables (or put them in the local or shared .env file), or set EARVELDAJA_API_KEY_FILE to an explicit credential file path.",
          readOnlyMode ? "Credential import is disabled in read-only mode." : credentialImportUnavailableAdvice(options.toolProfile),
        ]),
    ...(readOnlyMode ? [] : [
      "If exactly one secure apikey*.txt is present in this folder and the MCP client supports prompts, the server will offer to verify it and save the resulting .env either only for this folder or so it works when you start the MCP server from any folder.",
    ]),
    `Shared config directory (used when you want the configuration available from any folder): ${globalConfigDirectory}. Shared env file: ${globalEnvFile}. Override the directory with EARVELDAJA_CONFIG_DIR if needed.`,
    "Keep secrets in the chosen .env once verified; treat apikey*.txt as an import source, not the long-term store.",
    "After adding credentials, restart the MCP server.",
  ];
}

export function getCredentialSetupInfo(
  workingDir = CWD,
  options: { credentialToolsAvailable?: boolean } = {},
): CredentialSetupInfo {
  const resolvedWorkingDir = resolve(workingDir);
  const globalConfigDirectory = getGlobalConfigDir();
  const searchedDirectories = getConfigSearchDirs(workingDir, globalConfigDirectory);
  const globalEnvFile = getGlobalEnvFile(globalConfigDirectory);

  return {
    mode: "setup",
    message: "No API credentials configured. Server is running in setup mode.",
    working_directory: resolvedWorkingDir,
    searched_directories: searchedDirectories,
    env_vars: [
      "EARVELDAJA_API_KEY_ID",
      "EARVELDAJA_API_PUBLIC_VALUE",
      "EARVELDAJA_API_PASSWORD",
    ],
    credential_file_env_var: "EARVELDAJA_API_KEY_FILE",
    credential_file_pattern: "apikey*.txt",
    credential_file_directory: resolvedWorkingDir,
    global_config_directory: globalConfigDirectory,
    global_config_directory_env_var: "EARVELDAJA_CONFIG_DIR",
    global_env_file: globalEnvFile,
    file_format_example: [
      "ApiKey ID: <your key id>",
      "ApiKey public value: <your public value>",
      "Password: <your password>",
    ],
    next_steps: buildCredentialSetupNextSteps({
      globalConfigDirectory,
      globalEnvFile,
      credentialToolsAvailable: options.credentialToolsAvailable !== false,
    }),
  };
}

/** Check .env file security. Returns true if safe to load. */
function isSecureEnvFile(envPath: string): boolean {
  try {
    const info = lstatSync(envPath);
    if (info.isSymbolicLink()) {
      process.stderr.write(`WARNING: .env file is a symlink, skipping: ${escapeForLog(envPath)}\n`);
      return false;
    }
    if (!info.isFile()) return false;
    if (info.mode & 0o077) {
      process.stderr.write(
        `WARNING: ${escapeForLog(envPath)} is readable by group/others ` +
        `(mode ${(info.mode & 0o777).toString(8)}). Skipping. Run: chmod 600 ${escapeForLog(envPath)}\n`
      );
      return false;
    }
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") {
      return true; // file does not exist yet — let dotenv handle it
    }
    return false; // fail closed on unexpected errors
  }
}

// Test seam: lets a test force chmod to fail so the "preserve bytes on
// hardening failure" path is verifiable. Never set in production.
let chmodEnvHookForTesting: ((path: string, mode: number) => void) | undefined;
export function setEnvChmodHookForTesting(hook?: (path: string, mode: number) => void): void {
  chmodEnvHookForTesting = hook;
}

// Harden an existing regular .env to 0600 IN PLACE before a read-modify-write,
// so an insecure (group/other-readable) file is not silently treated as empty by
// parseEnvFile — which would drop its existing bytes when the merged result is
// written back. This only changes permissions; it never truncates or rewrites
// content, and it aborts (leaving the file untouched) on a symlink/non-regular
// target or when private permissions cannot be established/verified.
function ensurePrivateEnvFile(envPath: string): void {
  if (!existsSync(envPath)) return;
  const info = lstatSync(envPath);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`Refusing unsafe .env target: ${envPath}`);
  }
  if ((info.mode & 0o077) !== 0) {
    try {
      (chmodEnvHookForTesting ?? chmodSync)(envPath, 0o600);
    } catch (error) {
      throw new Error(
        `Could not establish private .env permissions; existing bytes were preserved: ` +
        `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if ((lstatSync(envPath).mode & 0o077) !== 0) {
    throw new Error("Could not verify private .env permissions; existing bytes were preserved");
  }
}

function parseEnvFile(envPath: string): Record<string, string> {
  if (!existsSync(envPath)) return {};
  if (!isSecureEnvFile(envPath)) return {};
  return dotenv.parse(readFileSync(envPath, "utf-8"));
}

function parseEnvMetadata(envPath: string): CredentialMetadataMap {
  if (!existsSync(envPath)) return {};
  if (!isSecureEnvFile(envPath)) return {};
  return parseEnvMetadataFromText(readFileSync(envPath, "utf-8"));
}

function parseEnvMetadataFromText(text: string): CredentialMetadataMap {
  const metadataByTarget: CredentialMetadataMap = {};
  const pendingPrimary: CredentialBlockMetadata = {};
  let currentTarget: "primary" | `connection_${number}` | null = null;

  const ensureTarget = (target: "primary" | `connection_${number}`): CredentialBlockMetadata => {
    const existing = metadataByTarget[target];
    if (existing) return existing;
    const created: CredentialBlockMetadata = {};
    metadataByTarget[target] = created;
    return created;
  };

  const assignMetadata = (field: keyof CredentialBlockMetadata, value: string): void => {
    if (currentTarget) {
      ensureTarget(currentTarget)[field] = value;
    } else {
      pendingPrimary[field] = value;
    }
  };

  const adoptPendingPrimary = (): void => {
    if (!pendingPrimary.companyName && !pendingPrimary.verifiedAt && !pendingPrimary.sourceFile) return;
    metadataByTarget.primary = {
      ...(metadataByTarget.primary ?? {}),
      ...pendingPrimary,
    };
    delete pendingPrimary.companyName;
    delete pendingPrimary.verifiedAt;
    delete pendingPrimary.sourceFile;
  };

  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const defaultMatch = line.match(/^# Default connection\s*$/);
    if (defaultMatch) {
      currentTarget = "primary";
      ensureTarget(currentTarget);
      continue;
    }

    const additionalMatch = line.match(/^# Additional connection (\d+)\s*$/);
    if (additionalMatch) {
      currentTarget = getEnvConnectionTarget(Number(additionalMatch[1]));
      ensureTarget(currentTarget);
      continue;
    }

    const companyMatch = line.match(/^# Company:\s*(.*)$/);
    if (companyMatch) {
      assignMetadata("companyName", companyMatch[1]);
      continue;
    }

    const verifiedAtMatch = line.match(/^# Verified at:\s*(.*)$/);
    if (verifiedAtMatch) {
      assignMetadata("verifiedAt", verifiedAtMatch[1]);
      continue;
    }

    const sourceFileMatch = line.match(/^# Imported from:\s*(.*)$/);
    if (sourceFileMatch) {
      assignMetadata("sourceFile", sourceFileMatch[1]);
      continue;
    }

    if (/^(EARVELDAJA_SERVER|EARVELDAJA_API_KEY_ID|EARVELDAJA_API_PUBLIC_VALUE|EARVELDAJA_API_PASSWORD)=/.test(line)) {
      currentTarget = "primary";
      adoptPendingPrimary();
      continue;
    }

    const extraKeyMatch = line.match(/^EARVELDAJA_CONNECTION_(\d+)_/);
    if (extraKeyMatch) {
      currentTarget = getEnvConnectionTarget(Number(extraKeyMatch[1]));
      ensureTarget(currentTarget);
    }
  }

  return metadataByTarget;
}

function hasAnyApiCredentialEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
): boolean {
  return API_CREDENTIAL_ENV_KEYS.some((key) => Boolean(env[key]));
}

function hasCompleteApiCredentialEnv(env: NodeJS.ProcessEnv | Record<string, string>): boolean {
  return API_CREDENTIAL_ENV_KEYS.every((key) => Boolean(env[key]));
}

function getEnvConnectionKey(slot: number, field: "SERVER" | "API_KEY_ID" | "API_PUBLIC_VALUE" | "API_PASSWORD"): string {
  return `EARVELDAJA_CONNECTION_${slot}_${field}`;
}

function getEnvConnectionTarget(slot: number): `connection_${number}` {
  return `connection_${slot}`;
}

function getStoredCredentialSlot(target: "primary" | `connection_${number}`): number | null {
  if (target === "primary") return null;
  return Number(target.replace("connection_", ""));
}

function parseStoredCredentialTarget(value: string): "primary" | `connection_${number}` {
  if (value === "primary") return value;
  const match = value.match(/^connection_(\d+)$/);
  if (!match) {
    throw new Error(`Invalid stored credential target "${value}". Use "primary" or "connection_N".`);
  }
  return value as `connection_${number}`;
}

function getTargetEnvFile(
  storageScope: CredentialStorageScope,
  options: { workingDir?: string; globalConfigDir?: string } = {},
): string {
  return storageScope === "local"
    ? resolve(options.workingDir ?? CWD, ".env")
    : getGlobalEnvFile(options.globalConfigDir);
}

function normalizeCredentialServer(server: string | undefined): CredentialServer | null {
  if (server === undefined || server === "") return "live";
  return server === "live" || server === "demo" ? server : null;
}

function readStoredCredentialBlocks(
  env: Record<string, string>,
  options: { includePrimary?: boolean; extraNamePrefix?: string; primaryName?: string } = {},
): StoredCredentialBlock[] {
  const blocks: StoredCredentialBlock[] = [];

  if (options.includePrimary !== false && hasCompleteApiCredentialEnv(env)) {
    const server = normalizeCredentialServer(env.EARVELDAJA_SERVER);
    if (server) {
      blocks.push({
        target: "primary",
        name: options.primaryName ?? "env",
        server,
        apiKeyId: env.EARVELDAJA_API_KEY_ID!,
        apiPublicValue: env.EARVELDAJA_API_PUBLIC_VALUE!,
        apiPassword: env.EARVELDAJA_API_PASSWORD!,
      });
    }
  }

  const grouped = new Map<number, Partial<Record<"SERVER" | "API_KEY_ID" | "API_PUBLIC_VALUE" | "API_PASSWORD", string>>>();
  for (const [key, value] of Object.entries(env)) {
    const match = key.match(ENV_CONNECTION_KEY_RE);
    if (!match) continue;

    const slot = Number(match[1]);
    if (!Number.isInteger(slot) || slot <= 0) continue;

    const field = match[2] as "SERVER" | "API_KEY_ID" | "API_PUBLIC_VALUE" | "API_PASSWORD";
    const group = grouped.get(slot) ?? {};
    group[field] = value;
    grouped.set(slot, group);
  }

  const extraNamePrefix = options.extraNamePrefix ?? "env";
  const slots = [...grouped.keys()].sort((a, b) => a - b);
  for (const slot of slots) {
    const group = grouped.get(slot)!;
    if (!group.API_KEY_ID || !group.API_PUBLIC_VALUE || !group.API_PASSWORD) continue;

    const server = normalizeCredentialServer(group.SERVER);
    if (!server) continue;

    blocks.push({
      target: getEnvConnectionTarget(slot),
      name: `${extraNamePrefix}-${slot}`,
      server,
      apiKeyId: group.API_KEY_ID,
      apiPublicValue: group.API_PUBLIC_VALUE,
      apiPassword: group.API_PASSWORD,
    });
  }

  return blocks;
}

function findMatchingStoredCredentialTarget(
  blocks: StoredCredentialBlock[],
  candidate: { server: CredentialServer; apiKeyId: string; apiPublicValue: string; apiPassword: string },
): "primary" | `connection_${number}` | null {
  const match = blocks.find((block) =>
    block.server === candidate.server &&
    block.apiKeyId === candidate.apiKeyId &&
    block.apiPublicValue === candidate.apiPublicValue &&
    block.apiPassword === candidate.apiPassword
  );
  return match?.target ?? null;
}

function findNextConnectionSlot(env: Record<string, string>): number {
  const used = new Set<number>();
  for (const key of Object.keys(env)) {
    const match = key.match(ENV_CONNECTION_KEY_RE);
    if (!match) continue;
    const slot = Number(match[1]);
    if (Number.isInteger(slot) && slot > 0) used.add(slot);
  }

  let slot = 1;
  while (used.has(slot)) slot += 1;
  return slot;
}

function setStoredCredentialBlock(
  env: Record<string, string>,
  target: "primary" | `connection_${number}`,
  values: { server: CredentialServer; apiKeyId: string; apiPublicValue: string; apiPassword: string },
): Record<string, string> {
  const next = { ...env };

  if (target === "primary") {
    next.EARVELDAJA_SERVER = values.server;
    next.EARVELDAJA_API_KEY_ID = values.apiKeyId;
    next.EARVELDAJA_API_PUBLIC_VALUE = values.apiPublicValue;
    next.EARVELDAJA_API_PASSWORD = values.apiPassword;
    return next;
  }

  const slot = getStoredCredentialSlot(target)!;
  next[getEnvConnectionKey(slot, "SERVER")] = values.server;
  next[getEnvConnectionKey(slot, "API_KEY_ID")] = values.apiKeyId;
  next[getEnvConnectionKey(slot, "API_PUBLIC_VALUE")] = values.apiPublicValue;
  next[getEnvConnectionKey(slot, "API_PASSWORD")] = values.apiPassword;
  return next;
}

function removeStoredCredentialBlock(
  env: Record<string, string>,
  target: "primary" | `connection_${number}`,
): Record<string, string> {
  const next = { ...env };

  if (target === "primary") {
    delete next.EARVELDAJA_SERVER;
    delete next.EARVELDAJA_API_KEY_ID;
    delete next.EARVELDAJA_API_PUBLIC_VALUE;
    delete next.EARVELDAJA_API_PASSWORD;
    return next;
  }

  const slot = getStoredCredentialSlot(target)!;
  delete next[getEnvConnectionKey(slot, "SERVER")];
  delete next[getEnvConnectionKey(slot, "API_KEY_ID")];
  delete next[getEnvConnectionKey(slot, "API_PUBLIC_VALUE")];
  delete next[getEnvConnectionKey(slot, "API_PASSWORD")];
  return next;
}

/**
 * Atomic + private (0600) write, shared by every secret/hint file the server
 * persists. Refuses to write through a symlinked target, creates the parent dir
 * 0700, writes content into a 0600 temp in the SAME directory, enforces its mode
 * explicitly, then renames over the target. This guarantees the content is never
 * briefly present in a world-readable (0644) file — as it would be if we wrote
 * into an existing 0644 file and chmod'd AFTER — and a failed permission
 * tightening aborts loudly rather than silently leaving it world-readable.
 *
 * Exported so the connection-defaults store reuses the EXACT same 0600-atomic
 * primitive as the credential .env writer; the two paths must never diverge.
 */
export function writePrivateFile(filePath: string, content: string): void {
  assertLocalChangeAllowed();
  try {
    const info = lstatSync(filePath);
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to write through symlink: ${filePath}`);
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") {
      // File may not exist yet.
    } else if (error instanceof Error) {
      throw error;
    } else {
      throw new Error(`Could not prepare file for writing: ${filePath}`);
    }
    // File may not exist yet.
  }

  mkdirSync(resolve(filePath, ".."), { recursive: true, mode: 0o700 });
  // Unpredictable temp name + O_CREAT|O_EXCL ("wx"): a pre-planted file or
  // symlink at the temp path makes the open FAIL (EEXIST) instead of following
  // it, so the secret can never be written into an attacker-chosen file. The
  // mode is enforced on the open descriptor (fchmod), never via a path lookup.
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(16).toString("hex")}`;
  let created = false;
  try {
    const fd = openSync(tmpPath, "wx", 0o600);
    created = true;
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, filePath);
  } catch (error) {
    // Only remove a temp WE created. unlink never follows symlinks (it removes
    // the link itself), and a pre-existing entry we failed to open is left alone.
    if (created) {
      try { unlinkSync(tmpPath); } catch { /* temp may already be renamed/removed */ }
    }
    throw error;
  }
  noteLocalChange();
}

function writePrivateEnvFile(filePath: string, content: string): void {
  writePrivateFile(filePath, content);
}

export function serializeEnvFile(
  env: Record<string, string>,
  metadataByTarget: CredentialMetadataMap = {},
): string {
  // Credential metadata (company name, source path) can originate from an
  // untrusted source — notably the API verification response's company name.
  // A CR/LF/NUL or other control character embedded in a value would break out
  // of its `# ...` comment line and inject an arbitrary `.env` line (e.g. a
  // forged EARVELDAJA_API_PASSWORD=...), which parseEnvFile would then load as a
  // real credential. Reject any control character (C0, DEL/C1, and the Unicode
  // line/paragraph separators) so a comment can never become more than one line.
  const serializeEnvComment = (label: string, value: string): string => {
    if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(value)) {
      throw new Error(`Credential metadata ${label} contains a control character`);
    }
    return `# ${label}: ${value.trim()}`;
  };
  // Emit the first candidate form that dotenv parses back to EXACTLY `v`.
  // Heuristic quoting corrupted quote-wrapped values (`'abc'` lost its quotes)
  // and a literal backslash-n (it became a real newline inside a
  // double-quoted value), so every candidate is verified by a real
  // dotenv.parse round-trip; a value no form can represent is refused.
  const emitted: Record<string, string> = {};
  const serializeEnvValue = (v: string, key: string): string => {
    const candidates = [
      v,
      `'${v}'`,
      `"${v}"`,
      `\`${v}\``,
      `"${v.replace(/\n/g, "\\n").replace(/\r/g, "\\r")}"`,
    ];
    for (const candidate of candidates) {
      if (dotenv.parse(`${key}=${candidate}\n`)[key] === v) {
        emitted[key] = v;
        return candidate;
      }
    }
    throw new Error(`Cannot serialize the value of ${key} into a .env form that round-trips safely.`);
  };

  const buildMetadataLines = (metadata?: CredentialBlockMetadata): string[] => {
    const lines: string[] = [];
    if (metadata?.companyName) lines.push(serializeEnvComment("Company", metadata.companyName));
    if (metadata?.verifiedAt) lines.push(serializeEnvComment("Verified at", metadata.verifiedAt));
    if (metadata?.sourceFile) lines.push(serializeEnvComment("Imported from", metadata.sourceFile));
    return lines;
  };

  const sections: string[] = [];
  const primary = readStoredCredentialBlocks(env, { includePrimary: true, extraNamePrefix: "env" })
    .find((block) => block.target === "primary");
  const extras = readStoredCredentialBlocks(env, { includePrimary: false, extraNamePrefix: "env" });

  if (primary || extras.length > 0) {
    sections.push("# e-arveldaja credentials");
  }

  if (primary) {
    sections.push([
      "# Default connection",
      ...buildMetadataLines(metadataByTarget.primary),
      `EARVELDAJA_SERVER=${serializeEnvValue(primary.server, "EARVELDAJA_SERVER")}`,
      `EARVELDAJA_API_KEY_ID=${serializeEnvValue(primary.apiKeyId, "EARVELDAJA_API_KEY_ID")}`,
      `EARVELDAJA_API_PUBLIC_VALUE=${serializeEnvValue(primary.apiPublicValue, "EARVELDAJA_API_PUBLIC_VALUE")}`,
      `EARVELDAJA_API_PASSWORD=${serializeEnvValue(primary.apiPassword, "EARVELDAJA_API_PASSWORD")}`,
    ].join("\n"));
  }

  for (const block of extras) {
    const slot = getStoredCredentialSlot(block.target)!;
    sections.push([
      `# Additional connection ${slot}`,
      ...buildMetadataLines(metadataByTarget[block.target]),
      `${getEnvConnectionKey(slot, "SERVER")}=${serializeEnvValue(block.server, getEnvConnectionKey(slot, "SERVER"))}`,
      `${getEnvConnectionKey(slot, "API_KEY_ID")}=${serializeEnvValue(block.apiKeyId, getEnvConnectionKey(slot, "API_KEY_ID"))}`,
      `${getEnvConnectionKey(slot, "API_PUBLIC_VALUE")}=${serializeEnvValue(block.apiPublicValue, getEnvConnectionKey(slot, "API_PUBLIC_VALUE"))}`,
      `${getEnvConnectionKey(slot, "API_PASSWORD")}=${serializeEnvValue(block.apiPassword, getEnvConnectionKey(slot, "API_PASSWORD"))}`,
    ].join("\n"));
  }

  const managedKeys = new Set<string>([
    "EARVELDAJA_SERVER",
    "EARVELDAJA_API_KEY_ID",
    "EARVELDAJA_API_PUBLIC_VALUE",
    "EARVELDAJA_API_PASSWORD",
  ]);
  for (const key of Object.keys(env)) {
    if (ENV_CONNECTION_KEY_RE.test(key)) managedKeys.add(key);
  }

  const otherKeys = Object.keys(env)
    .filter((key) => env[key] && !managedKeys.has(key))
    .sort();

  if (otherKeys.length > 0) {
    sections.push(otherKeys.map((key) => `${key}=${serializeEnvValue(env[key]!, key)}`).join("\n"));
  }

  if (sections.length === 0) return "";
  const serialized = `${sections.join("\n\n")}\n`;
  // Whole-file round-trip gate: the file we are about to write must parse back
  // to exactly the key/value pairs we emitted (no lost, altered, or injected
  // keys). Refuse rather than persist a credential file that loads differently.
  const reparsed = dotenv.parse(serialized);
  const reparsedKeys = Object.keys(reparsed).sort();
  const emittedKeys = Object.keys(emitted).sort();
  if (
    reparsedKeys.length !== emittedKeys.length ||
    reparsedKeys.some((key, i) => key !== emittedKeys[i] || reparsed[key] !== emitted[key])
  ) {
    throw new Error("Refusing to write .env: serialized content does not round-trip through dotenv.");
  }
  return serialized;
}

// Distinguish settings loaded from disk from launcher overrides when
// projecting a restart. Track only profile keys, never credential values.
const dotenvProfileSettings = new Map<string, string>();
const profileKeys = ["EARVELDAJA_PROFILE", ...LEGACY_TOOL_EXPOSURE_ENV_KEYS];

export function loadDotenvFiles(): void {
  const loaded = new Set<string>();
  const explicitServerProvided = process.env.EARVELDAJA_SERVER !== undefined;
  const explicitCredentialFileProvided = Boolean(process.env.EARVELDAJA_API_KEY_FILE?.trim());
  let credentialKeysAlreadyProvided =
    hasCompleteApiCredentialEnv(process.env) || explicitCredentialFileProvided;
  let serverLoadedFromStandaloneFile = false;

  const loadFiles = (envPaths: string[]): void => {
    for (const envPath of envPaths) {
      let dedupeKey = envPath;
      try {
        dedupeKey = realpathSync(envPath);
      } catch {
        // Keep the resolved path if the file does not exist.
      }
      if (loaded.has(dedupeKey)) continue;
      loaded.add(dedupeKey);

      const parsed = parseEnvFile(envPath);
      if (Object.keys(parsed).length === 0) continue;

      const hasAnyCredentialKeys = hasAnyApiCredentialEnv(parsed);
      const hasCompleteCredentialSet = hasCompleteApiCredentialEnv(parsed);
      if (hasAnyCredentialKeys && !hasCompleteCredentialSet) {
        process.stderr.write(
          `WARNING: Ignoring incomplete e-arveldaja credential keys in ${escapeForLog(envPath)}. ` +
          "Provide all EARVELDAJA_API_KEY_* values in the same file.\n"
        );
      }

      for (const [key, value] of Object.entries(parsed)) {
        if (API_CREDENTIAL_ENV_KEYS.includes(key as typeof API_CREDENTIAL_ENV_KEYS[number])) continue;
        if (ENV_CONNECTION_KEY_RE.test(key)) continue;
        if (key === "EARVELDAJA_SERVER") {
          if (explicitServerProvided) continue;
          if (credentialKeysAlreadyProvided) continue;
          if (hasAnyCredentialKeys) continue;
          if (process.env.EARVELDAJA_SERVER === undefined) {
            process.env.EARVELDAJA_SERVER = value;
            serverLoadedFromStandaloneFile = true;
          }
          continue;
        }
        if (process.env[key] === undefined) {
          process.env[key] = value;
          if (profileKeys.includes(key)) dotenvProfileSettings.set(key, value);
        } else if (key === "EARVELDAJA_PROFILE" && value !== process.env[key]) {
          process.stderr.write(`WARNING: EARVELDAJA_PROFILE in ${escapeForLog(envPath)} is overridden by an earlier setting.\n`);
        }
      }

      if (hasCompleteCredentialSet && !credentialKeysAlreadyProvided) {
        for (const key of API_CREDENTIAL_ENV_KEYS) {
          process.env[key] = parsed[key]!;
        }
        if (!explicitServerProvided) {
          if (parsed.EARVELDAJA_SERVER !== undefined) {
            process.env.EARVELDAJA_SERVER = parsed.EARVELDAJA_SERVER;
            serverLoadedFromStandaloneFile = false;
          } else if (serverLoadedFromStandaloneFile) {
            const clearedValue = process.env.EARVELDAJA_SERVER;
            delete process.env.EARVELDAJA_SERVER;
            serverLoadedFromStandaloneFile = false;
            process.stderr.write(
              `WARNING: A standalone EARVELDAJA_SERVER=${escapeForLog(String(clearedValue))} loaded from an earlier .env was cleared ` +
              `because ${escapeForLog(envPath)} supplies a complete credential set without EARVELDAJA_SERVER. ` +
              `Falling back to the default server — re-add EARVELDAJA_SERVER=${escapeForLog(String(clearedValue))} to ${escapeForLog(envPath)} ` +
              "if you meant to pin that server.\n"
            );
          }
        }
        credentialKeysAlreadyProvided = true;
      }
    }
  };

  loadFiles([
    ...getWorkingDirSearchDirs().map((dir) => resolve(dir, ".env")),
    getGlobalEnvFile(),
  ]);
  const legacy = LEGACY_TOOL_EXPOSURE_ENV_KEYS.find(key => process.env[key] !== undefined);
  if (legacy && process.env.EARVELDAJA_PROFILE !== undefined) {
    process.stderr.write(`WARNING: ${legacy} overrides EARVELDAJA_PROFILE. The active tool profile is custom.\n`);
  }
}

export function parseApiKeyFile(filePath: string): { keyId: string; publicValue: string; password: string } | null {
  if (!existsSync(filePath)) return null;

  if (!validateCredentialFile(filePath)) return null;

  const content = readFileSync(filePath, "utf-8");
  const keyIdMatch = content.match(/^ApiKey ID:\s*(.+)$/m);
  const publicValueMatch = content.match(/^ApiKey public value:\s*(.+)$/m);
  const passwordMatch = content.match(/^Password:\s*(.+)$/m);

  if (keyIdMatch?.[1] && publicValueMatch?.[1] && passwordMatch?.[1]) {
    return {
      keyId: keyIdMatch[1].trim(),
      publicValue: publicValueMatch[1].trim(),
      password: passwordMatch[1].trim(),
    };
  }
  return null;
}

export function findImportableApiKeyFiles(workingDir = CWD): string[] {
  let files: string[];
  try {
    files = readdirSync(workingDir).filter((file) => /^apikey.*\.txt$/i.test(file)).sort();
  } catch {
    return [];
  }

  return files
    .map((file) => resolve(workingDir, file))
    .filter((filePath) => parseApiKeyFile(filePath) !== null);
}

/**
 * Atomic all-in-one import kept for the direct-import characterization tests and
 * any non-plan caller. It is now expressed as the same read/verify/project
 * PREVIEW followed by the atomic private COMMIT the plan-gated tool uses, so the
 * two paths cannot diverge. The preview writes nothing; only the commit writes.
 */
export async function importApiKeyCredentials(
  options: ImportApiKeyCredentialsOptions,
): Promise<ImportApiKeyCredentialsResult> {
  const preview = await previewApiKeyCredentialImport(options);
  if (preview.unchanged) return preview.result;
  return commitApiKeyCredentialImport({
    snapshot: preview.snapshot,
    projection: preview.projection,
    workingDir: options.workingDir,
    globalConfigDir: options.globalConfigDir,
  });
}

/**
 * Load all available API configurations from env vars and apikey*.txt files.
 * Env vars and .env are the canonical config sources. apikey*.txt remains a
 * local bootstrap/import source for the current working directory.
 */
export function loadAllConfigs(): NamedConfig[] {
  const baseUrl = getBaseUrl();
  const configs: NamedConfig[] = [];
  const seen = new Set<string>();
  const seenConnections = new Map<string, number>();
  const explicitApiKeyFile = process.env.EARVELDAJA_API_KEY_FILE?.trim();
  const explicitApiKeyConfig = explicitApiKeyFile
    ? parseApiKeyFile(explicitApiKeyFile)
    : null;

  if (explicitApiKeyFile && !explicitApiKeyConfig) {
    throw new Error(
      `EARVELDAJA_API_KEY_FILE points to an unreadable or invalid credential file: ${explicitApiKeyFile}`
    );
  }

  const addConfig = (entry: NamedConfig): void => {
    const connectionKey = `${entry.config.baseUrl}\n${entry.config.apiKeyId}\n${entry.config.apiPublicValue}\n${entry.config.apiPassword}`;
    const existingIndex = seenConnections.get(connectionKey);
    if (existingIndex !== undefined) {
      if (entry.verifiedCompanyName && !configs[existingIndex]!.verifiedCompanyName) {
        configs[existingIndex] = { ...configs[existingIndex]!, verifiedCompanyName: entry.verifiedCompanyName };
      }
      return;
    }
    seenConnections.set(connectionKey, configs.length);
    // Connection names must be unique: the per-call `connection` guard (#61)
    // and EARVELDAJA_DEFAULT_CONNECTION match by exact name, so two distinct
    // credentials sharing a name (e.g. apikey.txt + apikey.TXT, or env-local
    // from two working dirs) would make a name-pinned call ambiguous. Later
    // duplicates get a deterministic `-2`, `-3`, … suffix in load order.
    const usedNames = new Set(configs.map((config) => config.name));
    let name = entry.name;
    for (let suffix = 2; usedNames.has(name); suffix++) name = `${entry.name}-${suffix}`;
    configs.push(name === entry.name ? entry : { ...entry, name });
  };

  // 1. Check specific file from env var first so the explicitly selected
  // credential source becomes the active connection when multiple sources exist.
  if (explicitApiKeyFile && explicitApiKeyConfig) {
    addConfig({
      name: "env-file",
      filePath: explicitApiKeyFile,
      config: {
        apiKeyId: explicitApiKeyConfig.keyId,
        apiPublicValue: explicitApiKeyConfig.publicValue,
        apiPassword: explicitApiKeyConfig.password,
        baseUrl,
      },
    });
    try { seen.add(realpathSync(explicitApiKeyFile)); } catch { /* realpath failed — file may appear as duplicate */ }
  }

  // 2. Check env vars
  const envKeyId = process.env.EARVELDAJA_API_KEY_ID;
  const envPublicValue = process.env.EARVELDAJA_API_PUBLIC_VALUE;
  const envPassword = process.env.EARVELDAJA_API_PASSWORD;
  if (envKeyId && envPublicValue && envPassword) {
    addConfig({
      name: "env",
      config: { apiKeyId: envKeyId, apiPublicValue: envPublicValue, apiPassword: envPassword, baseUrl },
    });
  }

  const envFiles = [
    ...getWorkingDirSearchDirs().map((dir) => ({
      envFile: resolve(dir, ".env"),
      extraNamePrefix: "env-local",
    })),
    {
      envFile: getGlobalEnvFile(),
      extraNamePrefix: "env-global",
    },
  ];
  const seenEnvFiles = new Set<string>();

  for (const candidate of envFiles) {
    let dedupeKey = candidate.envFile;
    try {
      dedupeKey = realpathSync(candidate.envFile);
    } catch {
      // Keep the resolved path if the file does not exist.
    }
    if (seenEnvFiles.has(dedupeKey)) continue;
    seenEnvFiles.add(dedupeKey);

    const parsedEnv = parseEnvFile(candidate.envFile);
    if (Object.keys(parsedEnv).length === 0) continue;

    const storedConnections = readStoredCredentialBlocks(parsedEnv, {
      includePrimary: !explicitApiKeyFile,
      extraNamePrefix: candidate.extraNamePrefix,
      primaryName: candidate.extraNamePrefix,
    });
    const metadata = parseEnvMetadata(candidate.envFile);

    for (const stored of storedConnections) {
      addConfig({
        name: stored.name,
        filePath: candidate.envFile,
        verifiedCompanyName: metadata[stored.target]?.companyName ?? null,
        config: {
          apiKeyId: stored.apiKeyId,
          apiPublicValue: stored.apiPublicValue,
          apiPassword: stored.apiPassword,
          baseUrl: getBaseUrlForServer(stored.server),
        },
      });
    }
  }

  // 3. Scan local credential files only. The global directory is reserved for the canonical .env.
  const searchDirs = getWorkingDirSearchDirs();

  for (const dir of searchDirs) {
    if (!existsSync(dir)) continue;
    let files: string[];
    try {
      files = readdirSync(dir).filter(f => /^apikey.*\.txt$/i.test(f)).sort();
    } catch { continue; }

    for (const file of files) {
      const filePath = resolve(dir, file);
      let realPath: string;
      try { realPath = realpathSync(filePath); } catch { continue; }
      if (seen.has(realPath)) continue;
      seen.add(realPath);

      const parsed = parseApiKeyFile(filePath);
      if (parsed) {
        const name = file.replace(/\.txt$/i, "").trim();
        addConfig({
          name,
          filePath,
          config: { apiKeyId: parsed.keyId, apiPublicValue: parsed.publicValue, apiPassword: parsed.password, baseUrl },
        });
      }
    }
  }

  if (configs.length === 0) {
    throw new Error(
      `${NO_API_CREDENTIALS_FOUND_MESSAGE} ` +
      "Set EARVELDAJA_API_KEY_ID/EARVELDAJA_API_PUBLIC_VALUE/EARVELDAJA_API_PASSWORD " +
      "environment variables, set EARVELDAJA_API_KEY_FILE, or place apikey*.txt in the working directory and run import_apikey_credentials."
    );
  }

  return configs;
}

/**
 * Mask a stored API key id for display. The key id is the cleartext identifier
 * component of the HMAC message (not the secret), but it is still a stable
 * tenant/account identifier that should not be echoed verbatim into MCP output
 * (which may be relayed to and logged by a third-party LLM). We reveal only the
 * first/last few characters so an operator can recognise which block a row
 * refers to; target/name/server/isDefault provide the disambiguation needed for
 * remove_stored_credentials.
 */
export function maskApiKeyId(apiKeyId: string): string {
  if (!apiKeyId) return "";
  if (apiKeyId.length <= 8) {
    return `${apiKeyId.slice(0, 1)}${"*".repeat(Math.max(apiKeyId.length - 1, 3))}`;
  }
  return `${apiKeyId.slice(0, 4)}…${apiKeyId.slice(-4)}`;
}

export function listStoredCredentials(
  options: { workingDir?: string; globalConfigDir?: string } = {},
): StoredCredentialInventory[] {
  const candidates: Array<{ storageScope: CredentialStorageScope; envFile: string; extraNamePrefix: string }> = [
    {
      storageScope: "local",
      envFile: getTargetEnvFile("local", options),
      extraNamePrefix: "env-local",
    },
    {
      storageScope: "global",
      envFile: getTargetEnvFile("global", options),
      extraNamePrefix: "env-global",
    },
  ];

  return candidates
    .map((candidate) => {
      const env = parseEnvFile(candidate.envFile);
      const credentials = readStoredCredentialBlocks(env, {
        includePrimary: true,
        extraNamePrefix: candidate.extraNamePrefix,
      }).map((block, index) => ({
        target: block.target,
        name: block.name,
        server: block.server,
        apiKeyId: maskApiKeyId(block.apiKeyId),
        isDefault: index === 0,
      }));

      return {
        storageScope: candidate.storageScope,
        envFile: candidate.envFile,
        credentials,
      };
    })
    .filter((inventory) => inventory.credentials.length > 0);
}

/**
 * Atomic all-in-one removal kept for the direct-removal characterization tests
 * and any non-plan caller. Expressed as the same read-only PREVIEW + atomic
 * private COMMIT the plan-gated tool uses so the two paths cannot diverge.
 */
export function removeStoredCredential(
  options: RemoveStoredCredentialOptions,
): RemoveStoredCredentialResult {
  const projection = previewRemoveStoredCredential(options);
  return commitRemoveStoredCredential({
    projection,
    workingDir: options.workingDir,
    globalConfigDir: options.globalConfigDir,
  });
}

// --- P18: credential preview/commit split (preview writes NOTHING) ----------
//
// The preview reads the source apikey file, verifies it, and PROJECTS the target
// destination without ever writing. It returns an immutable secret snapshot plus
// a public-safe projection. The commit re-reads the destination, rechecks it has
// not drifted since the review, and only then performs the SAME atomic private
// 0600 write path the direct import always used. No new write path is added.

export interface CredentialImportSecretSnapshot {
  server: "live" | "demo";
  apiKeyId: string;
  apiPublicValue: string;
  apiPassword: string;
}

export interface CredentialImportProjection {
  operation: "import";
  storageScope: CredentialStorageScope;
  sourceFile: string;
  envFile: string;
  server: "live" | "demo";
  overwrite: boolean;
  target: "primary" | `connection_${number}`;
  action: CredentialImportAction;
  companyName: string | null;
  verifiedAt: string;
  /** Display-only masked identifier — never the raw key id. */
  maskedApiKeyId: string;
  destinationExists: boolean;
  /** Read-only content fingerprint of the destination .env, for drift detection. */
  destinationStateToken: string;
  profile?: Exclude<ToolProfile, "custom">;
  profileWarning?: string;
  /** Exact legacy exposure keys that the reviewed named-profile write removes. */
  legacyExposureKeysRemoved: readonly string[];
}

export interface PreviewApiKeyCredentialImportResult {
  projection: CredentialImportProjection;
  /** Raw secret — callers must keep this out of any public output. */
  snapshot: CredentialImportSecretSnapshot;
  /** True when the exact credential is already stored; nothing to persist. */
  unchanged: boolean;
  /** The result the equivalent atomic import would return (echoes company/target). */
  result: ImportApiKeyCredentialsResult;
}

export interface CredentialRemoveProjection {
  operation: "remove";
  storageScope: CredentialStorageScope;
  envFile: string;
  target: "primary" | `connection_${number}`;
  remainingAfter: number;
  destinationExists: boolean;
  destinationStateToken: string;
}

interface EnvProjectionState {
  exists: boolean;
  env: Record<string, string>;
  metadata: CredentialMetadataMap;
  token: string;
}

/**
 * Stable, read-only fingerprint of the destination .env for drift detection.
 * Hashes existence + raw bytes only; a permission-only repair (chmod) leaves the
 * bytes untouched, so the preview token and the pre-write recheck token agree.
 */
function destinationStateToken(exists: boolean, rawBytes: string): string {
  return createHash("sha256")
    .update(exists ? `present\n${rawBytes}` : "absent")
    .digest("hex");
}

/**
 * Read the destination .env WITHOUT modifying it (no chmod, no write) for
 * projection and drift detection. Refuses a symlink / non-regular target with the
 * same message as the write-time guard, so an unsafe target fails fast in preview.
 * Content is parsed from raw bytes regardless of mode: this only reads structure
 * to project a target, it never loads secrets into process.env.
 */
function readEnvProjectionState(envFile: string): EnvProjectionState {
  if (!existsSync(envFile)) {
    return { exists: false, env: {}, metadata: {}, token: destinationStateToken(false, "") };
  }
  const info = lstatSync(envFile);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`Refusing unsafe .env target: ${envFile}`);
  }
  const raw = readFileSync(envFile, "utf-8");
  return {
    exists: true,
    env: dotenv.parse(raw),
    metadata: parseEnvMetadataFromText(raw),
    token: destinationStateToken(true, raw),
  };
}

/** Predict shadowing in this working directory after the reviewed write.
 * The destination will contain the requested profile and no legacy flags.
 * Report only known key names and source labels, never arbitrary values. */
function profileOverrideWarning(
  scope: CredentialStorageScope, profile: ImportApiKeyCredentialsOptions["profile"],
  options: { workingDir?: string; globalConfigDir?: string },
): string | undefined {
  if (!profile) return undefined;
  const local = getTargetEnvFile("local", options);
  const global = getTargetEnvFile("global", options);
  const other = local === global ? {} : parseEnvFile(scope === "local" ? global : local);
  const otherLabel = scope === "local" ? "global .env" : "local .env";
  const launcher = (key: string) => process.env[key] !== dotenvProfileSettings.get(key) ? process.env[key] : undefined;
  for (const key of LEGACY_TOOL_EXPOSURE_ENV_KEYS) {
    const source = launcher(key) !== undefined ? "process environment" : Object.hasOwn(other, key) ? otherLabel : undefined;
    if (source) return `${key} in the ${source} overrides EARVELDAJA_PROFILE. Remove legacy exposure flags there before restarting to use ${profile}.`;
  }
  const explicit = launcher("EARVELDAJA_PROFILE");
  const override = explicit ?? (scope === "global" ? other.EARVELDAJA_PROFILE : undefined);
  if (override !== undefined && (override.trim().toLowerCase() || "standard") !== profile) {
    return `EARVELDAJA_PROFILE in the ${explicit !== undefined ? "process environment" : otherLabel} overrides the requested ${profile} profile. Align that setting before restarting.`;
  }
  return undefined;
}

/**
 * PREVIEW: read the source, verify it, and project the destination target/action
 * against the current .env — WITHOUT writing anything. Preserves the exact
 * verify→destination-read order of the former atomic import.
 */
export async function previewApiKeyCredentialImport(
  options: ImportApiKeyCredentialsOptions,
): Promise<PreviewApiKeyCredentialImportResult> {
  const parsed = parseApiKeyFile(options.apiKeyFile);
  if (!parsed) {
    throw new Error(`Could not read a valid apikey file from ${options.apiKeyFile}`);
  }

  const server = options.server ?? (process.env.EARVELDAJA_SERVER === "demo" ? "demo" : "live");
  const config: Config = {
    apiKeyId: parsed.keyId,
    apiPublicValue: parsed.publicValue,
    apiPassword: parsed.password,
    baseUrl: getBaseUrlForServer(server),
  };
  const verification = await options.verify(config);
  const verifiedAt = verification.verifiedAt ?? new Date().toISOString();

  const targetEnvFile = getTargetEnvFile(options.storageScope, options);
  const state = readEnvProjectionState(targetEnvFile);
  const candidate = {
    server,
    apiKeyId: parsed.keyId,
    apiPublicValue: parsed.publicValue,
    apiPassword: parsed.password,
  };
  const existingBlocks = readStoredCredentialBlocks(state.env, { includePrimary: true, extraNamePrefix: "env" });
  const matchingTarget = findMatchingStoredCredentialTarget(existingBlocks, candidate);
  const existingHasPrimaryCredentials = hasCompleteApiCredentialEnv(state.env);
  const overwrite = options.overwrite === true;

  let target: "primary" | `connection_${number}`;
  let action: CredentialImportAction;
  const legacyExposureKeysRemoved = options.profile === undefined
    ? []
    : LEGACY_TOOL_EXPOSURE_ENV_KEYS.filter((key) => Object.hasOwn(state.env, key));
  const profileNeedsUpdate = options.profile !== undefined && (
    state.env.EARVELDAJA_PROFILE !== options.profile || legacyExposureKeysRemoved.length > 0
  );
  if (matchingTarget && !(overwrite && matchingTarget !== "primary") && profileNeedsUpdate) {
    target = matchingTarget;
    action = "profile_updated";
  } else if (matchingTarget && !(overwrite && matchingTarget !== "primary")) {
    target = matchingTarget;
    action = "unchanged";
  } else if (overwrite || !existingHasPrimaryCredentials) {
    target = "primary";
    action = existingHasPrimaryCredentials ? "replaced" : "created";
  } else {
    target = getEnvConnectionTarget(findNextConnectionSlot(state.env));
    action = "appended";
  }

  const profileWarning = profileOverrideWarning(options.storageScope, options.profile, options);
  const projection: CredentialImportProjection = {
    operation: "import",
    storageScope: options.storageScope,
    sourceFile: options.apiKeyFile,
    envFile: targetEnvFile,
    server,
    overwrite,
    target,
    action,
    companyName: verification.companyName,
    verifiedAt,
    maskedApiKeyId: maskApiKeyId(parsed.keyId),
    destinationExists: state.exists,
    destinationStateToken: state.token,
    ...(profileWarning ? { profileWarning } : {}),
    ...(options.profile ? { profile: options.profile } : {}),
    legacyExposureKeysRemoved,
  };
  const snapshot: CredentialImportSecretSnapshot = {
    server,
    apiKeyId: parsed.keyId,
    apiPublicValue: parsed.publicValue,
    apiPassword: parsed.password,
  };
  const result: ImportApiKeyCredentialsResult = {
    envFile: targetEnvFile,
    storageScope: options.storageScope,
    companyName: verification.companyName,
    verifiedAt,
    created: action === "created",
    action,
    sourceFile: options.apiKeyFile,
    target,
    ...(profileWarning ? { profileWarning } : {}),
    ...(options.profile ? { profile: options.profile } : {}),
    legacyExposureKeysRemoved,
  };
  return { projection, snapshot, unchanged: action === "unchanged", result };
}

/**
 * COMMIT: recheck the destination immediately before the atomic private write and
 * reject on any destination drift, then persist through the SAME
 * ensurePrivateEnvFile → parseEnvFile → writePrivateEnvFile atomic 0600 path.
 */
export function commitApiKeyCredentialImport(args: {
  snapshot: CredentialImportSecretSnapshot;
  projection: CredentialImportProjection;
  workingDir?: string;
  globalConfigDir?: string;
}): ImportApiKeyCredentialsResult {
  // Before anything is touched: tightening the file mode alone would activate old credentials.
  assertLocalChangeAllowed();
  const { snapshot, projection } = args;
  const targetEnvFile = getTargetEnvFile(projection.storageScope, args);
  if (profileOverrideWarning(projection.storageScope, projection.profile, args) !== projection.profileWarning) {
    throw new Error("Profile overrides changed since the reviewed preview. Run the preview again.");
  }

  // Recheck the destination bytes immediately before the atomic RMW. The read is
  // byte-identical across the permission repair below (chmod only), so a matching
  // token proves nothing about the .env changed since the review.
  const preHarden = readEnvProjectionState(targetEnvFile);
  if (preHarden.token !== projection.destinationStateToken) {
    throw new Error("Credential destination changed since the reviewed preview; re-run the preview.");
  }

  // Harden an insecure existing file to 0600 BEFORE reading it, so its bytes are
  // not treated as empty and dropped by the merge/write below.
  ensurePrivateEnvFile(targetEnvFile);
  const existingEnv = parseEnvFile(targetEnvFile);
  const existingMetadata = parseEnvMetadata(targetEnvFile);
  const values = {
    server: snapshot.server,
    apiKeyId: snapshot.apiKeyId,
    apiPublicValue: snapshot.apiPublicValue,
    apiPassword: snapshot.apiPassword,
  };
  const existingHasPrimaryCredentials = hasCompleteApiCredentialEnv(existingEnv);
  const existingBlocks = readStoredCredentialBlocks(existingEnv, { includePrimary: true, extraNamePrefix: "env" });
  const matchingTarget = findMatchingStoredCredentialTarget(existingBlocks, values);
  const currentLegacyExposureKeys = projection.profile === undefined
    ? []
    : LEGACY_TOOL_EXPOSURE_ENV_KEYS.filter((key) => Object.hasOwn(existingEnv, key));
  if (currentLegacyExposureKeys.join("\0") !== projection.legacyExposureKeysRemoved.join("\0")) {
    throw new Error("Credential destination changed since the reviewed preview; re-run the preview.");
  }

  if (projection.action !== "profile_updated" && matchingTarget && !(projection.overwrite && matchingTarget !== "primary")) {
    throw new Error("Credential is already stored; re-run the preview.");
  }

  let mergedEnv = { ...existingEnv };
  const mergedMetadata: CredentialMetadataMap = { ...existingMetadata };
  let action: Exclude<CredentialImportAction, "unchanged">;
  let target: "primary" | `connection_${number}`;

  if (projection.action === "profile_updated") {
    if (!matchingTarget || matchingTarget !== projection.target) {
      throw new Error("Credential destination changed since the reviewed preview; re-run the preview.");
    }
    target = matchingTarget;
    action = "profile_updated";
  } else if (projection.overwrite || !existingHasPrimaryCredentials) {
    target = "primary";
    action = existingHasPrimaryCredentials ? "replaced" : "created";
    mergedEnv = setStoredCredentialBlock(mergedEnv, target, values);
    if (matchingTarget) {
      mergedEnv = removeStoredCredentialBlock(mergedEnv, matchingTarget);
      delete mergedMetadata[matchingTarget];
    }
  } else {
    const slot = findNextConnectionSlot(mergedEnv);
    target = getEnvConnectionTarget(slot);
    action = "appended";
    mergedEnv = setStoredCredentialBlock(mergedEnv, target, values);
  }

  // The freshly re-derived destination must match the reviewed projection.
  if (target !== projection.target || action !== projection.action) {
    throw new Error("Credential destination changed since the reviewed preview; re-run the preview.");
  }

  mergedMetadata[target] = {
    companyName: projection.companyName,
    verifiedAt: projection.verifiedAt,
    sourceFile: projection.sourceFile,
  };

  if (projection.profile) {
    mergedEnv.EARVELDAJA_PROFILE = projection.profile;
    for (const key of projection.legacyExposureKeysRemoved) delete mergedEnv[key];
  }

  writePrivateEnvFile(targetEnvFile, serializeEnvFile(mergedEnv, mergedMetadata));

  return {
    envFile: targetEnvFile,
    storageScope: projection.storageScope,
    companyName: projection.companyName,
    verifiedAt: projection.verifiedAt,
    created: action === "created",
    action,
    sourceFile: projection.sourceFile,
    target,
    ...(projection.profile ? { profile: projection.profile } : {}),
    ...(projection.profileWarning ? { profileWarning: projection.profileWarning } : {}),
    legacyExposureKeysRemoved: projection.legacyExposureKeysRemoved,
  };
}

/**
 * PREVIEW: project a stored-credential removal WITHOUT writing. Throws (as the
 * atomic removal did) when the file/target is absent so the tool can surface a
 * plain error rather than issue an unusable plan.
 */
export function previewRemoveStoredCredential(
  options: RemoveStoredCredentialOptions,
): CredentialRemoveProjection {
  const target = parseStoredCredentialTarget(options.target);
  const envFile = getTargetEnvFile(options.storageScope, options);
  const state = readEnvProjectionState(envFile);
  const existingTargets = new Set(
    readStoredCredentialBlocks(state.env, { includePrimary: true, extraNamePrefix: "env" }).map((block) => block.target),
  );
  if (!existingTargets.has(target)) {
    throw new Error(`Stored credential target "${target}" was not found in ${envFile}.`);
  }
  const updatedEnv = removeStoredCredentialBlock(state.env, target);
  const remainingAfter = readStoredCredentialBlocks(updatedEnv, { includePrimary: true, extraNamePrefix: "env" }).length;
  return {
    operation: "remove",
    storageScope: options.storageScope,
    envFile,
    target,
    remainingAfter,
    destinationExists: state.exists,
    destinationStateToken: state.token,
  };
}

/**
 * COMMIT: recheck the destination immediately before the atomic private write and
 * reject on any drift, then remove the block through the same atomic 0600 path.
 */
export function commitRemoveStoredCredential(args: {
  projection: CredentialRemoveProjection;
  workingDir?: string;
  globalConfigDir?: string;
}): RemoveStoredCredentialResult {
  const { projection } = args;
  const envFile = getTargetEnvFile(projection.storageScope, args);

  const preHarden = readEnvProjectionState(envFile);
  if (preHarden.token !== projection.destinationStateToken) {
    throw new Error("Credential destination changed since the reviewed preview; re-run the preview.");
  }

  ensurePrivateEnvFile(envFile);
  const existingEnv = parseEnvFile(envFile);
  const existingMetadata = parseEnvMetadata(envFile);
  const existingTargets = new Set(
    readStoredCredentialBlocks(existingEnv, { includePrimary: true, extraNamePrefix: "env" }).map((block) => block.target),
  );
  if (!existingTargets.has(projection.target)) {
    throw new Error(`Stored credential target "${projection.target}" was not found in ${envFile}.`);
  }

  const updatedEnv = removeStoredCredentialBlock(existingEnv, projection.target);
  delete existingMetadata[projection.target];
  writePrivateEnvFile(envFile, serializeEnvFile(updatedEnv, existingMetadata));

  const remainingCredentials = readStoredCredentialBlocks(updatedEnv, {
    includePrimary: true,
    extraNamePrefix: "env",
  }).length;

  return {
    envFile,
    storageScope: projection.storageScope,
    removedTarget: projection.target,
    remainingCredentials,
  };
}
