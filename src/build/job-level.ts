/**
 * Job-level settings: timecode config, 3D LUTs, motion image inserter, and
 * the job-level features ffmpeg cannot express (ESAM, Nielsen, Kantar, ...).
 */
import type { MotionImageInserter } from '@aws-sdk/client-mediaconvert';
import { JobContext, timecodeToSeconds } from '@build/context';
import { overlayBaseMatrix, overlayColorFilters } from '@build/filters/overlay-colorspace';
import { handled, unsupported, unsupportedAll, type CoverageDecl } from '@registry/helpers';
import type { FilterStep, KeyValueArg } from '@types';

/** Start timecode from TimecodeConfig (null = follow embedded). */
export function getTimecodeStart(jobContext: JobContext): string | null {
  const timecodeConfig = jobContext.settings.TimecodeConfig;
  switch (timecodeConfig?.Source) {
    case 'SPECIFIEDSTART':
      return timecodeConfig.Start ?? '00:00:00:00';
    case 'ZEROBASED':
      return '00:00:00:00';
    case 'EMBEDDED':
    default:
      return null; // ffmpeg copies embedded timecode metadata when present
  }
}

/** Global video filters contributed by job-level settings (applied once). */
export function jobLevelVideoFilters(jobContext: JobContext): FilterStep[] {
  const settings = jobContext.settings;
  const filters: FilterStep[] = [];

  // ---- 3D LUT color conversion
  const lut3dSettings = settings.ColorConversion3DLUTSettings ?? [];
  if (lut3dSettings.length > 0) {
    const firstLut = lut3dSettings[0];
    if (lut3dSettings.length > 1) {
      jobContext.warn(
        'ColorConversion3DLUTSettings',
        `${lut3dSettings.length} LUTs defined; ffmpeg cannot switch LUTs per input/output colorspace pair - the first LUT is applied to all video.`,
      );
    }
    if (firstLut.FileInput) {
      filters.push(`lut3d=file='${firstLut.FileInput.replace(/'/g, "\\'")}'`);
      jobContext.warn(
        'ColorConversion3DLUTSettings[0]',
        'LUT applied unconditionally; verify the input/output colorspace conditions match your sources.',
        'note',
      );
    }
  }

  // ---- motion image inserter (job-wide animated overlay)
  if (settings.MotionImageInserter) {
    const step = motionImageStep(settings.MotionImageInserter, jobContext);
    if (step) filters.push(step);
  }

  if ((settings.FollowSource ?? 1) > 1 && !jobContext.probe((settings.FollowSource ?? 1) - 1)) {
    jobContext.warn(
      'FollowSource',
      'ffmpeg derives follow-source dimensions from the first input; FollowSource > 1 is approximated (probe the inputs to honor it).',
      'partial',
    );
  }
  return filters;
}

function motionImageStep(motionImageInserter: MotionImageInserter, jobContext: JobContext): FilterStep | null {
  if (!motionImageInserter.Input) return null;
  const isSequence = /%\d*d/.test(motionImageInserter.Input) || motionImageInserter.InsertionMode === 'PNG';

  // Dedicated -i input (NOT the movie filter): the movie filter's loop
  // implementation (rewind + PTS reset) stalled on real-world qtrle/ARGB
  // motion logos, and a real input decodes on its own thread.
  const inputArgs: KeyValueArg[] = [];
  if (isSequence) inputArgs.push(['f', 'image2']);
  if (motionImageInserter.Playback === 'REPEAT') inputArgs.push(['stream_loop', '-1']);

  // Conform the logo branch BEFORE the overlay: resample to the insertion
  // framerate (or the timeline fps) and decode ARGB/qtrle to yuva420p ONCE,
  // so overlay runs its YUV fast path instead of per-frame swscale
  // conversions (observed livelock: 8h stuck at a fixed frame).
  const preFilters: string[] = [];
  if (motionImageInserter.Framerate?.FramerateNumerator && motionImageInserter.Framerate.FramerateDenominator) {
    preFilters.push(`fps=${motionImageInserter.Framerate.FramerateNumerator}/${motionImageInserter.Framerate.FramerateDenominator}`);
  } else {
    preFilters.push(`fps=${jobContext.timelineFps}`);
  }
  // RGB->YUV in the BASE video's matrix + limited (tv) range, tagged to MATCH
  // the base so the overlay does not regrade the whole base frame (swscale's
  // RGB->YUV default is BT.601/full-range, and a mismatched matrix tag triggers
  // a full-frame base conversion -- see image-inserter.ts / overlay-colorspace.ts).
  // The motion logo composites on input 0's frames (job-level, before output
  // ColorSpaceConversion), so the base matrix is input 0's.
  const baseMatrix = overlayBaseMatrix(jobContext, {
    inputIndex: 0,
    videoSelector: jobContext.settings.Inputs?.[0]?.VideoSelector,
  });
  preFilters.push(...overlayColorFilters(baseMatrix));

  const offsetX = motionImageInserter.Offset?.ImageX ?? 0;
  const offsetY = motionImageInserter.Offset?.ImageY ?? 0;
  // ONCE (default): stop compositing when the graphic ends (eof_action=pass)
  // instead of freezing its last frame. REPEAT: the looped input is infinite,
  // so the overlay MUST end with the main input (shortest=1) -- otherwise
  // framesync repeats the main's last frame forever (verified empirically:
  // 15s wall time produced 4329s of output).
  const eofAction = motionImageInserter.Playback === 'REPEAT' ? ':shortest=1' : ':eof_action=pass';
  let enable = '';
  if (motionImageInserter.StartTime) {
    const seconds = timecodeToSeconds(motionImageInserter.StartTime, jobContext.timelineFps);
    if (seconds !== null && seconds > 0) enable = `:enable='gte(t,${seconds.toFixed(3)})'`;
  }
  return {
    overlaySrc: motionImageInserter.Input,
    overlayInputArgs: inputArgs,
    overlayArgs: `${offsetX}:${offsetY}${eofAction}${enable}`,
    overlayPre: preFilters,
  };
}

export const coverage: CoverageDecl = {
  'JobSettings.TimecodeConfig': handled(),
  'JobSettings.ColorConversion3DLUTSettings': handled('lut3d filter'),
  'JobSettings.MotionImageInserter': handled('dedicated looped input + overlay'),
  'JobSettings.FollowSource': handled('first-input follow approximation'),
  'JobSettings.OutputGroups': handled(),
  'JobSettings.Inputs': handled(),
  'JobSettings.AdAvailOffset': unsupported('SCTE-35 ad-avail timing offsets are not supported by ffmpeg'),
  'JobSettings.AvailBlanking': unsupported('ad-avail blanking requires SCTE-35 cue processing, not available in ffmpeg'),
  'JobSettings.Esam': unsupported('ESAM signal processing is not supported by ffmpeg'),
  'JobSettings.ExtendedDataServices': unsupported('XDS (CGMS-A/V-chip) line-21 data insertion is not supported by ffmpeg'),
  'JobSettings.KantarWatermark': unsupported('Kantar audio watermarking is a licensed proprietary technology'),
  'JobSettings.NielsenConfiguration': unsupported('Nielsen watermarking is a licensed proprietary technology'),
  'JobSettings.NielsenNonLinearWatermark': unsupported('Nielsen watermarking is a licensed proprietary technology'),
  'JobSettings.TimedMetadataInsertion': unsupported('timed ID3 insertion at arbitrary timecodes is not supported by the ffmpeg CLI'),

  'TimecodeConfig.Source': handled('drives -timecode and clipping math'),
  'TimecodeConfig.Start': handled('-timecode start value'),
  'TimecodeConfig.Anchor': unsupported('anchor timecode remapping is not supported by ffmpeg'),
  'TimecodeConfig.TimestampOffset': unsupported('custom program date/time offsets are not supported by the ffmpeg hls muxer'),

  'ColorConversion3DLUTSetting.FileInput': handled('lut3d=file'),
  'ColorConversion3DLUTSetting.InputColorSpace': handled('LUT selection condition (warned when ambiguous)'),
  'ColorConversion3DLUTSetting.InputMasteringLuminance': handled('LUT selection condition (warned when ambiguous)'),
  'ColorConversion3DLUTSetting.OutputColorSpace': handled('LUT selection condition (warned when ambiguous)'),
  'ColorConversion3DLUTSetting.OutputMasteringLuminance': handled('LUT selection condition (warned when ambiguous)'),

  'MotionImageInserter.Framerate': handled('fps conform on the logo branch (default: timeline fps)'),
  'MotionImageInserter.Input': handled('dedicated -i input (own decode thread)'),
  'MotionImageInserter.InsertionMode': handled('mov vs image-sequence source'),
  'MotionImageInserter.Offset': handled('overlay x:y'),
  'MotionImageInserter.Playback': handled('REPEAT -> -stream_loop -1; ONCE -> overlay eof_action=pass'),
  'MotionImageInserter.StartTime': handled("overlay enable='gte(t,start)'"),
  'MotionImageInsertionFramerate.FramerateDenominator': handled(),
  'MotionImageInsertionFramerate.FramerateNumerator': handled(),
  'MotionImageInsertionOffset.ImageX': handled(),
  'MotionImageInsertionOffset.ImageY': handled(),

  ...unsupportedAll('EsamSettings', 'ESAM signal processing is not supported by ffmpeg'),
  ...unsupportedAll('EsamManifestConfirmConditionNotification', 'ESAM is not supported by ffmpeg'),
  ...unsupportedAll('EsamSignalProcessingNotification', 'ESAM is not supported by ffmpeg'),
  ...unsupportedAll('ExtendedDataServices', 'XDS data insertion is not supported by ffmpeg'),
  ...unsupportedAll('KantarWatermarkSettings', 'Kantar watermarking is proprietary; no ffmpeg equivalent'),
  ...unsupportedAll('NielsenConfiguration', 'Nielsen watermarking is proprietary; no ffmpeg equivalent'),
  ...unsupportedAll('NielsenNonLinearWatermarkSettings', 'Nielsen watermarking is proprietary; no ffmpeg equivalent'),
  ...unsupportedAll('AvailBlanking', 'ad-avail blanking requires SCTE-35 processing; not available in ffmpeg'),
  ...unsupportedAll('TimedMetadataInsertion', 'timed ID3 insertion is not supported by the ffmpeg CLI'),
  ...unsupportedAll('Id3Insertion', 'timed ID3 insertion is not supported by the ffmpeg CLI'),
};
