/**
 * Compare the two encodings of the same source video — the one produced locally
 * by FFmpeg (`processJobs`) and the one produced by AWS MediaConvert — and prove
 * / quantify how identical they are.
 *
 * On disk a processed job looks like:
 *
 *   JOB_BASE_DIR/<jobId>/
 *     convert/<name>.mp4                      the FFmpeg result
 *     outputs/<...>/<name>.mp4                MediaConvert's result (same basename)
 *     analyze/                                <- everything this script writes
 *
 * Files in convert/ are matched to the same-basename file found anywhere under
 * outputs/. For every matched pair this measures:
 *   1. ffprobe metadata diff   — codec, profile, level, pix_fmt, fps, bitrate,
 *                                resolution, SAR/DAR, colorspace, range, … with
 *                                each field classed critical / numeric / info.
 *   2. Loudness                — overall integrated LUFS / true-peak / LRA delta
 *                                AND a per-segment (10 Hz) loudness-curve
 *                                similarity (Pearson r, mean/max deviation).
 *   3. Visual                  — ~100 evenly spaced, ALIGNED frame pairs scored
 *                                with SSIM / PSNR / XPSNR and a per-frame diff.
 *   4. Alignment               — the two encodes may be frame-shifted; the shift
 *                                is detected (coarse luma-average fingerprint,
 *                                refined by an SSIM trim-scan) and corrected
 *                                before any per-frame comparison.
 *   5. Diff imagery            — per sampled frame a "FFMPEG | MEDIACONVERT |
 *                                DIFF x8" triptych, plus a contact sheet.
 *
 * Usage:
 *   tsx commands/compareJobs.ts            compare every job under JOB_BASE_DIR
 *   tsx commands/compareJobs.ts <jobId>    compare only that one job
 *
 * Idempotency: a job's analyze/ directory is deleted and rebuilt from scratch on
 * every run, so re-running always produces a clean, current result.
 *
 * Environment (.env):
 *   JOB_BASE_DIR            where the job corpora live (required)
 *   FFMPEG_PATH             ffmpeg binary (default "ffmpeg")
 *   FFPROBE_PATH            ffprobe binary (default "ffprobe")
 *   COMPARE_FRAME_SAMPLES   number of frames to sample (default 100)
 *   COMPARE_CONCURRENCY     parallel ffmpeg jobs for frame work (default 6)
 */
import 'dotenv/config';
import { spawn } from 'child_process';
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

const jobBaseDirectory = requireEnvironmentVariable('JOB_BASE_DIR');
const ffmpegPath = process.env.FFMPEG_PATH ?? 'ffmpeg';
const ffprobePath = process.env.FFPROBE_PATH ?? 'ffprobe';
const frameSampleCount = Math.max(2, Number(process.env.COMPARE_FRAME_SAMPLES ?? '100'));
const frameConcurrency = Math.max(1, Number(process.env.COMPARE_CONCURRENCY ?? '6'));

// First system font that exists; used to label the diff imagery. ffmpeg's
// drawtext also works via fontconfig with no fontfile, so null is acceptable.
const FONT_CANDIDATES = [
  '/System/Library/Fonts/Supplemental/Arial.ttf',
  '/System/Library/Fonts/Helvetica.ttc',
  '/Library/Fonts/Arial.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
];
const fontFile = FONT_CANDIDATES.find((candidate) => existsSync(candidate)) ?? null;

// ---- small process / math helpers ------------------------------------------

interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Run a command to completion, capturing stdout+stderr. Resolves regardless of
 *  exit code (ffmpeg uses a non-zero exit for some benign cases); rejects only
 *  when the process cannot be spawned. */
function runCommand(binary: string, args: string[]): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

const ffmpeg = (args: string[]) => runCommand(ffmpegPath, ['-hide_banner', '-nostdin', ...args]);

/** Run `worker` over `items` with at most `limit` running concurrently. */
async function mapWithConcurrency<Item, Out>(items: Item[], limit: number, worker: (item: Item, index: number) => Promise<Out>): Promise<Out[]> {
  const results: Out[] = new Array(items.length);
  let nextIndex = 0;
  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex++;
      results[currentIndex] = await worker(items[currentIndex], currentIndex);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runWorker));
  return results;
}

function mean(values: number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : NaN;
}
function standardDeviation(values: number[]): number {
  if (values.length < 2) return 0;
  const average = mean(values);
  return Math.sqrt(mean(values.map((value) => (value - average) ** 2)));
}
function quantile(values: number[], fraction: number): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((first, second) => first - second);
  const position = Math.min(sorted.length - 1, Math.max(0, Math.round(fraction * (sorted.length - 1))));
  return sorted[position];
}
function pearsonCorrelation(first: number[], second: number[]): number {
  const length = Math.min(first.length, second.length);
  if (length < 2) return NaN;
  const a = first.slice(0, length);
  const b = second.slice(0, length);
  const meanA = mean(a);
  const meanB = mean(b);
  let covariance = 0;
  let varianceA = 0;
  let varianceB = 0;
  for (let index = 0; index < length; index++) {
    const deltaA = a[index] - meanA;
    const deltaB = b[index] - meanB;
    covariance += deltaA * deltaB;
    varianceA += deltaA * deltaA;
    varianceB += deltaB * deltaB;
  }
  if (varianceA === 0 || varianceB === 0) return NaN;
  return covariance / Math.sqrt(varianceA * varianceB);
}
function roundTo(value: number, digits: number): number {
  if (!Number.isFinite(value)) return value;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
const pad3 = (index: number) => String(index).padStart(3, '0');

// ---- ffprobe metadata comparison -------------------------------------------

type FieldClass = 'critical' | 'rational' | 'numeric' | 'informational';
interface FieldSpec {
  field: string;
  class: FieldClass;
  /** absolute tolerance (numeric) or fractional tolerance when `relative` */
  tolerance?: number;
  relative?: boolean;
}
type FieldStatus = 'identical' | 'close' | 'different' | 'informational' | 'missing';
interface FieldComparison {
  field: string;
  class: FieldClass;
  ffmpeg: string | null;
  mediaconvert: string | null;
  status: FieldStatus;
}

const VIDEO_FIELDS: FieldSpec[] = [
  { field: 'codec_name', class: 'critical' },
  { field: 'profile', class: 'critical' },
  { field: 'level', class: 'critical' },
  { field: 'pix_fmt', class: 'critical' },
  { field: 'width', class: 'critical' },
  { field: 'height', class: 'critical' },
  { field: 'sample_aspect_ratio', class: 'critical' },
  { field: 'display_aspect_ratio', class: 'critical' },
  { field: 'color_space', class: 'critical' },
  { field: 'color_primaries', class: 'critical' },
  { field: 'color_transfer', class: 'critical' },
  { field: 'color_range', class: 'critical' },
  { field: 'field_order', class: 'critical' },
  { field: 'avg_frame_rate', class: 'rational' },
  { field: 'r_frame_rate', class: 'rational' },
  { field: 'nb_frames', class: 'critical' },
  { field: 'duration', class: 'numeric', tolerance: 0.5 },
  { field: 'bit_rate', class: 'informational' },
  { field: 'bits_per_raw_sample', class: 'informational' },
  { field: 'has_b_frames', class: 'informational' },
  { field: 'refs', class: 'informational' },
  { field: 'time_base', class: 'informational' },
  { field: 'codec_tag_string', class: 'informational' },
  { field: 'start_time', class: 'informational' },
];
const AUDIO_FIELDS: FieldSpec[] = [
  { field: 'codec_name', class: 'critical' },
  { field: 'profile', class: 'critical' },
  { field: 'sample_rate', class: 'critical' },
  { field: 'channels', class: 'critical' },
  { field: 'channel_layout', class: 'critical' },
  { field: 'sample_fmt', class: 'critical' },
  { field: 'duration', class: 'numeric', tolerance: 0.5 },
  { field: 'bit_rate', class: 'informational' },
  { field: 'nb_frames', class: 'informational' },
  { field: 'initial_padding', class: 'informational' },
  { field: 'extradata_size', class: 'informational' },
];
const FORMAT_FIELDS: FieldSpec[] = [
  { field: 'format_name', class: 'critical' },
  { field: 'nb_streams', class: 'critical' },
  { field: 'duration', class: 'numeric', tolerance: 0.5 },
  { field: 'size', class: 'numeric', tolerance: 0.05, relative: true },
  { field: 'bit_rate', class: 'numeric', tolerance: 0.05, relative: true },
];
const FORMAT_TAG_FIELDS = ['major_brand', 'compatible_brands', 'minor_version', 'encoder', 'creation_time', 'handler_name'];

function evaluateRational(value: string | null): number | null {
  if (value == null) return null;
  const match = value.match(/^(-?\d+(?:\.\d+)?)\s*\/\s*(-?\d+(?:\.\d+)?)$/);
  if (match) {
    const denominator = Number(match[2]);
    return denominator === 0 ? null : Number(match[1]) / denominator;
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function compareField(spec: FieldSpec, ffmpegValue: unknown, mediaconvertValue: unknown): FieldComparison {
  const ffmpegText = ffmpegValue === undefined || ffmpegValue === null ? null : String(ffmpegValue);
  const mediaconvertText = mediaconvertValue === undefined || mediaconvertValue === null ? null : String(mediaconvertValue);
  const base = { field: spec.field, class: spec.class, ffmpeg: ffmpegText, mediaconvert: mediaconvertText };

  if (spec.class === 'informational') return { ...base, status: 'informational' };
  if (ffmpegText === null || mediaconvertText === null) {
    return { ...base, status: ffmpegText === mediaconvertText ? 'identical' : 'missing' };
  }
  if (ffmpegText === mediaconvertText) return { ...base, status: 'identical' };

  if (spec.class === 'rational') {
    const a = evaluateRational(ffmpegText);
    const b = evaluateRational(mediaconvertText);
    if (a !== null && b !== null && Math.abs(a - b) < 1e-6) return { ...base, status: 'identical' };
    return { ...base, status: 'different' };
  }
  if (spec.class === 'numeric') {
    const a = Number(ffmpegText);
    const b = Number(mediaconvertText);
    if (Number.isFinite(a) && Number.isFinite(b)) {
      const allowed = spec.relative ? (spec.tolerance ?? 0) * Math.max(Math.abs(a), Math.abs(b)) : (spec.tolerance ?? 0);
      if (Math.abs(a - b) <= allowed) return { ...base, status: 'close' };
    }
    return { ...base, status: 'different' };
  }
  // critical
  return { ...base, status: 'different' };
}

interface ProbeResult {
  format: Record<string, unknown> & { tags?: Record<string, unknown> };
  streams: Array<Record<string, unknown>>;
}

async function probe(file: string): Promise<ProbeResult> {
  const { stdout } = await runCommand(ffprobePath, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file]);
  const parsed = JSON.parse(stdout) as ProbeResult;
  return { format: parsed.format ?? {}, streams: parsed.streams ?? [] };
}

function firstStream(probeResult: ProbeResult, codecType: string): Record<string, unknown> | null {
  return probeResult.streams.find((stream) => stream.codec_type === codecType) ?? null;
}

interface MetadataReport {
  video: FieldComparison[];
  audio: FieldComparison[];
  format: FieldComparison[];
  summary: { criticalDiffs: number; closeDiffs: number; infoDiffs: number; identical: boolean };
}

function buildMetadataReport(ffmpegProbe: ProbeResult, mediaconvertProbe: ProbeResult): MetadataReport {
  const ffmpegVideo = firstStream(ffmpegProbe, 'video') ?? {};
  const mediaconvertVideo = firstStream(mediaconvertProbe, 'video') ?? {};
  const ffmpegAudio = firstStream(ffmpegProbe, 'audio');
  const mediaconvertAudio = firstStream(mediaconvertProbe, 'audio');

  const video = VIDEO_FIELDS.map((spec) => compareField(spec, ffmpegVideo[spec.field], mediaconvertVideo[spec.field]));
  const audio =
    ffmpegAudio || mediaconvertAudio
      ? AUDIO_FIELDS.map((spec) => compareField(spec, ffmpegAudio?.[spec.field], mediaconvertAudio?.[spec.field]))
      : [];
  const format = [
    ...FORMAT_FIELDS.map((spec) => compareField(spec, ffmpegProbe.format[spec.field], mediaconvertProbe.format[spec.field])),
    ...FORMAT_TAG_FIELDS.map((tag) =>
      compareField({ field: `tags.${tag}`, class: 'informational' }, ffmpegProbe.format.tags?.[tag], mediaconvertProbe.format.tags?.[tag]),
    ),
  ];

  const all = [...video, ...audio, ...format];
  const criticalDiffs = all.filter((row) => row.status === 'different' || row.status === 'missing').length;
  const closeDiffs = all.filter((row) => row.status === 'close').length;
  const infoDiffs = all.filter((row) => row.status === 'informational').length;
  return { video, audio, format, summary: { criticalDiffs, closeDiffs, infoDiffs, identical: criticalDiffs === 0 } };
}

// ---- loudness ---------------------------------------------------------------

interface OverallLoudness {
  lufs: number;
  tp: number;
  lra: number;
}

/** Integrated LUFS / true peak / LRA over the FULL file (loudnorm measurement
 *  pass — its flat 2-decimal JSON is the most robust source). */
async function measureOverallLoudness(file: string): Promise<OverallLoudness | null> {
  const { stderr } = await ffmpeg(['-nostats', '-loglevel', 'info', '-i', file, '-af', 'loudnorm=print_format=json', '-f', 'null', '-']);
  const match = stderr.match(/\{[^{}]*"input_i"[\s\S]*?\}/);
  if (!match) return null;
  try {
    const json = JSON.parse(match[0]) as Record<string, string>;
    return { lufs: Number(json.input_i), tp: Number(json.input_tp), lra: Number(json.input_lra) };
  } catch {
    return null;
  }
}

/** Per-frame (10 Hz) momentary (M) and short-term (S) loudness over the FULL
 *  file, written by ametadata to `logPath`, parsed back into curves. */
async function measureLoudnessCurve(file: string, logPath: string): Promise<{ momentary: number[]; shortTerm: number[] }> {
  await ffmpeg([
    '-nostats',
    '-loglevel',
    'error',
    '-i',
    file,
    '-af',
    `ebur128=metadata=1:peak=true,ametadata=mode=print:file=${logPath}`,
    '-vn',
    '-f',
    'null',
    '-',
  ]);
  const text = await readFile(logPath, 'utf8').catch(() => '');
  const momentary: number[] = [];
  const shortTerm: number[] = [];
  // Idle/leading frames report ~ -120 LUFS or a literal "nan"; map non-finite
  // and sub-floor values to a -70 silence floor so they neither poison the
  // correlation nor dominate it.
  const clampFloor = (value: number) => (!Number.isFinite(value) || value < -70 ? -70 : value);
  for (const line of text.split('\n')) {
    const momentaryMatch = line.match(/^lavfi\.r128\.M=(\S+)/);
    if (momentaryMatch) momentary.push(clampFloor(Number(momentaryMatch[1])));
    const shortTermMatch = line.match(/^lavfi\.r128\.S=(\S+)/);
    if (shortTermMatch) shortTerm.push(clampFloor(Number(shortTermMatch[1])));
  }
  return { momentary, shortTerm };
}

/** Best integer lag (in samples) of `b` against `a` maximizing correlation. */
function bestCorrelationLag(a: number[], b: number[], maxLag: number): number {
  let bestLag = 0;
  let bestScore = -Infinity;
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    const aSlice = lag >= 0 ? a.slice(lag) : a;
    const bSlice = lag >= 0 ? b : b.slice(-lag);
    if (Math.min(aSlice.length, bSlice.length) < 20) continue;
    const score = pearsonCorrelation(aSlice, bSlice);
    if (Number.isFinite(score) && score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }
  return bestLag;
}

// ---- alignment (luma-average fingerprint + SSIM trim-scan) ------------------

/** Stream normalization shared by every per-frame metric pass: rebase the
 *  timebase + PTS, force the reference fps, force yuv420p. Without this the two
 *  files' different time_base (e.g. 1/15360 vs 1/30000) makes framesync pair the
 *  wrong frames even though both are true 30 fps. */
const normalize = (fps: number) => `settb=AVTB,setpts=PTS-STARTPTS,fps=${fps},format=yuv420p,setsar=1`;

/** Mean luma per frame over a short window, via signalstats YAVG metadata. */
async function lumaFingerprint(file: string, startSeconds: number, windowSeconds: number, fps: number, logPath: string): Promise<number[]> {
  await ffmpeg([
    '-loglevel',
    'error',
    '-ss',
    String(startSeconds),
    '-t',
    String(windowSeconds),
    '-i',
    file,
    '-vf',
    `fps=${fps},scale=64:36,signalstats,metadata=mode=print:file=${logPath}`,
    '-an',
    '-f',
    'null',
    '-',
  ]);
  const text = await readFile(logPath, 'utf8').catch(() => '');
  const values: number[] = [];
  for (const line of text.split('\n')) {
    const match = line.match(/^lavfi\.signalstats\.YAVG=(\S+)/);
    if (match) values.push(Number(match[1]));
  }
  return values;
}

/** Mean SSIM over a short aligned window for a candidate frame offset. The
 *  "ahead" stream is trimmed so the two line up: offset>0 advances MediaConvert
 *  (drop its first `offset` frames), offset<0 advances FFmpeg. */
async function ssimMeanForOffset(
  ffmpegFile: string,
  mediaconvertFile: string,
  startSeconds: number,
  windowSeconds: number,
  fps: number,
  offsetFrames: number,
  logPath: string,
): Promise<number> {
  const norm = normalize(fps);
  const ffmpegBranch = offsetFrames < 0 ? `[0:v]${norm},trim=start_frame=${-offsetFrames},setpts=PTS-STARTPTS[a]` : `[0:v]${norm}[a]`;
  const mediaconvertBranch = offsetFrames > 0 ? `[1:v]${norm},trim=start_frame=${offsetFrames},setpts=PTS-STARTPTS[b]` : `[1:v]${norm}[b]`;
  await ffmpeg([
    '-loglevel',
    'error',
    '-ss',
    String(startSeconds),
    '-t',
    String(windowSeconds),
    '-i',
    ffmpegFile,
    '-ss',
    String(startSeconds),
    '-t',
    String(windowSeconds),
    '-i',
    mediaconvertFile,
    '-filter_complex',
    `${ffmpegBranch};${mediaconvertBranch};[a][b]ssim=stats_file=${logPath}`,
    '-an',
    '-f',
    'null',
    '-',
  ]);
  const values = await parseSsimLog(logPath);
  return values.length ? mean(values.map((entry) => entry.all)) : -1;
}

interface AlignmentResult {
  offsetFrames: number;
  offsetSeconds: number;
  fps: number;
  method: string;
  coarseResidual: number;
  confidenceSsim: number;
  /** seconds MediaConvert lags FFmpeg, same sign convention as offsetSeconds
   *  (positive = MediaConvert behind); independent audio-curve cross-check */
  audioOffsetSeconds: number | null;
  uncertain: boolean;
}

async function detectAlignment(ffmpegFile: string, mediaconvertFile: string, fps: number, overlapSeconds: number, logsDirectory: string): Promise<AlignmentResult> {
  const searchRange = 30;
  // Use a content-rich interior window; leading frames may be black/silent.
  const windowSeconds = 6;
  const windowStart = Math.min(Math.max(20, overlapSeconds * 0.25), Math.max(0, overlapSeconds - windowSeconds - 1));

  const [ffmpegLuma, mediaconvertLuma] = await Promise.all([
    lumaFingerprint(ffmpegFile, windowStart, windowSeconds, fps, join(logsDirectory, 'yavg_ffmpeg.txt')),
    lumaFingerprint(mediaconvertFile, windowStart, windowSeconds, fps, join(logsDirectory, 'yavg_mediaconvert.txt')),
  ]);

  // Coarse: slide MediaConvert against FFmpeg, FF(i) ~ MC(i+offset).
  let coarseOffset = 0;
  let coarseResidual = Infinity;
  for (let offset = -searchRange; offset <= searchRange; offset++) {
    let sum = 0;
    let count = 0;
    for (let index = 0; index < ffmpegLuma.length; index++) {
      const other = index + offset;
      if (other < 0 || other >= mediaconvertLuma.length) continue;
      sum += Math.abs(ffmpegLuma[index] - mediaconvertLuma[other]);
      count++;
    }
    if (count >= 20) {
      const residual = sum / count;
      if (residual < coarseResidual) {
        coarseResidual = residual;
        coarseOffset = offset;
      }
    }
  }
  if (!Number.isFinite(coarseResidual)) coarseResidual = NaN;

  // Fine: confirm with SSIM over a ±2 bracket around the coarse pick (wide
  // enough to recover a coarse search that lands a frame or two off).
  const candidates = [coarseOffset - 2, coarseOffset - 1, coarseOffset, coarseOffset + 1, coarseOffset + 2];
  const ssimScores = await mapWithConcurrency(candidates, 5, (offset, index) =>
    ssimMeanForOffset(ffmpegFile, mediaconvertFile, windowStart, 4, fps, offset, join(logsDirectory, `ssim_align_${index}.log`)),
  );
  // ssimMeanForOffset returns -1 when a candidate produced no frames; drop those
  // sentinels so they can't win the argmax or inflate the confidence margin.
  const valid = candidates
    .map((offset, index) => ({ offset, score: ssimScores[index] }))
    .filter((candidate) => candidate.score >= 0)
    .sort((first, second) => second.score - first.score);

  let uncertain = false;
  let offsetFrames = 0;
  let bestScore = -1;
  let confidenceSsim = 0;
  if (valid.length === 0) {
    uncertain = true;
  } else {
    bestScore = valid[0].score;
    confidenceSsim = valid.length > 1 ? valid[0].score - valid[1].score : 0;
    offsetFrames = valid[0].offset;
    if (bestScore < 0.85) {
      uncertain = true;
      offsetFrames = 0;
    }
  }

  return {
    offsetFrames,
    offsetSeconds: offsetFrames / fps,
    fps,
    method: 'yavg+ssim',
    coarseResidual: roundTo(coarseResidual, 4),
    confidenceSsim: roundTo(confidenceSsim, 4),
    audioOffsetSeconds: null,
    uncertain,
  };
}

// ---- visual: sampled aligned frames, SSIM/PSNR/XPSNR, diff imagery ----------

interface SsimEntry {
  n: number;
  all: number;
}
async function parseSsimLog(path: string): Promise<SsimEntry[]> {
  const text = await readFile(path, 'utf8').catch(() => '');
  const entries: SsimEntry[] = [];
  for (const line of text.split('\n')) {
    const match = line.match(/n:(\d+).*?All:([0-9.]+|inf)/);
    if (match) entries.push({ n: Number(match[1]), all: match[2] === 'inf' ? 1 : Number(match[2]) });
  }
  return entries;
}
interface PsnrEntry {
  psnr: number;
  /** mean squared error (0-255^2), used to derive a normalized RMS error */
  mse: number;
}
async function parsePsnrLog(path: string): Promise<PsnrEntry[]> {
  const text = await readFile(path, 'utf8').catch(() => '');
  const entries: PsnrEntry[] = [];
  for (const line of text.split('\n')) {
    const psnrMatch = line.match(/psnr_avg:([0-9.]+|inf)/);
    if (!psnrMatch) continue;
    const mseMatch = line.match(/mse_avg:([0-9.]+|inf)/);
    entries.push({
      psnr: psnrMatch[1] === 'inf' ? 100 : Number(psnrMatch[1]),
      mse: mseMatch ? (mseMatch[1] === 'inf' ? 0 : Number(mseMatch[1])) : NaN,
    });
  }
  return entries;
}

function drawText(text: string, color: string): string {
  const fontPart = fontFile ? `fontfile='${fontFile}':` : '';
  return `drawtext=${fontPart}text='${text}':x=10:y=10:fontsize=28:fontcolor=${color}:box=1:boxcolor=black@0.6`;
}
// Multiply the (tiny) difference by 8 so it's visible, while keeping identical
// pixels truly black (unlike a contrast lift, which tints the whole panel).
const AMPLIFY_DIFF = "lutrgb=r='clip(val*8,0,255)':g='clip(val*8,0,255)':b='clip(val*8,0,255)'";

interface VisualReport {
  sampledFrames: number;
  ssim: { mean: number | null; min: number | null; median: number | null; p01: number | null; p05: number | null; stddev: number | null };
  psnr: { mean: number | null; min: number | null; max: number | null };
  xpsnr: { y: number; u: number; v: number } | null;
  /** per-frame RMS pixel error normalized to 0..1 (derived from PSNR's MSE) */
  rmseNorm: { mean: number | null; max: number | null };
  outliers: Array<{ n: number; t: number; ssim: number | null }>;
}

async function compareFramesVisually(
  ffmpegFile: string,
  mediaconvertFile: string,
  fps: number,
  overlapSeconds: number,
  offsetSeconds: number,
  analyzeDirectory: string,
  notes: string[],
): Promise<VisualReport> {
  const framesDirectory = join(analyzeDirectory, 'frames');
  const ffmpegFramesDirectory = join(framesDirectory, 'ff');
  const mediaconvertFramesDirectory = join(framesDirectory, 'mc');
  const sequenceDirectory = join(framesDirectory, 'seq');
  const logsDirectory = join(analyzeDirectory, 'logs');
  const curvesDirectory = join(analyzeDirectory, 'curves');
  for (const directory of [ffmpegFramesDirectory, mediaconvertFramesDirectory, sequenceDirectory, curvesDirectory]) {
    await mkdir(directory, { recursive: true });
  }

  // Even sample points across the overlapping region, keeping a margin so the
  // MediaConvert side (shifted by the alignment offset) stays in range. A very
  // short overlap collapses to a single real sample rather than N copies of the
  // same instant.
  const margin = Math.min(0.5, overlapSeconds * 0.1);
  const span = Math.max(0, overlapSeconds - 2 * margin);
  const requestedSamples = Math.max(1, Math.min(frameSampleCount, Math.floor(overlapSeconds * fps)));
  const sampleCount = span > 0 ? requestedSamples : 1;
  let sampleTimes: number[] = [];
  for (let index = 0; index < sampleCount; index++) {
    const ffmpegTime = sampleCount === 1 ? margin : margin + (span * index) / (sampleCount - 1);
    const mediaconvertTime = ffmpegTime + offsetSeconds;
    if (mediaconvertTime < 0 || mediaconvertTime > overlapSeconds) continue;
    sampleTimes.push(ffmpegTime);
  }

  // Force a consistent BT.709 (limited-range) YUV->RGB conversion when
  // extracting frames, so a missing or mismatched colour tag on either side
  // cannot introduce a colour difference that isn't actually in the encoded
  // pixels. Both sides then diff in the same RGB space.
  const extractFilter = 'scale=in_color_matrix=bt709:in_range=tv:out_range=pc,format=rgb24';

  // Extract the aligned frame pairs (fast keyframe-accurate input seek).
  await mapWithConcurrency(sampleTimes, frameConcurrency, async (ffmpegTime, index) => {
    const name = `f${pad3(index)}.png`;
    await ffmpeg(['-y', '-loglevel', 'error', '-ss', String(ffmpegTime), '-i', ffmpegFile, '-vf', extractFilter, '-frames:v', '1', '-update', '1', join(ffmpegFramesDirectory, name)]);
    await ffmpeg([
      '-y',
      '-loglevel',
      'error',
      '-ss',
      String(ffmpegTime + offsetSeconds),
      '-i',
      mediaconvertFile,
      '-vf',
      extractFilter,
      '-frames:v',
      '1',
      '-update',
      '1',
      join(mediaconvertFramesDirectory, name),
    ]);
  });

  // Reconcile: keep only sample points where BOTH frames materialized (a seek
  // near EOF or a transient decode failure can silently write nothing), and
  // renumber the survivors contiguously so the image-sequence metric/diff
  // passes below see no gaps and the per-frame indices stay truthful.
  const keptTimes: number[] = [];
  for (let index = 0; index < sampleTimes.length; index++) {
    const oldName = `f${pad3(index)}.png`;
    const ffFrame = join(ffmpegFramesDirectory, oldName);
    const mcFrame = join(mediaconvertFramesDirectory, oldName);
    if (!existsSync(ffFrame) || !existsSync(mcFrame)) {
      await rm(ffFrame, { force: true });
      await rm(mcFrame, { force: true });
      continue;
    }
    const newIndex = keptTimes.length;
    if (newIndex !== index) {
      const newName = `f${pad3(newIndex)}.png`;
      await rename(ffFrame, join(ffmpegFramesDirectory, newName));
      await rename(mcFrame, join(mediaconvertFramesDirectory, newName));
    }
    keptTimes.push(sampleTimes[index]);
  }
  if (keptTimes.length < sampleTimes.length) {
    notes.push(`${sampleTimes.length - keptTimes.length} of ${sampleTimes.length} sampled frame(s) could not be extracted and were dropped.`);
  }
  sampleTimes = keptTimes;
  if (sampleTimes.length === 0) throw new Error('no frame pairs could be extracted for visual comparison');

  const ffmpegPattern = join(ffmpegFramesDirectory, 'f%03d.png');
  const mediaconvertPattern = join(mediaconvertFramesDirectory, 'f%03d.png');
  const ssimLogPath = join(logsDirectory, 'ssim.log');
  const psnrLogPath = join(logsDirectory, 'psnr.log');
  const xpsnrLogPath = join(logsDirectory, 'xpsnr.txt');

  // 1) SSIM + PSNR over the whole sampled sequence in one pass. scale2ref makes
  //    the metric valid even if a future pair differs in resolution.
  await ffmpeg([
    '-y',
    '-loglevel',
    'error',
    '-framerate',
    '1',
    '-i',
    ffmpegPattern,
    '-framerate',
    '1',
    '-i',
    mediaconvertPattern,
    '-filter_complex',
    `[0:v]format=yuv420p[a0];[1:v]format=yuv420p[b0];[b0][a0]scale2ref=flags=bicubic[b1][a1];` +
      `[a1]split[a][a2];[b1]split[b][b2];[a][b]ssim=stats_file=${ssimLogPath};[a2][b2]psnr=stats_file=${psnrLogPath}`,
    '-f',
    'null',
    '-',
  ]);

  // 2) XPSNR (perceptually weighted) — its summary is on stderr at info level.
  const xpsnrResult = await ffmpeg([
    '-loglevel',
    'info',
    '-framerate',
    '1',
    '-i',
    ffmpegPattern,
    '-framerate',
    '1',
    '-i',
    mediaconvertPattern,
    '-filter_complex',
    `[0:v]format=yuv420p[a0];[1:v]format=yuv420p[b0];[b0][a0]scale2ref[b1][a1];[a1][b1]xpsnr`,
    '-f',
    'null',
    '-',
  ]);
  await writeFile(xpsnrLogPath, xpsnrResult.stderr);

  // 3) Triptych per frame: FFMPEG | MEDIACONVERT | DIFF x8.
  await ffmpeg([
    '-y',
    '-loglevel',
    'error',
    '-framerate',
    '1',
    '-i',
    ffmpegPattern,
    '-framerate',
    '1',
    '-i',
    mediaconvertPattern,
    // scale2ref first (mc -> ff size) so a resolution mismatch can't make
    // blend/hstack fail to configure and silently produce no output.
    '-filter_complex',
    `[1:v][0:v]scale2ref[mc0][ff0];[ff0]${drawText('FFMPEG', 'yellow')},split[a1][a2];[mc0]${drawText('MEDIACONVERT', 'yellow')},split[b1][b2];` +
      `[a2][b2]blend=all_mode=difference,format=gbrp,${AMPLIFY_DIFF},${drawText('DIFF x8', 'cyan')}[d];` +
      `[a1][b1][d]hstack=inputs=3[out]`,
    '-map',
    '[out]',
    '-start_number',
    '0',
    join(framesDirectory, 'triptych_%03d.png'),
  ]);

  // 4) Small amplified-diff thumbnails -> contact sheet.
  await ffmpeg([
    '-y',
    '-loglevel',
    'error',
    '-framerate',
    '1',
    '-i',
    ffmpegPattern,
    '-framerate',
    '1',
    '-i',
    mediaconvertPattern,
    // Blend in RGB (not YUV): a zero YUV difference is Y=U=V=0, which converts
    // to bright green, whereas a zero RGB difference is true black.
    '-filter_complex',
    `[1:v][0:v]scale2ref[b1][a1];[a1][b1]blend=all_mode=difference,${AMPLIFY_DIFF},scale=240:-1`,
    '-start_number',
    '0',
    join(sequenceDirectory, 'f%03d.png'),
  ]);
  if (sampleTimes.length > 0) {
    const columns = Math.ceil(Math.sqrt(sampleTimes.length));
    const rows = Math.ceil(sampleTimes.length / columns);
    await ffmpeg([
      '-y',
      '-loglevel',
      'error',
      '-framerate',
      '1',
      '-i',
      join(sequenceDirectory, 'f%03d.png'),
      '-vf',
      `tile=${columns}x${rows}`,
      '-frames:v',
      '1',
      join(framesDirectory, 'contact_sheet.png'),
    ]);
  }

  // Parse metrics back. ffmpeg's ssim/psnr logs are written in frame order
  // (1-based n:), so the array position lines up with our 0-based sample index.
  const ssimEntries = await parseSsimLog(ssimLogPath);
  const psnrEntries = await parsePsnrLog(psnrLogPath);
  const ssimValues = ssimEntries.map((entry) => entry.all);
  const psnrValues = psnrEntries.map((entry) => entry.psnr);
  // Normalized RMS pixel error per frame (0..1) from PSNR's MSE — a robust,
  // pipeline-independent measure of how far the pixels differ.
  const rmseValues = psnrEntries.map((entry) => (Number.isFinite(entry.mse) ? Math.sqrt(entry.mse) / 255 : NaN));

  // XPSNR can be negative on grossly different content, so allow a sign.
  const xpsnrMatch = xpsnrResult.stderr.match(/XPSNR\s+y:\s*(-?[0-9.]+|inf)\s+u:\s*(-?[0-9.]+|inf)\s+v:\s*(-?[0-9.]+|inf)/i);
  const parseMetric = (token: string | undefined) => (token === 'inf' ? 100 : Number(token));
  const xpsnr = xpsnrMatch ? { y: parseMetric(xpsnrMatch[1]), u: parseMetric(xpsnrMatch[2]), v: parseMetric(xpsnrMatch[3]) } : null;

  if (ssimValues.length === 0) notes.push('SSIM/PSNR pass produced no parsable per-frame metrics.');

  // Per-frame CSV.
  const csvLines = ['n,t,ssimAll,psnrAvg,rmseNorm'];
  for (let index = 0; index < sampleTimes.length; index++) {
    csvLines.push(
      [index, roundTo(sampleTimes[index], 3), roundTo(ssimValues[index] ?? NaN, 6), roundTo(psnrValues[index] ?? NaN, 3), roundTo(rmseValues[index] ?? NaN, 5)].join(','),
    );
  }
  await writeFile(join(curvesDirectory, 'visual_per_frame.csv'), csvLines.join('\n') + '\n');

  // A frame whose SSIM is missing/non-finite is a failed comparison, so flag it
  // as a worst-case outlier rather than letting it slip past the < 0.95 test.
  const outliers: Array<{ n: number; t: number; ssim: number | null }> = [];
  for (let index = 0; index < sampleTimes.length; index++) {
    const value = ssimValues[index];
    if (!Number.isFinite(value) || value < 0.95) {
      outliers.push({ n: index, t: roundTo(sampleTimes[index], 3), ssim: Number.isFinite(value) ? roundTo(value, 6) : null });
    }
  }

  // Reduce only over non-empty arrays; null signals "no data" instead of the
  // Infinity/NaN that Math.min([])/mean([]) would otherwise yield.
  const stat = (values: number[], reduce: (input: number[]) => number, digits: number): number | null =>
    values.length ? roundTo(reduce(values), digits) : null;
  const rmseFinite = rmseValues.filter((value) => Number.isFinite(value));

  return {
    sampledFrames: sampleTimes.length,
    ssim: {
      mean: stat(ssimValues, mean, 6),
      min: stat(ssimValues, (input) => Math.min(...input), 6),
      median: stat(ssimValues, (input) => quantile(input, 0.5), 6),
      p01: stat(ssimValues, (input) => quantile(input, 0.01), 6),
      p05: stat(ssimValues, (input) => quantile(input, 0.05), 6),
      stddev: stat(ssimValues, standardDeviation, 6),
    },
    psnr: { mean: stat(psnrValues, mean, 3), min: stat(psnrValues, (input) => Math.min(...input), 3), max: stat(psnrValues, (input) => Math.max(...input), 3) },
    xpsnr,
    rmseNorm: { mean: stat(rmseFinite, mean, 5), max: stat(rmseFinite, (input) => Math.max(...input), 5) },
    outliers,
  };
}

// ---- locating the file pair -------------------------------------------------

async function findFilesRecursively(directory: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) found.push(full);
    }
  };
  await walk(directory).catch(() => {});
  return found;
}

const VIDEO_EXTENSIONS = ['.mp4', '.mov', '.mkv', '.webm', '.ts', '.m4v'];
const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const hasVideoExtension = (path: string) => VIDEO_EXTENSIONS.some((extension) => path.toLowerCase().endsWith(extension));

// ---- per-job orchestration --------------------------------------------------

type JobOutcome = 'compared' | 'skipped' | 'error';

interface PairReport {
  jobId: string;
  name: string;
  generatedAt: string;
  status: 'ok' | 'skipped' | 'error';
  notes: string[];
  inputs: { ffmpeg: { path: string }; mediaconvert: { path: string } };
  metadata?: MetadataReport;
  alignment?: AlignmentResult;
  audio?: unknown;
  visual?: VisualReport;
  artifacts?: Record<string, unknown>;
  verdict?: { level: string; identicalEnough: boolean; reasons: string[] };
}

async function comparePair(jobId: string, ffmpegFile: string, mediaconvertFile: string, pairAnalyzeDirectory: string, generatedAt: string): Promise<PairReport> {
  const name = baseName(ffmpegFile).replace(/\.[^.]+$/, '');
  const logsDirectory = join(pairAnalyzeDirectory, 'logs');
  const curvesDirectory = join(pairAnalyzeDirectory, 'curves');
  await mkdir(logsDirectory, { recursive: true });
  await mkdir(curvesDirectory, { recursive: true });

  const notes: string[] = [];
  const report: PairReport = {
    jobId,
    name,
    generatedAt,
    status: 'ok',
    notes,
    inputs: { ffmpeg: { path: ffmpegFile }, mediaconvert: { path: mediaconvertFile } },
  };

  // --- metadata ---
  const [ffmpegProbe, mediaconvertProbe] = await Promise.all([probe(ffmpegFile), probe(mediaconvertFile)]);
  await writeFile(join(logsDirectory, 'ffprobe_ffmpeg.json'), JSON.stringify(ffmpegProbe, null, 2));
  await writeFile(join(logsDirectory, 'ffprobe_mediaconvert.json'), JSON.stringify(mediaconvertProbe, null, 2));
  const metadata = buildMetadataReport(ffmpegProbe, mediaconvertProbe);
  report.metadata = metadata;
  await writeFile(join(pairAnalyzeDirectory, 'metadata.json'), JSON.stringify(metadata, null, 2));

  const ffmpegVideo = firstStream(ffmpegProbe, 'video');
  const fps = Math.max(1, Math.round(evaluateRational((ffmpegVideo?.avg_frame_rate as string) ?? '30/1') ?? 30));
  const durationFfmpeg = Number(ffmpegProbe.format.duration ?? 0);
  const durationMediaconvert = Number(mediaconvertProbe.format.duration ?? 0);
  const overlapSeconds = Math.min(durationFfmpeg, durationMediaconvert);
  if (!Number.isFinite(overlapSeconds) || overlapSeconds <= 0) {
    notes.push('Could not determine a positive overlapping duration; skipping signal analysis.');
    report.status = 'error';
    return report;
  }

  // --- alignment ---
  const alignment = await detectAlignment(ffmpegFile, mediaconvertFile, fps, overlapSeconds, logsDirectory);
  report.alignment = alignment;
  if (alignment.uncertain) notes.push('Frame alignment uncertain; per-frame metrics computed with offset 0.');

  // --- audio / loudness ---
  const hasAudio = Boolean(firstStream(ffmpegProbe, 'audio') && firstStream(mediaconvertProbe, 'audio'));
  if (hasAudio) {
    const [overallFfmpeg, overallMediaconvert, curveFfmpeg, curveMediaconvert] = await Promise.all([
      measureOverallLoudness(ffmpegFile),
      measureOverallLoudness(mediaconvertFile),
      measureLoudnessCurve(ffmpegFile, join(logsDirectory, 'ebur_ffmpeg.txt')),
      measureLoudnessCurve(mediaconvertFile, join(logsDirectory, 'ebur_mediaconvert.txt')),
    ]);

    const audioLag = bestCorrelationLag(curveFfmpeg.momentary, curveMediaconvert.momentary, 50);
    // bestCorrelationLag>0 means FFmpeg's curve occurs later (MediaConvert
    // leads); negate so the reported offset matches the video convention where
    // positive = MediaConvert behind.
    alignment.audioOffsetSeconds = roundTo(-audioLag / 10, 2);

    // Align the curves by the detected lag, then truncate to a common length.
    const ffmpegMomentary = audioLag >= 0 ? curveFfmpeg.momentary.slice(audioLag) : curveFfmpeg.momentary;
    const mediaconvertMomentary = audioLag >= 0 ? curveMediaconvert.momentary : curveMediaconvert.momentary.slice(-audioLag);
    const ffmpegShortTerm = audioLag >= 0 ? curveFfmpeg.shortTerm.slice(audioLag) : curveFfmpeg.shortTerm;
    const mediaconvertShortTerm = audioLag >= 0 ? curveMediaconvert.shortTerm : curveMediaconvert.shortTerm.slice(-audioLag);
    const commonLength = Math.min(ffmpegMomentary.length, mediaconvertMomentary.length);

    const deviations: number[] = [];
    const tsvLines = ['time\tff_M\tmc_M\tff_S\tmc_S'];
    for (let index = 0; index < commonLength; index++) {
      deviations.push(Math.abs(ffmpegMomentary[index] - mediaconvertMomentary[index]));
      tsvLines.push(
        [roundTo(index / 10, 1), roundTo(ffmpegMomentary[index], 2), roundTo(mediaconvertMomentary[index], 2), roundTo(ffmpegShortTerm[index] ?? NaN, 2), roundTo(mediaconvertShortTerm[index] ?? NaN, 2)].join('\t'),
      );
    }
    await writeFile(join(curvesDirectory, 'loudness_curve.tsv'), tsvLines.join('\n') + '\n');

    report.audio = {
      present: true,
      overall: {
        ffmpeg: overallFfmpeg,
        mediaconvert: overallMediaconvert,
        delta:
          overallFfmpeg && overallMediaconvert
            ? {
                dLUFS: roundTo(Math.abs(overallFfmpeg.lufs - overallMediaconvert.lufs), 2),
                dTP: roundTo(Math.abs(overallFfmpeg.tp - overallMediaconvert.tp), 2),
                dLRA: roundTo(Math.abs(overallFfmpeg.lra - overallMediaconvert.lra), 2),
              }
            : null,
      },
      perSegment: {
        sampleHz: 10,
        points: commonLength,
        pearsonMomentary: roundTo(pearsonCorrelation(ffmpegMomentary, mediaconvertMomentary), 4),
        pearsonShortTerm: roundTo(pearsonCorrelation(ffmpegShortTerm, mediaconvertShortTerm), 4),
        meanAbsDevLU: roundTo(mean(deviations), 3),
        maxAbsDevLU: roundTo(Math.max(...deviations, 0), 3),
      },
    };
  } else {
    report.audio = { present: false };
    notes.push('No audio stream on one or both sides; loudness comparison skipped.');
  }

  // --- visual ---
  report.visual = await compareFramesVisually(ffmpegFile, mediaconvertFile, fps, overlapSeconds, alignment.offsetSeconds, pairAnalyzeDirectory, notes);
  report.artifacts = {
    triptychDir: 'frames/',
    contactSheet: 'frames/contact_sheet.png',
    loudnessCurve: hasAudio ? 'curves/loudness_curve.tsv' : null,
    perFrameCsv: 'curves/visual_per_frame.csv',
  };

  // --- verdict ---
  report.verdict = buildVerdict(report);
  return report;
}

function buildVerdict(report: PairReport): { level: string; identicalEnough: boolean; reasons: string[] } {
  const criticalDiffs = report.metadata?.summary.criticalDiffs ?? 99;
  const offsetFrames = report.alignment?.offsetFrames ?? 99;
  const ssimMean = report.visual?.ssim.mean ?? 0;
  const psnrMean = report.visual?.psnr.mean ?? 0;
  const audioDelta = (report.audio as { overall?: { delta?: { dLUFS: number } } } | undefined)?.overall?.delta?.dLUFS ?? 0;

  const reasons = [
    `metadata critical diffs: ${criticalDiffs}`,
    `alignment offset: ${offsetFrames} frame(s)`,
    `ssim mean: ${ssimMean}`,
    `psnr mean: ${psnrMean} dB`,
    `loudness dLUFS: ${audioDelta}`,
  ];

  const identical = criticalDiffs === 0 && offsetFrames === 0 && ssimMean >= 0.99 && psnrMean >= 42 && audioDelta < 1;
  const nearIdentical = criticalDiffs === 0 && ssimMean >= 0.95 && psnrMean >= 35 && audioDelta < 2;
  const level = identical ? 'IDENTICAL' : nearIdentical ? 'NEAR-IDENTICAL' : 'DIFFERENT';
  return { level, identicalEnough: level !== 'DIFFERENT', reasons };
}

function renderSummary(report: PairReport): string {
  const lines: string[] = [];
  lines.push(`Job ${report.jobId} — ${report.name}`);
  lines.push(`Status: ${report.status}    Verdict: ${report.verdict?.level ?? '-'}`);
  lines.push('');
  lines.push(`FFmpeg:       ${report.inputs.ffmpeg.path}`);
  lines.push(`MediaConvert: ${report.inputs.mediaconvert.path}`);
  if (report.notes.length) {
    lines.push('');
    for (const note of report.notes) lines.push(`! ${note}`);
  }
  if (report.metadata) {
    lines.push('');
    lines.push(
      `Metadata: ${report.metadata.summary.identical ? 'identical (no critical diffs)' : `${report.metadata.summary.criticalDiffs} critical diff(s)`}` +
        `, ${report.metadata.summary.closeDiffs} within-tolerance, ${report.metadata.summary.infoDiffs} informational`,
    );
    const flagged = [...report.metadata.video, ...report.metadata.audio, ...report.metadata.format].filter((row) => row.status === 'different' || row.status === 'missing');
    for (const row of flagged) lines.push(`  DIFF ${row.field}: ffmpeg=${row.ffmpeg} mediaconvert=${row.mediaconvert}`);
  }
  if (report.alignment) {
    lines.push('');
    lines.push(
      `Alignment: offset ${report.alignment.offsetFrames} frame(s) (${report.alignment.offsetSeconds.toFixed(3)}s), ssim-confidence ${report.alignment.confidenceSsim}, audio offset ${report.alignment.audioOffsetSeconds}s${report.alignment.uncertain ? ' [UNCERTAIN]' : ''}`,
    );
  }
  const audio = report.audio as
    | { present: boolean; overall?: { delta?: { dLUFS: number; dTP: number; dLRA: number } }; perSegment?: { pearsonMomentary: number; meanAbsDevLU: number; maxAbsDevLU: number } }
    | undefined;
  if (audio?.present) {
    lines.push('');
    lines.push(`Loudness: dLUFS ${audio.overall?.delta?.dLUFS} dTP ${audio.overall?.delta?.dTP} dLRA ${audio.overall?.delta?.dLRA}`);
    lines.push(`  per-segment: Pearson(M) ${audio.perSegment?.pearsonMomentary}, mean dev ${audio.perSegment?.meanAbsDevLU} LU, max dev ${audio.perSegment?.maxAbsDevLU} LU`);
  }
  if (report.visual) {
    lines.push('');
    lines.push(`Visual (${report.visual.sampledFrames} frames): SSIM mean ${report.visual.ssim.mean} min ${report.visual.ssim.min}; PSNR mean ${report.visual.psnr.mean} min ${report.visual.psnr.min} dB`);
    if (report.visual.xpsnr) lines.push(`  XPSNR y ${report.visual.xpsnr.y} u ${report.visual.xpsnr.u} v ${report.visual.xpsnr.v}`);
    lines.push(`  normalized RMS error ${report.visual.rmseNorm.mean} (max ${report.visual.rmseNorm.max}); ${report.visual.outliers.length} frame(s) below SSIM 0.95`);
  }
  lines.push('');
  lines.push('Artifacts: frames/triptych_*.png, frames/contact_sheet.png, curves/, logs/');
  return lines.join('\n') + '\n';
}

async function processJob(jobId: string): Promise<JobOutcome> {
  const jobDirectory = join(jobBaseDirectory, jobId);
  const convertDirectory = join(jobDirectory, 'convert');
  const outputsDirectory = join(jobDirectory, 'outputs');
  const analyzeDirectory = join(jobDirectory, 'analyze');

  if (!existsSync(convertDirectory)) {
    console.log(`  ${jobId}: skipped (no convert/ — run processJobs first)`);
    return 'skipped';
  }
  if (!existsSync(outputsDirectory)) {
    console.log(`  ${jobId}: skipped (no outputs/)`);
    return 'skipped';
  }

  const convertFiles = (await findFilesRecursively(convertDirectory)).filter(hasVideoExtension);
  if (convertFiles.length === 0) {
    console.log(`  ${jobId}: skipped (no video files in convert/)`);
    return 'skipped';
  }
  const outputFiles = (await findFilesRecursively(outputsDirectory)).filter(hasVideoExtension);

  // Pair each convert file to the same-basename file under outputs/.
  const pairs: Array<{ name: string; ffmpegFile: string; mediaconvertFile: string }> = [];
  const unpaired: string[] = [];
  for (const ffmpegFile of convertFiles) {
    const counterparts = outputFiles.filter((candidate) => baseName(candidate) === baseName(ffmpegFile));
    if (counterparts.length === 1) {
      pairs.push({ name: baseName(ffmpegFile), ffmpegFile, mediaconvertFile: counterparts[0] });
    } else {
      unpaired.push(`${baseName(ffmpegFile)} (${counterparts.length} counterpart(s) in outputs/)`);
    }
  }
  if (pairs.length === 0) {
    console.log(`  ${jobId}: skipped (no uniquely matched file pairs; ${unpaired.join(', ') || 'none'})`);
    return 'skipped';
  }

  // Idempotent: wipe and rebuild the analyze directory.
  await rm(analyzeDirectory, { recursive: true, force: true });
  await mkdir(analyzeDirectory, { recursive: true });

  const generatedAt = new Date().toISOString();
  console.log(`  ${jobId}: comparing ${pairs.length} pair(s)...`);
  const indexEntries: Array<{ name: string; status: string; verdict: string }> = [];
  let hadError = false;

  for (const pair of pairs) {
    const pairAnalyzeDirectory = pairs.length === 1 ? analyzeDirectory : join(analyzeDirectory, pair.name);
    if (pairs.length > 1) await mkdir(pairAnalyzeDirectory, { recursive: true });
    try {
      const report = await comparePair(jobId, pair.ffmpegFile, pair.mediaconvertFile, pairAnalyzeDirectory, generatedAt);
      await writeFile(join(pairAnalyzeDirectory, 'report.json'), JSON.stringify(report, null, 2));
      await writeFile(join(pairAnalyzeDirectory, 'summary.txt'), renderSummary(report));
      indexEntries.push({ name: pair.name, status: report.status, verdict: report.verdict?.level ?? '-' });
      console.log(`    ${pair.name}: ${report.verdict?.level ?? report.status}`);
    } catch (error) {
      hadError = true;
      const message = error instanceof Error ? error.message : String(error);
      await writeFile(join(pairAnalyzeDirectory, 'report.json'), JSON.stringify({ jobId, name: pair.name, status: 'error', error: message }, null, 2));
      indexEntries.push({ name: pair.name, status: 'error', verdict: '-' });
      console.log(`    ${pair.name}: error (${message})`);
    }
  }

  await writeFile(join(analyzeDirectory, 'index.json'), JSON.stringify({ jobId, generatedAt, unpaired, pairs: indexEntries }, null, 2));
  return hadError ? 'error' : 'compared';
}

// ---- main -------------------------------------------------------------------

async function listJobIds(): Promise<string[]> {
  const entries = await readdir(jobBaseDirectory, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort();
}

async function main(): Promise<void> {
  const requestedJobId = process.argv[2];

  let jobIds: string[];
  if (requestedJobId) {
    if (!existsSync(join(jobBaseDirectory, requestedJobId))) {
      console.error(`Job directory not found: ${join(jobBaseDirectory, requestedJobId)}`);
      process.exit(1);
    }
    jobIds = [requestedJobId];
  } else {
    jobIds = await listJobIds();
  }

  console.log(`Comparing ${jobIds.length} job(s) from ${jobBaseDirectory}`);
  const totals: Record<JobOutcome, number> = { compared: 0, skipped: 0, error: 0 };
  for (const jobId of jobIds) {
    try {
      totals[await processJob(jobId)]++;
    } catch (error) {
      totals.error++;
      console.log(`  ${jobId}: error (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  console.log(`Done. compared=${totals.compared} skipped=${totals.skipped} error=${totals.error}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
