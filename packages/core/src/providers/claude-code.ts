import { runAgent, spawnAgent, spawnAgentSync, type AgentRun } from "./agent-binary.js";
import { runAgentProcess, type AgentRunResult } from "./agent-run.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ProviderError,
  mentionsUnavailableModel,
  type Capabilities,
  type ChatMessage,
  type ModelInfo,
  type TextProvider,
  type TextRequest,
  type TextResponse,
} from "./types.js";
import { removeTempDir } from "../temp-dir.js";

/**
 * Uses the official Claude Code CLI the user installed and signed in to. The binary is
 * run unmodified in print mode; this code never reads or stores Claude credentials. Billing follows the
 * CLI's own login, so the user's Claude plan pays when they are signed in with claude.ai.
 */

export interface ClaudeCodeStatus {
  installed: boolean;
  version: string | null;
  loggedIn: boolean;
  /** "claude.ai" (plan) or "console" / "api_key" (API billing), as the CLI reports it. */
  authMethod: string | null;
  /** "pro", "max", ... when signed in with a plan. */
  subscription: string | null;
}

/**
 * Variables a running Claude Code session gives the programs it starts. When Kilnframe was opened from such a
 * session (a terminal inside Claude Code), the CLI started for a job took itself for that session's child and
 * waited forever on the session's socket (9 Oct 2026). The editor's own settings (CLAUDE_CONFIG_DIR, a proxy
 * in ANTHROPIC_BASE_URL) are kept.
 */
export function withoutHostSession(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const key of Object.keys(out))
    if (
      key === "CLAUDECODE" ||
      key === "CLAUDE_PID" ||
      key === "AI_AGENT" ||
      key.startsWith("CLAUDE_AGENT_SDK_") ||
      (key.startsWith("CLAUDE_CODE_") && !KEEP.has(key))
    )
      delete out[key];
  return out;
}

/** Claude Code settings an editor may have set on purpose: a headless sign-in and the cloud to run on. */
const KEEP = new Set([
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
  "CLAUDE_CODE_SKIP_VERTEX_AUTH",
]);

/** Environment for the CLI: without our API key, so a signed-in plan is used instead of API billing. */
function cliEnv(usePlan: boolean): NodeJS.ProcessEnv {
  const env = withoutHostSession(process.env);
  if (usePlan) {
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;
  }
  return env;
}

/** Version and sign-in state. Only the fields the settings screen needs are kept (no e-mail or org). */
export function claudeCodeStatus(): ClaudeCodeStatus {
  const version = spawnAgentSync("claude", ["--version"], { encoding: "utf8", timeout: 20_000 });
  if (version.error || version.status !== 0) return claudeCodeStatusOf(version, null);
  const status = spawnAgentSync("claude", ["auth", "status"], {
    encoding: "utf8",
    timeout: 20_000,
    env: cliEnv(true),
  });
  return claudeCodeStatusOf(version, status);
}

/**
 * claudeCodeStatus without blocking: the CLI is asked beside the caller. An app's main process uses this one,
 * as each asking takes about a second.
 */
export async function claudeCodeStatusAsync(): Promise<ClaudeCodeStatus> {
  const version = await runAgent("claude", ["--version"], { timeout: 20_000 });
  if (version.error || version.status !== 0) return claudeCodeStatusOf(version, null);
  return claudeCodeStatusOf(
    version,
    await runAgent("claude", ["auth", "status"], { timeout: 20_000, env: cliEnv(true) }),
  );
}

/** The state from what `claude --version` and `claude auth status` printed. */
function claudeCodeStatusOf(
  version: AgentRun,
  status: Pick<AgentRun, "stdout"> | null,
): ClaudeCodeStatus {
  if (version.error || version.status !== 0 || !status) {
    return {
      installed: false,
      version: null,
      loggedIn: false,
      authMethod: null,
      subscription: null,
    };
  }
  let parsed: { loggedIn?: boolean; authMethod?: string; subscriptionType?: string } = {};
  try {
    parsed = JSON.parse(status.stdout) as typeof parsed;
  } catch {
    // older CLIs print text; treat as unknown
  }
  return {
    installed: true,
    version: (version.stdout.trim().split(/\s+/)[0] ?? null) || null,
    loggedIn: parsed.loggedIn === true,
    authMethod: parsed.authMethod ?? null,
    subscription: parsed.subscriptionType ?? null,
  };
}

/** A block of the one message claude -p is given (the Messages API's text and base64 image blocks). */
export type CliBlock =
  | { type: "text"; text: string }
  | {
      type: "image";
      source: { type: "base64"; media_type: "image/png" | "image/jpeg"; data: string };
    };

/**
 * Folds a conversation into one message: claude -p takes a single message per call. Each message's images
 * stay at its place in the history, as image blocks.
 */
export function conversationContent(messages: ChatMessage[]): CliBlock[] {
  const out: CliBlock[] = [];
  const text = (t: string) => {
    const last = out.at(-1);
    if (last?.type === "text") last.text += t;
    else out.push({ type: "text", text: t });
  };
  const body = (m: ChatMessage) => {
    for (const p of m.content) {
      if (p.type === "image")
        out.push({
          type: "image",
          source: { type: "base64", media_type: p.mediaType, data: p.base64 },
        });
    }
    text(
      m.content
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("\n"),
    );
  };
  if (messages.length > 1) {
    text("This continues an earlier exchange in the same task:\n\n");
    messages.slice(0, -1).forEach((m, i) => {
      text(`${i ? "\n\n" : ""}<${m.role}>\n`);
      body(m);
      text(`\n</${m.role}>`);
    });
    text("\n\nNow answer this message:\n\n");
  }
  const last = messages.at(-1);
  if (last) body(last);
  return out;
}

/** The conversation as one plain prompt, for a request without images. */
export function conversationPrompt(messages: ChatMessage[]): string {
  return conversationContent(messages)
    .map((b) => (b.type === "text" ? b.text : ""))
    .join("");
}

/** The result line of `--output-format stream-json` output, as the plain json format would print it. */
export function streamResult(stdout: string): string {
  const line = stdout
    .split("\n")
    .reverse()
    .find((l) => l.startsWith("{") && l.includes('"type":"result"'));
  return line ?? stdout;
}

interface CliResult {
  is_error?: boolean;
  subtype?: string;
  result?: string;
  stop_reason?: string;
  api_error_status?: number | null;
  total_cost_usd?: number;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
  modelUsage?: Record<string, unknown>;
}

/**
 * The plan's own limit ("Claude AI usage limit reached", "You've hit your limit · resets 3pm"), which no retry
 * fixes. A 429 rate limit or an overloaded API is passing and is tried again.
 */
export function isPlanLimit(detail: string): boolean {
  if (/\b(429|529)\b|rate[_ ]limit|overloaded/i.test(detail)) return false;
  // "reset" alone is not enough: a dropped connection ("connection reset by peer") is passing
  return /usage limit|limit reached|hit your limit|limit will reset|limit\b.*\bresets?\b|\bresets (at|in|on)\b/i.test(
    detail,
  );
}

/** The reply of `claude -p --output-format json`, or the error it stands for. */
export function readClaudeCodeResult(
  out: AgentRunResult,
  ctx: { model: string; purpose: string },
): TextResponse {
  let parsed: CliResult;
  try {
    parsed = JSON.parse(out.stdout) as CliResult;
  } catch {
    throw new ProviderError(
      `Claude Code did not return a result for ${ctx.purpose} (exit ${out.code}). ${out.stderr.trim().slice(0, 300)}`,
      true,
    );
  }
  if (parsed.is_error || parsed.subtype !== "success") {
    const detail = (parsed.result ?? out.stderr).trim().slice(0, 300);
    const limit = isPlanLimit(detail);
    if (!limit && mentionsUnavailableModel(detail)) {
      throw new ProviderError(
        `Claude Code cannot use the model "${ctx.model}": ${detail}`,
        false,
        "model-unavailable",
      );
    }
    throw new ProviderError(
      limit
        ? `Claude plan usage limit reached: ${detail}. Wait for the limit to reset or use an API key.`
        : `Claude Code failed on ${ctx.purpose}: ${detail}`,
      !limit,
    );
  }
  if (parsed.stop_reason === "refusal") {
    throw new ProviderError(
      "The model declined this request. Try rewording the note or the content.",
      false,
    );
  }
  if (parsed.stop_reason === "max_tokens") {
    throw new ProviderError(
      `Claude Code's reply for ${ctx.purpose} was cut off at the output limit.`,
      true,
      "cut-off",
    );
  }
  const u = parsed.usage ?? {};
  return {
    text: parsed.result ?? "",
    model: Object.keys(parsed.modelUsage ?? {})[0] ?? ctx.model,
    usage: {
      inputTokens: u.input_tokens ?? 0,
      outputTokens: u.output_tokens ?? 0,
      cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
      cacheReadTokens: u.cache_read_input_tokens ?? 0,
      ...(parsed.total_cost_usd !== undefined ? { listPriceUsd: parsed.total_cost_usd } : {}),
    },
  };
}

export interface ClaudeCodeOptions {
  model: string;
  effort: string;
  /** true: bill the signed-in plan (strip API keys from the CLI's environment). */
  usePlan?: boolean;
}

export class ClaudeCodeProvider implements TextProvider {
  readonly name = "claude-code";
  readonly model: string;
  readonly capabilities: Capabilities = {
    vision: true,
    structuredOutput: false,
    contextWindow: 200_000,
  };
  readonly billing: "plan" | "api";
  private readonly effort: string;
  private readonly usePlan: boolean;

  constructor(o: ClaudeCodeOptions) {
    this.model = o.model;
    this.effort = o.effort;
    this.usePlan = o.usePlan ?? true;
    this.billing = this.usePlan ? "plan" : "api";
  }

  preflight(): void {
    this.check(claudeCodeStatus());
  }

  /** preflight without blocking: an app's main process checks this way. */
  async preflightAsync(): Promise<void> {
    this.check(await claudeCodeStatusAsync());
  }

  private check(s: ClaudeCodeStatus): void {
    if (!s.installed) {
      throw new ProviderError(
        "Claude Code is not installed. Install it from claude.com/code, or use an API key.",
        false,
      );
    }
    if (!s.loggedIn) {
      throw new ProviderError(
        "Claude Code is not signed in. Run `claude auth login` in a terminal, then try again.",
        false,
      );
    }
  }

  async listModels(): Promise<ModelInfo[]> {
    // The CLI has no model list; it accepts the current model IDs and the aliases opus, sonnet, haiku.
    return ["claude-opus-5-5", "claude-fable-5-2", "claude-sonnet-5-5", "claude-haiku-4-5"].map(
      (id) => ({
        id,
        displayName: id,
        contextWindow: null,
        vision: true,
      }),
    );
  }

  async complete(req: TextRequest): Promise<TextResponse> {
    const work = mkdtempSync(join(tmpdir(), "mi-claude-"));
    try {
      // images go inside the message (stream-json input); pointing the model at files for its Read tool
      // took three extra turns per call
      const hasImages = req.messages.some((m) => m.content.some((p) => p.type === "image"));
      const args = claudeCodeArgs({
        model: this.model,
        effort: this.effort,
        system: req.system,
        hasImages,
      });
      const input = hasImages
        ? `${JSON.stringify({ type: "user", message: { role: "user", content: conversationContent(req.messages) } })}\n`
        : conversationPrompt(req.messages);
      const out = await run(args, input, work, cliEnv(this.usePlan), req.signal);
      const result = hasImages ? { ...out, stdout: streamResult(out.stdout) } : out;
      return readClaudeCodeResult(result, { model: this.model, purpose: req.purpose });
    } finally {
      removeTempDir(work);
    }
  }
}

/** The arguments of one non-interactive Claude Code call. */
export function claudeCodeArgs(o: {
  model: string;
  effort: string;
  system: string;
  hasImages: boolean;
}): string[] {
  return [
    "-p",
    "--output-format",
    o.hasImages ? "stream-json" : "json",
    ...(o.hasImages ? ["--input-format", "stream-json", "--verbose"] : []),
    "--model",
    o.model,
    "--effort",
    o.effort,
    "--tools",
    "",
    "--no-session-persistence",
    "--strict-mcp-config",
    // the editor's own hooks (SessionStart context, orchestration tools such as ruflo) would run inside
    // every call: they add text to the prompt and, on Windows, child processes that hold the work folder
    "--settings",
    JSON.stringify({ disableAllHooks: true }),
    "--system-prompt",
    o.system,
  ];
}

function run(
  args: string[],
  input: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<AgentRunResult> {
  // a scene can take minutes; a CLI stuck on the network or a prompt must still end
  return runAgentProcess(spawnAgent("claude", args, { cwd, env }), input, {
    label: "Claude Code",
    timeoutMs: 30 * 60_000,
    signal,
  });
}
