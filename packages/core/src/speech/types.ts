/**
 * Speech providers for story mode: text in, mono 16-bit PCM
 * out. Keys come from the keychain through the caller, like the text providers.
 */

export interface SpeechRequest {
  text: string;
  voice: string;
  /** How to read it, in natural language: "calm and warm, documentary narrator". */
  style?: string | undefined;
  /** ISO 639-1 code of the text ("tr"), for providers that take it; others detect it. */
  language?: string | undefined;
  /** The pieces read before and after this one, so the delivery carries across them. */
  previousText?: string | undefined;
  nextText?: string | undefined;
}

export interface SpeechResult {
  /** Mono 16-bit little-endian PCM samples. */
  pcm: Buffer;
  sampleRate: number;
  /** Audio tokens billed, when the provider reports or implies them. */
  audioTokens: number;
  inputTokens: number;
  /** Characters billed, for providers that charge by the character. */
  characters?: number;
}

export interface SpeechProvider {
  readonly id: string;
  readonly model: string;
  synthesize(req: SpeechRequest): Promise<SpeechResult>;
}

export class SpeechError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
    /** How long the provider asked to wait (a rate limit), when it said. */
    readonly retryAfterS?: number,
  ) {
    super(message);
    this.name = "SpeechError";
  }
}

/** The sub-format GUID of WAVE_FORMAT_EXTENSIBLE starts with the plain format code (1 or 3) in two bytes. */
const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_FLOAT = 3;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;

function clip16(v: number): number {
  return Math.max(-32768, Math.min(32767, Math.round(v)));
}

/** Converts the samples of a WAV to 16-bit PCM; any other layout is refused with a clear message. */
function toPcm16(data: Buffer, format: number, bits: number): Buffer {
  if (format === WAVE_FORMAT_PCM && bits === 16) return data;
  const bytes = bits / 8;
  const known =
    (format === WAVE_FORMAT_PCM && (bits === 24 || bits === 32)) ||
    (format === WAVE_FORMAT_FLOAT && (bits === 32 || bits === 64));
  if (!known)
    throw new SpeechError(
      `The speech server returned a WAV this program cannot read (format ${format}, ${bits} bits); it reads 16, 24 and 32-bit PCM and 32 and 64-bit float.`,
    );
  const count = Math.floor(data.length / bytes);
  const out = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i++) {
    const at = i * bytes;
    let v: number;
    if (format === WAVE_FORMAT_FLOAT)
      v = (bits === 32 ? data.readFloatLE(at) : data.readDoubleLE(at)) * 32768;
    else if (bits === 24) v = data.readIntLE(at, 3) / 256;
    else v = data.readInt32LE(at) / 65536;
    out.writeInt16LE(Number.isNaN(v) ? 0 : clip16(v), i * 2);
  }
  return out;
}

/** The samples of a PCM or float WAV file (the "data" chunk) as 16-bit PCM, and its sample rate. */
export function wavPcm(wav: Buffer): { pcm: Buffer; sampleRate: number; channels: number } {
  if (wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE")
    throw new SpeechError("The speech service did not return a WAV file.");
  let off = 12;
  let sampleRate = 0;
  let channels = 1;
  let format = WAVE_FORMAT_PCM;
  let bits = 16;
  while (off + 8 <= wav.length) {
    const id = wav.toString("ascii", off, off + 4);
    const size = wav.readUInt32LE(off + 4);
    if (id === "fmt " && off + 24 <= wav.length) {
      format = wav.readUInt16LE(off + 8);
      channels = wav.readUInt16LE(off + 10);
      sampleRate = wav.readUInt32LE(off + 12);
      bits = wav.readUInt16LE(off + 22);
      // the extensible header keeps the real format in the first two bytes of its sub-format GUID
      if (format === WAVE_FORMAT_EXTENSIBLE && size >= 40 && off + 8 + 26 <= wav.length)
        format = wav.readUInt16LE(off + 8 + 24);
    } else if (id === "data") {
      // some streams write 0 or 0xFFFFFFFF as the data size; then the data runs to the end
      const end = size && size !== 0xffffffff ? Math.min(wav.length, off + 8 + size) : wav.length;
      return { pcm: toPcm16(wav.subarray(off + 8, end), format, bits), sampleRate, channels };
    }
    off += 8 + size + (size % 2);
  }
  throw new SpeechError("The WAV from the speech service has no audio data.");
}

/** A mono 16-bit PCM WAV file. */
export function pcmWav(pcm: Buffer, sampleRate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
