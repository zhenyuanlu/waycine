/**
 * The external ffmpeg: lookup (`--ffmpeg` > `WAYCINE_FFMPEG` > PATH) and an
 * H.264 encoder (libx264, or NVIDIA NVENC when asked for) fed raw RGBA frames
 * on standard input. ffmpeg is never bundled; it is spawned with an argument
 * array (no shell).
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import type { FpsRational } from 'waycine/node';
import { CliError, type EncoderChoice } from './args.js';

/** Where to look for ffmpeg. */
export interface FfmpegLookup {
  /** `--ffmpeg` value, if given. */
  flag?: string;
  /** Environment (`WAYCINE_FFMPEG`, `PATH`). */
  env: Readonly<Record<string, string | undefined>>;
  /** Directory relative paths resolve against. */
  cwd: string;
  /** Host platform (default `process.platform`). */
  platform?: NodeJS.Platform;
}

function isFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Suffixes to try, in order: on Windows `.exe`, then `.com`, then the name as
 * given (last, so a POSIX shim called `ffmpeg` next to `ffmpeg.exe`, as in
 * node_modules/.bin or MSYS, never wins). `.cmd` and `.bat` are left out:
 * `spawn` cannot run them without a shell, which the CLI never uses.
 * Elsewhere only the name as given.
 */
function exeSuffixes(platform: NodeJS.Platform): readonly string[] {
  return platform === 'win32' ? ['.exe', '.com', ''] : [''];
}

/** The first of `path` + each suffix that is a file. */
function executableAt(path: string, platform: NodeJS.Platform): string | undefined {
  return exeSuffixes(platform)
    .map((ext) => path + ext)
    .find(isFile);
}

/** First executable called `name` on PATH (`.exe` / `.com` first on Windows), or undefined. */
export function searchPath(
  name: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  // Windows environments spell PATH in any case.
  const pathVar =
    env.PATH ?? Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
  const sep = platform === 'win32' ? ';' : delimiter;
  for (const dir of pathVar.split(sep)) {
    const clean = dir.trim().replace(/^"(.*)"$/, '$1');
    if (clean === '') continue;
    const found = executableAt(join(clean, name), platform);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Help text shown when ffmpeg cannot be found. */
export const FFMPEG_MISSING_HELP =
  'Waycine does not bundle ffmpeg. Install it (https://ffmpeg.org/download.html) and put it on PATH, ' +
  'set WAYCINE_FFMPEG to its path, or pass --ffmpeg <path>. ' +
  'To render without ffmpeg, write PNG frames with --frames-dir <dir>.';

/**
 * Path of the ffmpeg to use: `--ffmpeg` > `WAYCINE_FFMPEG` > PATH. A value
 * with a slash or backslash is a path (relative to `cwd`); a bare name such as
 * `ffmpeg` is only looked up on PATH, never in the working directory. Throws a
 * `CliError` when none is found.
 */
export function findFfmpeg(lookup: FfmpegLookup): string {
  const platform = lookup.platform ?? process.platform;
  const explicit: [string, string | undefined][] = [
    ['--ffmpeg', lookup.flag],
    ['WAYCINE_FFMPEG', lookup.env.WAYCINE_FFMPEG],
  ];
  for (const [source, value] of explicit) {
    if (value === undefined || value.trim() === '') continue;
    const name = value.trim();
    const found = /[\\/]/.test(name)
      ? executableAt(resolve(lookup.cwd, name), platform)
      : searchPath(name, lookup.env, platform);
    if (found !== undefined) return found;
    throw new CliError(`ffmpeg not found at ${value} (from ${source}). ${FFMPEG_MISSING_HELP}`);
  }
  const found = searchPath('ffmpeg', lookup.env, platform);
  if (found === undefined) {
    throw new CliError(`ffmpeg was not found on PATH. ${FFMPEG_MISSING_HELP}`);
  }
  return found;
}

/** The H.264 encoders: `x264` runs on the CPU, `nvenc` on an NVIDIA graphics card. */
export type VideoEncoder = 'x264' | 'nvenc';

/** Encoder settings. */
export interface EncodeSettings {
  /** Frame width in px (even). */
  width: number;
  /** Frame height in px (even). */
  height: number;
  /** Exact frame rate. */
  fps: FpsRational;
  /** Quality, 0..51 (default 16): the x264 constant rate factor, mapped to `-cq` for nvenc. */
  crf: number;
  /** Encoder (default `x264`). */
  encoder?: VideoEncoder;
  /** Output file path. */
  out: string;
}

/**
 * RGB -> BT.709 limited-range yuv420p. `setparams` stamps the colour
 * primaries and transfer on the frames too: recent ffmpeg builds take the
 * stream's tags from the filtered frames, so the `-color_*` output options
 * alone left primaries and transfer "unknown" (the matrix came from `scale`).
 */
export const VIDEO_FILTER =
  'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,' +
  'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv';

/**
 * The nvenc `-cq` that stands for `--crf`: eight steps higher gives about the
 * quality of x264 at that CRF on rendered map frames (SSIM, PSNR, VMAF). Never
 * 0, which nvenc reads as "no target"; at most 51.
 */
export function nvencCq(crf: number): number {
  return Math.min(crf + 8, 51);
}

/** The video codec and its quality settings (profile, GOP and B-frame count are shared). */
function codecArgs(s: EncodeSettings): string[] {
  if (s.encoder !== 'nvenc') return ['-c:v', 'libx264', '-preset', 'slow', '-crf', String(s.crf)];
  return [
    '-c:v',
    'h264_nvenc',
    '-preset',
    'p7',
    '-tune',
    'hq',
    '-rc',
    'vbr',
    '-b:v',
    '0',
    '-cq',
    String(nvencCq(s.crf)),
    '-multipass',
    'fullres',
    '-rc-lookahead',
    '32',
    '-b_ref_mode',
    'middle',
  ];
}

/**
 * ffmpeg arguments: raw RGBA on stdin -> H.264 High, yuv420p, BT.709 limited
 * range with explicit colour tags, keyframe every 2 s, 3 B-frames, fast start,
 * no audio. With x264 this mirrors the original renderer's final mux.
 */
export function encoderArgs(s: EncodeSettings): string[] {
  const gop = Math.max(1, Math.round((2 * s.fps.num) / s.fps.den));
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgba',
    '-s',
    `${s.width}x${s.height}`,
    '-r',
    `${s.fps.num}/${s.fps.den}`,
    '-i',
    '-',
    '-vf',
    VIDEO_FILTER,
    ...codecArgs(s),
    '-profile:v',
    'high',
    '-g',
    String(gop),
    '-bf',
    '3',
    '-color_primaries',
    'bt709',
    '-color_trc',
    'bt709',
    '-colorspace',
    'bt709',
    '-color_range',
    'tv',
    '-movflags',
    '+faststart',
    '-an',
    s.out,
  ];
}

/** A running ffmpeg encode. */
export interface Encoder {
  /** Writes one RGBA frame (width x height x 4 bytes); resolves once ffmpeg has taken it. */
  write(frame: Uint8Array | Uint8ClampedArray): Promise<void>;
  /** Closes stdin and waits for ffmpeg; rejects when it fails. */
  finish(): Promise<void>;
  /** Kills ffmpeg (after an error or a cancel) and waits for it to exit. */
  abort(): Promise<void>;
}

/** Keeps the last `max` characters of ffmpeg's standard error for error messages. */
function stderrTail(child: ChildProcess, max = 2000): () => string {
  let tail = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    tail = (tail + chunk).slice(-max);
  });
  return () => tail.trim();
}

/** Starts ffmpeg with `args` (default `encoderArgs(settings)`). */
export function startEncoder(
  ffmpegPath: string,
  settings: EncodeSettings,
  args: readonly string[] = encoderArgs(settings),
): Encoder {
  const frameBytes = settings.width * settings.height * 4;
  const child = spawn(ffmpegPath, args, {
    stdio: ['pipe', 'ignore', 'pipe'],
    windowsHide: true,
  });
  const tail = stderrTail(child);
  let failure: Error | undefined;
  const exited = new Promise<number | null>((resolveExit) => {
    child.on('error', (error) => {
      failure ??= new CliError(`Could not start ffmpeg (${ffmpegPath}): ${error.message}`);
      resolveExit(null);
    });
    child.on('close', (code) => resolveExit(code));
  });
  const stdin = child.stdin;
  if (stdin === null) throw new CliError('ffmpeg has no standard input.');
  // EPIPE when ffmpeg dies early; reported through `failure` and the exit code instead.
  stdin.on('error', (error) => {
    failure ??= error;
  });

  const failed = async (): Promise<never> => {
    const code = await exited;
    const detail = tail();
    throw failure instanceof CliError
      ? failure
      : new CliError(
          `ffmpeg stopped unexpectedly (exit code ${code ?? 'none'})${detail ? `:\n${detail}` : '.'}`,
        );
  };

  return {
    async write(frame: Uint8Array | Uint8ClampedArray): Promise<void> {
      if (frame.byteLength !== frameBytes) {
        throw new Error(`frame has ${frame.byteLength} bytes, expected ${frameBytes}`);
      }
      if (failure !== undefined || child.exitCode !== null) return failed();
      const buf = Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);
      if (!stdin.write(buf)) {
        const ok = await Promise.race([
          once(stdin, 'drain').then(
            () => true,
            () => false,
          ),
          exited.then(() => false),
        ]);
        if (!ok) return failed();
      }
    },
    async finish(): Promise<void> {
      stdin.end();
      const code = await exited;
      if (code !== 0 || failure !== undefined) return failed();
    },
    async abort(): Promise<void> {
      if (child.exitCode === null && !child.killed) child.kill();
      await exited;
    },
  };
}

/** Side of the test picture in px (nvenc refuses very small frames). */
const PROBE_SIDE = 256;

/**
 * Encodes one black test picture with the nvenc settings an export would use,
 * and writes nothing. Returns undefined when it works, else ffmpeg's message.
 * The encoder list is not enough: a build lists nvenc on computers without an
 * NVIDIA card, and an old card or driver can refuse the settings.
 */
export async function probeNvenc(ffmpegPath: string): Promise<string | undefined> {
  const settings: EncodeSettings = {
    width: PROBE_SIDE,
    height: PROBE_SIDE,
    fps: { num: 30, den: 1 },
    crf: 16,
    encoder: 'nvenc',
    out: '-',
  };
  const args = encoderArgs(settings);
  args.splice(-1, 0, '-f', 'null');
  try {
    const encoder = startEncoder(ffmpegPath, settings, args);
    await encoder.write(new Uint8Array(PROBE_SIDE * PROBE_SIDE * 4));
    await encoder.finish();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** The encoder an export uses. */
export interface ChosenEncoder {
  /** Encoder to use. */
  encoder: VideoEncoder;
  /** Why `auto` fell back to x264. */
  fallback?: string;
}

/**
 * Turns an `--encoder` value into the encoder to use. `x264` never runs the
 * probe. Throws a `CliError` when `nvenc` is asked for by name and does not work.
 */
export async function chooseEncoder(
  choice: EncoderChoice,
  probe: () => Promise<string | undefined>,
): Promise<ChosenEncoder> {
  if (choice === 'x264') return { encoder: 'x264' };
  const failure = await probe();
  if (failure === undefined) return { encoder: 'nvenc' };
  if (choice === 'nvenc') {
    throw new CliError(
      `--encoder nvenc does not work with this ffmpeg on this computer. ` +
        `Use --encoder x264 (the default) or --encoder auto. ${failure}`,
    );
  }
  return { encoder: 'x264', fallback: failure };
}
