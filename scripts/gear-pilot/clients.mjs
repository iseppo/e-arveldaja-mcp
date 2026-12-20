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

const readJsonl = file => existsSync(file)
  ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean)
  : [];

const scrubbedEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("EARVELDAJA_") && !key.startsWith("GEAR_PILOT_")));

// ------------------------------------------------------------------ claude

const claude = {
  defaultModel: "sonnet",
  command({ prompt, model, launcher, trial, cwd, budgetUsd, effort }) {
    writeFileSync(join(trial, "mcp.json"), JSON.stringify({ mcpServers: { ledger: { command: launcher.command, args: launcher.args, env: launcher.env } } }, null, 2));
    return {
      cmd: "claude",
      args: [
        "-p", prompt, "--model", model, "--setting-sources", "", "--disable-slash-commands", "--tools", "", "--strict-mcp-config",
        "--mcp-config", join(trial, "mcp.json"), "--allowedTools", "mcp__ledger", "--output-format", "stream-json", "--verbose",
        "--no-session-persistence", "--max-budget-usd", String(budgetUsd), ...(effort ? ["--effort", effort] : []),
      ],
      env: scrubbedEnv(),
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
      result_text: typeof result?.result === "string" ? result.result : null,
      usage: result ? {
        input_tokens: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
        uncached_input_tokens: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
        output_tokens: usage.output_tokens ?? 0,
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
  command({ prompt, model, launcher, trial, cwd, effort }) {
    const env = Object.entries(launcher.env).map(([key, value]) => `${key}=${tomlString(value)}`).join(",");
    const disable = ["shell_tool", "unified_exec", "apps", "plugins", "memories", "browser_use", "in_app_browser", "computer_use", "image_generation", "multi_agent", "defer_goal_tools"];
    return {
      cmd: "codex",
      args: [
        "exec", "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "-s", "read-only", "-C", cwd,
        "-m", model, ...(effort ? ["-c", `model_reasoning_effort=${tomlString(effort)}`] : []),
        ...disable.flatMap(feature => ["--disable", feature]), "--no-subagents",
        "-c", "web_search=\"disabled\"", "-c", "approval_policy=\"never\"",
        "-c", `mcp_servers.ledger.command=${tomlString(launcher.command)}`,
        "-c", `mcp_servers.ledger.args=[${launcher.args.map(tomlString).join(",")}]`,
        "-c", `mcp_servers.ledger.env={${env}}`,
        "-c", "mcp_servers.ledger.default_tools_approval_mode=\"approve\"",
        "-c", "mcp_servers.ledger.tool_timeout_sec=300",
        prompt,
      ],
      env: scrubbedEnv(),
      cwd,
      stdinNull: true,
    };
  },
  normalize(trial, model) {
    const events = readJsonl(join(trial, "transcript.jsonl"));
    const messages = events.filter(event => event.type === "item.completed" && event.item?.type === "agent_message");
    const final = [...messages].reverse().find(event => event.item.phase === "final_answer") ?? messages.at(-1);
    const turns = events.filter(event => event.type === "turn.completed");
    if (turns.length === 0) return { client: "codex", model, result_text: final?.item.text ?? null, usage: null };
    const sumOf = key => turns.reduce((total, event) => total + (event.usage?.[key] ?? 0), 0);
    return {
      client: "codex",
      model,
      result_text: final?.item.text ?? null,
      usage: {
        input_tokens: sumOf("input_tokens"),
        uncached_input_tokens: sumOf("input_tokens") - sumOf("cached_input_tokens"),
        output_tokens: sumOf("output_tokens") + sumOf("reasoning_output_tokens"),
        cost_usd: null,
        num_turns: events.filter(event => event.type === "item.completed" && event.item?.type === "mcp_tool_call").length,
        duration_ms: null,
      },
    };
  },
};

// ---------------------------------------------------------------- opencode

const OPENCODE_TOOLS_OFF = ["bash", "edit", "write", "read", "glob", "grep", "list", "patch", "multiedit", "webfetch", "websearch", "codesearch", "todowrite", "todoread", "task", "skill", "lsp", "question"];
const opencode = {
  defaultModel: "google-vertex/gemini-3.8-flash",
  command({ prompt, model, launcher, trial, cwd }) {
    const xdg = join(trial, "opencode-xdg");
    mkdirSync(join(xdg, "opencode"), { recursive: true });
    const [provider] = model.split("/");
    const config = {
      $schema: "https://opencode.ai/config.json",
      model, small_model: model,
      // The owner's provider settings (EU Vertex), nothing else from the user config.
      ...(provider === "google-vertex" ? { provider: { "google-vertex": { options: { project: "tvhindamine", location: "eu" } } } } : {}),
      mcp: { ledger: { type: "local", command: [launcher.command, ...launcher.args], environment: launcher.env, enabled: true, timeout: 300000 } },
      permission: { edit: "deny", bash: "deny", webfetch: "deny", external_directory: "deny" },
      tools: Object.fromEntries(OPENCODE_TOOLS_OFF.map(name => [name, false])),
      autoupdate: false, share: "disabled",
    };
    writeFileSync(join(xdg, "opencode", "opencode.json"), JSON.stringify(config, null, 2));
    return {
      cmd: "opencode",
      args: ["run", "--standalone", "--format", "json", "--archived", "--model", model, prompt],
      env: { ...scrubbedEnv(), XDG_CONFIG_HOME: xdg, OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1" },
      cwd,
      stdinNull: true,
    };
  },
  normalize(trial, model) {
    const events = readJsonl(join(trial, "transcript.jsonl"));
    // Last assistant message's text parts form the answer.
    const texts = events.filter(event => event.type === "text" && typeof event.part?.text === "string");
    const lastMessage = texts.at(-1)?.part.messageID;
    // A provider cutoff after a progress message leaves no final answer.
    // Keep the transcript and usage. Earlier, recovered limits do not count.
    const last = events.at(-1);
    const interrupted = last?.type === "error" && last.error?.type === "provider.free-limit";
    const resultText = texts.length && !interrupted ? texts.filter(event => event.part.messageID === lastMessage).map(event => event.part.text).join("\n") : null;
    const steps = events.filter(event => event.type === "step_finish" && event.part?.tokens);
    const error = events.find(event => event.type === "error");
    if (steps.length === 0) return { client: "opencode", model, result_text: resultText, usage: null, error: error?.error ?? null };
    const sumOf = pick => steps.reduce((total, event) => total + (pick(event.part.tokens) ?? 0), 0);
    return {
      client: "opencode",
      model,
      result_text: resultText,
      usage: {
        input_tokens: sumOf(t => (t.input ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0)),
        uncached_input_tokens: sumOf(t => (t.input ?? 0) + (t.cache?.write ?? 0)),
        output_tokens: sumOf(t => (t.output ?? 0) + (t.reasoning ?? 0)),
        cost_usd: steps.reduce((total, event) => total + (event.part.cost ?? 0), 0),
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
    writeFileSync(join(home, ".gemini", "config", "mcp_config.json"), JSON.stringify({ mcpServers: { ledger: { command: launcher.command, args: launcher.args, env: launcher.env } } }, null, 2));
    const settings = {
      allowNonWorkspaceAccess: false,
      permissions: { allow: ["mcp(ledger/*)"], deny: ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)"] },
    };
    return {
      cmd: "agy",
      args: ["--model", model, "--disable-slash-commands", "--settings", JSON.stringify(settings), "--output-format", "stream-json", "-p", prompt],
      env: { ...scrubbedEnv(), HOME: home, AGY_CLI_DISABLE_AUTO_UPDATE: "1" },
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
      model,
      result_text: typeof resultText === "string" ? resultText : null,
      usage: usage ? {
        // agy sums all model steps; input_tokens excludes cache reads, output_tokens includes thinking.
        input_tokens: (usage.input_tokens ?? 0) + (usage.cache_read_tokens ?? 0),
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
export function parseAgent(spec) {
  const [client, ...rest] = spec.split(":");
  if (!CLIENTS[client]) throw new Error(`unknown client ${client} (claude|codex|opencode|agy)`);
  const model = rest.join(":") || CLIENTS[client].defaultModel;
  return { client, model, label: `${client}:${model}` };
}

/** Client-neutral view of one finished trial (also written to <trial>/final.json). */
export function normalizeTrial(trial) {
  const meta = JSON.parse(readFileSync(join(trial, "trial.json"), "utf8"));
  const client = CLIENTS[meta.client ?? "claude"];
  return client.normalize(trial, meta.model ?? null);
}
