// Agent clients for the GEAR harness: how to start one headless trial and how to
// read its transcript back into one client-neutral shape.
//
// Every client gets ONLY the offline ledger MCP server (launcher from paths.mjs),
// runs in a scratch working directory OUTSIDE any git repository (so no
// AGENTS.md / CLAUDE.md is picked up) and has no file-writing or shell tool:
//   claude   — `claude -p`, no setting sources, no built-in tools, strict MCP config.
//   codex    — `codex exec`, user config ignored (no user MCP servers / plugins),
//              read-only sandbox, shell/apps/plugins/memories/browser/web search off.
//              Codex' code-mode `exec` tool stays (it is how codex calls MCP tools);
//              it runs inside the read-only sandbox.
//              The ledger server is marked `required = true` with
//              `startup_readiness = "catalog"`: codex 0.179 otherwise starts the
//              turn before the (slow, tsx under nice) stdio server has answered
//              tools/list, the first <tools> message lists no mcp__ledger
//              namespace, and code-mode models (gpt-6.2-sol) often conclude the
//              ledger tools are unavailable and answer without one call.
//              Required servers are awaited at session init, so the namespace is
//              present from the first model request.
//              GEAR_CODEX_KEEP_SESSION=1 drops --ephemeral (diagnostics: keeps
//              the rollout with exec code under ~/.codex/sessions).
//   opencode — `opencode run --standalone` with an isolated XDG_CONFIG_HOME that
//              holds only the ledger MCP server and denies every built-in tool;
//              project config and Claude Code compatibility files disabled.
//   agy      — Antigravity CLI `agy -p` with HOME pointed at a per-trial dir, so
//              the owner's agy settings, allow-list, plugins and MCP servers are
//              not loaded (login comes from the OS keyring). The per-trial
//              ~/.gemini/config/mcp_config.json holds only the ledger server;
//              session-only --settings allow mcp(ledger/*) and deny command,
//              read_file, write_file, read_url and execute_url. No --dangerously-skip-permissions.
//
// normalize(trial) → { client, model, result_text, usage: { input_tokens,
//   uncached_input_tokens, output_tokens, cost_usd, num_turns, duration_ms } }

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PILOT_DIR, runtimeEnv } from "./paths.mjs";

const readJsonl = file => existsSync(file)
  ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean)
  : [];

// Model clients get plain runtime variables plus their own provider's settings,
// never accounting, bank or broker credentials from the parent environment.
// Cloud credentials are passed only to the client and mode that uses them.
const GOOGLE_CLOUD = /^(?:GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_CLOUD_PROJECT|GOOGLE_CLOUD_LOCATION|GOOGLE_VERTEX_(?:PROJECT|LOCATION)|GCP_PROJECT|GCLOUD_PROJECT|CLOUD_ML_REGION|VERTEX_REGION_[A-Z0-9_]+|ANTHROPIC_VERTEX_PROJECT_ID)$/;
const AWS = /^AWS_(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|PROFILE|REGION|DEFAULT_REGION|BEARER_TOKEN_BEDROCK)$/;
// A mode is on only when enabled explicitly: "0" and "false" leave it off.
const enabled = key => /^(?:1|true|yes|on)$/i.test(process.env[key] ?? "");
const PROVIDER_ENV = {
  claude: key => /^(?:ANTHROPIC_|CLAUDE_)/.test(key)
    || (enabled("CLAUDE_CODE_USE_VERTEX") && GOOGLE_CLOUD.test(key)) || (enabled("CLAUDE_CODE_USE_BEDROCK") && AWS.test(key)),
  codex: key => /^(?:OPENAI_|CODEX_)/.test(key),
  opencode: (key, provider) => /^OPENCODE_/.test(key) || (provider === "google-vertex" && GOOGLE_CLOUD.test(key)) ||
    (provider === "deepseek" && key === "DEEPSEEK_API_KEY"),
  agy: key => /^(?:GEMINI_|GOOGLE_|AGY_)/.test(key) || key === "DBUS_SESSION_BUS_ADDRESS",
};
/** `provider` is the selected model's provider (OpenCode's `provider/model`). */
export const clientEnv = (client, provider) => runtimeEnv(key => PROVIDER_ENV[client](key, provider));

// ------------------------------------------------------------------ claude

const claude = {
  defaultModel: "sonnet",
  command({ prompt, model, launcher, trial, cwd, budgetUsd, effort = "medium" }) {
    writeFileSync(join(trial, "mcp.json"), JSON.stringify({ mcpServers: { ledger: { command: launcher.command, args: launcher.args, env: launcher.env } } }, null, 2));
    return {
      cmd: "claude",
      args: [
        "-p", prompt, "--model", model, "--setting-sources", "", "--disable-slash-commands", "--tools", "", "--strict-mcp-config",
        "--mcp-config", join(trial, "mcp.json"), "--allowedTools", "mcp__ledger", "--output-format", "stream-json", "--verbose",
        "--no-session-persistence", "--max-budget-usd", String(budgetUsd), "--effort", effort,
      ],
      env: clientEnv("claude"),
      cwd,
    };
  },
  normalize(trial, model) {
    const events = readJsonl(join(trial, "transcript.jsonl"));
    const result = [...events].reverse().find(event => event.type === "result");
    const init = events.find(event => event.type === "system" && event.subtype === "init");
    const usage = result?.usage ?? {};
    return {
      client: "claude",
      model: init?.model ?? model,
      error: result?.is_error || result?.subtype?.startsWith("error") ? result.subtype ?? "client error" : null,
      result_text: typeof result?.result === "string" ? result.result : null,
      usage: result ? {
        input_tokens: Number.isFinite(usage.input_tokens) ? usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) : null,
        uncached_input_tokens: Number.isFinite(usage.input_tokens) ? usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) : null,
        output_tokens: usage.output_tokens ?? null,
        cost_usd: result.total_cost_usd ?? null,
        num_turns: result.num_turns ?? null,
        duration_ms: result.duration_ms ?? null,
      } : null,
    };
  },
};

// ------------------------------------------------------------------- codex

const tomlString = value => JSON.stringify(value);
const codex = {
  defaultModel: "gpt-6.2-astra",
  command({ prompt, model, launcher, trial, cwd, effort = "medium" }) {
    const env = Object.entries(launcher.env).map(([key, value]) => `${key}=${tomlString(value)}`).join(",");
    const disable = ["shell_tool", "unified_exec", "apps", "plugins", "memories", "browser_use", "in_app_browser", "computer_use", "image_generation", "multi_agent", "defer_goal_tools",
      // GEAR_CODEX_DISABLE: extra comma-separated codex features to disable (diagnostics, e.g. code_mode_host).
      ...(process.env.GEAR_CODEX_DISABLE ?? "").split(",").filter(Boolean)];
    return {
      cmd: "codex",
      args: [
        "exec", "--json", ...(process.env.GEAR_CODEX_KEEP_SESSION ? [] : ["--ephemeral"]), "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "-s", "read-only", "-C", cwd,
        "-m", model, "-c", `model_reasoning_effort=${tomlString(effort)}`,
        ...disable.flatMap(feature => ["--disable", feature]), "--no-subagents",
        // GEAR_CODEX_ENABLE: extra comma-separated codex features to enable (diagnostics).
        ...(process.env.GEAR_CODEX_ENABLE ?? "").split(",").filter(Boolean).flatMap(feature => ["--enable", feature]),
        "-c", "web_search=\"disabled\"", "-c", "approval_policy=\"never\"",
        "-c", `mcp_servers.ledger.command=${tomlString(launcher.command)}`,
        "-c", `mcp_servers.ledger.args=[${launcher.args.map(tomlString).join(",")}]`,
        "-c", `mcp_servers.ledger.env={${env}}`,
        "-c", "mcp_servers.ledger.default_tools_approval_mode=\"approve\"",
        "-c", "mcp_servers.ledger.tool_timeout_sec=300",
        // Wait for the ledger tool catalog before the first model request (see header).
        "-c", "mcp_servers.ledger.required=true", "-c", "mcp_servers.ledger.startup_readiness=\"catalog\"", "-c", "mcp_servers.ledger.startup_timeout_sec=120",
        prompt,
      ],
      env: clientEnv("codex"),
      cwd,
      stdinNull: true,
    };
  },
  normalize(trial, model) {
    const events = readJsonl(join(trial, "transcript.jsonl"));
    const messages = events.filter(event => event.type === "item.completed" && event.item?.type === "agent_message");
    const final = [...messages].reverse().find(event => event.item.phase === "final_answer") ?? messages.at(-1);
    const turns = events.filter(event => event.type === "turn.completed");
    if (turns.length === 0) return { client: "codex", model, result_text: final?.item.text ?? null, usage: null, error: "incomplete turn" };
    const sumOf = key => turns.reduce((total, event) => total + (event.usage?.[key] ?? 0), 0);
    const hasInput = turns.every(t => Number.isFinite(t.usage?.input_tokens));
    return {
      client: "codex",
      model,
      error: events.some(event => event.type === "turn.failed") ? "turn failed" : null,
      result_text: final?.item.text ?? null,
      usage: {
        input_tokens: hasInput ? sumOf("input_tokens") : null,
        uncached_input_tokens: hasInput ? sumOf("input_tokens") - sumOf("cached_input_tokens") : null,
        output_tokens: turns.every(t => Number.isFinite(t.usage?.output_tokens)) ? sumOf("output_tokens") + sumOf("reasoning_output_tokens") : null,
        cost_usd: null,
        num_turns: events.filter(event => event.type === "item.completed" && event.item?.type === "mcp_tool_call").length,
        duration_ms: null,
      },
    };
  },
};

// ---------------------------------------------------------------- opencode

export const isOpenCodeFreeLimit = event => event?.type === "error" && event.error?.type === "provider.free-limit";
const openCodeStep = event => event.type === "step_finish" && event.part?.tokens;

const OPENCODE_TOOLS_OFF = ["bash", "edit", "write", "read", "glob", "grep", "list", "patch", "multiedit", "webfetch", "websearch", "codesearch", "todowrite", "todoread", "task", "skill", "lsp", "question"];
const opencode = {
  defaultModel: "google-vertex/gemini-3.8-flash",
  command({ prompt, model, launcher, trial, cwd, effort = "medium" }) {
    const xdg = join(trial, "opencode-xdg");
    mkdirSync(join(xdg, "opencode"), { recursive: true });
    const [provider] = model.split("/");
    const config = {
      $schema: "https://opencode.ai/config.json",
      model, small_model: model,
      ...(provider === "google-vertex" ? { provider: { "google-vertex": { options: { location: "eu" } } } } : {}),
      mcp: { ledger: { type: "local", command: [launcher.command, ...launcher.args], environment: launcher.env, enabled: true, timeout: 300000 } },
      permission: { edit: "deny", bash: "deny", webfetch: "deny", external_directory: "deny" },
      tools: Object.fromEntries(OPENCODE_TOOLS_OFF.map(name => [name, false])),
      autoupdate: false, share: "disabled",
    };
    writeFileSync(join(xdg, "opencode", "opencode.json"), JSON.stringify(config, null, 2));
    return {
      cmd: "opencode",
      args: ["run", "--standalone", "--format", "json", "--archived", "--model", `${model}#${effort}`, prompt],
      env: { ...clientEnv("opencode", provider), XDG_CONFIG_HOME: xdg, OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1" },
      cwd,
      stdinNull: true,
    };
  },
  normalize(trial, model) {
    const events = readJsonl(join(trial, "transcript.jsonl"));
    // A provider cutoff can leave progress text and completed tool steps.
    // Require both a new answer and a completed step after the last cutoff.
    const cutoff = events.findLastIndex(isOpenCodeFreeLimit);
    const turn = cutoff < 0 ? events : events.slice(cutoff + 1);
    const texts = turn.filter(event => event.type === "text" && typeof event.part?.text === "string");
    const interrupted = cutoff >= 0 && (!texts.length || turn.findLastIndex(openCodeStep) < turn.lastIndexOf(texts.at(-1)));
    const lastMessage = texts.at(-1)?.part.messageID;
    const resultText = texts.length && !interrupted ? texts.filter(event => event.part.messageID === lastMessage).map(event => event.part.text).join("\n") : null;
    const steps = events.filter(openCodeStep);
    const error = interrupted ? events[cutoff] : events.find(event => event.type === "error" && !isOpenCodeFreeLimit(event));
    if (steps.length === 0) return { client: "opencode", model, result_text: null, usage: null, error: error?.error ?? "incomplete turn" };
    const sumOf = pick => steps.reduce((total, event) => total + (pick(event.part.tokens) ?? 0), 0);
    const hasInput = steps.every(s => Number.isFinite(s.part.tokens.input));
    return {
      client: "opencode",
      model,
      result_text: resultText,
      usage: {
        input_tokens: hasInput ? sumOf(t => t.input + (t.cache?.read ?? 0) + (t.cache?.write ?? 0)) : null,
        uncached_input_tokens: hasInput ? sumOf(t => t.input + (t.cache?.write ?? 0)) : null,
        output_tokens: steps.every(s => Number.isFinite(s.part.tokens.output)) ? sumOf(t => t.output + (t.reasoning ?? 0)) : null,
        cost_usd: steps.every(s => Number.isFinite(s.part.cost)) ? steps.reduce((total, event) => total + event.part.cost, 0) : null,
        num_turns: steps.length,
        duration_ms: null,
      },
      error: error?.error ?? null,
    };
  },
};

// --------------------------------------------------------------------- agy

const agy = {
  defaultModel: "gemini-4-neon-medium",
  command({ prompt, model, launcher, trial, cwd }) {
    const home = join(trial, "agy-home");
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "mcp_config.json"), JSON.stringify({ mcpServers: { ledger: { command: launcher.command, args: [join(PILOT_DIR, "neon-channel.mjs")], env: launcher.env } } }, null, 2));
    const settings = {
      allowNonWorkspaceAccess: false,
      permissions: { allow: ["mcp(ledger/*)"], deny: ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)"] },
    };
    return {
      cmd: "agy",
      args: ["--model", model, "--disable-slash-commands", "--settings", JSON.stringify(settings), "--output-format", "stream-json", "-p", prompt],
      env: { ...clientEnv("agy"), HOME: home, AGY_CLI_DISABLE_AUTO_UPDATE: "1" },
      cwd,
      stdinNull: true,
    };
  },
  normalize(trial, model) {
    const events = readJsonl(join(trial, "transcript.jsonl"));
    // stream-json ends with one result object ({status, response, num_turns, usage}).
    const result = [...events].reverse().find(event => event.event === "result")?.result ?? null;
    const resultText = result?.response ?? result?.result ?? null;
    const usage = result?.usage;
    return {
      client: "agy",
      model: events.find(e => e.event === "init")?.init?.model ?? model,
      result_text: typeof resultText === "string" ? resultText : null,
      usage: usage ? {
        // agy sums all model steps; input_tokens excludes cache reads, output_tokens includes thinking.
        input_tokens: Number.isFinite(usage.input_tokens) ? usage.input_tokens + (usage.cache_read_tokens ?? 0) : null,
        uncached_input_tokens: usage.input_tokens ?? null,
        output_tokens: usage.output_tokens ?? null,
        cost_usd: null,
        num_turns: result.num_turns ?? null,
        duration_ms: result.duration_seconds != null ? Math.round(result.duration_seconds * 1000) : null,
      } : null,
      error: result && result.status && result.status !== "SUCCESS" ? result.status : null,
    };
  },
};

export const CLIENTS = { claude, codex, opencode, agy };

/** "claude:sonnet" → { client: "claude", model: "sonnet", label: "claude:sonnet" }. */
export function parseAgent(spec, defaultEffort = "medium") {
  const [client, ...rest] = spec.split(":");
  if (!Object.hasOwn(CLIENTS, client)) throw new Error(`unknown client ${client} (claude|codex|opencode|agy)`);
  if (!/^(low|medium|high|xhigh|max)$/.test(defaultEffort)) throw new Error(`invalid effort ${defaultEffort}`);
  let model = rest.join(":") || CLIENTS[client].defaultModel;
  let effort = defaultEffort;
  if (client === "agy") {
    if (!rest.join(":")) model = model.replace(/-medium$/, "");
    const neon = /^(gemini-\d+(?:\.\d+)?-neon)(?:-(low|medium|high))?$/.exec(model);
    if (!neon) throw new Error("specify an agy Neon model with a known effort");
    effort = neon[2] ?? defaultEffort;
    if (!/^(low|medium|high)$/.test(effort)) throw new Error(`invalid Neon effort ${effort}`);
    model = `${neon[1]}-${effort}`;
  }
  if (client === "opencode" && model.includes("#")) throw new Error("use --effort for OpenCode");
  return { client, model, effort, label: `${client}:${model}` };
}

/** Client-neutral view of one finished trial (also written to <trial>/final.json). */
export function normalizeTrial(trial) {
  const meta = JSON.parse(readFileSync(join(trial, "trial.json"), "utf8"));
  const client = CLIENTS[meta.client ?? "claude"];
  return client.normalize(trial, meta.model ?? null);
}
