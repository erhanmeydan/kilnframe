import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { removeTempDir } from "../temp-dir.js";
import { dirname, join, resolve } from "node:path";
import type { Defaults } from "../config.js";
import { checkProject, isUnexplained, sceneOfFinding, type CheckFinding } from "../hyperframes.js";
import { assembleProject } from "../project/assemble.js";
import { UsageMeter, type TextProvider } from "../providers/types.js";
import { sceneMode, type Plan } from "../schemas/plan.js";
import type { Transcript } from "../schemas/transcript.js";
import { prepareAssets, readAssetText, type AssetInput } from "../assets.js";
import { prepareFrames, type FrameInput } from "../frames.js";
import { loadRecipes, type RecipeInfo } from "../recipes.js";
import { loadStyle } from "../styles.js";
import {
  composeScene,
  repairScene,
  sceneAssetSrcs,
  staticSceneProblems,
  type ComposeContext,
  type ComposedScene,
  keepRejected,
} from "./compose.js";
import { planInsert, type PlanJob } from "./plan.js";
import { extractHtml } from "../prompts.js";
import { renderPlan, reviewTimes, sharedShotsDir, type RenderPlanResult } from "./render.js";
import { emptyCheckTimes, emptySceneFindings } from "../empty.js";
import { takeShots } from "../shots.js";
import { failurePicture } from "../failure-picture.js";
import { overlayHazeFindings } from "../haze.js";
import { transcribe } from "./transcribe.js";
import { type Price, loadModelCatalog, usageCost } from "../models.js";
import { cutAudio } from "../media/audio.js";
import { correctTranscript } from "../align.js";

export interface PipelineOptions {
  audioPath: string;
  outDir: string;
  job: PlanJob;
  provider: TextProvider;
  defaults: Defaults;
  language?: string | undefined;
  /** Cut this range (seconds) out of the audio file first, e.g. the panel's in/out on a full export. */
  range?: { startS: number; endS: number } | undefined;
  /** The text that was read aloud (story mode): its words replace what Whisper heard, on Whisper's times. */
  script?: string | undefined;
  /** Reuse an existing transcript instead of running Whisper. */
  transcript?: Transcript | undefined;
  stillsOnly?: boolean;
  maxRepairRounds?: number;
  /** The editor's own images. */
  assets?: AssetInput[];
  /** Frames of the footage under the range, for choosing overlays and placing them beside the speaker. */
  frames?: FrameInput[];
  /** Fill scenes from scene recipes where the plan picks one; left out, the settings decide (off for now). */
  recipes?: boolean;
  onProgress?: (message: string) => void;
}

export interface PipelineResult {
  plan: Plan;
  render: RenderPlanResult;
  usage: UsageMeter;
  repairRounds: number;
}

/** Which scene a HyperFrames finding belongs to, from its file or selector. */
export function findingScene(f: CheckFinding, sceneIds: string[]): string | null {
  const placed = sceneOfFinding(f, sceneIds);
  if (placed) return placed;
  // Runtime errors are reported against index.html; the scene usually names itself in the message
  // ("s2 build error", "#s2-card"). Only attribute when exactly one scene is named.
  const named = sceneIds.filter((id) => new RegExp(`(^|[^a-z0-9])${id}([^0-9]|$)`).test(f.message));
  return named.length === 1 ? (named[0] as string) : null;
}

/**
 * Finds which scenes throw at runtime by checking each one alone in a small project (all in parallel,
 * about 9 s for 9 scenes). Used when HyperFrames reports errors against index.html without naming a
 * scene. Only runtime errors count: isolated scenes can show seek warnings that the full project does not.
 */
export async function isolateRuntimeErrors(
  plan: Plan,
  scenes: Record<string, string>,
  workDir: string,
  assetsDir?: string,
): Promise<Map<string, CheckFinding[]>> {
  const found = new Map<string, CheckFinding[]>();
  await Promise.all(
    plan.scenes.map(async (s) => {
      const len = s.end_frame - s.start_frame;
      const single: Plan = {
        ...plan,
        duration_frames: len,
        scenes: [{ ...s, start_frame: 0, end_frame: len, sfx: [] }],
      };
      const dir = join(workDir, s.id);
      assembleProject({
        plan: single,
        scenes: { [s.id]: scenes[s.id] as string },
        projectDir: dir,
        assetsDir,
      });
      const check = await checkProject(dir);
      // a browser that failed to start says nothing about this scene
      if (check.environmentError) return;
      const runtime = check.errors.filter((e) => e.section === "runtime");
      if (runtime.length) found.set(s.id, runtime);
    }),
  );
  return found;
}

/**
 * The check, run again once when it could not run at all (Chrome failed to start). A second
 * failure ends the job with a readable message: it is the machine, and no scene repair would fix it.
 */
export async function checkOrEnvironmentError(
  projectDir: string,
  log: (message: string) => void,
  check: typeof checkProject = checkProject,
): Promise<Awaited<ReturnType<typeof checkProject>>> {
  const first = await check(projectDir);
  if (!first.environmentError) return first;
  log(`The check could not run (${first.environmentError}); trying once more`);
  const second = await check(projectDir);
  if (!second.environmentError) return second;
  throw new Error(
    `The browser that checks the animation could not run on this computer: ${second.environmentError}\nClose other heavy apps or restart Kilnframe, then try again. No scene was sent for repair.`,
  );
}

function writeJson(path: string, data: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
}

export interface RepairLoopOptions {
  ctx: ComposeContext;
  plan: Plan;
  /** Composed scenes with their conversations; repaired scenes are replaced in place. */
  composed: Map<string, ComposedScene>;
  outDir: string;
  maxRounds: number;
  log: (message: string) => void;
  /** Called before giving up, e.g. to write usage.json. */
  onGiveUp?: () => void;
}

/**
 * Assembles the project, runs HyperFrames' check and sends the findings back to the scenes they belong to,
 * up to maxRounds times. Returns the number of repair rounds used.
 */
export async function validateAndRepair(a: RepairLoopOptions): Promise<number> {
  const { ctx, plan, composed, outDir, maxRounds, log } = a;
  const projectDir = join(outDir, "project");
  const sceneIds = plan.scenes.map((s) => s.id);
  let round = 0;
  let limit = maxRounds;
  let pixelsFailed = false;
  // Static problems in a rejected repair reply, told to the model in the next round.
  const rejected = new Map<string, string[]>();
  for (;;) {
    const scenes = Object.fromEntries([...composed.values()].map((c) => [c.id, c.html]));
    assembleProject({ plan, scenes, projectDir, assetsDir: join(outDir, "assets") });
    log(round === 0 ? "Validating (hyperframes check)" : `Validating after repair round ${round}`);
    let check = await checkOrEnvironmentError(projectDir, log);
    // a check that failed without saying why (a pass cut short) names nothing a scene could fix: it is checked once
    // more, and when it says nothing again the job stops with that, rather than every scene going to repair
    if (check.errors.some(isUnexplained)) {
      log("The check failed without saying why; checking again");
      check = await checkOrEnvironmentError(projectDir, log);
      if (check.errors.some(isUnexplained)) {
        writeJson(join(outDir, "check.json"), check.raw);
        a.onGiveUp?.();
        throw new Error(
          "HyperFrames' check failed without saying why, twice: there is nothing a repair could fix.",
        );
      }
    }
    writeJson(join(outDir, "check.json"), check.raw);
    // every round is kept, so a run shows what had to be repaired (the benchmark reads these)
    writeJson(join(outDir, "checks", `round-${round}.json`), check.raw);
    let errors = check.errors;
    if (check.ok) {
      // the code passed; an overlay may still lay a faint layer over the speaker, which only the pixels show
      // one snapshot run for the haze and empty checks and the review stills after them (shots.ts)
      const { usual: times, candidates } = reviewTimes(plan, ctx.transcript.words);
      const shoot = await takeShots(
        projectDir,
        [...times, ...emptyCheckTimes(plan, times).flat(), ...candidates.flat()],
        sharedShotsDir(outDir),
      );
      const hazeDir = join(outDir, "checks", "haze");
      const emptyDir = join(outDir, "checks", "empty");
      errors = await overlayHazeFindings(plan, projectDir, times, hazeDir, shoot);
      if (errors.length) writeJson(join(outDir, "checks", `haze-${round}.json`), errors);
      // and a scene may run cleanly yet show nothing: a camera looking past its objects
      const empty = await emptySceneFindings(plan, projectDir, times, emptyDir, shoot);
      if (empty.length) writeJson(join(outDir, "checks", `empty-${round}.json`), empty);
      errors = [...errors, ...empty];
      // the verdicts are in the JSON; the shots behind them are only work files, kept for the stills only
      // when the project passed (the next round changes it)
      for (const dir of [hazeDir, emptyDir]) rmSync(dir, { recursive: true, force: true });
      if (errors.length) rmSync(sharedShotsDir(outDir), { recursive: true, force: true });
      // the pixels are looked at only once the code passes, which can first happen in the last round:
      // their findings then get one repair of their own instead of failing the job unrepaired
      if (errors.length && !pixelsFailed && round >= limit) limit = round + 1;
      if (errors.length) pixelsFailed = true;
    }
    if (!errors.length) break;
    if (round >= limit) {
      const list = errors.map((e) => `${e.code ?? "check"}: ${e.message}`).join("\n- ");
      // the panel shows where it went wrong (checks/failed.jpg), so the error reads as a check, not a crash
      await failurePicture(projectDir, errors, outDir, plan);
      a.onGiveUp?.();
      throw new Error(
        `The composition still fails validation after ${round} repair rounds:\n- ${list}`,
      );
    }
    round++;
    const byScene = new Map<string, CheckFinding[]>();
    const unattributed: CheckFinding[] = [];
    for (const f of errors) {
      const id = findingScene(f, sceneIds);
      if (id) byScene.set(id, [...(byScene.get(id) ?? []), f]);
      else unattributed.push(f);
    }
    // Errors without an owner most likely come from the scenes already failing; only when no scene is
    // named at all does every scene get them (repairing all scenes is slow and costly).
    if (unattributed.length && byScene.size === 0) {
      log("Locating the failing scenes");
      const scenes = Object.fromEntries([...composed.values()].map((c) => [c.id, c.html]));
      const isolateDir = join(outDir, "isolate");
      try {
        const isolated = await isolateRuntimeErrors(
          plan,
          scenes,
          isolateDir,
          join(outDir, "assets"),
        );
        for (const [id, findings] of isolated) byScene.set(id, findings);
      } finally {
        // a small project per scene, each with its own copy of vendor/: not kept
        removeTempDir(isolateDir);
      }
    }
    if (unattributed.length) {
      for (const target of byScene.size ? [...byScene.keys()] : sceneIds) {
        byScene.set(target, [...(byScene.get(target) ?? []), ...unattributed]);
      }
    }
    log(
      `Repairing ${[...byScene.entries()]
        .map(([id, fs]) => `${id} (${[...new Set(fs.map((f) => f.code ?? "check"))].join(", ")})`)
        .join(", ")}`,
    );
    await Promise.all(
      [...byScene.entries()].map(async ([id, findings]) => {
        const scene = plan.scenes.find((s) => s.id === id);
        const prev = composed.get(id);
        if (!scene || !prev) return;
        const problems = [
          ...findings.map(
            (f) =>
              `${f.code ? `[${f.code}] ` : ""}${f.message}${f.fixHint ? ` Fix: ${f.fixHint}` : ""}`,
          ),
          ...(rejected.get(id) ?? []).map((m) => `Your previous fix was rejected: ${m}`),
        ];
        rejected.delete(id);
        // a recipe scene has no code of the model's to repair: write it freely instead
        if (prev.recipe) {
          log(`Recomposing ${id} without its recipe`);
          try {
            composed.set(id, await composeScene(ctx, scene, 3, { free: true }));
          } catch (err) {
            log(`Recomposing ${id} failed: ${err instanceof Error ? err.message : String(err)}`);
          }
          return;
        }
        const reply = await repairScene(
          ctx,
          scene,
          prev.messages,
          problems,
          `repair ${id} round ${round}`,
          prev.html,
        );
        try {
          const html = extractHtml(reply);
          const extra = staticSceneProblems(
            html,
            id,
            sceneAssetSrcs(plan, scene),
            sceneMode(plan, scene) === "overlay",
          );
          if (extra.length === 0) composed.set(id, { ...prev, html });
          else {
            rejected.set(id, extra);
            keepRejected(ctx.rejectedDir, `${id}-repair-${round}`, reply, extra);
            log(`Repair of ${id} rejected: ${extra.join(" ")}`);
          }
        } catch (err) {
          // keep the previous version; the next check round reports it again
          const msg = err instanceof Error ? err.message : String(err);
          rejected.set(id, [msg]);
          log(`Repair of ${id} rejected: ${msg}`);
        }
      }),
    );
  }

  return round;
}

/** The recipes a job may use: the caller's choice, else the settings' switch. */
export function pipelineRecipes(enabled: boolean | undefined, defaults: Defaults): RecipeInfo[] {
  return (enabled ?? defaults.recipes.enabled) ? loadRecipes() : [];
}

/** transcribe → plan → compose → validate (with repair) → stills → render → deliver → sfx. */
export async function runPipeline(o: PipelineOptions): Promise<PipelineResult> {
  const log = o.onProgress ?? (() => {});
  const outDir = resolve(o.outDir);
  mkdirSync(outDir, { recursive: true });
  const usage = new UsageMeter();
  // a model models.json does not know may have its price in the provider's list (OpenRouter); looked up
  // in the background, it is there long before the job ends
  let listed: { model: string; price: Price | undefined } | undefined;
  const lookupModel = o.provider.model;
  void o.provider
    .modelPrice?.()
    .then((price) => (listed = { model: lookupModel, price }))
    .catch(() => {});
  const writeUsage = () => {
    const total = usage.total();
    const model = o.provider.model;
    const price =
      loadModelCatalog().models[model]?.price ??
      (listed?.model === model ? listed.price : undefined);
    writeJson(join(outDir, "usage.json"), {
      model: o.provider.model,
      total,
      billing: o.provider.billing ?? "api",
      costUsd: o.provider.billing === "plan" ? 0 : usageCost(total, price),
      listPriceUsd: total.listPriceUsd || usageCost(total, price),
      calls: usage.calls,
    });
  };
  let finished = false;
  try {
    o.provider.preflight?.();
    const provider = usage.wrap(o.provider);
    const style = loadStyle(o.job.style);

    let audioPath = o.audioPath;
    if (o.range) {
      audioPath = join(outDir, "range.wav");
      log(`Cutting audio ${o.range.startS.toFixed(2)}-${o.range.endS.toFixed(2)} s`);
      await cutAudio(o.audioPath, audioPath, o.range.startS, o.range.endS);
    }
    const heard =
      o.transcript ??
      (await transcribe({
        audioPath,
        defaults: o.defaults,
        language: o.language,
        onProgress: log,
      }));
    const transcript = o.script && !o.transcript ? correctTranscript(heard, o.script, log) : heard;
    writeJson(join(outDir, "transcript.json"), transcript);
    // the review step (stages/review.ts) renders later from this folder and needs the speech for the preview
    writeJson(join(outDir, "run.json"), { speechPath: resolve(audioPath), style: o.job.style });

    const assets = prepareAssets(o.assets ?? [], outDir);
    if (assets.length) {
      log(`Images: ${assets.length} added by the editor`);
      // the text in screenshots lets a scene mark the exact line; without it (no reader data offline) the images are still used
      try {
        await readAssetText(assets, outDir, o.defaults.ocr, log);
      } catch (err) {
        log(`Text in the images could not be read: ${err instanceof Error ? err.message : String(err)}`);
      }
      const read = assets.filter((a) => a.lines?.length);
      if (read.length)
        log(`Text read: ${read.map((a) => `${a.id} ${a.lines?.length} line(s)`).join(", ")}`);
    }
    const frames = prepareFrames(o.frames ?? [], outDir);
    if (frames.length) log(`Frames of the footage: ${frames.length}`);
    const recipes = pipelineRecipes(o.recipes, o.defaults);
    const plan = await planInsert({
      provider,
      transcript,
      style,
      job: { ...o.job, assets, frames },
      onProgress: log,
      recipes,
    });
    writeJson(join(outDir, "plan.json"), plan);
    log(
      `Plan: ${plan.scenes.length} scene(s): ${plan.scenes.map((s) => `${s.id} ${s.technique} ${sceneMode(plan, s)}`).join(", ")}${plan.speaker ? `, speaker ${plan.speaker.side}` : ""}`,
    );

    const ctx: ComposeContext = {
      provider,
      plan,
      transcript,
      style,
      assetPreviews: Object.fromEntries(assets.map((a) => [a.id, a.preview])),
      frames,
      rejectedDir: join(outDir, "rejected"),
      recipes,
    };
    log(`Composing ${plan.scenes.length} scene(s)`);
    const composed = new Map<string, ComposedScene>();
    // one line per finished scene: composing takes minutes and the panel shows how far it is
    let written = 0;
    for (const result of await Promise.all(
      plan.scenes.map((s) =>
        composeScene(ctx, s).then((r) => {
          log(
            `Composed ${r.id}${r.recipe ? ` from recipe ${r.recipe}` : ""} (${++written}/${plan.scenes.length})`,
          );
          return r;
        }),
      ),
    ))
      composed.set(result.id, result);

    const round = await validateAndRepair({
      ctx,
      plan,
      composed,
      outDir,
      maxRounds: o.maxRepairRounds ?? 3,
      log,
    });

    const render = await renderPlan({
      plan,
      scenes: Object.fromEntries([...composed.values()].map((c) => [c.id, c.html])),
      outDir: outDir,
      stillsOnly: o.stillsOnly ?? false,
      prechecked: true,
      speechPath: existsSync(audioPath) ? audioPath : undefined,
      onProgress: log,
    });
    finished = true;
    return { plan, render, usage, repairRounds: round };
  } finally {
    // a failed run still shows what it cost: plan, compose and repairs were paid for even if render fails
    if (finished) writeUsage();
    else if (usage.calls.length)
      try {
        writeUsage();
      } catch {
        // the job's own error matters more than its cost note
      }
  }
}
