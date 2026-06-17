/**
 * Output.AudioDescriptions -> audio StreamBuilds.
 *
 * Per AudioDescription: resolve the source stream, dispatch the codec, build
 * the audio filter chain (remix pan, loudnorm, pitch correction) and attach
 * language/title metadata.
 */
import type {
  AudioNormalizationSettings,
  Output,
} from '@aws-sdk/client-mediaconvert';
import { buildAudioCodec, coverage as codecCoverage, isPassthroughCodec } from '@build/codecs/audio/index';
import type { JobContext } from '@build/context';
import { SourcePlan, remixToPan } from '@build/inputs';
import { loudnessMeasurementToken, loudnessSegmentFor } from '@build/loudness';
import { handled, unsupported, type CoverageDecl } from '@registry/helpers';
import type { FilterStep, StreamBuild } from '@types';

export function buildAudioStreams(
  output: Output,
  jobContext: JobContext,
  sourcePlan: SourcePlan,
  path: string,
): StreamBuild[] {
  const streams: StreamBuild[] = [];
  const audioDescriptions = output.AudioDescriptions ?? [];

  audioDescriptions.forEach((audioDescription, index) => {
    const audioPath = `${path}.AudioDescriptions[${index}]`;
    const passthrough = isPassthroughCodec(audioDescription.CodecSettings);
    const codec = buildAudioCodec(audioDescription.CodecSettings, jobContext, `${audioPath}.CodecSettings`);
    const codecArgs = [...codec.codecArgs];

    // ---- audio normalization (loudnorm) -------------------------------------
    // Applied PER INPUT SEGMENT before stitching: MediaConvert resets its
    // loudness measurement at every input boundary and corrects each input
    // independently to TargetLkfs (verified empirically via the job loudness
    // log), even though AudioNormalizationSettings lives on the output.
    let loudnormFilterString: string | null = null;
    if (audioDescription.AudioNormalizationSettings) {
      loudnormFilterString = loudnormFilter(audioDescription.AudioNormalizationSettings, jobContext, `${audioPath}.AudioNormalizationSettings`);
    }
    // Audio-normalization passes, in priority order:
    //  1. Pre-measured loudness on the probe -> bake a LINEAR (measure-then-
    //     correct) loudnorm directly, matching MediaConvert. (loudnessSegmentFor
    //     returns "" for non-finite measurements, falling back to dynamic.)
    //  2. loudnessMeasurementPass option on -> emit the base filter plus a
    //     "@@LOUDNESS_MEASUREMENT_<i>@@" token and register a pass-1 measurement;
    //     the runner resolves the token after measuring.
    //  3. Otherwise -> 1-pass dynamic normalization (the base filter alone).
    const loudnormFiltersFor = (jobInputIndex: number): string[] => {
      if (!loudnormFilterString) return [];
      const loudness = jobContext.probe(jobInputIndex)?.audioLoudness;
      if (loudness) {
        return [
          `${loudnormFilterString}${loudnessSegmentFor({
            integratedLoudness: loudness.inputI,
            truePeak: loudness.inputTP,
            loudnessRange: loudness.inputLRA,
            threshold: loudness.inputThresh,
          })}`,
        ];
      }
      if (jobContext.options.loudnessMeasurementPass) {
        jobContext.loudnessMeasurementInputs.add(jobInputIndex);
        return [`${loudnormFilterString}${loudnessMeasurementToken(jobInputIndex)}`];
      }
      return [loudnormFilterString];
    };

    const audioSource = sourcePlan.audioSrc(
      audioDescription.AudioSourceName,
      loudnormFilterString && !passthrough ? loudnormFiltersFor : undefined,
    );
    if (!audioSource) {
      jobContext.warn(
        audioPath,
        `No audio source resolved for "${audioDescription.AudioSourceName ?? 'Audio Selector 1'}"; this audio track is skipped.`,
        'note',
      );
      return;
    }

    // ---- filter chain (skipped entirely for stream copy) -------------------
    const filters: FilterStep[] = [...codec.filters];

    // 0. zero the start timestamp (matches the video setpts) so audio and video
    // both begin at 0 like MediaConvert, instead of preserving the source's
    // leading PTS offset. No-op for sources already at 0; skipped for copy.
    if (!passthrough && Math.abs(sourcePlan.sourceStartTime ?? 0) > 0.001) {
      filters.unshift('asetpts=PTS-STARTPTS');
    }

    // 1. remix / pan (output-level remix applies to the stitched stream)
    if (audioDescription.RemixSettings) {
      const pan = remixToPan(audioDescription.RemixSettings, jobContext, `${audioPath}.RemixSettings`);
      if (pan) filters.push(...pan);
    }

    // 2. pitch correction (slow PAL)
    // LOW/NOTE: atempo=24/25 assumes the video side also applies Slow PAL frame
    // rate conversion. We cannot cross-check the per-output video settings here
    // (audio is built independently), so a misconfigured job could desync A/V.
    // A 'note' warning below documents this; no safe automatic correction.
    if (audioDescription.AudioPitchCorrectionSettings?.SlowPalPitchCorrection === 'ENABLED') {
      // Slow PAL slows 25fps content to 24fps; matching audio is stretched by
      // 24/25 with pitch preserved. atempo handles the time stretch.
      filters.push('atempo=24/25');
      jobContext.warn(
        `${audioPath}.AudioPitchCorrectionSettings.SlowPalPitchCorrection`,
        'Slow PAL pitch correction applied as atempo=24/25; this only matches output if the video uses Slow PAL frame rate conversion.',
        'note',
      );
    }

    if (passthrough && (filters.length > 0 || loudnormFilterString)) {
      jobContext.warn(
        audioPath,
        'Audio passthrough (copy) cannot apply remix/loudnorm/pitch filters; filters dropped. Choose a re-encoding codec to apply them.',
        'partial',
      );
      filters.length = 0;
    }

    // ---- metadata ----------------------------------------------------------
    const metadata: [string, string][] = [];
    const languagePath = audioPath;
    const languageCode = audioDescription.CustomLanguageCode ?? audioDescription.LanguageCode;
    if (languageCode) {
      if (audioDescription.LanguageCodeControl === 'USE_CONFIGURED' || audioDescription.LanguageCodeControl === undefined) {
        metadata.push(['language', languageCode.toLowerCase()]);
      } else {
        // FOLLOW_INPUT: ffmpeg already carries the source language by default;
        // the configured code is only a fallback that ffmpeg cannot apply
        // conditionally, so we still set it and note the semantics.
        metadata.push(['language', languageCode.toLowerCase()]);
        jobContext.warn(
          `${languagePath}.LanguageCodeControl`,
          'FOLLOW_INPUT: ffmpeg cannot conditionally fall back to the configured language code; the configured code is written unconditionally.',
          'note',
        );
      }
    }
    if (audioDescription.StreamName) metadata.push(['title', audioDescription.StreamName]);

    // ---- channel layout tagging (QuickTime) --------------------------------
    if (audioDescription.AudioChannelTaggingSettings) {
      jobContext.warn(
        `${audioPath}.AudioChannelTaggingSettings`,
        'Per-channel QuickTime layout tags are not settable via the ffmpeg CLI; the channel layout is derived automatically from the channel count.',
        'partial',
      );
    }

    // ---- ISO-639 audio_type descriptor -------------------------------------
    if (audioDescription.AudioType !== undefined || audioDescription.AudioTypeControl) {
      jobContext.warn(
        `${audioPath}.AudioType`,
        'The ISO/MPEG audio_type descriptor cannot be written by ffmpeg; AudioType/AudioTypeControl have no effect.',
        'partial',
      );
    }

    const stream: StreamBuild = {
      kind: 'audio',
      src: audioSource,
      codecArgs,
    };
    if (filters.length > 0) stream.filterChain = filters;
    if (metadata.length > 0) stream.metadata = metadata;
    streams.push(stream);
  });

  return streams;
}

/**
 * Build a loudnorm filter string from AudioNormalizationSettings, or null when
 * normalization should not alter the audio.
 */
function loudnormFilter(
  normalizationSettings: AudioNormalizationSettings,
  jobContext: JobContext,
  path: string,
): string | null {
  // MEASURE_ONLY: measure but do not correct -> do not insert loudnorm.
  if (normalizationSettings.AlgorithmControl === 'MEASURE_ONLY') {
    jobContext.warn(
      `${path}.AlgorithmControl`,
      'MEASURE_ONLY measures loudness without correcting it; no loudnorm filter is applied (use the ebur128 filter to log measurements).',
      'partial',
    );
    return null;
  }

  const parts: string[] = [];
  // Console default algorithm: ITU_BS_1770_1 (ungated).
  const algorithm = normalizationSettings.Algorithm ?? 'ITU_BS_1770_1';
  // TargetLkfs -> I (integrated loudness target). Default per algorithm:
  // -24 LKFS for BS.1770-1, -23 LKFS for later revisions (docs).
  const target = normalizationSettings.TargetLkfs ?? (algorithm === 'ITU_BS_1770_1' ? -24 : -23);
  parts.push(`I=${target}`);
  // TruePeakLimiterThreshold (0..-8 dBFS) -> TP. Default 0.
  if (normalizationSettings.TruePeakLimiterThreshold !== undefined) {
    parts.push(`TP=${normalizationSettings.TruePeakLimiterThreshold}`);
  }

  // Algorithm: loudnorm implements EBU R128 (ITU-R BS.1770-2/3). Other
  // revisions -- including the 1770-1 default -- are approximated.
  if (algorithm !== 'ITU_BS_1770_2') {
    jobContext.warn(
      `${path}.Algorithm`,
      `${algorithm}${normalizationSettings.Algorithm ? '' : ' (the MediaConvert default)'} is approximated with the loudnorm filter, which implements ITU-R BS.1770-2/EBU R128 gating and true-peak measurement.`,
      'note',
    );
  }

  if (normalizationSettings.PeakCalculation) {
    jobContext.warn(
      `${path}.PeakCalculation`,
      'PeakCalculation is a no-op: the loudnorm filter always performs true-peak measurement.',
      'note',
    );
  }
  if (normalizationSettings.LoudnessLogging) {
    jobContext.warn(
      `${path}.LoudnessLogging`,
      'LoudnessLogging is a no-op: loudnorm prints measured values to stderr when run in two-pass mode; no CSV is produced.',
      'note',
    );
  }

  return `loudnorm=${parts.join(':')}`;
}

export const coverage: CoverageDecl = {
  'AudioDescription.AudioSourceName': handled('resolved via input audio selectors'),
  'AudioDescription.CodecSettings': handled(),
  'AudioDescription.RemixSettings': handled('pan filter via remixToPan'),
  'AudioDescription.AudioNormalizationSettings': handled('loudnorm applied per input segment before stitching (matches MediaConvert)'),
  'AudioDescription.AudioPitchCorrectionSettings': handled('atempo for slow PAL'),
  'AudioDescription.CustomLanguageCode': handled('-metadata:s:a language='),
  'AudioDescription.LanguageCode': handled('-metadata:s:a language='),
  'AudioDescription.LanguageCodeControl': handled('USE_CONFIGURED writes language; FOLLOW_INPUT noted'),
  'AudioDescription.StreamName': handled('-metadata:s:a title='),
  'AudioDescription.AudioChannelTaggingSettings': handled('layout derived automatically; warns'),
  'AudioDescription.AudioType': handled('audio_type descriptor not writable; warns'),
  'AudioDescription.AudioTypeControl': handled('audio_type descriptor not writable; warns'),

  'AudioNormalizationSettings.Algorithm': handled('loudnorm (BS.1770-2 base)'),
  'AudioNormalizationSettings.AlgorithmControl': handled('CORRECT_AUDIO applies loudnorm; MEASURE_ONLY skips it'),
  'AudioNormalizationSettings.TargetLkfs': handled('loudnorm I='),
  'AudioNormalizationSettings.TruePeakLimiterThreshold': handled('loudnorm TP='),
  'AudioNormalizationSettings.LoudnessLogging': handled('no-op (loudnorm prints to stderr); noted'),
  'AudioNormalizationSettings.PeakCalculation': handled('no-op (loudnorm is always true-peak); noted'),
  'AudioNormalizationSettings.CorrectionGateLevel': unsupported(
    'loudnorm does not expose a configurable correction gating threshold',
  ),

  'AudioChannelTaggingSettings.ChannelTag': unsupported(
    'per-channel QuickTime (chan atom) layout tags are not settable via the ffmpeg CLI; layout is derived from the channel count',
  ),
  'AudioChannelTaggingSettings.ChannelTags': unsupported(
    'per-channel QuickTime (chan atom) layout tags are not settable via the ffmpeg CLI; layout is derived from the channel count',
  ),

  'AudioPitchCorrectionSettings.SlowPalPitchCorrection': handled('atempo=24/25 when enabled'),

  ...codecCoverage,
};
