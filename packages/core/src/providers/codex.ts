import { runAgent, spawnAgent, spawnAgentSync, type AgentRun } from "./agent-binary.js";
import { runAgentProcess, type AgentRunResult } from "./agent-run.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { removeTempDir } from "../temp-dir.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ProviderError,
  mentionsUnavailableModel,
  type Capabilities,
  type TextProvider,
  type TextRequest,
  type TextResponse,
} from "./types.js";

/**
 * Uses the official Codex CLI the user installed and signed in to with their ChatGPT account,
 * the way HyperFrames Studio does. The binary runs unmodified in `codex exec`; this code never reads
 * or stores OpenAI credentials, and the ChatGPT plan pays when the CLI is signed in with it.
 *
 * Checked on Codex CLI 0.155.1 (8 Oct 2026): `codex exec --json` prints one JSON event per line, the reply
 * in item.completed events of type agent_message and the token counts in turn.completed; `-i` attaches
 * images and takes several files, so the prompt goes on stdin.
 */

export interface CodexStatus {
  installed: boolean;
  version: string | null;
  loggedIn: boolean;
  /** "chatgpt" (the plan) or "api_key", from `codex login status`. */
  method: "chatgpt" | "api_key" | null;
}

export function codexStatus(): CodexStatus {
  const version = spawnAgentSync("codex", ["--version"], { encoding: "utf8", timeout: 20_000 });
  if (version.error || version.status !== 0) return codexStatusOf(version, null);
  return codexStatusOf(
    version,
    spawnAgentSync("codex", ["login", "status"], { encoding: "utf8", timeout: 20_000 }),
  );
}

/** codexStatus without blocking: the CLI is asked beside the caller. */
export async function codexStatusAsync(): Promise<CodexStatus> {
  const version = await runAgent("codex", ["--version"], { timeout: 20_000 });
  if (version.error || version.status !== 0) return codexStatusOf(version, null);
  return codexStatusOf(version, await runAgent("codex", ["login", "status"], { timeout: 20_000 }));
}

/** The state from what `codex --version` and `codex login status` printed. */
function codexStatusOf(
  version: AgentRun,
  status: Pick<AgentRun, "stdout" | "stderr"> | null,
): CodexStatus {
  if (version.error || version.status !== 0 || !status)
    return { installed: false, version: null, loggedIn: false, method: null };
  const text = `${status.stdout}\n${status.stderr}`;
  const loggedIn = /logged in/i.test(text) && !/not logged in/i.test(text);
  return {
    installed: true,
    version: version.stdout.trim().split(/\s+/).at(-1) ?? null,
    loggedIn,
    method: !loggedIn ? null : /chatgpt/i.test(text) ? "chatgpt" : "api_key",
  };
}

/** The whole request as one prompt: codex exec takes a single message, its images attached with -i. */
export function codexPrompt(req: TextRequest, imageCount: number): string {
  const turns = req.messages.map((m) => {
    const text = m.content
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("\n");
    return `<${m.role}>\n${text}\n</${m.role}>`;
  });
  return [
    "Answer the last user message below directly in your reply. Do not run commands, read or edit files:",
    "everything you need is in this message and its attached images.",
    imageCount
      ? `${imageCount} image(s) are attached, in the order the messages mention them.`
      : "",
    "",
    "<instructions>",
    req.system,
    "</instructions>",
    "",
    turns.length === 1 ? (turns[0] ?? "") : turns.join("\n\n"),
  ]
    .filter((l) => l !== "")
    .join("\n");
}

interface CodexEvent {
  type?: string;
  item?: { type?: string; text?: string };
  usage?: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number };
  message?: string;
  error?: { message?: string };
}

/** The reply, the token counts and the first error from codex exec's JSON lines. */
export function readCodexEvents(output: string): {
  text: string | null;
  usage: { input: number; cached: number; output: number };
  error: string | null;
} {
  let text: string | null = null;
  let error: string | null = null;
  const usage = { input: 0, cached: 0, output: 0 };
  for (const line of output.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    let e: CodexEvent;
    try {
      e = JSON.parse(line) as CodexEvent;
    } catch {
      continue;
    }
    if (e.type === "item.completed" && e.item?.type === "agent_message" && e.item.text)
      text = e.item.text;
    else if (e.type === "turn.completed" && e.usage) {
      usage.input += e.usage.input_tokens ?? 0;
      usage.cached += e.usage.cached_input_tokens ?? 0;
      usage.output += e.usage.output_tokens ?? 0;
    } else if ((e.type === "error" || e.type === "turn.failed") && !error)
      error = e.message ?? e.error?.message ?? "Codex stopped with an error.";
  }
  return { text, usage, error };
}

export interface CodexOptions {
  /** Empty: Codex's own default model (the editor's config.toml is not read). */
  model: string;
  effort: string;
}

/**
 * A passing error (429, too many requests, an overloaded or timed-out server) is tried again; the plan's usage
 * limit is not, since it lasts hours or days.
 */
export function codexErrorRetryable(error: string): boolean {
  if (/usage limit|hit your limit|quota|insufficient|credits/i.test(error)) return false;
  return /\b429\b|\brate[ _-]?limit|too many requests|overloaded|timed? ?out|\b5\d\d\b|stream disconnected/i.test(
    error,
  );
}

/**
 * Keeps the editor's own Codex setup out of Kilnframe's calls: config.toml (its MCP servers, plugins, hooks,
 * turn-end program, default model and model provider) is not read; the ChatGPT sign-in in CODEX_HOME still is.
 * Measured on Codex CLI 0.169 (22 Nov 2026): -c overrides merge into config.toml, and an MCP server written
 * there by hand (the ChatGPT app's node_repl) started in every call whatever -c said; this flag alone stops
 * it. A call needs no tools: the model and the effort are given on the command line.
 */
export const CODEX_ISOLATION = ["--ignore-user-config"];

export class CodexProvider implements TextProvider {
  readonly name = "codex";
  readonly model: string;
  readonly capabilities: Capabilities = {
    vision: true,
    structuredOutput: false,
    contextWindow: 400_000,
  };
  readonly billing = "plan" as const;
  private readonly effort: string;

  constructor(o: CodexOptions) {
    this.model = o.model;
    this.effort = o.effort;
  }

  preflight(): void {
    this.check(codexStatus());
  }

  /** preflight without blocking: an app's main process checks this way. */
  async preflightAsync(): Promise<void> {
    this.check(await codexStatusAsync());
  }

  private check(s: CodexStatus): void {
    if (!s.installed)
      throw new ProviderError(
        "Codex is not installed. Install it from developers.openai.com/codex/cli, or use an API key.",
        false,
      );
    if (!s.loggedIn)
      throw new ProviderError(
        "Codex is not signed in. Sign in from the settings (it runs `codex login`), then try again.",
        false,
      );
  }

  async complete(req: TextRequest): Promise<TextResponse> {
    const dir = mkdtempSync(join(tmpdir(), "mi-codex-"));
    try {
      const images: string[] = [];
      for (const m of req.messages)
        for (const p of m.content)
          if (p.type === "image") {
            const file = join(
              dir,
              `image-${images.length + 1}.${p.mediaType === "image/png" ? "png" : "jpg"}`,
            );
            writeFileSync(file, Buffer.from(p.base64, "base64"));
            images.push(file);
          }
      const args = [
        "exec",
        "--json",
        "--skip-git-repo-check",
        "--sandbox",
        "read-only",
        // the editor's own MCP servers, hooks and turn-end program would start in every call: child
        // processes that slow it down and, on Windows, hold the work folder
        ...CODEX_ISOLATION,
        "-c",
        `model_reasoning_effort="${this.effort === "max" ? "xhigh" : this.effort}"`,
        ...(this.model ? ["-m", this.model] : []),
        ...images.flatMap((f) => ["-i", f]),
      ];
      const out = await this.run(args, codexPrompt(req, images.length), dir, req.signal);
      const r = readCodexEvents(out.stdout);
      if (r.error) {
        const unavailable = mentionsUnavailableModel(r.error);
        throw new ProviderError(
          `Codex: ${r.error}`,
          codexErrorRetryable(r.error),
          unavailable ? "model-unavailable" : undefined,
        );
      }
      if (out.code !== 0 || !r.text)
        throw new ProviderError(
          `Codex stopped without an answer (exit ${out.code}). ${out.stderr.split("\n").filter(Boolean).at(-1) ?? ""}`.trim(),
          true,
        );
      return {
        text: r.text,
        model: this.model || "codex",
        usage: {
          inputTokens: Math.max(0, r.usage.input - r.usage.cached),
          outputTokens: r.usage.output,
          cacheReadTokens: r.usage.cached,
        },
      };
    } finally {
      removeTempDir(dir);
    }
  }

  private run(
    args: string[],
    prompt: string,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<AgentRunResult> {
    // a scene can take minutes; a stuck run must still end
    return runAgentProcess(spawnAgent("codex", args, { cwd }), prompt, {
      label: "Codex",
      timeoutMs: 30 * 60_000,
      signal,
    });
  }
}
