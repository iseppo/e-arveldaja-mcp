// @ts-check
// Types live here as JSDoc so typecheck:tests checks callers against the real
// implementation (a hand-written .d.mts drifted silently).
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** @typedef {import("node:child_process").ChildProcess} ChildProcess */
/** @typedef {import("node:child_process").ChildProcessWithoutNullStreams} PipedChildProcess */
/** @typedef {import("node:child_process").SpawnOptions} SpawnOptions */
/** @typedef {{ name?: string, main?: string, bin?: Record<string, string> }} PackageJsonLike */
/** @typedef {{ importCheck: { command: string, args: string[] }, binCheck: { command: string, args: string[], shell: boolean, binTarget: string } }} PackedSmokePlan */
/** @typedef {{ code: number | null, signal: NodeJS.Signals | null }} ChildCloseResult */
/** @typedef {{ stdout: string, stderr: string }} RunCommandResult */
/** @typedef {SpawnOptions & { timeoutMs?: number }} RunCommandOptions */
/** @typedef {(command: string, args: readonly string[], options?: RunCommandOptions) => Promise<RunCommandResult>} RunCommand */
/** @typedef {{ cwd?: string, env?: NodeJS.ProcessEnv, shell?: boolean | string, minimumAliveMs?: number, timeoutMs?: number, terminateGraceMs?: number }} StartAndObserveOptions */

// Pure check: which required files a packed payload (npm pack --json `files[].path`,
// each prefixed with "package/") is missing. Directory requirements (trailing "/")
// are satisfied by any packed entry under that prefix. When `sourceModules` (src
// module paths without extension, e.g. "api/clients.api") is given, every packed
// dist/ output must also come from a current src/*.ts — a stale output of a
// deleted module (tsc never removes those) would otherwise ship.
/**
 * @param {readonly string[]} files
 * @param {PackageJsonLike & { main: string }} packageJson
 * @param {readonly string[] | null} [requiredWorkflowSlugs]
 * @param {readonly string[] | null} [sourceModules]
 * @returns {string[]}
 */
export function validatePackedFileList(files, packageJson, requiredWorkflowSlugs = null, sourceModules = null) {
  const names = new Set(files.map(file => file.replace(/^package\//, "")));
  const required = [packageJson.main, ...Object.values(packageJson.bin ?? {}), "package.json", "workflows/", ".claude/commands/"];
  const errors = required
    .filter(requiredName => requiredName.endsWith("/")
      ? ![...names].some(name => name.startsWith(requiredName))
      : !names.has(requiredName))
    .map(name => `packed payload must include ${name}`);
  // Each workflow prompt is loaded lazily by name at runtime and must ship with
  // BOTH its source and its generated .claude/commands mirror. A dir-exists
  // check would pass a partially packed directory that then ENOENTs in use.
  // When the caller passes the source-of-truth slug set, we validate against it
  // so a workflow dropped from BOTH directories is still caught; otherwise we
  // fall back to the union of what is packed (catches one-sided omissions).
  const slugsUnder = (/** @type {string} */ prefix) => new Set(
    [...names].filter(name => name.startsWith(prefix) && name.endsWith(".md")).map(name => name.slice(prefix.length, -3)),
  );
  const workflowSlugs = slugsUnder("workflows/");
  const commandSlugs = slugsUnder(".claude/commands/");
  const expected = requiredWorkflowSlugs
    ? new Set(requiredWorkflowSlugs)
    : new Set([...workflowSlugs, ...commandSlugs]);
  for (const slug of expected) {
    if (!workflowSlugs.has(slug)) errors.push(`packed payload missing workflows/${slug}.md`);
    if (!commandSlugs.has(slug)) errors.push(`packed payload missing .claude/commands/${slug}.md`);
  }
  if (sourceModules) {
    const sources = new Set(sourceModules);
    for (const name of names) {
      if (!name.startsWith("dist/")) continue;
      // Nothing reads these at runtime, and they used to be a third of the package.
      if (/\.(?:map|d\.ts)$/.test(name)) {
        errors.push(`packed payload must not include ${name} (source maps and type files are not shipped)`);
        continue;
      }
      const module = name.slice("dist/".length).replace(/\.js$/, "");
      if (!sources.has(module)) errors.push(`packed payload contains stale ${name} with no src/${module}.ts`);
    }
  }
  return errors;
}

// Pure plan: the two runtime checks run against an installed package tree. The
// import check loads the built module graph with a specific Node executable
// (getProjectRoot resolves to the installed root). The bin check invokes the
// installed `.bin` shim itself — not `node <file>` — so the real executable
// entrypoint (bin mapping, shebang, exec bit) is exercised end to end.
/**
 * @param {string} packageRoot
 * @param {PackageJsonLike} packageJson
 * @param {string} nodeExecutable
 * @returns {PackedSmokePlan}
 */
export function buildPackedSmokePlan(packageRoot, packageJson, nodeExecutable) {
  const [binName, binRelative] = Object.entries(packageJson.bin ?? {})[0] ?? [];
  if (!binName || binRelative === undefined) throw new Error("package.json must declare a bin entry");
  const onWindows = process.platform === "win32";
  const shim = resolve(packageRoot, "..", ".bin", onWindows ? `${binName}.cmd` : binName);
  return {
    importCheck: {
      command: nodeExecutable,
      args: [
        "--input-type=module",
        "--eval",
        `import { getProjectRoot } from ${JSON.stringify(pathToFileURL(resolve(packageRoot, "dist/paths.js")).href)}; ` +
        `import { PROMPT_REGISTRY } from ${JSON.stringify(pathToFileURL(resolve(packageRoot, "dist/prompt-registry.js")).href)}; ` +
        `const root=getProjectRoot(); if(root!==${JSON.stringify(packageRoot)}) throw new Error(root); ` +
        `if(!Array.isArray(PROMPT_REGISTRY)||PROMPT_REGISTRY.length===0) throw new Error("empty prompt registry");`,
      ],
    },
    binCheck: { command: shim, args: [], shell: onWindows, binTarget: binRelative },
  };
}

/** @type {(child: ChildProcess) => Promise<ChildCloseResult>} */
const closed = child => new Promise(resolveClose => child.once("close", (code, signal) => resolveClose({ code, signal })));
/** @type {(ms: number) => Promise<void>} */
const wait = ms => new Promise(resolveWait => {
  const timer = setTimeout(resolveWait, ms);
  timer.unref?.(); // a losing race timer must not keep the CLI alive after real work is done
});

/** @param {ChildProcess} child @returns {Promise<ChildCloseResult>} */
function closedAlready(child) {
  return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
}

// Terminate a running child gracefully (SIGTERM), escalating to SIGKILL after a
// grace window, and await its actual close so callers never leak a process.
/**
 * @param {ChildProcess} child
 * @param {number} [graceMs]
 * @returns {Promise<ChildCloseResult & { terminationSignal: NodeJS.Signals | null }>}
 */
export async function terminateChild(child, graceMs = 1_000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { ...(await closedAlready(child)), terminationSignal: child.signalCode };
  }
  const closePromise = closed(child);
  child.kill("SIGTERM");
  const graceful = await Promise.race([
    closePromise.then(value => /** @type {const} */ ({ closed: true, value })),
    wait(graceMs).then(() => /** @type {const} */ ({ closed: false })),
  ]);
  if (graceful.closed) return { ...graceful.value, terminationSignal: "SIGTERM" };
  child.kill("SIGKILL");
  const forced = await closePromise;
  return { ...forced, terminationSignal: "SIGKILL" };
}

// Windows-only: reap a process tree with `taskkill /T /F`, bounded by graceMs.
// Resolves when taskkill closes, errors, or the grace elapses; a taskkill that
// outlives the grace is unref'd so it can never retain the event loop. Runs
// BEFORE the wrapper is signalled, so the cmd.exe root still exists for /T to
// enumerate its Node descendant.
/** @param {number} pid @param {number} graceMs @returns {Promise<void>} */
function killTree(pid, graceMs) {
  return new Promise(resolveKill => {
    /** @type {ChildProcess} */
    let killer;
    try {
      killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    } catch {
      resolveKill();
      return;
    }
    let settled = false;
    const finish = () => { if (!settled) { settled = true; resolveKill(); } };
    killer.once("close", finish);
    killer.once("error", finish);
    wait(graceMs).then(() => { killer.unref?.(); finish(); });
  });
}

// Best-effort bounded stop for error/timeout paths: terminate the child (and, on
// Windows, its whole process tree) and wait at most graceMs for close. Never
// blocks indefinitely and never throws. On Windows the observed child may be a
// cmd.exe shim wrapping the Node server; SIGKILL to the shell does not cascade,
// so the tree is reaped with taskkill first — otherwise the wrapped Node
// descendant would be orphaned (and would keep the temp install tree locked).
/** @param {ChildProcess} child @param {Promise<ChildCloseResult>} closePromise @param {number} graceMs */
async function stopChild(child, closePromise, graceMs) {
  if (process.platform === "win32" && typeof child.pid === "number") {
    await killTree(child.pid, graceMs);
  }
  child.kill("SIGKILL");
  await Promise.race([closePromise, wait(graceMs)]);
  // Final release: if a descendant somehow survived (e.g. a Windows tree-kill
  // that failed or timed out), drop our references to its pipes and the process
  // so it can never keep this runner alive or hold the temp tree open. Harmless
  // on the normal path where the child is already gone.
  child.stdout?.destroy();
  child.stderr?.destroy();
  child.stdin?.destroy();
  child.unref?.();
}

// Run a command to completion with a hard timeout; closes stdin, captures
// stdout/stderr, throws on non-zero exit or timeout (terminating the child).
/**
 * @param {string} command
 * @param {readonly string[]} args
 * @param {RunCommandOptions} [options]
 * @returns {Promise<RunCommandResult>}
 */
export async function runCommand(command, args, { timeoutMs = 120_000, ...options } = {}) {
  const child = /** @type {PipedChildProcess} */ (spawn(command, args, { ...options, stdio: ["pipe", "pipe", "pipe"] }));
  child.stdin.end();
  let stdout = ""; let stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  const closePromise = closed(child);
  const outcome = await Promise.race([
    closePromise.then(value => /** @type {const} */ ({ kind: "close", value })),
    wait(timeoutMs).then(() => /** @type {const} */ ({ kind: "timeout" })),
  ]);
  if (outcome.kind === "timeout") {
    await terminateChild(child);
    throw new Error(`${command} timed out after ${timeoutMs}ms`);
  }
  if (outcome.value.code !== 0) {
    throw new Error(`${command} exited ${outcome.value.code ?? outcome.value.signal}: ${stderr}`);
  }
  return { stdout, stderr };
}

// Start a long-lived process (the packed bin), require it to survive a minimum
// window without crashing or emitting a fatal load error, then terminate it and
// return how it closed. stdin is left OPEN for the whole window: a stdio MCP
// server treats stdin EOF as a shutdown signal, so closing it would make a
// perfectly healthy server exit cleanly and look like a crash.
/**
 * @param {string} command
 * @param {readonly string[]} args
 * @param {StartAndObserveOptions} options
 * @returns {Promise<ChildCloseResult & { terminationSignal: "stdin-eof" }>}
 */
export async function startAndObserve(command, args, { cwd, env, shell, minimumAliveMs = 1_000, timeoutMs = 10_000, terminateGraceMs = 1_000 }) {
  const child = /** @type {PipedChildProcess} */ (spawn(command, args, { cwd, env, shell, stdio: ["pipe", "pipe", "pipe"] }));
  const fatalStderr = /SyntaxError|ERR_MODULE_NOT_FOUND|ENOENT.*(?:workflow|command|package)/i;
  let stderr = "";
  /** @type {Error | undefined} */
  let spawnError;
  /** @type {(value: { kind: "fatal" }) => void} */
  let reportFatal = () => {};
  // Resolves as soon as a fatal load error appears, so a broken bin fails
  // without waiting out the whole alive window.
  /** @type {Promise<{ kind: "fatal" }>} */
  const fatalPromise = new Promise(resolveFatal => { reportFatal = resolveFatal; });
  child.stderr.on("data", chunk => {
    stderr += chunk;
    if (fatalStderr.test(stderr)) reportFatal({ kind: "fatal" });
  });
  // A failed spawn (missing/non-executable bin) emits "error", not "close" —
  // surface it instead of silently timing into the alive window.
  /** @type {Promise<{ kind: "error" }>} */
  const errorPromise = new Promise(resolveError => child.once("error", err => { spawnError = err; resolveError({ kind: "error" }); }));
  try {
    const closePromise = closed(child);
    const early = await Promise.race([
      closePromise.then(value => /** @type {const} */ ({ kind: "close", value })),
      errorPromise,
      fatalPromise,
      wait(minimumAliveMs).then(() => /** @type {const} */ ({ kind: "alive" })),
    ]);
    if (early.kind === "error") {
      throw new Error(`Packed bin failed to start: ${spawnError?.message ?? spawnError}`);
    }
    if (early.kind === "close") {
      throw new Error(`Packed bin exited before smoke window (${early.value.code ?? early.value.signal}): ${stderr}`);
    }
    if (early.kind === "fatal" || fatalStderr.test(stderr)) {
      await stopChild(child, closePromise, terminateGraceMs);
      throw new Error(stderr);
    }
    // Teardown via stdin EOF, not an OS signal: a stdio MCP server shuts down
    // cleanly when its stdin closes, and the EOF propagates through the shared
    // stdin pipe even when a Windows .cmd shim wraps the server — whereas a
    // signal to the shell would not cascade to the wrapped Node process, leaving
    // it alive and holding the pipes. Bounded so a server that ignores EOF fails
    // (with a best-effort hard stop) instead of hanging the CI job forever.
    child.stdin.end();
    const settled = await Promise.race([
      closePromise.then(value => ({ ...value, terminationSignal: /** @type {const} */ ("stdin-eof") })),
      wait(timeoutMs).then(() => /** @type {const} */ ("TIMEOUT")),
    ]);
    if (settled === "TIMEOUT") {
      await stopChild(child, closePromise, terminateGraceMs);
      throw new Error(`Packed bin did not exit after stdin EOF within ${timeoutMs}ms`);
    }
    // A server that starts fine but crashes during EOF shutdown must not pass.
    if (settled.code !== 0 || settled.signal) {
      throw new Error(`Packed bin exited uncleanly on shutdown (code ${settled.code}, signal ${settled.signal}): ${stderr}`);
    }
    // A fatal load error printed after the alive window (e.g. a lazy import
    // during shutdown) must not pass just because the exit code was 0. "close"
    // fires after stderr has ended, so the accumulated text is complete here.
    if (fatalStderr.test(stderr)) {
      throw new Error(`Packed bin emitted a fatal load error: ${stderr}`);
    }
    return settled;
  } finally {
    child.stdin.destroy();
  }
}

/** @param {string} path */
async function assertReadable(path) {
  const info = await stat(path);
  if (!info.isDirectory() && !info.isFile()) throw new Error(`Unreadable packed path: ${path}`);
}

// Assert the installed package tree exposes the runtime resources the server
// resolves at startup (entry, workflows, command mirrors).
/** @param {string} packageRoot @param {PackageJsonLike & { main: string }} packageJson */
export async function assertInstalledPackagePaths(packageRoot, packageJson) {
  await assertReadable(resolve(packageRoot, packageJson.main));
  await assertReadable(resolve(packageRoot, "dist", "prompt-registry.js"));
  await assertReadable(resolve(packageRoot, "workflows"));
  await assertReadable(resolve(packageRoot, ".claude", "commands"));
}

// Assert the CLI is installable as an executable, not just loadable via `node
// <file>`: npm must have created the bin shim (a broken bin mapping fails here)
// and the bin target must carry a shebang (a stripped shebang makes the shim
// non-runnable even though `node <file>` still works).
/** @param {string} installRoot @param {PackageJsonLike & { name: string }} packageJson */
export async function assertPackedBinIsExecutable(installRoot, packageJson) {
  const [binName, binTarget] = Object.entries(packageJson.bin ?? {})[0] ?? [];
  if (!binName || binTarget === undefined) throw new Error("package.json must declare a bin entry");
  await assertReadable(resolve(installRoot, "node_modules", ".bin", binName));
  const target = resolve(installRoot, "node_modules", packageJson.name, binTarget);
  const info = await stat(target);
  if (process.platform !== "win32" && !(info.mode & 0o111)) {
    throw new Error(`packed bin ${binTarget} is not executable`);
  }
  const head = (await readFile(target, "utf8")).slice(0, 2);
  if (head !== "#!") throw new Error(`packed bin ${binTarget} is missing a shebang`);
}

// Full release smoke: build, pack, verify the packed file list, install the
// tarball into a throwaway tree, then run the import + path + bin startup checks
// with the given Node executable. No live API calls and no credentials; the
// tarball's declared dependencies are installed with --prefer-offline (cache
// first, registry only as a fallback).
/** @param {{ root: string, nodeExecutable?: string, run?: RunCommand }} options */
export async function smokePackedRuntime({ root, nodeExecutable = process.execPath, run = runCommand }) {
  const temp = await mkdtemp(resolve(tmpdir(), "e-arveldaja-pack-smoke-"));
  try {
    await run("npm", ["run", "build"], { cwd: root, timeoutMs: 120_000 });
    // The minimum-runtime smoke job cannot load Babel 8. CI and release
    // builds on development Node versions check the exact tree being packed.
    const [major, minor] = process.versions.node.split(".").map(Number);
    if ((major === 22 && minor >= 18) || (major === 24 && minor >= 11) || major > 24) {
      await run("npm", ["run", "check:architecture"], { cwd: root, timeoutMs: 120_000 });
    }
    const packed = JSON.parse(
      (await run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", temp], { cwd: root, timeoutMs: 120_000 })).stdout,
    )[0];
    const packageJson = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
    // Source-of-truth slug set: every workflow prompt present in the source tree
    // must survive packing in BOTH directories (a workflow dropped from both is
    // otherwise invisible to a set-equality check).
    const requiredWorkflowSlugs = (await readdir(resolve(root, "workflows")))
      .filter(name => name.endsWith(".md")).map(name => name.slice(0, -3));
    const sourceModules = (await readdir(resolve(root, "src"), { recursive: true }))
      .map(name => name.replace(/\\/g, "/"))
      .filter(name => name.endsWith(".ts") && !name.endsWith(".d.ts"))
      .map(name => name.slice(0, -3));
    const errors = validatePackedFileList(packed.files.map((/** @type {{ path: string }} */ file) => file.path), packageJson, requiredWorkflowSlugs, sourceModules);
    if (errors.length) throw new Error(errors.join("\n"));
    const installRoot = resolve(temp, "install");
    await mkdir(installRoot);
    await writeFile(resolve(installRoot, "package.json"), "{\"private\":true,\"type\":\"module\"}\n");
    await run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline", resolve(temp, packed.filename)], { cwd: installRoot, timeoutMs: 120_000 });
    const packageRoot = resolve(installRoot, "node_modules", packageJson.name);
    const plan = buildPackedSmokePlan(packageRoot, packageJson, nodeExecutable);
    await run(plan.importCheck.command, plan.importCheck.args, { cwd: installRoot, timeoutMs: 20_000 });
    await assertInstalledPackagePaths(packageRoot, packageJson);
    await assertPackedBinIsExecutable(installRoot, packageJson);
    // Run the bin hermetically: strip every inherited EARVELDAJA_* credential var
    // (case-insensitively — Windows env lookups ignore case) and point config
    // discovery at an empty dir, so the smoke reflects the packed artifact alone
    // and never touches the developer's real connections.
    const emptyConfigDir = resolve(temp, "empty-config");
    await mkdir(emptyConfigDir);
    const hermeticEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("EARVELDAJA_")),
    );
    hermeticEnv.EARVELDAJA_CONFIG_DIR = emptyConfigDir;
    await startAndObserve(plan.binCheck.command, plan.binCheck.args, {
      cwd: installRoot,
      timeoutMs: 10_000,
      env: hermeticEnv,
      shell: plan.binCheck.shell,
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
