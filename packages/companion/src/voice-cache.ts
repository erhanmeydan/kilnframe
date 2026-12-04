import { createHash } from "node:crypto";
import { join } from "node:path";

/** What a cloud provider's voice name may be: it is part of a cache file name, so a plain name or an id only. */
export const CLOUD_VOICE_NAME = /^[A-Za-z0-9_.-]{1,60}$/;

/** The longest voice name a local server's voice may have; it never reaches a path unhashed. */
export const LOCAL_VOICE_NAME_MAX = 200;

/**
 * The cache file of a voice sample. A local voice (a clone can be named anything, spaces and Turkish letters
 * included) goes into the name as a hash; a cloud provider's voice keeps today's plain rule and file name.
 */
export function voicePreviewFile(
  dir: string,
  provider: string,
  model: string,
  voice: string,
  language: string,
): string {
  const lang = language.slice(0, 2);
  if (provider === "local") {
    const hash = createHash("sha256").update(voice, "utf8").digest("hex").slice(0, 16);
    const safeModel = model.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 60);
    return join(dir, `local-${safeModel}-${hash}-${lang}.wav`);
  }
  if (!CLOUD_VOICE_NAME.test(voice))
    throw new Error("That voice name cannot be previewed with this provider.");
  return join(dir, `${model}-${voice}-${lang}.wav`);
}
