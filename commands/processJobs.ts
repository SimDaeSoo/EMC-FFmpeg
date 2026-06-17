/**
 * Convert locally-downloaded MediaConvert jobs into FFmpeg outputs.
 *
 * The corpus on disk (produced by `pnpm fetch`) is laid out as:
 *
 *   JOB_BASE_DIR/<jobId>/
 *     job.json                 the MediaConvert JobSettings
 *     inputs/<bucket>/<key>    the downloaded source media
 *     outputs/<bucket>/<key>   MediaConvert's own outputs (kept for comparison)
 *
 * For each job this:
 *   1. reads job.json (the JobSettings),
 *   2. ffprobes the LOCAL input media (metadata only),
 *   3. if the job normalizes audio, runs the loudnorm measurement pass (pass 1)
 *      on each audio input so the encode can apply LINEAR loudnorm,
 *   4. converts the settings into one or more ffmpeg commands (every s3:// media
 *      reference is rewritten to its local path under inputs/),
 *   5. runs those commands (pass 2), writing the results into a new "convert"
 *      directory beside inputs/ and outputs/.
 *
 * Usage:
 *   tsx commands/processJob.ts            process every job under JOB_BASE_DIR
 *   tsx commands/processJob.ts <jobId>    process only that one job
 *
 * Resumability / idempotency:
 *   - Output is built inside a hidden ".convert.tmp" directory and promoted to
 *     "convert" with a single rename only after EVERY command for the job has
 *     succeeded. An interrupted or killed run therefore never leaves a partially
 *     populated "convert" directory behind.
 *   - A job whose "convert" directory already exists is considered done and is
 *     skipped.
 *   - Top-level entries whose name starts with "." (e.g. ".tmp-…", ".DS_Store")
 *     are scratch/temporary and are ignored.
 *
 * Environment (.env):
 *   JOB_BASE_DIR     where the job corpora live (required)
 *   FFMPEG_PATH       ffmpeg binary (default "ffmpeg")
 *   FFPROBE_PATH      ffprobe binary (default "ffprobe")
 *   MEASURE_LOUDNESS  "false" to skip the loudnorm measurement pass even when a
 *                     job normalizes audio (falls back to 1-pass dynamic
 *                     loudnorm). Default on; the pass only runs for jobs that
 *                     actually correct loudness.
 */
import { shellQuote } from '@build/context';
import { convertJobSettings } from '@build/job';
import { applyLoudnessMeasurements, parseLoudnormMeasurement, type MeasuredLoudness } from '@build/loudness';
import { probeJobInputs } from '@probe';
import type { FfmpegCommand, JobSettings } from '@types';
import { spawn } from 'child_process';
import 'dotenv/config';
import { existsSync } from 'fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'fs/promises';
import { join } from 'path';

// ---- environment -----------------------------------------------------------

function requireEnvironmentVariable(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing required environment variable: ${name}`);
    process.exit(1);
  }
  return value;
}

const fileBaseDirectory = requireEnvironmentVariable('JOB_BASE_DIR');
const ffmpegPath = process.env.FFMPEG_PATH ?? 'ffmpeg';
const ffprobePath = process.env.FFPROBE_PATH ?? 'ffprobe';
// Master switch for the loudness measurement pass. It only ever runs for jobs
// that actually normalize audio (see jobUsesAudioNormalization); set
// MEASURE_LOUDNESS=false to force the 1-pass dynamic loudnorm fallback instead.
const loudnessMeasurementEnabled = process.env.MEASURE_LOUDNESS !== 'false';
// How many loudnorm measurement passes (pass 1) to run concurrently.
const measurementConcurrency = Math.max(1, Number(process.env.MEASURE_CONCURRENCY ?? '4'));

// Sub-directory names inside each job directory.
const CONVERT_DIRECTORY_NAME = 'convert';
const TEMPORARY_DIRECTORY_NAME = '.convert.tmp';

// ---- s3:// -> local path mapping -------------------------------------------

interface S3Location {
  bucket: string;
  key: string;
}

/** Parse an "s3://bucket/key" URI (tolerating a backslash-escaped colon, which
 *  is how an s3:// path appears once embedded in an ffmpeg filtergraph). */
function parseS3Uri(uri: string): S3Location | null {
  const match = uri.replace(/^s3\\:/i, 's3:').match(/^s3:\/\/([^/]+)\/(.+)$/i);
  if (!match) return null;
  return { bucket: match[1], key: match[2] };
}

/** Local path for an s3:// media reference: FILE downloads live under
 *  <jobDirectory>/inputs/<bucket>/<key>. Non-s3 references are returned
 *  unchanged. */
function localPathForReference(jobDirectory: string, reference: string): string {
  const location = parseS3Uri(reference);
  if (!location) return reference;
  return join(jobDirectory, 'inputs', location.bucket, location.key);
}

// Matches an s3:// reference either bare ("s3://…") or with the colon escaped
// for a filtergraph ("s3\://…"); stops at whitespace or a quote so it works
// both as a standalone argv entry and inside a -filter_complex string.
const S3_REFERENCE = /s3\\?:\/\/[^\s'"]+/gi;

/** Rewrite every s3:// reference inside an ffmpeg command's argv to its local
 *  path. This covers inputs not handled by inputOverrides — overlay/image
 *  inserter sources (movie='…') and caption sidecar files. */
function rewriteCommandToLocalPaths(command: FfmpegCommand, jobDirectory: string): FfmpegCommand {
  const args = command.args.map((argument) => argument.replace(S3_REFERENCE, (match) => localPathForReference(jobDirectory, match)));
  return { ...command, args, command: args.map(shellQuote).join(' ') };
}

// ---- running a single ffmpeg command ---------------------------------------

/** Parse "HH:MM:SS.ss" into seconds. */
function timestampToSeconds(hours: string, minutes: string, seconds: string): number {
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
}

interface FfmpegProgress {
  frame: number | null;
  /** encoded position in seconds (ffmpeg's time=) */
  currentSeconds: number;
  /** output duration in seconds (ffmpeg's Duration:), null until parsed */
  totalSeconds: number | null;
  speed: string | null;
}

/** A distinct ffmpeg runtime log line at warning level or above, with how many
 *  times it occurred (ffmpeg often repeats the same warning many times). */
interface FfmpegRuntimeWarning {
  level: 'warning' | 'error' | 'fatal';
  message: string;
  count: number;
}

interface FfmpegRunResult {
  elapsedSeconds: number;
  warnings: FfmpegRuntimeWarning[];
}

/** Run one ffmpeg command, streaming its stderr to parse live progress and to
 *  collect any runtime warnings/errors. Returns the wall-clock seconds taken and
 *  the deduplicated warning/error lines ffmpeg emitted. */
async function runFfmpegCommand(command: FfmpegCommand, onProgress: (progress: FfmpegProgress) => void): Promise<FfmpegRunResult> {
  // ffmpeg does not create missing output sub-directories.
  for (const directory of command.preCreateDirs ?? []) {
    await mkdir(directory, { recursive: true });
  }
  // Tag every log line with its level ("[warning] ..."), so runtime warnings can
  // be told apart from ordinary info output. Inserted right after -hide_banner,
  // before any input, as a global option. Does not disturb the progress stats.
  const [binary, ...restArgs] = command.args;
  restArgs.splice(1, 0, '-loglevel', '+level');

  // Dedupe identical warnings (memory addresses normalized away), counting hits.
  const warningCounts = new Map<string, FfmpegRuntimeWarning>();

  const startedAt = Date.now();
  await new Promise<void>((resolve, reject) => {
    const child = spawn(binary, restArgs, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderrTail = '';
    let lineBuffer = '';
    // Prefer the converter's stitched output duration (sum of all inputs); only
    // fall back to parsing ffmpeg's per-input Duration lines when it's absent.
    let totalSeconds: number | null = command.expectedDurationSeconds ?? null;
    const durationFromConverter = totalSeconds !== null;
    // ffmpeg overwrites its stats line with carriage returns, so split on both
    // CR and LF and parse each fragment.
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      stderrTail += text;
      if (stderrTail.length > 64 * 1024) stderrTail = stderrTail.slice(-64 * 1024);
      lineBuffer += text;
      const fragments = lineBuffer.split(/[\r\n]/);
      lineBuffer = fragments.pop() ?? '';
      for (const fragment of fragments) {
        // The "[level]" tag may be at the start ("[warning] ...") or follow a
        // component tag ("[aac @ 0x..] [warning] ..."), so match it anywhere and
        // keep whatever preceded it as context.
        const levelMatch = fragment.match(/\[(warning|error|fatal)\]\s*(.*)$/i);
        if (levelMatch) {
          const level = levelMatch[1].toLowerCase() as FfmpegRuntimeWarning['level'];
          const componentPrefix = fragment.slice(0, levelMatch.index).trim();
          const message = `${componentPrefix ? `${componentPrefix} ` : ''}${levelMatch[2]}`.replace(/@ 0x[0-9a-f]+/gi, '@ 0x…').trim();
          if (message) {
            const key = `${level}|${message}`;
            const existing = warningCounts.get(key);
            if (existing) existing.count++;
            else if (warningCounts.size < 200) warningCounts.set(key, { level, message, count: 1 });
          }
        }
        // Fallback when the converter didn't supply a duration: track the LONGEST
        // input Duration (a single-input transcode's best estimate). For
        // multi-input/concat jobs the converter's expectedDurationSeconds is used
        // instead, since the output is the SUM of inputs, not the longest one.
        if (!durationFromConverter) {
          const durationMatch = fragment.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
          if (durationMatch) {
            const parsed = timestampToSeconds(durationMatch[1], durationMatch[2], durationMatch[3]);
            if (totalSeconds === null || parsed > totalSeconds) totalSeconds = parsed;
          }
        }
        const timeMatch = fragment.match(/time=\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
        if (timeMatch) {
          const frameMatch = fragment.match(/frame=\s*(\d+)/);
          const speedMatch = fragment.match(/speed=\s*([\d.]+)x/);
          onProgress({
            frame: frameMatch ? Number(frameMatch[1]) : null,
            currentSeconds: timestampToSeconds(timeMatch[1], timeMatch[2], timeMatch[3]),
            totalSeconds,
            speed: speedMatch ? speedMatch[1] : null,
          });
        }
      }
    });
    child.on('error', reject);
    child.on('close', (exitCode) => {
      if (exitCode === 0) resolve();
      else reject(new Error(`ffmpeg exited ${exitCode}\n${stderrTail.slice(-4000)}`));
    });
  });
  return { elapsedSeconds: (Date.now() - startedAt) / 1000, warnings: [...warningCounts.values()] };
}

/** Run `worker` over `items` with at most `limit` running concurrently;
 *  results are returned in input order. */
async function mapWithConcurrency<Item, Out>(items: Item[], limit: number, worker: (item: Item) => Promise<Out>): Promise<Out[]> {
  const results: Out[] = new Array(items.length);
  let nextIndex = 0;
  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex++;
      results[currentIndex] = await worker(items[currentIndex]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runWorker));
  return results;
}

/** Total seconds a measurement processes, derived from its own `-ss`/`-to` clip
 *  args (so a clipped measurement reports progress against the clip, not the
 *  whole file). Null when not clipped — then the runner falls back to ffmpeg's
 *  reported Duration. */
function measurementClipTotalSeconds(args: string[]): number | null {
  const parseClock = (value: string | undefined): number | null => {
    const match = value?.match(/(\d+):(\d+):(\d+(?:\.\d+)?)/);
    return match ? timestampToSeconds(match[1], match[2], match[3]) : null;
  };
  const startIndex = args.indexOf('-ss');
  const endIndex = args.indexOf('-to');
  if (startIndex < 0 || endIndex < 0) return null;
  const start = parseClock(args[startIndex + 1]);
  const end = parseClock(args[endIndex + 1]);
  return start !== null && end !== null ? Math.max(0, end - start) : null;
}

/** Render ALL concurrent loudness measurements on a SINGLE line: how many are
 *  done plus each currently-active input's percent. In a terminal this updates
 *  in place (like the encode line) instead of appending a line per tick. */
function renderLoudnessAggregate(percentByInput: Map<number, number>, doneCount: number, totalCount: number): void {
  const active = [...percentByInput.entries()]
    .sort((first, second) => first[0] - second[0])
    .map(([inputIndex, percent]) => `#${inputIndex} ${percent.toFixed(0)}%`)
    .join('  ');
  const line = `    loudness pass 1: ${doneCount}/${totalCount} done${active ? `  |  ${active}` : ''}`;
  if (progressIsLive) {
    const width = process.stdout.columns && process.stdout.columns > 20 ? process.stdout.columns - 1 : 120;
    process.stdout.write('\r' + line.slice(0, width).padEnd(width));
  } else {
    console.log(line);
  }
}

/** Run a loudnorm measurement pass (pass 1), streaming progress to `onProgress`,
 *  and parse its loudness. NEVER throws on a non-zero exit or spawn failure — a
 *  failed measurement resolves to null so the encode falls back to 1-pass
 *  dynamic loudnorm. */
async function runLoudnessMeasurement(
  command: FfmpegCommand,
  onProgress: (progress: FfmpegProgress) => void,
): Promise<{ measured: MeasuredLoudness | null; elapsedSeconds: number }> {
  const startedAt = Date.now();
  const [binary, ...args] = command.args;
  let totalSeconds: number | null = measurementClipTotalSeconds(args);
  const stderr = await new Promise<string>((resolve) => {
    const child = spawn(binary, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let captured = '';
    let lineBuffer = '';
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      captured += text;
      if (captured.length > 256 * 1024) captured = captured.slice(-256 * 1024);
      lineBuffer += text;
      const fragments = lineBuffer.split(/[\r\n]/);
      lineBuffer = fragments.pop() ?? '';
      for (const fragment of fragments) {
        if (totalSeconds === null) {
          const durationMatch = fragment.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
          if (durationMatch) totalSeconds = timestampToSeconds(durationMatch[1], durationMatch[2], durationMatch[3]);
        }
        const timeMatch = fragment.match(/time=\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
        if (timeMatch) {
          const speedMatch = fragment.match(/speed=\s*([\d.]+)x/);
          onProgress({ frame: null, currentSeconds: timestampToSeconds(timeMatch[1], timeMatch[2], timeMatch[3]), totalSeconds, speed: speedMatch ? speedMatch[1] : null });
        }
      }
    });
    child.on('error', () => resolve(captured));
    child.on('close', () => resolve(captured));
  });
  return { measured: parseLoudnormMeasurement(stderr), elapsedSeconds: (Date.now() - startedAt) / 1000 };
}

const roundSeconds = (value: number) => Math.round(value * 100) / 100;

// In a real terminal we overwrite a single line in place; when stdout is piped
// to a file/log we instead emit newline-terminated updates so the log isn't
// flooded with carriage-return fragments.
const progressIsLive = process.stdout.isTTY === true;
// How often the progress line is refreshed (ms). Live terminals update smoothly;
// piped output updates often enough to feel continuous without flooding a log.
const PROGRESS_THROTTLE_MS = progressIsLive ? 250 : 1000;

/** "MM:SS" (or "HH:MM:SS" past an hour) for a second count. */
function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '--:--';
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  const pad = (value: number) => String(value).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${pad(minutes)}:${pad(secs)}`;
}

/** Render the current ffmpeg progress to the console: percent, frame, encoded
 *  time / total, and speed. Metrics come first so a narrow-terminal truncation
 *  only ever clips the (less important) trailing label. */
function renderProgressLine(label: string, progress: FfmpegProgress): void {
  const percent =
    progress.totalSeconds && progress.totalSeconds > 0
      ? `${Math.min(100, (progress.currentSeconds / progress.totalSeconds) * 100).toFixed(1).padStart(5)}%`
      : '  --%';
  const frame = progress.frame !== null ? `frame ${progress.frame}` : '';
  const clock = progress.totalSeconds ? `${formatClock(progress.currentSeconds)}/${formatClock(progress.totalSeconds)}` : formatClock(progress.currentSeconds);
  const speed = progress.speed ? `${progress.speed}x` : '';
  const text = `    ${percent}  ${frame}  ${clock}  ${speed}  ${label}`.replace(/\s+$/, '');
  if (progressIsLive) {
    // \r holds the line in place; pad/slice to the terminal width clears any
    // leftover from a longer previous line and prevents wrapping.
    const width = process.stdout.columns && process.stdout.columns > 20 ? process.stdout.columns - 1 : 120;
    process.stdout.write('\r' + text.slice(0, width).padEnd(width));
  } else {
    console.log(text);
  }
}

/** Delete the "ffmpeg2pass-*" statistics files (.log, .log.mbtree, …) that the
 *  two-pass encoder writes alongside the outputs. */
async function removeTwoPassLogs(directory: string): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isFile() && entry.name.startsWith('ffmpeg2pass-')) {
      await rm(join(directory, entry.name), { force: true });
    }
  }
}

// ---- processing a single job -----------------------------------------------

type JobOutcome = 'converted' | 'skipped' | 'failed';

async function processSingleJob(jobId: string): Promise<JobOutcome> {
  const jobDirectory = join(fileBaseDirectory, jobId);
  const convertDirectory = join(jobDirectory, CONVERT_DIRECTORY_NAME);
  const temporaryDirectory = join(jobDirectory, TEMPORARY_DIRECTORY_NAME);

  // Already fully converted on a previous run (the directory only exists after a
  // successful atomic promotion) — nothing to do.
  if (existsSync(convertDirectory)) {
    console.log(`  ${jobId}: skipped (already converted)`);
    return 'skipped';
  }

  const jobJsonPath = join(jobDirectory, 'job.json');
  if (!existsSync(jobJsonPath)) {
    console.log(`  ${jobId}: skipped (no job.json)`);
    return 'skipped';
  }

  let settings: JobSettings;
  try {
    settings = JSON.parse(await readFile(jobJsonPath, 'utf8')) as JobSettings;
  } catch (error) {
    console.log(`  ${jobId}: failed (unreadable job.json: ${error instanceof Error ? error.message : String(error)})`);
    return 'failed';
  }

  // Replace each top-level FileInput with its local path so both the probe and
  // the converter read the downloaded media instead of the s3:// reference.
  const inputs = settings.Inputs ?? [];
  const inputOverrides = inputs.map((input) => (input.FileInput ? localPathForReference(jobDirectory, input.FileInput) : undefined));

  // Every local input must be present, otherwise the convert would fail midway.
  for (const localInputPath of inputOverrides) {
    if (localInputPath && localInputPath.startsWith('/') && !existsSync(localInputPath)) {
      console.log(`  ${jobId}: skipped (missing local input ${localInputPath})`);
      return 'skipped';
    }
  }

  try {
    // Probe only reads metadata (ffprobe) — no loudness decode. When the job
    // corrects loudness, the converter itself emits the loudnorm measurement
    // (pass 1) + a placeholder in the encode (pass 2); the run loop below
    // resolves it. MEASURE_LOUDNESS=false disables that, leaving 1-pass dynamic.
    const inputProbes = await probeJobInputs(settings, {
      ffprobePath,
      inputOverrides: inputOverrides as string[],
    });

    const result = convertJobSettings(settings, {
      ffmpegPath,
      destinationDir: temporaryDirectory,
      inputOverrides: inputOverrides as string[],
      inputProbes,
      loudnessMeasurementPass: loudnessMeasurementEnabled,
    });

    if (result.commands.length === 0) {
      console.log(`  ${jobId}: skipped (conversion produced no commands)`);
      return 'skipped';
    }

    const commands = result.commands.map((command) => rewriteCommandToLocalPaths(command, jobDirectory));

    // Build into a fresh hidden directory so an earlier interrupted attempt can
    // never contaminate this one.
    await rm(temporaryDirectory, { recursive: true, force: true });
    await mkdir(temporaryDirectory, { recursive: true });

    console.log(`  ${jobId}: running ${commands.length} ffmpeg command(s)...`);
    const conversionStartedAt = Date.now();
    const commandTimings: Array<{ description: string; pass?: FfmpegCommand['pass']; seconds: number; command: string; ffmpegWarnings: FfmpegRuntimeWarning[] }> = [];
    // Loudnorm pass-1 results, keyed by input index, used to resolve the encode
    // commands' "@@LOUDNESS_MEASUREMENT_<i>@@" tokens.
    const loudnessByInput = new Map<number, MeasuredLoudness | null>();
    const measurementCommands = commands.filter((command) => command.loudnessMeasurement);
    const encodeCommands = commands.filter((command) => !command.loudnessMeasurement);

    // PASS 1: measure each input's loudness CONCURRENTLY (independent decodes).
    if (measurementCommands.length > 0) {
      console.log(`  ${jobId}: measuring loudness for ${measurementCommands.length} input(s) in parallel (loudnorm pass 1)...`);
      // All concurrent measurements share ONE in-place progress line.
      const percentByInput = new Map<number, number>();
      let doneCount = 0;
      let lastAggregateAt = 0;
      const renderAggregate = (force: boolean) => {
        const now = Date.now();
        if (!force && now - lastAggregateAt < (progressIsLive ? 250 : 1500)) return;
        lastAggregateAt = now;
        renderLoudnessAggregate(percentByInput, doneCount, measurementCommands.length);
      };
      const measurements = await mapWithConcurrency(measurementCommands, measurementConcurrency, async (command) => {
        const inputIndex = command.loudnessMeasurement!.inputIndex;
        const measuredFile = command.args[command.args.indexOf('-i') + 1] ?? null;
        const run = await runLoudnessMeasurement(command, (progress) => {
          percentByInput.set(inputIndex, progress.totalSeconds && progress.totalSeconds > 0 ? Math.min(100, (progress.currentSeconds / progress.totalSeconds) * 100) : 0);
          renderAggregate(false);
        });
        percentByInput.delete(inputIndex);
        doneCount++;
        renderAggregate(false); // respect throttle so non-TTY doesn't print a line per completion
        return { command, measuredFile, ...run };
      });
      renderAggregate(true); // final "N/N done" state
      if (progressIsLive) process.stdout.write('\n'); // finish the in-place line
      // Persist + record in command order so the JSON files and metadata are
      // deterministic regardless of which measurement finished first.
      for (const measurement of measurements) {
        const { inputIndex, jsonPath } = measurement.command.loudnessMeasurement!;
        loudnessByInput.set(inputIndex, measurement.measured);
        await writeFile(
          jsonPath,
          JSON.stringify(
            { file: measurement.measuredFile, ...(measurement.measured ?? { error: 'loudness measurement failed; falling back to dynamic normalization' }) },
            null,
            2,
          ) + '\n',
        );
        if (!measurement.measured) console.log(`    input ${inputIndex}: measurement unavailable -> dynamic loudnorm fallback`);
        commandTimings.push({ description: measurement.command.description, pass: measurement.command.pass, seconds: roundSeconds(measurement.elapsedSeconds), command: measurement.command.command, ffmpegWarnings: [] });
      }
    }

    // PASS 2: resolve the loudness tokens, then encode (sequential, live progress).
    for (const command of encodeCommands) {
      const resolvedCommand = applyLoudnessMeasurements(command, loudnessByInput);
      let lastRenderedAt = 0;
      const run = await runFfmpegCommand(resolvedCommand, (progress) => {
        const now = Date.now();
        if (now - lastRenderedAt < PROGRESS_THROTTLE_MS) return;
        lastRenderedAt = now;
        renderProgressLine(resolvedCommand.description, progress);
      });
      if (progressIsLive) process.stdout.write('\n'); // finish the in-place progress line
      commandTimings.push({ description: resolvedCommand.description, pass: resolvedCommand.pass, seconds: roundSeconds(run.elapsedSeconds), command: resolvedCommand.command, ffmpegWarnings: run.warnings });
    }
    const elapsedSeconds = (Date.now() - conversionStartedAt) / 1000;

    // Merge the per-command ffmpeg runtime warnings into one deduped list.
    const ffmpegWarnings = new Map<string, FfmpegRuntimeWarning>();
    for (const timing of commandTimings) {
      for (const warning of timing.ffmpegWarnings) {
        const key = `${warning.level}|${warning.message}`;
        const existing = ffmpegWarnings.get(key);
        if (existing) existing.count += warning.count;
        else ffmpegWarnings.set(key, { ...warning });
      }
    }
    const ffmpegRuntimeWarnings = [...ffmpegWarnings.values()];

    // Drop the two-pass statistics files ffmpeg leaves in the destination so
    // "convert" holds only real outputs.
    await removeTwoPassLogs(temporaryDirectory);

    // Conversion metadata — written into the temp dir so it is promoted
    // atomically alongside the outputs. `converterWarnings` are the full
    // MediaConvert->ffmpeg translation warnings ({path, code, message});
    // `ffmpegRuntimeWarnings` are what ffmpeg itself printed at warning level or
    // above while encoding.
    await writeFile(
      join(temporaryDirectory, 'metadata.json'),
      JSON.stringify(
        {
          jobId,
          generatedAt: new Date().toISOString(),
          elapsedSeconds: roundSeconds(elapsedSeconds),
          commandCount: commands.length,
          converterWarningCount: result.warnings.length,
          converterWarnings: result.warnings,
          ffmpegRuntimeWarnings,
          commands: commandTimings,
        },
        null,
        2,
      ) + '\n',
    );

    // Promote atomically: only now, with every command finished, does the
    // "convert" directory come into existence.
    await rm(convertDirectory, { recursive: true, force: true });
    await rename(temporaryDirectory, convertDirectory);

    const converterWarningCount = result.warnings.length;
    const ffmpegWarningCount = ffmpegRuntimeWarnings.reduce((total, warning) => total + warning.count, 0);
    console.log(
      `  ${jobId}: converted in ${elapsedSeconds.toFixed(1)}s -> ${convertDirectory} ` +
        `(${converterWarningCount} converter warning(s), ${ffmpegWarningCount} ffmpeg runtime warning(s))`,
    );
    return 'converted';
  } catch (error) {
    await rm(temporaryDirectory, { recursive: true, force: true });
    console.log(`  ${jobId}: failed (${error instanceof Error ? error.message : String(error)})`);
    return 'failed';
  }
}

// ---- discovering jobs -------------------------------------------------------

/** Every job directory under JOB_BASE_DIR, ignoring dot-prefixed scratch
 *  entries and anything that is not a directory. */
async function listJobIds(): Promise<string[]> {
  const entries = await readdir(fileBaseDirectory, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort();
}

// ---- main ------------------------------------------------------------------

async function main(): Promise<void> {
  const requestedJobId = process.argv[2];

  let jobIds: string[];
  if (requestedJobId) {
    if (!existsSync(join(fileBaseDirectory, requestedJobId))) {
      console.error(`Job directory not found: ${join(fileBaseDirectory, requestedJobId)}`);
      process.exit(1);
    }
    jobIds = [requestedJobId];
  } else {
    jobIds = await listJobIds();
  }

  console.log(`Processing ${jobIds.length} job(s) from ${fileBaseDirectory}`);

  const totals: Record<JobOutcome, number> = { converted: 0, skipped: 0, failed: 0 };
  for (const jobId of jobIds) {
    const outcome = await processSingleJob(jobId);
    totals[outcome]++;
  }

  console.log(`Done. converted=${totals.converted} skipped=${totals.skipped} failed=${totals.failed}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
