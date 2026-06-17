import type {
  ConversionWarning,
  ConvertOptions,
  FfmpegCommand,
  FilterStep,
  JobSettings,
  KeyValueArg,
  OutputFileBuild,
  StreamBuild,
  WarningCode,
} from '@types';

import type { InputProbe } from '@probe';

export interface ResolvedOptions {
  ffmpegPath: string;
  destinationDir: string;
  inputOverrides: string[];
  assumeFramerate: number;
  nullDevice: string;
  overwrite: boolean;
  filterThreads?: number;
  inputProbes: (InputProbe | null)[];
  loudnessMeasurementPass: boolean;
}

export function resolveOptions(options: ConvertOptions = {}): ResolvedOptions {
  return {
    ffmpegPath: options.ffmpegPath ?? 'ffmpeg',
    destinationDir: options.destinationDir ?? '.',
    inputOverrides: options.inputOverrides ?? [],
    assumeFramerate: options.assumeFramerate ?? 30,
    nullDevice: options.nullDevice ?? '/dev/null',
    overwrite: options.overwrite ?? true,
    filterThreads: options.filterThreads,
    inputProbes: options.inputProbes ?? [],
    loudnessMeasurementPass: options.loudnessMeasurementPass ?? false,
  };
}

export class JobContext {
  readonly warnings: ConversionWarning[] = [];
  /**
   * Job-input indices for which a loudnorm measurement pass (pass 1) must be
   * emitted, populated by the audio builder when loudnessMeasurementPass is on
   * and no pre-measured loudness is available. Read by the job pipeline to
   * prepend the measurement commands.
   */
  readonly loudnessMeasurementInputs = new Set<number>();
  /**
   * Output timeline frame rate: probed fps of the follow-source input when
   * available, otherwise opts.assumeFramerate. Used for timecode→seconds math
   * on the output timeline (overlays, burn-in, GOP seconds).
   */
  timelineFps: number;
  /** true when timelineFps came from an ffprobe result. */
  timelineFpsFromProbe = false;

  constructor(
    readonly settings: JobSettings,
    readonly options: ResolvedOptions,
  ) {
    this.timelineFps = options.assumeFramerate;
    const follow = Math.min(
      Math.max((settings.FollowSource ?? 1) - 1, 0),
      Math.max((settings.Inputs?.length ?? 1) - 1, 0),
    );
    const probed = options.inputProbes[follow]?.video?.fps;
    if (probed) {
      this.timelineFps = probed;
      this.timelineFpsFromProbe = true;
    }
  }

  /** ffprobe result for job input i (null when not probed). */
  probe(jobInputIndex: number): InputProbe | null {
    return this.options.inputProbes[jobInputIndex] ?? null;
  }

  /** Source fps for job input i: probe → timeline fallback. */
  fpsFor(jobInputIndex: number): number {
    return this.probe(jobInputIndex)?.video?.fps ?? this.timelineFps;
  }

  warn(path: string, message: string, code: WarningCode = 'partial'): void {
    this.warnings.push({ path, code, message });
  }
}

// ---------------------------------------------------------------------------

const SAFE = /^[A-Za-z0-9_/.:=+%@,#?*-]+$/;
export function shellQuote(value: string): string {
  if (value.length > 0 && SAFE.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function expandKV(keyValueArgs: KeyValueArg[]): string[] {
  const flatArgs: string[] = [];
  for (const [key, value] of keyValueArgs) {
    flatArgs.push(`-${key}`);
    if (value !== null) flatArgs.push(value);
  }
  return flatArgs;
}

/**
 * "HH:MM:SS:FF" / "HH:MM:SS;FF" → seconds (FF converted with fps).
 *
 * M1: a ';' frame separator denotes an SMPTE drop-frame timecode. For 29.97 and
 * 59.94 fps, drop-frame numbering skips 2 (or 4) frame numbers at the start of
 * every minute except every tenth minute, so naive `frames/fps` math drifts by
 * up to ~3.6s/hour. We convert drop-frame timecodes via real frame-number math.
 * Non-drop-frame timecodes (':' separator, or other rates) use linear math.
 */
export function timecodeToSeconds(timecode: string, fps: number): number | null {
  const match = timecode.trim().match(/^(\d+):(\d+):(\d+)([:;])(\d+)$/);
  if (!match) return null;
  const [, hoursText, minutesText, secondsText, separator, framesText] = match;
  const hours = Number(hoursText);
  const minutes = Number(minutesText);
  const seconds = Number(secondsText);
  const frames = Number(framesText);

  const isDropFrame = separator === ';';
  // Drop-frame only defined for 29.97 (~30000/1001) and 59.94 (~60000/1001).
  const near = (first: number, second: number) => Math.abs(first - second) < 0.05;
  if (isDropFrame && (near(fps, 30000 / 1001) || near(fps, 60000 / 1001))) {
    // nominal integer frame rate the timecode is counted against (30 or 60)
    const nominal = near(fps, 30000 / 1001) ? 30 : 60;
    const dropPerMinute = nominal === 30 ? 2 : 4; // frames skipped each non-10th minute
    const totalMinutes = hours * 60 + minutes;
    // frames dropped = dropPerMinute * (every minute minus every 10th minute)
    const droppedFrames = dropPerMinute * (totalMinutes - Math.floor(totalMinutes / 10));
    const frameNumber =
      ((hours * 3600 + minutes * 60 + seconds) * nominal + frames) - droppedFrames;
    return frameNumber / fps;
  }

  return hours * 3600 + minutes * 60 + seconds + frames / Math.max(fps, 1);
}

export function secondsToTime(totalSeconds: number): string {
  const sign = totalSeconds < 0 ? '-' : '';
  // H4: round to milliseconds FIRST, then split, so a value like 59.9996 rounds
  // to 60.000 and carries into minutes/hours instead of producing "00:00:60.000".
  const totalMs = Math.round(Math.abs(totalSeconds) * 1000);
  let hours = Math.floor(totalMs / 3_600_000);
  let remainder = totalMs - hours * 3_600_000;
  let minutes = Math.floor(remainder / 60_000);
  remainder -= minutes * 60_000;
  let secs = Math.floor(remainder / 1000);
  const ms = remainder - secs * 1000;
  // Defensive carry (rounding can only push the seconds field, never beyond once).
  if (secs >= 60) { secs -= 60; minutes += 1; }
  if (minutes >= 60) { minutes -= 60; hours += 1; }
  const secStr = `${String(secs).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
  return `${sign}${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${secStr}`;
}

/** Derive local output path from an S3-style destination prefix. */
export function resolveDestination(
  jobContext: JobContext,
  destination: string | undefined,
  nameModifier: string | undefined,
  extension: string,
  fallbackBase: string,
): string {
  let base = '';
  if (destination) {
    const stripped = destination.replace(/^[a-z0-9]+:\/\/[^/]+\/?/i, '');
    const last = stripped.split('/').filter(Boolean).pop() ?? '';
    base = destination.endsWith('/') ? '' : last;
  }
  if (!base) base = fallbackBase;
  const dir = jobContext.options.destinationDir.replace(/\/+$/, '');
  const extensionSuffix = extension ? `.${extension.replace(/^\./, '')}` : '';
  return `${dir}/${base}${nameModifier ?? ''}${extensionSuffix}`;
}

// ---------------------------------------------------------------------------

export interface FfInput {
  url: string;
  args: KeyValueArg[];
  /** dedupe key for addSharedInput (overlay assets) */
  shared?: string;
}

const MEDIA_CHAR: Record<StreamBuild['kind'], 'v' | 'a' | 's'> = {
  video: 'v',
  audio: 'a',
  subtitle: 's',
};

/**
 * Accumulates ffmpeg inputs + filter_complex chains, then assembles one or
 * more (multi-pass) commands from OutputFileBuild descriptions.
 */
export class CommandBuilder {
  inputs: FfInput[] = [];
  complex: string[] = [];
  private labelSeq = 0;

  constructor(readonly jobContext: JobContext) {}

  addInput(url: string, args: KeyValueArg[] = []): number {
    this.inputs.push({ url, args });
    return this.inputs.length - 1;
  }

  /**
   * Add an input shared across chains (overlay assets): identical url+args
   * return the existing index instead of a duplicate -i. Job inputs must NOT
   * use this (the same file may legitimately appear as two inputs).
   */
  addSharedInput(url: string, args: KeyValueArg[] = []): number {
    // LOW: build the dedupe key from a SORTED copy of args so two callers that
    // pass the same options in a different order still share one -i input
    // instead of producing a duplicate decode.
    const sortedArgs = [...args].sort((first, second) => (first[0] < second[0] ? -1 : first[0] > second[0] ? 1 : 0));
    const key = JSON.stringify([url, sortedArgs]);
    const found = this.inputs.findIndex((input) => input.shared === key);
    if (found >= 0) return found;
    this.inputs.push({ url, args, shared: key });
    return this.inputs.length - 1;
  }

  newLabel(prefix = 'l'): string {
    return `${prefix}${this.labelSeq++}`;
  }

  addChain(chain: string): void {
    this.complex.push(chain);
  }

  clone(): CommandBuilder {
    const cloned = new CommandBuilder(this.jobContext);
    cloned.inputs = this.inputs.map((input) => ({ url: input.url, args: [...input.args], shared: input.shared }));
    cloned.complex = [...this.complex];
    cloned.labelSeq = this.labelSeq;
    return cloned;
  }

  assemble(params: {
    outputs: OutputFileBuild[];
    description: string;
    groupIndex: number;
    /** extra dirs the command needs (e.g. HLS %v subdirs the runner can't infer) */
    preCreateDirs?: string[];
  }): FfmpegCommand[] {
    const { outputs, description, groupIndex, preCreateDirs } = params;
    // wire streams that need filter_complex (label sources / overlay steps)
    for (const output of outputs) {
      for (const stream of output.streams) {
        const chain = stream.filterChain ?? [];
        const hasOverlay = chain.some((step) => typeof step !== 'string');
        if (chain.length > 0 && (stream.src.startsWith('[') || hasOverlay)) {
          stream.src = wireChain(this, stream.src, chain, stream.kind === 'audio' ? 'aw' : 'vw');
          stream.filterChain = undefined;
        }
      }
    }
    const twoPassStreams = outputs.flatMap((output) =>
      output.streams.filter((stream) => stream.twoPass),
    );

    if (twoPassStreams.length === 0) {
      return [this.buildOne(outputs, description, groupIndex, preCreateDirs)];
    }

    // pass 1: only two-pass video streams, null sink
    const pass1Outputs: OutputFileBuild[] = outputs
      .filter((output) => output.streams.some((stream) => stream.twoPass))
      .map((output) => ({
        dest: this.jobContext.options.nullDevice,
        muxArgs: [['f', 'null'] as KeyValueArg],
        streams: output.streams
          .filter((stream) => stream.twoPass)
          .map((stream) => this.withPassArgs(stream, 1)),
      }));
    const pass2Outputs: OutputFileBuild[] = outputs.map((output) => ({
      ...output,
      streams: output.streams.map((stream) => (stream.twoPass ? this.withPassArgs(stream, 2) : stream)),
    }));

    const pass1Command = this.buildOne(pass1Outputs, `${description} (pass 1/2)`, groupIndex, preCreateDirs);
    pass1Command.pass = { num: 1, total: 2 };
    const pass2Command = this.buildOne(pass2Outputs, `${description} (pass 2/2)`, groupIndex, preCreateDirs);
    pass2Command.pass = { num: 2, total: 2 };
    return [pass1Command, pass2Command];
  }

  private withPassArgs(stream: StreamBuild, pass: 1 | 2): StreamBuild {
    const twoPassSpec = stream.twoPass!;
    const logPath = `${this.jobContext.options.destinationDir.replace(/\/+$/, '')}/ffmpeg2pass-${twoPassSpec.logId}`;
    let codecArgs: KeyValueArg[];
    if (twoPassSpec.mode === 'x265') {
      codecArgs = stream.codecArgs.map(([key, value]) =>
        key.startsWith('x265-params')
          ? ([key, `${value}:pass=${pass}:stats=${logPath}.log`] as KeyValueArg)
          : ([key, value] as KeyValueArg),
      );
      if (!stream.codecArgs.some(([key]) => key.startsWith('x265-params'))) {
        codecArgs.push(['x265-params:v', `pass=${pass}:stats=${logPath}.log`]);
      }
    } else {
      codecArgs = [
        ...stream.codecArgs,
        ['pass:v', String(pass)],
        ['passlogfile:v', logPath],
      ];
    }
    return { ...stream, codecArgs };
  }

  /**
   * Keep only filter_complex chains whose outputs are (transitively) consumed
   * by the streams mapped in THIS command. Without this, pass-1 commands
   * (video only) would carry unconnected audio chains, and audio-only outputs
   * would carry a video concat that may reference non-existent streams.
   */
  // LOW/NOTE: pruneComplex drops unused filter_complex CHAINS but not the -i
  // inputs they referenced, so a pass-1 (video-only) command may still open an
  // overlay/caption input it never maps. This only wastes a demux/decode; it is
  // not a correctness bug. Removing inputs would require renumbering every
  // "N:v" stream specifier and movie= reference, which is too invasive for the
  // marginal benefit, so it is intentionally left as-is.
  private pruneComplex(outputs: OutputFileBuild[]): string[] {
    if (this.complex.length === 0) return [];
    const required = new Set<string>();
    for (const output of outputs) {
      for (const stream of output.streams) {
        if (stream.src.startsWith('[')) required.add(stream.src.slice(1, -1));
      }
    }
    const kept: string[] = [];
    for (let index = this.complex.length - 1; index >= 0; index--) {
      const chain = this.complex[index];
      const { ins, outs } = chainIO(chain);
      if (outs.some((label) => required.has(label))) {
        kept.unshift(chain);
        for (const label of ins) required.add(label);
      }
    }
    return kept;
  }

  private buildOne(
    outputs: OutputFileBuild[],
    description: string,
    groupIndex: number,
    extraDirs?: string[],
  ): FfmpegCommand {
    const resolvedOptions = this.jobContext.options;
    const args: string[] = [resolvedOptions.ffmpegPath, '-hide_banner'];
    if (resolvedOptions.overwrite) args.push('-y');
    if (resolvedOptions.filterThreads !== undefined) {
      args.push('-filter_threads', String(resolvedOptions.filterThreads), '-filter_complex_threads', String(resolvedOptions.filterThreads));
    }

    for (const input of this.inputs) {
      args.push(...expandKV(input.args), '-i', input.url);
    }
    const complex = this.pruneComplex(outputs);
    if (complex.length > 0) {
      args.push('-filter_complex', complex.join(';'));
    }

    for (const output of outputs) {
      const counts: Record<string, number> = { v: 0, a: 0, s: 0 };
      const totals: Record<string, number> = { v: 0, a: 0, s: 0 };
      for (const stream of output.streams) totals[MEDIA_CHAR[stream.kind]]++;

      for (const stream of output.streams) {
        const mediaChar = MEDIA_CHAR[stream.kind];
        const index = counts[mediaChar]++;
        const multi = totals[mediaChar] > 1;
        args.push('-map', stream.src.startsWith('[') ? stream.src : stream.src);

        if (stream.filterChain && stream.filterChain.length > 0) {
          args.push(
            multi ? `-filter:${mediaChar}:${index}` : `-filter:${mediaChar}`,
            stream.filterChain.filter((step): step is string => typeof step === 'string').join(','),
          );
        }
        for (const [key, value] of stream.codecArgs) {
          const indexedKey = multi ? `${key}:${index}` : key;
          args.push(`-${indexedKey}`);
          if (value !== null) args.push(value);
        }
        for (const [metadataKey, metadataValue] of stream.metadata ?? []) {
          args.push(`-metadata:s:${mediaChar}:${index}`, `${metadataKey}=${metadataValue}`);
        }
        if (stream.disposition && stream.disposition.length > 0) {
          args.push(`-disposition:${mediaChar}:${index}`, stream.disposition.join('+'));
        }
      }
      args.push(...expandKV(output.muxArgs));
      args.push(output.dest);
    }

    // directories ffmpeg won't create: literal output dests with subpaths
    // (NameModifier "/x" etc.) + caller-provided dirs (HLS %v subdirs)
    const dirs = new Set<string>(extraDirs ?? []);
    for (const output of outputs) {
      if (output.dest === resolvedOptions.nullDevice || output.dest.includes('%')) continue;
      const cut = output.dest.lastIndexOf('/');
      if (cut > 0) dirs.add(output.dest.slice(0, cut));
    }
    return {
      args,
      command: args.map(shellQuote).join(' '),
      description,
      groupIndex,
      ...(dirs.size > 0 ? { preCreateDirs: [...dirs] } : {}),
    };
  }
}

/** Leading input labels / trailing output labels of one filter chain. */
function chainIO(chain: string): { ins: string[]; outs: string[] } {
  const ins: string[] = [];
  let i = 0;
  while (chain[i] === '[') {
    const j = chain.indexOf(']', i);
    if (j < 0) break;
    ins.push(chain.slice(i + 1, j));
    i = j + 1;
  }
  const outs: string[] = [];
  let k = chain.length;
  // LOW: only treat a trailing [..] as an OUTPUT label when its contents look
  // like a generated stream label (word chars, optionally several joined with
  // '+', e.g. [out0+subcc]). This avoids misreading a filter argument value
  // that happens to end with ']' as an output label.
  const LABEL = /^\w+(\+\w+)*$/;
  while (chain[k - 1] === ']') {
    const j = chain.lastIndexOf('[', k - 1);
    if (j < 0) break;
    const candidate = chain.slice(j + 1, k - 1);
    if (!LABEL.test(candidate)) break;
    outs.push(candidate);
    k = j;
  }
  return { ins, outs: outs.reverse() };
}

/**
 * Convert a FilterStep chain into filter_complex chains on the builder.
 * Returns the resulting source ("[label]").
 */
export function wireChain(
  builder: CommandBuilder,
  source: string,
  steps: FilterStep[],
  prefix = 'w',
): string {
  let current = source.startsWith('[') ? source : `[${source}]`;
  let pendingFilters: string[] = [];
  const flush = () => {
    if (pendingFilters.length === 0) return;
    const label = builder.newLabel(prefix);
    builder.addChain(`${current}${pendingFilters.join(',')}[${label}]`);
    current = `[${label}]`;
    pendingFilters = [];
  };
  for (const step of steps) {
    if (typeof step === 'string') {
      pendingFilters.push(step);
      continue;
    }
    flush();
    const overlayLabel = builder.newLabel('ov');
    if (step.overlayInputArgs) {
      // dedicated -i input: own demux/decode thread, demuxer-level looping
      const inputIndex = builder.addSharedInput(step.overlaySrc, step.overlayInputArgs);
      const preFilter = step.overlayPre?.length ? step.overlayPre.join(',') : 'null';
      builder.addChain(`[${inputIndex}:v]${preFilter}[${overlayLabel}]`);
    } else {
      const preFilter = step.overlayPre?.length ? `,${step.overlayPre.join(',')}` : '';
      builder.addChain(`${step.overlaySrc}${preFilter}[${overlayLabel}]`);
    }
    const outputLabel = builder.newLabel(prefix);
    builder.addChain(`${current}[${overlayLabel}]overlay=${step.overlayArgs}[${outputLabel}]`);
    current = `[${outputLabel}]`;
  }
  flush();
  return current;
}
