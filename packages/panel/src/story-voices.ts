// Story mode's voice list: what the chosen voice becomes when a fresh list comes from the companion.

export interface StoryVoice {
  name: string;
  character: string;
  label?: string;
  own?: boolean;
}

/**
 * The list to show and the voice to keep. A voice that the list does not have falls back to the first of the
 * list (an ElevenLabs voice deleted from the account), except on a local server: many have no voice list at
 * all (the list is then only "default"), so a clone just made or chosen before stays in the list and chosen.
 */
export function reconcileVoices(
  provider: string,
  voices: StoryVoice[],
  current: string,
): { voices: StoryVoice[]; voice: string } {
  if (!voices.length || voices.some((v) => v.name === current)) return { voices, voice: current };
  if (provider === "local" && current)
    return {
      voices: [...voices, { name: current, label: current, character: "", own: true }],
      voice: current,
    };
  return { voices, voice: voices[0]?.name ?? "" };
}
