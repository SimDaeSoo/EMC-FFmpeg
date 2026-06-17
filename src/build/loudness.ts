/**
 * Two-pass loudnorm support.
 *
 * loudnorm's "measure then correct" cannot be expressed as two self-contained
 * ffmpeg commands the way video bitrate 2-pass can: pass 2's `measured_*` args
 * must be PARSED from pass 1's JSON output and injected into pass 2. ffmpeg has
 * no passlogfile-style handoff for loudnorm.
 *
 * So when `ConvertOptions.loudnessMeasurementPass` is enabled and the converter
 * cannot bake in a pre-measured loudness, it emits:
 *   - PASS 1: a measurement command per input (loudnorm print_format=json), and
 *   - PASS 2: the encode, with a "@@LOUDNESS_MEASUREMENT_<inputIndex>@@" token
 *             appended to that input's loudnorm filter.
 * The runner executes pass 1, parses the JSON, and calls
 * `applyLoudnessMeasurements` to replace each token with the measured-value
 * segment — or with nothing (falling back to 1-pass dynamic loudnorm) when the
 * measurement is missing, failed, or non-finite (e.g. digital silence reports
 * an infinite true peak / threshold).
 */
import { expandKV, shellQuote } from '@build/context';
import type { FfmpegCommand, KeyValueArg } from '@types';

/** Measured input loudness (loudnorm pass-1 `input_*` values). */
export interface MeasuredLoudness {
  /** input_i — integrated loudness (LUFS) */
  integratedLoudness: number;
  /** input_tp — true peak (dBTP) */
  truePeak: number;
  /** input_lra — loudness range (LU) */
  loudnessRange: number;
  /** input_thresh — gating threshold */
  threshold: number;
}

/** Placeholder token appended to an input's loudnorm filter in the encode
 *  command; replaced by `applyLoudnessMeasurements` once pass 1 has run. */
export function loudnessMeasurementToken(inputIndex: number): string {
  return `@@LOUDNESS_MEASUREMENT_${inputIndex}@@`;
}
const LOUDNESS_MEASUREMENT_TOKEN_PATTERN = /@@LOUDNESS_MEASUREMENT_(\d+)@@/g;

/**
 * The loudnorm filter suffix that turns a base `loudnorm=I=…:TP=…` into a
 * LINEAR (gain-only, measure-then-correct) normalization using measured values.
 * Returns "" when the measurement is absent or any value is non-finite, so the
 * caller falls back to the base filter (1-pass dynamic normalization).
 */
export function loudnessSegmentFor(measured: MeasuredLoudness | null | undefined): string {
  if (!measured) return '';
  const { integratedLoudness, truePeak, loudnessRange, threshold } = measured;
  if (![integratedLoudness, truePeak, loudnessRange, threshold].every((value) => Number.isFinite(value))) return '';
  // loudnorm silently falls back to DYNAMIC normalization when the measured LRA
  // exceeds the LRA target (default 7); raise the target just above the measured
  // value (capped at loudnorm's max of 50) so LINEAR mode is always honored.
  const lraTarget = Math.min(50, Math.max(7, Math.ceil(loudnessRange + 1)));
  return `:LRA=${lraTarget}:measured_I=${integratedLoudness}:measured_TP=${truePeak}:measured_LRA=${loudnessRange}:measured_thresh=${threshold}:linear=true`;
}

/** Convert a loudnorm number token to a JS number, mapping "inf"/"-inf" (the
 *  values loudnorm prints for silence) to ±Infinity so they read as non-finite. */
function parseLoudnessNumber(text: string | undefined): number {
  if (text === undefined) return NaN;
  if (/^-inf/i.test(text)) return -Infinity;
  if (/^\+?inf/i.test(text)) return Infinity;
  return Number(text);
}

/** Extract the measured loudness from a loudnorm measurement pass's stderr
 *  (the `print_format=json` object). Returns null when no JSON is present. */
export function parseLoudnormMeasurement(stderr: string): MeasuredLoudness | null {
  const match = stderr.match(/\{[^{}]*"input_i"[\s\S]*?\}/);
  if (!match) return null;
  try {
    const json = JSON.parse(match[0]) as Record<string, string>;
    return {
      integratedLoudness: parseLoudnessNumber(json.input_i),
      truePeak: parseLoudnessNumber(json.input_tp),
      loudnessRange: parseLoudnessNumber(json.input_lra),
      threshold: parseLoudnessNumber(json.input_thresh),
    };
  } catch {
    return null;
  }
}

/**
 * Replace every "@@LOUDNESS_MEASUREMENT_<i>@@" token in a command's args with
 * the measured-value loudnorm segment for input i (or "" — dynamic fallback —
 * when input i has no valid measurement). Returns the command unchanged when it
 * carries no token.
 */
export function applyLoudnessMeasurements(
  command: FfmpegCommand,
  measurementsByInputIndex: Map<number, MeasuredLoudness | null>,
): FfmpegCommand {
  if (!command.args.some((arg) => arg.includes('@@LOUDNESS_MEASUREMENT_'))) return command;
  const args = command.args.map((arg) =>
    arg.replace(LOUDNESS_MEASUREMENT_TOKEN_PATTERN, (_token, inputIndex: string) =>
      loudnessSegmentFor(measurementsByInputIndex.get(Number(inputIndex)) ?? null),
    ),
  );
  return { ...command, args, command: args.map(shellQuote).join(' ') };
}

/**
 * Build the pass-1 loudness measurement command for one input. The measured
 * `input_*` values are independent of the correction target, so a neutral
 * I/TP is used; the values feed any output's correction segment.
 *
 * `inputArgs` are input options placed before `-i` (e.g. `-ss`/`-to` for a
 * clipped input) so the measurement reads the SAME span the encode's loudnorm
 * runs on — otherwise a clip's gain would be computed from the whole file.
 */
export function buildLoudnessMeasurementCommand(
  ffmpegPath: string,
  inputUrl: string,
  inputIndex: number,
  jsonPath: string,
  inputArgs: KeyValueArg[] = [],
): FfmpegCommand {
  // Note: stats are left ON (no -nostats) so the runner can show measurement
  // progress; the JSON summary is still emitted at the end and parses cleanly.
  const args = [
    ffmpegPath,
    '-hide_banner',
    ...expandKV(inputArgs),
    '-i',
    inputUrl,
    '-map',
    'a:0',
    '-af',
    'loudnorm=I=-24:TP=-2:print_format=json',
    '-f',
    'null',
    '-',
  ];
  return {
    args,
    command: args.map(shellQuote).join(' '),
    description: `Loudness measurement (pass 1) for input ${inputIndex}`,
    groupIndex: -1,
    loudnessMeasurement: { inputIndex, jsonPath },
  };
}
