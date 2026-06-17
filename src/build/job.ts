/**
 * Top-level conversion pipeline.
 */
import type { Input } from '@aws-sdk/client-mediaconvert';
import { CommandBuilder, JobContext, resolveOptions, secondsToTime, timecodeToSeconds } from '@build/context';
import { SourcePlan } from '@build/inputs';
import { jobLevelVideoFilters } from '@build/job-level';
import { buildLoudnessMeasurementCommand } from '@build/loudness';
import { buildOutputGroup } from '@build/output-group';
import { fullRegistry } from '@registry/all';
import { walkUnsupported } from '@registry/walker';
import type { ConversionResult, ConvertOptions, CreateJobRequest, JobSettings, KeyValueArg } from '@types';

/**
 * Resolve a clipped input's `-ss`/`-to` input options for the loudnorm
 * measurement, so it reads the same span the encode does (mirrors the clip
 * resolution in SourcePlan). Returns 'skip' for a multi-clip input — a single
 * per-input measurement cannot represent several distinct clip ranges, so the
 * encode degrades to dynamic loudnorm rather than a gain from one wrong span.
 */
function loudnessMeasurementClipArgs(jobContext: JobContext, input: Input, inputIndex: number): KeyValueArg[] | 'skip' {
  const clippings = input.InputClippings ?? [];
  if (clippings.length === 0) return [];
  if (clippings.length > 1) return 'skip';
  const clip = clippings[0];
  const fps = jobContext.fpsFor(inputIndex);
  let timecodeOffsetSeconds = 0;
  const timecodeSource = input.TimecodeSource ?? 'EMBEDDED';
  if (timecodeSource === 'SPECIFIEDSTART' && input.TimecodeStart) {
    timecodeOffsetSeconds = timecodeToSeconds(input.TimecodeStart, fps) ?? 0;
  } else if (timecodeSource === 'EMBEDDED') {
    const embeddedTimecode = jobContext.probe(inputIndex)?.video?.startTimecode;
    if (embeddedTimecode) timecodeOffsetSeconds = timecodeToSeconds(embeddedTimecode, fps) ?? 0;
  }
  const args: KeyValueArg[] = [];
  if (clip.StartTimecode) {
    const startSeconds = timecodeToSeconds(clip.StartTimecode, fps);
    if (startSeconds !== null) args.push(['ss', secondsToTime(Math.max(0, startSeconds - timecodeOffsetSeconds))]);
  }
  if (clip.EndTimecode) {
    const endSeconds = timecodeToSeconds(clip.EndTimecode, fps);
    if (endSeconds !== null) args.push(['to', secondsToTime(Math.max(0, endSeconds - timecodeOffsetSeconds))]);
  }
  return args;
}

export function convertJobSettings(settings: JobSettings, options: ConvertOptions = {}): ConversionResult {
  const jobContext = new JobContext(settings, resolveOptions(options));

  // 1. registry-driven warnings for every present-but-unsupported field
  walkUnsupported(settings, fullRegistry, jobContext.warnings);

  // 2. plan inputs once (selectors, clipping, stitching)
  const baseBuilder = new CommandBuilder(jobContext);
  const sourcePlan = new SourcePlan(jobContext, baseBuilder, settings.Inputs ?? []);

  // 3. job-level filters (3D LUT, motion image inserter)
  const jobFilters = jobLevelVideoFilters(jobContext);

  // 4. output groups
  const commands = (settings.OutputGroups ?? []).flatMap((group, groupIndex) =>
    buildOutputGroup(group, groupIndex, jobContext, baseBuilder, sourcePlan, jobFilters),
  );
  if ((settings.OutputGroups ?? []).length === 0) {
    jobContext.warn('OutputGroups', 'Job has no output groups; nothing to do.', 'note');
  }

  // Tag encode commands with the stitched output duration (sum of all inputs) so
  // a runner's progress reflects the concatenated timeline, not a single input.
  const outputDurationSeconds = sourcePlan.outputDurationSeconds;
  if (outputDurationSeconds != null) {
    for (const command of commands) command.expectedDurationSeconds = outputDurationSeconds;
  }

  // 5. loudnorm 2-pass: prepend one measurement command (pass 1) per input the
  // audio builder flagged, so the encode commands' tokens can be resolved at
  // run time. Only populated when loudnessMeasurementPass is enabled. The
  // measurement must read the SAME stream the encode's loudnorm runs on; when we
  // cannot identify a single such file the measurement is skipped and the
  // encode's token degrades to 1-pass dynamic loudnorm (a safe fallback) rather
  // than applying a gain computed from the wrong source.
  const destinationDir = jobContext.options.destinationDir.replace(/\/+$/, '');
  const measurementCommands = [...jobContext.loudnessMeasurementInputs]
    .sort((first, second) => first - second)
    .flatMap((inputIndex) => {
      const input = settings.Inputs?.[inputIndex];
      // VideoGenerator audio is synthesized silence (anullsrc); nothing to measure.
      if (!input || input.VideoGenerator) return [];
      const audioSelectors = input.AudioSelectors ?? {};
      const externalAudioFiles = [
        ...new Set(
          Object.values(audioSelectors)
            .map((selector) => selector.ExternalAudioFileInput)
            .filter((url): url is string => Boolean(url)),
        ),
      ];
      let sourceUrl: string | undefined;
      let inputArgs: KeyValueArg[] = [];
      if (externalAudioFiles.length === 0) {
        // audio is taken from the main input file; measure the SAME clipped span
        sourceUrl = jobContext.options.inputOverrides[inputIndex] ?? input.FileInput ?? undefined;
        const clipArgs = loudnessMeasurementClipArgs(jobContext, input, inputIndex);
        if (clipArgs === 'skip') return []; // multi-clip -> dynamic fallback
        inputArgs = clipArgs;
      } else if (externalAudioFiles.length === 1 && Object.keys(audioSelectors).length === 1) {
        // a single external audio source feeds this input -> measure THAT file so
        // the correction is computed from the stream loudnorm actually runs on
        // (InputClippings clip the main input, not the external audio file)
        sourceUrl = externalAudioFiles[0];
      } else {
        // mixed / multiple audio sources -> cannot pick one file; skip (dynamic)
        return [];
      }
      if (!sourceUrl) return [];
      return [
        buildLoudnessMeasurementCommand(
          jobContext.options.ffmpegPath,
          sourceUrl,
          inputIndex,
          `${destinationDir}/loudness-input${inputIndex}.json`,
          inputArgs,
        ),
      ];
    });

  return { commands: [...measurementCommands, ...commands], warnings: dedupeWarnings(jobContext.warnings) };
}

export function convertJob(job: CreateJobRequest | { Settings?: JobSettings }, options: ConvertOptions = {}): ConversionResult {
  if (!job.Settings) {
    return {
      commands: [],
      warnings: [{ path: 'Settings', code: 'note', message: 'Request has no Settings object.' }],
    };
  }
  return convertJobSettings(job.Settings, options);
}

function dedupeWarnings<T extends { path: string; message: string }>(warnings: T[]): T[] {
  const seen = new Set<string>();
  return warnings.filter((warning) => {
    const key = `${warning.path}|${warning.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
