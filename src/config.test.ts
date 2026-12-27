import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { maskApiKeyId, serializeEnvFile } from "./config.js";

const CONFIG_ENV_KEYS = [
  "EARVELDAJA_SERVER",
  "EARVELDAJA_API_KEY_ID",
  "EARVELDAJA_API_PUBLIC_VALUE",
  "EARVELDAJA_API_PASSWORD",
  "EARVELDAJA_API_KEY_FILE",
  "EARVELDAJA_CONFIG_DIR",
  "EARVELDAJA_PROFILE",
] as const;
const CONNECTION_ENV_KEY_RE = /^EARVELDAJA_CONNECTION_\d+_(?:SERVER|API_KEY_ID|API_PUBLIC_VALUE|API_PASSWORD)$/;

const ORIGINAL_CWD = process.cwd();
const ORIGINAL_ENV = Object.fromEntries(CONFIG_ENV_KEYS.map(key => [key, process.env[key]]));
const ORIGINAL_CONNECTION_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => CONNECTION_ENV_KEY_RE.test(key)),
);
let isolatedConfigDir: string | undefined;

function restoreConfigEnv(): void {
  for (const key of CONFIG_ENV_KEYS) {
    const value = ORIGINAL_ENV[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const key of Object.keys(process.env)) {
    if (CONNECTION_ENV_KEY_RE.test(key) && !(key in ORIGINAL_CONNECTION_ENV)) {
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(ORIGINAL_CONNECTION_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

async function importFreshConfig(packageRoot?: string) {
  vi.resetModules();
  vi.doUnmock("./paths.js");
  if (isolatedConfigDir && !process.env.EARVELDAJA_CONFIG_DIR) {
    process.env.EARVELDAJA_CONFIG_DIR = isolatedConfigDir;
  }
  if (packageRoot) {
    vi.doMock("./paths.js", () => ({
      getProjectRoot: () => packageRoot,
    }));
  }
  return import("./config.js");
}

beforeEach(() => {
  for (const key of Object.keys(process.env)) {
    if (CONNECTION_ENV_KEY_RE.test(key)) {
      delete process.env[key];
    }
  }
  isolatedConfigDir = mkdtempSync(join(tmpdir(), "earveldaja-config-test-global-"));
  process.env.EARVELDAJA_CONFIG_DIR = isolatedConfigDir;
});

describe("tool profile config", () => {
  it("keeps the absent-profile default standard and makes full expose every optional group", async () => {
    const { getToolProfileConfig } = await importFreshConfig();
    expect(getToolProfileConfig({} as NodeJS.ProcessEnv).profile).toBe("standard");
    expect(getToolProfileConfig({ EARVELDAJA_PROFILE: "full" } as NodeJS.ProcessEnv)).toEqual({
      profile: "full",
      exposure: {
        enableLightyear: true, exposeGranularTools: true, exposeSetupTools: true,
        enableTaxTools: true, enableReferenceAdmin: true, enableAnnualReport: true,
        enableSales: true, enableProducts: true,
      },
    });
  });

  it("forces custom when any explicit legacy exposure flag is present", async () => {
    const { getToolProfileConfig } = await importFreshConfig();
    expect(getToolProfileConfig({ EARVELDAJA_PROFILE: "guided", EARVELDAJA_DISABLE_SALES: "1" } as NodeJS.ProcessEnv)).toMatchObject({
      profile: "custom", exposure: { enableSales: false },
    });
  });
});

afterEach(() => {
  process.chdir(ORIGINAL_CWD);
  restoreConfigEnv();
  if (isolatedConfigDir) {
    rmSync(isolatedConfigDir, { recursive: true, force: true });
    isolatedConfigDir = undefined;
  }
  vi.doUnmock("./paths.js");
  vi.resetModules();
});

describe("maskApiKeyId", () => {
  it("returns empty string unchanged", () => {
    expect(maskApiKeyId("")).toBe("");
  });

  it("fully masks short ids (<= 8 chars), revealing only the first character", () => {
    expect(maskApiKeyId("key-id")).toBe("k*****");
    expect(maskApiKeyId("ab")).toBe("a***");
    expect(maskApiKeyId("12345678")).toBe("1*******");
  });

  it("reveals first four and last four characters of longer ids", () => {
    expect(maskApiKeyId("first-id-1234567")).toBe("firs…4567");
  });

  it("never echoes the full key id", () => {
    const id = "abcdefghijklmnop";
    expect(maskApiKeyId(id)).not.toContain(id);
  });
});

describe("getConfigSearchDirs", () => {
  it("includes the working directory and global config directory by default", async () => {
    const { getConfigSearchDirs } = await importFreshConfig();

    expect(getConfigSearchDirs("/opt/e-arveldaja-mcp", "/home/test/.config/e-arveldaja-mcp")).toEqual([
      "/opt/e-arveldaja-mcp",
      "/home/test/.config/e-arveldaja-mcp",
    ]);
  });
});

describe("getNativeGlobalConfigDir", () => {
  it("uses XDG config home on linux", async () => {
    const { getNativeGlobalConfigDir } = await importFreshConfig();

    expect(getNativeGlobalConfigDir("linux", { XDG_CONFIG_HOME: "/tmp/xdg" }, "/home/test")).toBe(
      "/tmp/xdg/e-arveldaja-mcp",
    );
  });

  it("uses Application Support on macOS", async () => {
    const { getNativeGlobalConfigDir } = await importFreshConfig();

    expect(getNativeGlobalConfigDir("darwin", {}, "/Users/test")).toBe(
      "/Users/test/Library/Application Support/e-arveldaja-mcp",
    );
  });

  it("uses APPDATA on Windows", async () => {
    const { getNativeGlobalConfigDir } = await importFreshConfig();

    expect(getNativeGlobalConfigDir("win32", { APPDATA: "C:/Users/Test/AppData/Roaming" }, "C:/Users/Test")).toBe(
      "C:\\Users\\Test\\AppData\\Roaming\\e-arveldaja-mcp",
    );
  });
});

describe("loadAllConfigs", () => {
  it("loads apikey files from the current working directory", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "earveldaja-config-"));
    const apiKeyFile = join(tempDir, "apikey.txt");

    process.env.EARVELDAJA_SERVER = "live";
    process.env.EARVELDAJA_API_KEY_ID = "";
    process.env.EARVELDAJA_API_PUBLIC_VALUE = "";
    process.env.EARVELDAJA_API_PASSWORD = "";
    process.env.EARVELDAJA_API_KEY_FILE = "";

    writeFileSync(apiKeyFile, [
      "ApiKey ID: key-id",
      "ApiKey public value: public-value",
      "Password: secret-password",
      "",
    ].join("\n"));
    chmodSync(apiKeyFile, 0o600);

    process.chdir(tempDir);

    try {
      const { loadAllConfigs } = await importFreshConfig();
      const configs = loadAllConfigs();

      expect(configs.length).toBe(1);
      expect(configs[0]!.config.apiKeyId).toBe("key-id");
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("imports a verified apikey file into the native global .env", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "earveldaja-global-bootstrap-"));
    const workDir = join(tempDir, "work");
    const globalDir = join(tempDir, "global");
    const apiKeyFile = join(workDir, "apikey.txt");
    const globalEnvFile = join(globalDir, ".env");

    mkdirSync(workDir, { recursive: true });

    for (const key of CONFIG_ENV_KEYS) {
      delete process.env[key];
    }
    process.env.EARVELDAJA_CONFIG_DIR = globalDir;

    writeFileSync(apiKeyFile, [
      "ApiKey ID: key-id",
      "ApiKey public value: public-value",
      "Password: secret-password",
      "",
    ].join("\n"), { mode: 0o600 });

    process.chdir(workDir);

    try {
      const { importApiKeyCredentials, loadDotenvFiles, loadAllConfigs } = await importFreshConfig(workDir);
      await importApiKeyCredentials({
        apiKeyFile,
        storageScope: "global",
        globalConfigDir: globalDir,
        verify: async () => ({ companyName: "Acme OÜ", verifiedAt: "2026-03-29T12:00:00.000Z" }),
      });
      loadDotenvFiles();
      const configs = loadAllConfigs();

      expect(readFileSync(globalEnvFile, "utf8")).toContain("# Company: Acme OÜ");
      expect(readFileSync(globalEnvFile, "utf8")).toContain("# Verified at: 2026-03-29T12:00:00.000Z");
      expect(readFileSync(globalEnvFile, "utf8")).toContain("EARVELDAJA_API_KEY_ID=key-id");
      expect(readFileSync(globalEnvFile, "utf8")).toContain("EARVELDAJA_API_PUBLIC_VALUE=public-value");
      expect(readFileSync(globalEnvFile, "utf8")).toContain("EARVELDAJA_API_PASSWORD=secret-password");
      expect(process.env.EARVELDAJA_API_KEY_ID).toBe("key-id");
      expect(configs).toHaveLength(1);
      expect(configs[0]!.name).toBe("env");
      expect(configs[0]!.config.apiKeyId).toBe("key-id");
      expect(configs[0]!.verifiedCompanyName).toBe("Acme OÜ");
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("round-trips quoted credential values with dollars, backslashes, hashes, and quotes", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "earveldaja-quoted-creds-"));
    const workDir = join(tempDir, "work");
    const globalDir = join(tempDir, "global");
    const apiKeyFile = join(workDir, "apikey.txt");

    mkdirSync(workDir, { recursive: true });

    for (const key of CONFIG_ENV_KEYS) {
      delete process.env[key];
    }
    process.env.EARVELDAJA_CONFIG_DIR = globalDir;

    const keyId = "id'quote#1";
    const publicValue = 'public"value#x';
    const password = String.raw`pa$$\path#1`;

    writeFileSync(apiKeyFile, [
      `ApiKey ID: ${keyId}`,
      `ApiKey public value: ${publicValue}`,
      `Password: ${password}`,
      "",
    ].join("\n"), { mode: 0o600 });

    process.chdir(workDir);

    try {
      const { importApiKeyCredentials, loadDotenvFiles, loadAllConfigs } = await importFreshConfig(workDir);
      await importApiKeyCredentials({
        apiKeyFile,
        storageScope: "global",
        globalConfigDir: globalDir,
        verify: async () => ({ companyName: "Acme OÜ", verifiedAt: "2026-03-29T12:00:00.000Z" }),
      });
      loadDotenvFiles();
      const configs = loadAllConfigs();

      expect(process.env.EARVELDAJA_API_KEY_ID).toBe(keyId);
      expect(process.env.EARVELDAJA_API_PUBLIC_VALUE).toBe(publicValue);
      expect(process.env.EARVELDAJA_API_PASSWORD).toBe(password);
      expect(configs[0]!.config.apiKeyId).toBe(keyId);
      expect(configs[0]!.config.apiPublicValue).toBe(publicValue);
      expect(configs[0]!.config.apiPassword).toBe(password);
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("does not synthesize a credential set from partial local and shared .env files", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "earveldaja-partial-env-"));
    const workDir = join(tempDir, "work");
    const globalDir = join(tempDir, "global");
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    mkdirSync(workDir, { recursive: true });
    mkdirSync(globalDir, { recursive: true });

    for (const key of CONFIG_ENV_KEYS) {
      delete process.env[key];
    }
    process.env.EARVELDAJA_CONFIG_DIR = globalDir;

    writeFileSync(join(workDir, ".env"), "EARVELDAJA_API_KEY_ID=local-id\n", { mode: 0o600 });
    writeFileSync(join(globalDir, ".env"), [
      "EARVELDAJA_API_PUBLIC_VALUE=global-public",
      "EARVELDAJA_API_PASSWORD=global-secret",
      "",
    ].join("\n"), { mode: 0o600 });

    process.chdir(workDir);

    try {
      const { loadDotenvFiles, loadAllConfigs } = await importFreshConfig(workDir);
      loadDotenvFiles();

      expect(process.env.EARVELDAJA_API_KEY_ID).toBeUndefined();
      expect(process.env.EARVELDAJA_API_PUBLIC_VALUE).toBeUndefined();
      expect(process.env.EARVELDAJA_API_PASSWORD).toBeUndefined();
      expect(() => loadAllConfigs()).toThrowError("No API credentials found");
      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining("Ignoring incomplete e-arveldaja credential keys"));
    } finally {
      stderrSpy.mockRestore();
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("does not let an incomplete local env override the server of a complete shared credential set", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "earveldaja-server-mix-"));
    const workDir = join(tempDir, "work");
    const globalDir = join(tempDir, "global");

    mkdirSync(workDir, { recursive: true });
    mkdirSync(globalDir, { recursive: true });

    for (const key of CONFIG_ENV_KEYS) {
      delete process.env[key];
    }
    process.env.EARVELDAJA_CONFIG_DIR = globalDir;

    writeFileSync(join(workDir, ".env"), [
      "EARVELDAJA_SERVER=demo",
      "EARVELDAJA_API_KEY_ID=local-only",
      "",
    ].join("\n"), { mode: 0o600 });
    writeFileSync(join(globalDir, ".env"), [
      "EARVELDAJA_SERVER=live",
      "EARVELDAJA_API_KEY_ID=global-id",
      "EARVELDAJA_API_PUBLIC_VALUE=global-public",
      "EARVELDAJA_API_PASSWORD=global-secret",
      "",
    ].join("\n"), { mode: 0o600 });

    process.chdir(workDir);

    try {
      const { loadDotenvFiles, loadAllConfigs } = await importFreshConfig(workDir);
      loadDotenvFiles();
      const configs = loadAllConfigs();

      expect(process.env.EARVELDAJA_SERVER).toBe("live");
      expect(configs).toHaveLength(1);
      expect(configs[0]!.config.apiKeyId).toBe("global-id");
      expect(configs[0]!.config.baseUrl).toBe("https://rmp-api.rik.ee/v1");
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("loads distinct local and shared primary .env credential blocks as separate connections", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "earveldaja-dual-primary-env-"));
    const workDir = join(tempDir, "work");
    const globalDir = join(tempDir, "global");

    mkdirSync(workDir, { recursive: true });
    mkdirSync(globalDir, { recursive: true });

    for (const key of CONFIG_ENV_KEYS) {
      delete process.env[key];
    }
    process.env.EARVELDAJA_CONFIG_DIR = globalDir;

    writeFileSync(join(workDir, ".env"), [
      "EARVELDAJA_SERVER=live",
      "EARVELDAJA_API_KEY_ID=local-id",
      "EARVELDAJA_API_PUBLIC_VALUE=local-public",
      "EARVELDAJA_API_PASSWORD=local-secret",
      "",
    ].join("\n"), { mode: 0o600 });
    writeFileSync(join(globalDir, ".env"), [
      "EARVELDAJA_SERVER=demo",
      "EARVELDAJA_API_KEY_ID=global-id",
      "EARVELDAJA_API_PUBLIC_VALUE=global-public",
      "EARVELDAJA_API_PASSWORD=global-secret",
      "",
    ].join("\n"), { mode: 0o600 });

    process.chdir(workDir);

    try {
      const { loadDotenvFiles, loadAllConfigs } = await importFreshConfig(workDir);
      loadDotenvFiles();
      const configs = loadAllConfigs();

      expect(configs).toHaveLength(2);
      expect(configs[0]!.name).toBe("env");
      expect(configs[0]!.config.apiKeyId).toBe("local-id");
      expect(configs[0]!.config.baseUrl).toBe("https://rmp-api.rik.ee/v1");
      expect(configs[1]!.name).toBe("env-global");
      expect(configs[1]!.config.apiKeyId).toBe("global-id");
      expect(configs[1]!.config.baseUrl).toBe("https://demo-rmp-api.rik.ee/v1");
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps connections that only differ by password", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "earveldaja-password-distinct-env-"));
    const workDir = join(tempDir, "work");
    const globalDir = join(tempDir, "global");

    mkdirSync(workDir, { recursive: true });
    mkdirSync(globalDir, { recursive: true });

    for (const key of CONFIG_ENV_KEYS) {
      delete process.env[key];
    }
    process.env.EARVELDAJA_CONFIG_DIR = globalDir;

    writeFileSync(join(workDir, ".env"), [
      "EARVELDAJA_SERVER=live",
      "EARVELDAJA_API_KEY_ID=shared-id",
      "EARVELDAJA_API_PUBLIC_VALUE=shared-public",
      "EARVELDAJA_API_PASSWORD=local-secret",
      "",
    ].join("\n"), { mode: 0o600 });
    writeFileSync(join(globalDir, ".env"), [
      "EARVELDAJA_SERVER=live",
      "EARVELDAJA_API_KEY_ID=shared-id",
      "EARVELDAJA_API_PUBLIC_VALUE=shared-public",
      "EARVELDAJA_API_PASSWORD=global-secret",
      "",
    ].join("\n"), { mode: 0o600 });

    process.chdir(workDir);

    try {
      const { loadDotenvFiles, loadAllConfigs } = await importFreshConfig(workDir);
      loadDotenvFiles();
      const configs = loadAllConfigs();

      expect(configs).toHaveLength(2);
      expect(configs[0]!.name).toBe("env");
      expect(configs[0]!.config.apiPassword).toBe("local-secret");
      expect(configs[1]!.name).toBe("env-global");
      expect(configs[1]!.config.apiPassword).toBe("global-secret");
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("does not let a partial shell credential block a complete env file", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "earveldaja-partial-shell-env-"));
    const workDir = join(tempDir, "work");

    mkdirSync(workDir, { recursive: true });

    for (const key of CONFIG_ENV_KEYS) {
      delete process.env[key];
    }
    process.env.EARVELDAJA_API_KEY_ID = "partial-shell-id";

    writeFileSync(join(workDir, ".env"), [
      "EARVELDAJA_SERVER=live",
      "EARVELDAJA_API_KEY_ID=file-id",
      "EARVELDAJA_API_PUBLIC_VALUE=file-public",
      "EARVELDAJA_API_PASSWORD=file-secret",
      "",
    ].join("\n"), { mode: 0o600 });

    process.chdir(workDir);

    try {
      const { loadDotenvFiles, loadAllConfigs } = await importFreshConfig(workDir);
      loadDotenvFiles();
      const configs = loadAllConfigs();

      expect(process.env.EARVELDAJA_API_KEY_ID).toBe("file-id");
      expect(process.env.EARVELDAJA_API_PUBLIC_VALUE).toBe("file-public");
      expect(process.env.EARVELDAJA_API_PASSWORD).toBe("file-secret");
      expect(configs).toHaveLength(1);
      expect(configs[0]!.config.apiKeyId).toBe("file-id");
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("does not let a local .env override an explicit EARVELDAJA_API_KEY_FILE", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "earveldaja-explicit-file-precedence-"));
    const workDir = join(tempDir, "work");
    const explicitFile = join(tempDir, "explicit-apikey.txt");

    mkdirSync(workDir, { recursive: true });

    for (const key of CONFIG_ENV_KEYS) {
      delete process.env[key];
    }
    process.env.EARVELDAJA_API_KEY_FILE = explicitFile;

    writeFileSync(explicitFile, [
      "ApiKey ID: explicit-id",
      "ApiKey public value: explicit-public",
      "Password: explicit-secret",
      "",
    ].join("\n"), { mode: 0o600 });
    writeFileSync(join(workDir, ".env"), [
      "EARVELDAJA_SERVER=demo",
      "EARVELDAJA_API_KEY_ID=env-id",
      "EARVELDAJA_API_PUBLIC_VALUE=env-public",
      "EARVELDAJA_API_PASSWORD=env-secret",
      "",
    ].join("\n"), { mode: 0o600 });

    process.chdir(workDir);

    try {
      const { loadDotenvFiles, loadAllConfigs } = await importFreshConfig(workDir);
      loadDotenvFiles();
      const configs = loadAllConfigs();

      expect(process.env.EARVELDAJA_API_KEY_ID).toBeUndefined();
      expect(process.env.EARVELDAJA_API_PUBLIC_VALUE).toBeUndefined();
      expect(process.env.EARVELDAJA_API_PASSWORD).toBeUndefined();
      expect(process.env.EARVELDAJA_SERVER).toBeUndefined();
      expect(configs).toHaveLength(1);
      expect(configs[0]!.name).toBe("env-file");
      expect(configs[0]!.config.apiKeyId).toBe("explicit-id");
      expect(configs[0]!.config.baseUrl).toBe("https://rmp-api.rik.ee/v1");
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("fails with a targeted error when EARVELDAJA_API_KEY_FILE is invalid even if a local .env exists", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "earveldaja-invalid-explicit-file-"));
    const workDir = join(tempDir, "work");
    const missingFile = join(tempDir, "missing-apikey.txt");

    mkdirSync(workDir, { recursive: true });

    for (const key of CONFIG_ENV_KEYS) {
      delete process.env[key];
    }
    process.env.EARVELDAJA_API_KEY_FILE = missingFile;

    writeFileSync(join(workDir, ".env"), [
      "EARVELDAJA_API_KEY_ID=env-id",
      "EARVELDAJA_API_PUBLIC_VALUE=env-public",
      "EARVELDAJA_API_PASSWORD=env-secret",
      "",
    ].join("\n"), { mode: 0o600 });

    process.chdir(workDir);

    try {
      const { loadDotenvFiles, loadAllConfigs } = await importFreshConfig(workDir);
      loadDotenvFiles();

      expect(() => loadAllConfigs()).toThrowError(
        `EARVELDAJA_API_KEY_FILE points to an unreadable or invalid credential file: ${missingFile}`
      );
      expect(process.env.EARVELDAJA_API_KEY_ID).toBeUndefined();
      expect(process.env.EARVELDAJA_API_PUBLIC_VALUE).toBeUndefined();
      expect(process.env.EARVELDAJA_API_PASSWORD).toBeUndefined();
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("does not let a standalone .env server override shell-provided credentials", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "earveldaja-shell-server-mix-"));
    const workDir = join(tempDir, "work");

    mkdirSync(workDir, { recursive: true });

    for (const key of CONFIG_ENV_KEYS) {
      delete process.env[key];
    }
    process.env.EARVELDAJA_API_KEY_ID = "shell-id";
    process.env.EARVELDAJA_API_PUBLIC_VALUE = "shell-public";
    process.env.EARVELDAJA_API_PASSWORD = "shell-secret";

    writeFileSync(join(workDir, ".env"), [
      "EARVELDAJA_SERVER=demo",
      "",
    ].join("\n"), { mode: 0o600 });

    process.chdir(workDir);

    try {
      const { loadDotenvFiles, loadAllConfigs } = await importFreshConfig(workDir);
      loadDotenvFiles();
      const configs = loadAllConfigs();

      expect(process.env.EARVELDAJA_SERVER).toBeUndefined();
      expect(configs).toHaveLength(1);
      expect(configs[0]!.name).toBe("env");
      expect(configs[0]!.config.apiKeyId).toBe("shell-id");
      expect(configs[0]!.config.baseUrl).toBe("https://rmp-api.rik.ee/v1");
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("prioritizes an explicit EARVELDAJA_API_KEY_FILE over shell env credentials", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "earveldaja-explicit-file-vs-shell-"));
    const workDir = join(tempDir, "work");
    const explicitFile = join(tempDir, "explicit-apikey.txt");

    mkdirSync(workDir, { recursive: true });

    for (const key of CONFIG_ENV_KEYS) {
      delete process.env[key];
    }
    process.env.EARVELDAJA_API_KEY_ID = "shell-id";
    process.env.EARVELDAJA_API_PUBLIC_VALUE = "shell-public";
    process.env.EARVELDAJA_API_PASSWORD = "shell-secret";
    process.env.EARVELDAJA_API_KEY_FILE = explicitFile;

    writeFileSync(explicitFile, [
      "ApiKey ID: explicit-id",
      "ApiKey public value: explicit-public",
      "Password: explicit-secret",
      "",
    ].join("\n"), { mode: 0o600 });

    process.chdir(workDir);

    try {
      const { loadDotenvFiles, loadAllConfigs } = await importFreshConfig(workDir);
      loadDotenvFiles();
      const configs = loadAllConfigs();

      expect(configs).toHaveLength(2);
      expect(configs[0]!.name).toBe("env-file");
      expect(configs[0]!.config.apiKeyId).toBe("explicit-id");
      expect(configs[1]!.name).toBe("env");
      expect(configs[1]!.config.apiKeyId).toBe("shell-id");
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("imports a verified apikey file into the local working-directory .env", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "earveldaja-local-bootstrap-"));
    const workDir = join(tempDir, "work");
    const apiKeyFile = join(workDir, "apikey.txt");
    const localEnvFile = join(workDir, ".env");

    mkdirSync(workDir, { recursive: true });

    for (const key of CONFIG_ENV_KEYS) {
      delete process.env[key];
    }

    writeFileSync(apiKeyFile, [
      "ApiKey ID: key-id",
      "ApiKey public value: public-value",
      "Password: secret-password",
      "",
    ].join("\n"), { mode: 0o600 });

    process.chdir(workDir);

    try {
      const { importApiKeyCredentials } = await importFreshConfig(workDir);
      const result = await importApiKeyCredentials({
        apiKeyFile,
        storageScope: "local",
        workingDir: workDir,
        verify: async () => ({ companyName: "Beta AS", verifiedAt: "2026-03-29T13:00:00.000Z" }),
      });

      expect(result.envFile).toBe(localEnvFile);
      expect(readFileSync(localEnvFile, "utf8")).toContain("# Company: Beta AS");
      expect(readFileSync(localEnvFile, "utf8")).toContain("EARVELDAJA_SERVER=live");
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("appends additional credentials into indexed .env connection blocks", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "earveldaja-append-bootstrap-"));
    const workDir = join(tempDir, "work");
    const globalDir = join(tempDir, "global");
    const firstApiKeyFile = join(workDir, "apikey-primary.txt");
    const secondApiKeyFile = join(workDir, "apikey-second.txt");
    const globalEnvFile = join(globalDir, ".env");

    mkdirSync(workDir, { recursive: true });

    for (const key of CONFIG_ENV_KEYS) {
      delete process.env[key];
    }
    process.env.EARVELDAJA_CONFIG_DIR = globalDir;

    writeFileSync(firstApiKeyFile, [
      "ApiKey ID: first-id",
      "ApiKey public value: first-public",
      "Password: first-secret",
      "",
    ].join("\n"), { mode: 0o600 });
    writeFileSync(secondApiKeyFile, [
      "ApiKey ID: second-id",
      "ApiKey public value: second-public",
      "Password: second-secret",
      "",
    ].join("\n"), { mode: 0o600 });

    process.chdir(workDir);

    try {
      const { importApiKeyCredentials, loadDotenvFiles, loadAllConfigs } = await importFreshConfig(workDir);
      const first = await importApiKeyCredentials({
        apiKeyFile: firstApiKeyFile,
        storageScope: "global",
        globalConfigDir: globalDir,
        verify: async () => ({ companyName: "Primary OÜ", verifiedAt: "2026-03-29T15:00:00.000Z" }),
      });
      const second = await importApiKeyCredentials({
        apiKeyFile: secondApiKeyFile,
        storageScope: "global",
        globalConfigDir: globalDir,
        verify: async () => ({ companyName: "Second OÜ", verifiedAt: "2026-03-29T15:05:00.000Z" }),
      });
      const beforeRepeatImport = readFileSync(globalEnvFile, "utf8");
      const unchanged = await importApiKeyCredentials({
        apiKeyFile: secondApiKeyFile,
        storageScope: "global",
        globalConfigDir: globalDir,
        verify: async () => ({ companyName: "Second OÜ", verifiedAt: "2026-03-29T15:06:00.000Z" }),
      });

      loadDotenvFiles();
      const configs = loadAllConfigs();
      const envText = readFileSync(globalEnvFile, "utf8");

      expect(first.action).toBe("created");
      expect(first.target).toBe("primary");
      expect(second.action).toBe("appended");
      expect(second.target).toBe("connection_1");
      expect(unchanged.action).toBe("unchanged");
      expect(envText).toBe(beforeRepeatImport);
      expect(envText).toContain("# Company: Primary OÜ");
      expect(envText).toContain("# Verified at: 2026-03-29T15:00:00.000Z");
      expect(envText).toContain(`# Imported from: ${firstApiKeyFile}`);
      expect(envText).toContain("EARVELDAJA_API_KEY_ID=first-id");
      expect(envText).toContain("# Company: Second OÜ");
      expect(envText).toContain("# Verified at: 2026-03-29T15:05:00.000Z");
      expect(envText).toContain(`# Imported from: ${secondApiKeyFile}`);
      expect(envText).toContain("EARVELDAJA_CONNECTION_1_API_KEY_ID=second-id");
      expect(configs).toHaveLength(2);
      expect(configs[0]!.name).toBe("env");
      expect(configs[0]!.config.apiKeyId).toBe("first-id");
      expect(configs[0]!.verifiedCompanyName).toBe("Primary OÜ");
      expect(configs[1]!.name).toBe("env-global-1");
      expect(configs[1]!.config.apiKeyId).toBe("second-id");
      expect(configs[1]!.verifiedCompanyName).toBe("Second OÜ");
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("lists and removes stored credential blocks, leaving appended connections loadable", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "earveldaja-remove-bootstrap-"));
    const workDir = join(tempDir, "work");
    const globalDir = join(tempDir, "global");
    const firstApiKeyFile = join(workDir, "apikey-primary.txt");
    const secondApiKeyFile = join(workDir, "apikey-second.txt");
    const globalEnvFile = join(globalDir, ".env");

    mkdirSync(workDir, { recursive: true });

    for (const key of CONFIG_ENV_KEYS) {
      delete process.env[key];
    }
    process.env.EARVELDAJA_CONFIG_DIR = globalDir;

    writeFileSync(firstApiKeyFile, [
      "ApiKey ID: first-id",
      "ApiKey public value: first-public",
      "Password: first-secret",
      "",
    ].join("\n"), { mode: 0o600 });
    writeFileSync(secondApiKeyFile, [
      "ApiKey ID: second-id",
      "ApiKey public value: second-public",
      "Password: second-secret",
      "",
    ].join("\n"), { mode: 0o600 });

    process.chdir(workDir);

    try {
      const {
        importApiKeyCredentials,
        listStoredCredentials,
        removeStoredCredential,
        loadDotenvFiles,
        loadAllConfigs,
      } = await importFreshConfig(workDir);

      await importApiKeyCredentials({
        apiKeyFile: firstApiKeyFile,
        storageScope: "global",
        globalConfigDir: globalDir,
        verify: async () => ({ companyName: "Primary OÜ", verifiedAt: "2026-03-29T16:00:00.000Z" }),
      });
      await importApiKeyCredentials({
        apiKeyFile: secondApiKeyFile,
        storageScope: "global",
        globalConfigDir: globalDir,
        verify: async () => ({ companyName: "Second OÜ", verifiedAt: "2026-03-29T16:05:00.000Z" }),
      });

      const before = listStoredCredentials();
      expect(before).toHaveLength(1);
      expect(before[0]!.credentials.map((entry) => entry.target)).toEqual(["primary", "connection_1"]);

      const removedExtra = removeStoredCredential({
        storageScope: "global",
        target: "connection_1",
        globalConfigDir: globalDir,
      });
      const afterRemovingExtra = readFileSync(globalEnvFile, "utf8");
      expect(removedExtra.remainingCredentials).toBe(1);
      expect(afterRemovingExtra).not.toContain("EARVELDAJA_CONNECTION_1_API_KEY_ID");
      expect(afterRemovingExtra).toContain("# Company: Primary OÜ");
      expect(afterRemovingExtra).toContain("# Verified at: 2026-03-29T16:00:00.000Z");

      await importApiKeyCredentials({
        apiKeyFile: secondApiKeyFile,
        storageScope: "global",
        globalConfigDir: globalDir,
        verify: async () => ({ companyName: "Second OÜ", verifiedAt: "2026-03-29T16:10:00.000Z" }),
      });
      const removedPrimary = removeStoredCredential({
        storageScope: "global",
        target: "primary",
        globalConfigDir: globalDir,
      });
      const afterRemovingPrimary = readFileSync(globalEnvFile, "utf8");

      expect(removedPrimary.remainingCredentials).toBe(1);
      expect(afterRemovingPrimary).not.toContain("EARVELDAJA_API_KEY_ID=first-id");
      expect(afterRemovingPrimary).toContain("# Company: Second OÜ");
      expect(afterRemovingPrimary).toContain("# Verified at: 2026-03-29T16:10:00.000Z");

      rmSync(firstApiKeyFile, { force: true });
      rmSync(secondApiKeyFile, { force: true });

      for (const key of CONFIG_ENV_KEYS) {
        delete process.env[key];
      }
      process.env.EARVELDAJA_CONFIG_DIR = globalDir;
      loadDotenvFiles();
      const configs = loadAllConfigs();

      expect(configs).toHaveLength(1);
      expect(configs[0]!.name).toBe("env-global-1");
      expect(configs[0]!.config.apiKeyId).toBe("second-id");
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("does not write a .env file when credential verification fails", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "earveldaja-import-verify-fail-"));
    const workDir = join(tempDir, "work");
    const globalDir = join(tempDir, "global");
    const apiKeyFile = join(workDir, "apikey.txt");
    const globalEnvFile = join(globalDir, ".env");

    mkdirSync(workDir, { recursive: true });

    for (const key of CONFIG_ENV_KEYS) {
      delete process.env[key];
    }
    process.env.EARVELDAJA_CONFIG_DIR = globalDir;

    writeFileSync(apiKeyFile, [
      "ApiKey ID: key-id",
      "ApiKey public value: public-value",
      "Password: secret-password",
      "",
    ].join("\n"), { mode: 0o600 });

    process.chdir(workDir);

    try {
      const { importApiKeyCredentials } = await importFreshConfig(workDir);

      await expect(importApiKeyCredentials({
        apiKeyFile,
        storageScope: "global",
        globalConfigDir: globalDir,
        verify: async () => {
          throw new Error("401 Unauthorized");
        },
      })).rejects.toThrow("401 Unauthorized");

      expect(() => readFileSync(globalEnvFile, "utf8")).toThrow();
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("fails instead of reporting success when the target .env is a symlink", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "earveldaja-import-symlink-env-"));
    const workDir = join(tempDir, "work");
    const apiKeyFile = join(workDir, "apikey.txt");
    const actualEnvFile = join(workDir, "actual.env");
    const localEnvFile = join(workDir, ".env");

    mkdirSync(workDir, { recursive: true });

    for (const key of CONFIG_ENV_KEYS) {
      delete process.env[key];
    }

    writeFileSync(apiKeyFile, [
      "ApiKey ID: key-id",
      "ApiKey public value: public-value",
      "Password: secret-password",
      "",
    ].join("\n"), { mode: 0o600 });
    writeFileSync(actualEnvFile, "# original\n", { mode: 0o600 });
    symlinkSync(actualEnvFile, localEnvFile);

    process.chdir(workDir);

    try {
      const { importApiKeyCredentials } = await importFreshConfig(workDir);

      await expect(importApiKeyCredentials({
        apiKeyFile,
        storageScope: "local",
        workingDir: workDir,
        verify: async () => ({ companyName: "Gamma OÜ", verifiedAt: "2026-03-29T14:00:00.000Z" }),
      // The symlinked target is now rejected earlier, by the read-time
      // ensurePrivateEnvFile guard, before any parse or write is attempted.
      })).rejects.toThrow(`Refusing unsafe .env target: ${localEnvFile}`);

      expect(readFileSync(actualEnvFile, "utf8")).toBe("# original\n");
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("does not treat the global config directory as another apikey scan directory", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "earveldaja-global-no-scan-"));
    const workDir = join(tempDir, "work");
    const globalDir = join(tempDir, "global");
    const globalApiKeyFile = join(globalDir, "apikey.txt");

    mkdirSync(workDir, { recursive: true });
    mkdirSync(globalDir, { recursive: true });

    for (const key of CONFIG_ENV_KEYS) {
      delete process.env[key];
    }
    process.env.EARVELDAJA_CONFIG_DIR = globalDir;

    writeFileSync(globalApiKeyFile, [
      "ApiKey ID: key-id",
      "ApiKey public value: public-value",
      "Password: secret-password",
      "",
    ].join("\n"), { mode: 0o600 });

    process.chdir(workDir);

    try {
      const { loadDotenvFiles, loadAllConfigs } = await importFreshConfig(workDir);
      loadDotenvFiles();

      expect(() => loadAllConfigs()).toThrowError("No API credentials found");
      expect(process.env.EARVELDAJA_API_KEY_ID).toBeUndefined();
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("reports setup guidance for the working directory by default", async () => {
    const { getCredentialSetupInfo } = await importFreshConfig();

    process.env.EARVELDAJA_CONFIG_DIR = "/tmp/global-config";
    const info = getCredentialSetupInfo("/tmp/project");

    expect(info.working_directory).toBe("/tmp/project");
    expect(info.credential_file_directory).toBe("/tmp/project");
    expect(info.credential_file_env_var).toBe("EARVELDAJA_API_KEY_FILE");
    expect(info.global_config_directory).toBe("/tmp/global-config");
    expect(info.global_env_file).toBe("/tmp/global-config/.env");
    expect(info.searched_directories).toEqual(["/tmp/project", "/tmp/global-config"]);
    expect(info.next_steps[0]).toContain("this folder");
    expect(info.next_steps[0]).toContain("import_apikey_credentials");
    expect(info.next_steps[1]).toContain("append another stored connection");
    expect(info.next_steps[1]).toContain("remove_stored_credentials");
    expect(info.next_steps[2]).toContain("secure apikey*.txt");
    expect(info.next_steps[2]).toContain("any folder");
    expect(info.next_steps[3]).toContain("Shared config directory");
  });

  it("rejects API key files that are group-readable", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "earveldaja-config-perms-"));
    const apiKeyFile = join(tempDir, "apikey.txt");
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    process.env.EARVELDAJA_SERVER = "live";
    process.env.EARVELDAJA_API_KEY_ID = "";
    process.env.EARVELDAJA_API_PUBLIC_VALUE = "";
    process.env.EARVELDAJA_API_PASSWORD = "";
    process.env.EARVELDAJA_API_KEY_FILE = "";

    writeFileSync(apiKeyFile, [
      "ApiKey ID: key-id",
      "ApiKey public value: public-value",
      "Password: secret-password",
      "",
    ].join("\n"));
    chmodSync(apiKeyFile, 0o640);

    process.chdir(tempDir);

    try {
      const { loadAllConfigs } = await importFreshConfig();
      expect(() => loadAllConfigs()).toThrowError("No API credentials found");

      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining("accessible by group/others"));
      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining("chmod 600"));
    } finally {
      stderrSpy.mockRestore();
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("does not warn when the API key file is owner-only", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "earveldaja-config-private-"));
    const apiKeyFile = join(tempDir, "apikey.txt");
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    process.env.EARVELDAJA_SERVER = "live";
    process.env.EARVELDAJA_API_KEY_ID = "";
    process.env.EARVELDAJA_API_PUBLIC_VALUE = "";
    process.env.EARVELDAJA_API_PASSWORD = "";
    process.env.EARVELDAJA_API_KEY_FILE = "";

    writeFileSync(apiKeyFile, [
      "ApiKey ID: key-id",
      "ApiKey public value: public-value",
      "Password: secret-password",
      "",
    ].join("\n"));
    chmodSync(apiKeyFile, 0o600);

    process.chdir(tempDir);

    try {
      const { loadAllConfigs } = await importFreshConfig();
      loadAllConfigs();

      expect(stderrSpy).not.toHaveBeenCalled();
    } finally {
      stderrSpy.mockRestore();
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects symlinked API key files from EARVELDAJA_API_KEY_FILE", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "earveldaja-config-symlink-"));
    const actualFile = join(tempDir, "actual-apikey.txt");
    const symlinkFile = join(tempDir, "apikey.txt");
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    process.env.EARVELDAJA_SERVER = "live";
    process.env.EARVELDAJA_API_KEY_ID = "";
    process.env.EARVELDAJA_API_PUBLIC_VALUE = "";
    process.env.EARVELDAJA_API_PASSWORD = "";
    process.env.EARVELDAJA_API_KEY_FILE = symlinkFile;

    writeFileSync(actualFile, [
      "ApiKey ID: key-id",
      "ApiKey public value: public-value",
      "Password: secret-password",
      "",
    ].join("\n"));
    chmodSync(actualFile, 0o600);
    symlinkSync(actualFile, symlinkFile);
    process.chdir(tempDir);

    try {
      const { loadAllConfigs } = await importFreshConfig(tempDir);
      expect(() => loadAllConfigs()).toThrowError(
        `EARVELDAJA_API_KEY_FILE points to an unreadable or invalid credential file: ${symlinkFile}`
      );

      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining("Ignoring symlinked credential file"));
    } finally {
      stderrSpy.mockRestore();
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("importApiKeyCredentials .env preservation (M28)", () => {
  const verifyStub = async () => ({ companyName: "Acme OÜ", verifiedAt: "2026-07-18T10:00:00.000Z" });

  function setup() {
    const tempDir = mkdtempSync(join(tmpdir(), "earveldaja-m28-"));
    const workDir = join(tempDir, "work");
    const globalDir = join(tempDir, "global");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(globalDir, { recursive: true });
    const apiKeyFile = join(workDir, "apikey.txt");
    writeFileSync(apiKeyFile, [
      "ApiKey ID: key-id",
      "ApiKey public value: public-value",
      "Password: secret-password",
      "",
    ].join("\n"), { mode: 0o600 });
    const envFile = join(globalDir, ".env");
    writeFileSync(envFile, "KEEP=value\n");
    // A restrictive umask can turn a requested 0644 into 0600 at creation.
    chmodSync(envFile, 0o644);
    for (const key of CONFIG_ENV_KEYS) delete process.env[key];
    process.env.EARVELDAJA_CONFIG_DIR = globalDir;
    return { tempDir, workDir, globalDir, apiKeyFile, envFile };
  }

  it("hardens an insecure regular env to 0600 without discarding existing bytes", async () => {
    const { tempDir, workDir, globalDir, apiKeyFile, envFile } = setup();
    process.chdir(workDir);
    try {
      const { importApiKeyCredentials } = await importFreshConfig(workDir);
      await importApiKeyCredentials({ apiKeyFile, storageScope: "global", globalConfigDir: globalDir, verify: verifyStub });

      const content = readFileSync(envFile, "utf8");
      // Pre-existing unrelated bytes survive alongside the new credential block.
      expect(content).toContain("KEEP=value");
      expect(content).toContain("EARVELDAJA_API_KEY_ID=key-id");
      // The insecure file was hardened in place, not left world-readable.
      expect(statSync(envFile).mode & 0o777).toBe(0o600);
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("preserves bytes and writes nothing when permission hardening fails", async () => {
    const { tempDir, workDir, globalDir, apiKeyFile, envFile } = setup();
    process.chdir(workDir);
    try {
      const cfg = await importFreshConfig(workDir);
      cfg.setEnvChmodHookForTesting(() => { throw new Error("denied"); });

      await expect(
        cfg.importApiKeyCredentials({ apiKeyFile, storageScope: "global", globalConfigDir: globalDir, verify: verifyStub }),
      ).rejects.toThrow(/private \.env permissions/i);

      // Aborted before any write: original bytes intact and the secret never landed.
      expect(readFileSync(envFile, "utf8")).toBe("KEEP=value\n");
      expect(readFileSync(envFile, "utf8")).not.toContain("secret-password");
      cfg.setEnvChmodHookForTesting(undefined);
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("serializeEnvFile credential metadata (M27)", () => {
  const primaryEnv = {
    EARVELDAJA_SERVER: "live",
    EARVELDAJA_API_KEY_ID: "kid",
    EARVELDAJA_API_PUBLIC_VALUE: "pub",
    EARVELDAJA_API_PASSWORD: "pw",
  };

  it.each([
    "Acme\nEARVELDAJA_API_PASSWORD=attacker", // LF injects a forged credential line
    "source\r\nKEY=x",                        // CRLF
    "bad\u0000name",                          // NUL
    "line\u2028sep",                          // Unicode line separator
    "tab\tname",                              // C0 control (tab)
  ])("rejects control characters in credential metadata: %j", (value) => {
    // companyName is the realistic vector (from the API verification response).
    expect(() => serializeEnvFile(primaryEnv, { primary: { companyName: value } }))
      .toThrow(/credential metadata.*control character/i);
    // sourceFile is validated the same way.
    expect(() => serializeEnvFile(primaryEnv, { primary: { sourceFile: value } }))
      .toThrow(/credential metadata.*control character/i);
  });

  it("keeps legitimate Unicode and path metadata on a single comment line", () => {
    const out = serializeEnvFile(primaryEnv, {
      primary: {
        companyName: "Õäö Kaubandus OÜ",
        verifiedAt: "2026-07-18T10:00:00Z",
        sourceFile: "/home/x/apikey (1).txt",
      },
    });
    expect(out).toContain("# Company: Õäö Kaubandus OÜ");
    expect(out).toContain("# Verified at: 2026-07-18T10:00:00Z");
    expect(out).toContain("# Imported from: /home/x/apikey (1).txt");
    // Exactly one Company comment line — no injected extra lines.
    expect(out.match(/^# Company:/gm) ?? []).toHaveLength(1);
    // Exactly one password line: metadata could not forge a second credential.
    expect(out.match(/^EARVELDAJA_API_PASSWORD=/gm) ?? []).toHaveLength(1);
  });
});

describe("credential preview/commit split (P18)", () => {
  const VERIFY = async () => ({ companyName: "Preview OÜ", verifiedAt: "2026-03-29T15:00:00.000Z" });

  function makeWorkDir(): { tempDir: string; workDir: string; apiKeyFile: string; localEnvFile: string } {
    const tempDir = mkdtempSync(join(tmpdir(), "earveldaja-preview-commit-"));
    const workDir = join(tempDir, "work");
    mkdirSync(workDir, { recursive: true });
    for (const key of CONFIG_ENV_KEYS) delete process.env[key];
    const apiKeyFile = join(workDir, "apikey.txt");
    writeFileSync(apiKeyFile, [
      "ApiKey ID: preview-key-id",
      "ApiKey public value: preview-public",
      "Password: preview-secret",
      "",
    ].join("\n"), { mode: 0o600 });
    return { tempDir, workDir, apiKeyFile, localEnvFile: join(workDir, ".env") };
  }

  it("preview writes nothing and commit persists the reviewed projection", async () => {
    const { tempDir, workDir, apiKeyFile, localEnvFile } = makeWorkDir();
    process.chdir(workDir);
    try {
      const { previewApiKeyCredentialImport, commitApiKeyCredentialImport } = await importFreshConfig(workDir);

      const preview = await previewApiKeyCredentialImport({
        apiKeyFile, storageScope: "local", workingDir: workDir, verify: VERIFY,
      });
      expect(preview.unchanged).toBe(false);
      expect(preview.projection.action).toBe("created");
      expect(preview.projection.maskedApiKeyId).not.toContain("preview-key-id");
      // PREVIEW WROTE NOTHING.
      expect(existsSync(localEnvFile)).toBe(false);

      const result = commitApiKeyCredentialImport({
        snapshot: preview.snapshot, projection: preview.projection, workingDir: workDir,
      });
      expect(result.action).toBe("created");
      expect(readFileSync(localEnvFile, "utf8")).toContain("EARVELDAJA_API_KEY_ID=preview-key-id");
      expect(readFileSync(localEnvFile, "utf8")).toContain("# Company: Preview OÜ");
      // The committed file is private.
      expect(statSync(localEnvFile).mode & 0o077).toBe(0);
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it.each(["local", "global"] as const)("warns when the other .env shadows a %s profile write", async storageScope => {
    const { tempDir, workDir, apiKeyFile, localEnvFile } = makeWorkDir();
    const globalConfigDir = isolatedConfigDir!;
    process.chdir(workDir);
    vi.stubEnv("EARVELDAJA_DISABLE_LIGHTYEAR", undefined);
    vi.stubEnv("PROFILE_TEST_UNRELATED", undefined);
    try {
      const { previewApiKeyCredentialImport, commitApiKeyCredentialImport, loadDotenvFiles } = await importFreshConfig(workDir);
      const other = storageScope === "local" ? join(globalConfigDir, ".env") : localEnvFile;
      const key = storageScope === "local" ? "EARVELDAJA_DISABLE_LIGHTYEAR" : "EARVELDAJA_PROFILE";
      process.env.EARVELDAJA_CONFIG_DIR = globalConfigDir;
      writeFileSync(other, `${key}=${storageScope === "local" ? "1" : "full"}\nPROFILE_TEST_UNRELATED=private-test-value\n`, { mode: 0o600 });
      loadDotenvFiles();
      const options = { apiKeyFile, storageScope, workingDir: workDir, globalConfigDir, profile: "guided" as const, verify: VERIFY };
      const preview = await previewApiKeyCredentialImport(options);
      expect(preview.projection.profileWarning).toContain(key);
      expect(preview.projection.profileWarning).toContain(storageScope === "local" ? "global .env" : "local .env");
      expect(preview.projection.profileWarning).not.toContain("private-test-value");
      writeFileSync(other, "");
      expect(() => commitApiKeyCredentialImport({ ...preview, workingDir: workDir, globalConfigDir })).toThrow(/overrides changed/);
      expect(existsSync(preview.projection.envFile)).toBe(false);
      expect((await previewApiKeyCredentialImport(options)).projection.profileWarning).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("migrates legacy exposure flags in the selected local env as one reviewed profile write", async () => {
    const { tempDir, workDir, apiKeyFile, localEnvFile } = makeWorkDir();
    writeFileSync(localEnvFile, "EARVELDAJA_DISABLE_SALES=0\nEARVELDAJA_EXPOSE_GRANULAR_TOOLS=1\n", { mode: 0o600 });
    process.chdir(workDir);
    try {
      const { previewApiKeyCredentialImport, commitApiKeyCredentialImport } = await importFreshConfig(workDir);
      const preview = await previewApiKeyCredentialImport({
        apiKeyFile, storageScope: "local", workingDir: workDir, profile: "guided", verify: VERIFY,
      });
      expect(preview.projection.legacyExposureKeysRemoved).toEqual([
        "EARVELDAJA_EXPOSE_GRANULAR_TOOLS",
        "EARVELDAJA_DISABLE_SALES",
      ]);
      const result = commitApiKeyCredentialImport({
        snapshot: preview.snapshot, projection: preview.projection, workingDir: workDir,
      });
      expect(result.profile).toBe("guided");
      const stored = readFileSync(localEnvFile, "utf8");
      expect(stored).toContain("EARVELDAJA_PROFILE=guided");
      expect(stored).not.toContain("EARVELDAJA_DISABLE_SALES");
      expect(stored).not.toContain("EARVELDAJA_EXPOSE_GRANULAR_TOOLS");
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("commit rejects and writes nothing when the destination drifts after preview", async () => {
    const { tempDir, workDir, apiKeyFile, localEnvFile } = makeWorkDir();
    process.chdir(workDir);
    try {
      const { previewApiKeyCredentialImport, commitApiKeyCredentialImport } = await importFreshConfig(workDir);
      const preview = await previewApiKeyCredentialImport({
        apiKeyFile, storageScope: "local", workingDir: workDir, verify: VERIFY,
      });
      // A concurrent writer changes the destination between preview and commit.
      writeFileSync(localEnvFile, "# concurrent\n", { mode: 0o600 });

      expect(() => commitApiKeyCredentialImport({
        snapshot: preview.snapshot, projection: preview.projection, workingDir: workDir,
      })).toThrow(/changed since the reviewed preview/);
      expect(readFileSync(localEnvFile, "utf8")).toBe("# concurrent\n");
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("preview refuses a symlinked destination without writing", async () => {
    const { tempDir, workDir, apiKeyFile, localEnvFile } = makeWorkDir();
    const actualEnvFile = join(workDir, "actual.env");
    writeFileSync(actualEnvFile, "# original\n", { mode: 0o600 });
    symlinkSync(actualEnvFile, localEnvFile);
    process.chdir(workDir);
    try {
      const { previewApiKeyCredentialImport } = await importFreshConfig(workDir);
      await expect(previewApiKeyCredentialImport({
        apiKeyFile, storageScope: "local", workingDir: workDir, verify: VERIFY,
      })).rejects.toThrow(`Refusing unsafe .env target: ${localEnvFile}`);
      expect(readFileSync(actualEnvFile, "utf8")).toBe("# original\n");
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("remove preview writes nothing and commit deletes the reviewed target", async () => {
    const { tempDir, workDir, apiKeyFile, localEnvFile } = makeWorkDir();
    process.chdir(workDir);
    try {
      const {
        importApiKeyCredentials, previewRemoveStoredCredential, commitRemoveStoredCredential,
      } = await importFreshConfig(workDir);
      await importApiKeyCredentials({ apiKeyFile, storageScope: "local", workingDir: workDir, verify: VERIFY });
      const before = readFileSync(localEnvFile, "utf8");

      const projection = previewRemoveStoredCredential({ storageScope: "local", target: "primary", workingDir: workDir });
      expect(projection.target).toBe("primary");
      expect(readFileSync(localEnvFile, "utf8")).toBe(before); // preview wrote nothing

      const result = commitRemoveStoredCredential({ projection, workingDir: workDir });
      expect(result.removedTarget).toBe("primary");
      expect(readFileSync(localEnvFile, "utf8")).not.toContain("EARVELDAJA_API_KEY_ID=preview-key-id");
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("writePrivateFile temp-file hardening (M1)", () => {
  it("never writes the secret through a symlink planted at the legacy predictable temp path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "earveldaja-wpf-"));
    try {
      const target = join(dir, ".env");
      const attackerFile = join(dir, "attacker-owned");
      writeFileSync(attackerFile, "attacker\n");
      symlinkSync(attackerFile, `${target}.tmp-${process.pid}`);
      const { writePrivateFile } = await importFreshConfig();
      writePrivateFile(target, "EARVELDAJA_API_PASSWORD=secret\n");
      expect(readFileSync(attackerFile, "utf-8")).toBe("attacker\n");
      expect(readFileSync(target, "utf-8")).toBe("EARVELDAJA_API_PASSWORD=secret\n");
      expect(statSync(target).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed (O_EXCL) when the temp path already exists, leaving the planted entry untouched", async () => {
    const dir = mkdtempSync(join(tmpdir(), "earveldaja-wpf-excl-"));
    try {
      vi.resetModules();
      vi.doMock("node:crypto", async (importOriginal) => {
        const actual = await importOriginal<typeof import("node:crypto")>();
        return { ...actual, randomBytes: (n: number) => Buffer.alloc(n, 0xab) };
      });
      const target = join(dir, ".env");
      const attackerFile = join(dir, "attacker-owned");
      writeFileSync(attackerFile, "attacker\n");
      const predicted = `${target}.tmp-${process.pid}-${"ab".repeat(16)}`;
      symlinkSync(attackerFile, predicted);
      const { writePrivateFile } = await import("./config.js");
      expect(() => writePrivateFile(target, "EARVELDAJA_API_PASSWORD=secret\n")).toThrow(/EEXIST/);
      expect(readFileSync(attackerFile, "utf-8")).toBe("attacker\n");
      expect(existsSync(target)).toBe(false);
      // The planted symlink is not ours: cleanup must not have removed it.
      expect(lstatSync(predicted).isSymbolicLink()).toBe(true);
    } finally {
      vi.doUnmock("node:crypto");
      vi.resetModules();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("serializeEnvFile dotenv round-trip (L3)", () => {
  const base = {
    EARVELDAJA_SERVER: "live",
    EARVELDAJA_API_KEY_ID: "kid",
    EARVELDAJA_API_PUBLIC_VALUE: "pub",
  };

  it.each([
    "'quote-wrapped'",
    "\"double-wrapped\"",
    "`backtick-wrapped`",
    "literal\\nbackslash-n",
    "literal\\rbackslash-r",
    "real\nnewline",
    "real\nnewline with literal \\n too",
    "hash#inside",
    "  padded  ",
    "mix'\"#both",
    "$dollar\\back",
  ])("emits a form dotenv parses back to exactly %j", async (password) => {
    const dotenv = (await import("dotenv")).default;
    const env = { ...base, EARVELDAJA_API_PASSWORD: password, OTHER_SETTING: password };
    const out = serializeEnvFile(env);
    expect(dotenv.parse(out)).toEqual(env);
  });

  // Bytes this serializer writes. Node's util.parseEnv (checked on 22.24) is no drop-in for
  // dotenv.parse on them: it reads ''quote-wrapped'' as "", keeps the escaped \r literally, and lets an
  // unclosed leading quote swallow the following lines (the password becomes "unclosed\n\nA_SETTING=").
  // Stored .env files must keep reading as written, so the reader stays on dotenv.
  it("writes and reads back the stored format unchanged (fixture of existing .env bytes)", async () => {
    const dotenv = (await import("dotenv")).default;
    const env = {
      EARVELDAJA_SERVER: "live",
      EARVELDAJA_API_KEY_ID: "kid",
      EARVELDAJA_API_PUBLIC_VALUE: "'quote-wrapped'",
      EARVELDAJA_API_PASSWORD: "\"unclosed",
      A_SETTING: "`unclosed",
      B_SETTING: "'unclosed",
      C_SETTING: "cr\r\nlf",
    };
    const stored = "# e-arveldaja credentials\n\n# Default connection\nEARVELDAJA_SERVER=live\nEARVELDAJA_API_KEY_ID=kid\n" +
      "EARVELDAJA_API_PUBLIC_VALUE=''quote-wrapped''\nEARVELDAJA_API_PASSWORD=\"unclosed\n\n" +
      "A_SETTING=`unclosed\nB_SETTING='unclosed\nC_SETTING=\"cr\\r\\nlf\"\n";
    expect(serializeEnvFile(env)).toBe(stored);
    expect(dotenv.parse(stored)).toEqual(env);
    expect(dotenv.parse(stored.replace(/\n/g, "\r\n"))).toEqual(env);
  });

  it("refuses a value that no dotenv form can represent instead of writing a corrupted file", () => {
    // Contains every quote character AND a real newline next to a literal \n:
    // no candidate form round-trips.
    const password = "a'b\"c`d\ne\\nf";
    expect(() => serializeEnvFile({ ...base, EARVELDAJA_API_PASSWORD: password }))
      .toThrow(/round-trip/i);
  });
});

describe("loadAllConfigs unique connection names (L2)", () => {
  it("suffixes duplicate derived names deterministically so the #61 name guard stays unambiguous", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "earveldaja-config-dupname-"));
    for (const key of CONFIG_ENV_KEYS) delete process.env[key];
    process.env.EARVELDAJA_SERVER = "live";
    const write = (file: string, id: string) => {
      const p = join(tempDir, file);
      writeFileSync(p, [`ApiKey ID: ${id}`, `ApiKey public value: pub-${id}`, `Password: pw-${id}`, ""].join("\n"));
      chmodSync(p, 0o600);
    };
    // apikey.txt and apikey.TXT differ only in extension case and derive the same name.
    write("apikey.txt", "key-lower");
    write("apikey.TXT", "key-upper");
    write("apikey-2.txt", "key-dash");
    process.chdir(tempDir);
    try {
      const { loadAllConfigs } = await importFreshConfig();
      const names = loadAllConfigs().map((c) => [c.name, c.config.apiKeyId]);
      // readdir().sort(): "apikey-2.txt" < "apikey.TXT" < "apikey.txt"
      expect(names).toEqual([
        ["apikey-2", "key-dash"],
        ["apikey", "key-upper"],
        ["apikey-3", "key-lower"],
      ]);
      expect(new Set(names.map(([n]) => n)).size).toBe(names.length);
    } finally {
      process.chdir(ORIGINAL_CWD);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
