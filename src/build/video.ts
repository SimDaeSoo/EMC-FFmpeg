/**
 * Output.VideoDescription -> video StreamBuild (geometry, codec dispatch,
 * preprocessors, timecode).
 */
import type { Output, VideoDescription } from '@aws-sdk/client-mediaconvert';
import { buildVideoCodec } from '@build/codecs/video/index';
import { JobContext } from '@build/context';
import { applyVideoPreprocessors } from '@build/filters/video-preprocessors';
import type { SourcePlan } from '@build/inputs';
import { getTimecodeStart } from '@build/job-level';
import { handled, unsupported, type CoverageDecl } from '@registry/helpers';
import type { FilterStep, StreamBuild } from '@types';

/** Effective output frame rate: codec-settings framerate, else the timeline fps. */
function outputFps(videoDescription: VideoDescription, jobContext: JobContext): number {
  const codecSettingsRecord = videoDescription.CodecSettings as Record<string, unknown> | undefined;
  for (const codecValue of Object.values(codecSettingsRecord ?? {})) {
    if (codecValue && typeof codecValue === 'object') {
      const settings = codecValue as { FramerateNumerator?: number; FramerateDenominator?: number };
      if (settings.FramerateNumerator) return settings.FramerateNumerator / (settings.FramerateDenominator ?? 1);
    }
  }
  return jobContext.timelineFps;
}

const isDropFrameRate = (framerate: number): boolean =>
  Math.abs(framerate - 30000 / 1001) < 0.01 || Math.abs(framerate - 60000 / 1001) < 0.01;

export function buildVideoStream(
  output: Output,
  jobContext: JobContext,
  sourcePlan: SourcePlan,
  outputId: string,
  path: string,
  burnInFilters: FilterStep[] = [],
): StreamBuild | null {
  const videoDescription = output.VideoDescription;
  if (!videoDescription) return null;
  const videoPath = `${path}.VideoDescription`;

  const filters: FilterStep[] = [];

  // 0. zero the start timestamp for sources that don't begin at PTS 0 (e.g.
  // MPEG-TS broadcast PTS, or audio/video starting at different PTS). ffmpeg
  // otherwise keeps the leading offset, so the output begins with a black gap;
  // MediaConvert zeroes the timeline. No-op for sources already at 0.
  if (Math.abs(sourcePlan.sourceStartTime ?? 0) > 0.001) {
    filters.push('setpts=PTS-STARTPTS');
  }

  // 1. output-level crop
  if (videoDescription.Crop) {
    filters.push(
      `crop=${videoDescription.Crop.Width}:${videoDescription.Crop.Height}:${videoDescription.Crop.X}:${videoDescription.Crop.Y}`,
    );
  }

  // 2. geometry: scale / pad / position
  filters.push(...geometryFilters(videoDescription, jobContext, sourcePlan, videoPath));

  // 3. sharpness (50 = neutral). MediaConvert's Sharpness is FAR subtler
  // than a full unsharp pass: frame-level measurement against a real job
  // (Sharpness=100, 1080p, no resize) showed MC adds only ~1% edge energy
  // over the input (best ffmpeg match: unsharp amount 0.05-0.1), while our
  // previous 1.0 added ~14% and produced visibly jagged, halo'd edges.
  // Map 0..100 -> -0.1..+0.1.
  const sharpness = videoDescription.Sharpness ?? 50;
  if (sharpness !== 50) {
    const amount = ((sharpness - 50) / 50) * 0.1;
    filters.push(`unsharp=5:5:${amount.toFixed(2)}:5:5:0`);
  }

  // 4. preprocessors (color, deinterlace, noise, inserter, burn-in, ...)
  let codecExtraArgs: StreamBuild['codecArgs'] = [];
  if (videoDescription.VideoPreprocessors) {
    const preprocessorResult = applyVideoPreprocessors(
      videoDescription.VideoPreprocessors,
      jobContext,
      sourcePlan,
      filters,
      `${videoPath}.VideoPreprocessors`,
    );
    codecExtraArgs = preprocessorResult.codecExtraArgs;
  }

  // 5. caption burn-in comes after preprocessing
  filters.push(...burnInFilters);

  // 6. codec
  const codec = buildVideoCodec(
    videoDescription.CodecSettings,
    videoDescription,
    jobContext,
    sourcePlan,
    outputId,
    `${videoPath}.CodecSettings`,
  );
  filters.push(...codec.filters);

  const codecArgs = [...codec.codecArgs, ...codecExtraArgs];

  // 7. chroma location
  if (videoDescription.ChromaPositionMode === 'FORCE_CENTER') codecArgs.push(['chroma_sample_location:v', 'center']);
  else if (videoDescription.ChromaPositionMode === 'FORCE_TOP_LEFT') codecArgs.push(['chroma_sample_location:v', 'topleft']);

  // 8. color metadata: IGNORE strips; INSERT (the default) tags explicitly.
  // MediaConvert always writes explicit color tags (colr atom / VUI), while
  // ffmpeg only copies tags the SOURCE had -- untagged sources produced
  // untagged outputs that players render with guessed gamma/matrix (visible
  // "color difference" against MC with near-zero pixel diff). Tag from the
  // probed follow input, falling back to BT.709.
  // The range we keep frames at through the chain so the encoder neither
  // expands nor compresses the source samples. MediaConvert preserves the
  // source range; for YUV that means LIMITED (tv) unless the input is
  // explicitly full (SampleRange=FULL_RANGE, which inputs.ts labels `pc`). We
  // mirror that here so the end-of-chain setparams stays consistent with the
  // input label and no swscale range conversion is triggered.
  const mainSampleRange = jobContext.settings.Inputs?.[0]?.VideoSelector?.SampleRange;
  const preservedRange = mainSampleRange === 'FULL_RANGE' ? 'pc' : 'tv';

  if (videoDescription.ColorMetadata === 'IGNORE') {
    codecArgs.push(['color_primaries:v', 'unknown'], ['color_trc:v', 'unknown'], ['colorspace:v', 'unknown']);
    // Encoder flags alone leak filtergraph-stamped colour (e.g. the logo
    // overlay's scale=out_color_matrix=bt709) into the VUI, because
    // unknown/unspecified == default and ffmpeg then copies the frame's props.
    // Strip the MATRIX/primaries/trc metadata so IGNORE emits an untagged
    // matrix; keep RANGE at the source range (see the untagged branch below for
    // why range is NOT reset to unspecified — it would let the encoder-feed
    // swscale expand the samples).
    filters.push(`setparams=color_primaries=unknown:color_trc=unknown:colorspace=unknown:range=${preservedRange}`);
  } else if (!codecArgs.some(([key]) => key.startsWith('color_primaries'))) {
    // Color space always comes from input 1 (index 0): MediaConvert writes the
    // first input's colr atom to the output regardless of FollowSource, which
    // controls only resolution/fps conformance, not colour metadata.
    // Fall back through all inputs until we find one with colour data; if none
    // have it, use the follow-source probe (legacy behaviour).
    const followIdx = (jobContext.settings.FollowSource ?? 1) - 1;
    const inputCount = jobContext.settings.Inputs?.length ?? 1;
    let probedVideo = jobContext.probe(0)?.video;
    if (!probedVideo?.colorPrimaries && !probedVideo?.colorTrc) {
      // first input has no colour data — walk remaining inputs
      for (let i = 1; i < inputCount; i++) {
        const video = jobContext.probe(i)?.video;
        if (video?.colorPrimaries || video?.colorTrc) {
          probedVideo = video;
          break;
        }
      }
    }
    probedVideo ??= jobContext.probe(followIdx)?.video ?? null;
    const pick = (value: string | null | undefined, fallback: string): string =>
      value && value !== 'unknown' && value !== 'unspecified' ? value : fallback;
    // When the source has no matrix (colorSpace) tag, infer from primaries/trc.
    // MediaConvert FOLLOW behavior: smpte170m primaries → BT.601 (smpte170m) matrix;
    // bt2020 primaries or HDR TRC → bt2020nc; otherwise bt709.
    const inferMatrix = (primaries?: string | null, trc?: string | null): string => {
      const primariesValue = primaries ?? '';
      const trcValue = trc ?? '';
      if (['smpte170m', 'bt470bg', 'bt470m', 'smpte240m'].includes(primariesValue)) return 'smpte170m';
      if (primariesValue.startsWith('bt2020') || ['smpte2084', 'arib-std-b67', 'smpte428'].includes(trcValue)) return 'bt2020nc';
      return 'bt709';
    };
    // Only TAG colour when the source actually carries it. MediaConvert's
    // ColorMetadata=INSERT copies the SOURCE's colr/VUI: a tagged source yields
    // a tagged output (propagate; infer the matrix from primaries when the
    // matrix tag is absent — see #18), an UNTAGGED source yields an UNTAGGED
    // output (MC has nothing to insert). We must NOT fabricate bt709 for
    // untagged sources: a player then applies BT.709 to our output but its own
    // default to MC's untagged output, shifting saturated mid-tones (verified:
    // skin ff=#DB774C vs mc=#E57E4C) even though the stored pixels match and the
    // (tag-normalised) frame harness reports MATCH. Leave it untagged to mirror MC.
    const hasSourceColor = !!(
      pick(probedVideo?.colorPrimaries, '') ||
      pick(probedVideo?.colorTrc, '') ||
      pick(probedVideo?.colorSpace, '')
    );
    // mjpeg (FRAME_CAPTURE) is JPEG and requires FULL range — tagging tv makes
    // ffmpeg refuse to open the encoder ("Non full-range YUV is non-standard");
    // png is RGB. Leave colour untouched for those.
    const isStillImageEncoder = codecArgs.some(([key, value]) => key === 'c:v' && (value === 'mjpeg' || value === 'png'));
    let outColorSpace: string | null = null;
    if (hasSourceColor) {
      // Tagged source → propagate (matrix inferred from primaries when absent,
      // see #18) and pin LIMITED (tv) range to match MediaConvert's VUI.
      outColorSpace = pick(probedVideo?.colorSpace, inferMatrix(probedVideo?.colorPrimaries, probedVideo?.colorTrc));
      codecArgs.push(
        ['color_primaries:v', pick(probedVideo?.colorPrimaries, 'bt709')],
        ['color_trc:v', pick(probedVideo?.colorTrc, 'bt709')],
        ['colorspace:v', outColorSpace],
      );
      if (!isStillImageEncoder) codecArgs.push(['color_range:v', 'tv']);
      // Pin the colorspace on the output filter chain so the encoder treats
      // incoming frames as already being in the target space and does NOT apply
      // a YUV matrix conversion (prores_ks would otherwise convert bt709 filter
      // output to e.g. smpte170m, changing pixels; MC only retags).
      //
      // This is required even when outColorSpace === 'bt709'. The filtergraph
      // frame does NOT always arrive tagged bt709: concat (and some scale paths)
      // drop the matrix tag, so the frame reaches the encoder as colorspace=
      // UNKNOWN. libx264 with `-colorspace:v bt709` then auto-inserts a matrix
      // conversion that assumes bt601 for the untagged input and converts it to
      // bt709 — shifting luma across the whole frame (verified on multi-input
      // concat job 1781251991070-y1qwql: YAVG 136 → 125, ~11 darker than MC,
      // visible on playback). Tagging the frame bt709 here makes the encoder see
      // a matching matrix and skip the conversion. setparams is metadata-only, so
      // for frames already tagged bt709 it is a harmless no-op.
      filters.push(`setparams=colorspace=${outColorSpace}`);
    } else if (!isStillImageEncoder) {
      // Untagged source → MediaConvert (INSERT) has nothing to copy and emits a
      // FULLY UNTAGGED output (no matrix/primaries/trc/range). We must match
      // that exactly: explicitly force every colour field to `unspecified` so
      // that (a) nothing the filtergraph injected leaks into the VUI — the logo
      // overlay's `scale=out_color_matrix=bt709` (#20) tags the composited frame
      // bt709, which libx264 otherwise writes out — and (b) libx264 does not
      // fabricate a range tag. A leftover tag makes QuickTime/ColorSync colour-
      // manage our output but not MC's untagged one, shifting colours on screen
      // even though the decoded pixels match (verified: RGB MAE ~1.4, but ff
      // carried color_space=bt709/color_range=tv while mc was fully untagged).
      codecArgs.push(
        ['color_primaries:v', 'unspecified'],
        ['color_trc:v', 'unspecified'],
        ['colorspace:v', 'unspecified'],
        ['color_range:v', 'unspecified'],
      );
      // The encoder flags above are NOT enough on their own: `unspecified`
      // (enum value 2) is indistinguishable from "unset/default", so ffmpeg
      // copies the FILTERGRAPH frame's colour props into the encoder. When the
      // logo overlay's `scale=out_color_matrix=bt709:out_range=tv` (#20) has
      // stamped bt709/tv onto the composited frames, libx264 writes that into
      // the VUI anyway (verified: output came out color_space=bt709/range=tv
      // despite the unspecified flags). Reset the MATRIX/primaries/trc metadata
      // here so they cannot leak into the VUI.
      //
      // RANGE is deliberately pinned to `tv` (NOT unspecified): resetting range
      // to unspecified right before the encoder makes some ffmpeg builds run a
      // swscale auto-conversion when feeding libx264 that EXPANDS the limited
      // source samples to full range (verified on job 1781240653724-3lubw8: ff
      // stored Y 2-247 / YAVG 146 vs MediaConvert's preserved Y 12-241 / 156 —
      // a visible contrast/colour shift, even though both VUIs are untagged).
      // Keeping the whole chain at the source range (`preservedRange`: tv for
      // normal limited input, pc when SampleRange=FULL_RANGE) from the 8b front
      // pin through here leaves the range unchanged end-to-end, so the samples
      // are preserved exactly like MediaConvert. Limited samples render
      // identically whether the VUI ends up tv or untagged (untagged YUV
      // defaults to limited in every player), so this does not reintroduce a
      // visible tag mismatch the way a matrix (bt601/bt709) tag would.
      filters.push(`setparams=color_primaries=unknown:color_trc=unknown:colorspace=unknown:range=${preservedRange}`);
    }
  }

  // 8b. sample-range parity. MediaConvert treats an UNTAGGED YUV source as
  // LIMITED (tv) and preserves it. ffmpeg's swscale instead GUESSES the range
  // of an untagged source, and some builds expand limited->full inside the
  // scale filter — verified on job 1781240653724-3lubw8: the production ff
  // output pushed shadows down (YLOW 77->61, YAVG 156->146) vs MediaConvert's
  // preserved Y 12-241, a visible colour/contrast shift even though BOTH files
  // are metadata-untagged. Pin the source to limited at the FRONT of THIS
  // output's chain (each output consumes [0:v:0] independently, so this is
  // fan-out / ABR safe, unlike a shared input-segment filter) so the scale
  // chain can never expand. The output VUI is still emitted untagged above to
  // mirror MediaConvert. Skipped when: the input is already range-tagged
  // (pc handled by inputs.ts setrange=limited; tv needs no pin), SampleRange
  // forces full range, the colour path forced an explicit range, or the
  // encoder is a still-image (mjpeg/png) codec that needs full range.
  const probedRange = jobContext.probe(0)?.video?.colorRange;
  const stillImageEncoder = codecArgs.some(([key, value]) => key === 'c:v' && (value === 'mjpeg' || value === 'png'));
  const rangeAlreadySet = codecArgs.some(([key, value]) => key === 'color_range:v' && value !== 'unspecified');
  if (!stillImageEncoder && !rangeAlreadySet && !probedRange && mainSampleRange !== 'FULL_RANGE') {
    filters.unshift('setparams=range=tv');
  }

  // 9. timecode insertion
  if (videoDescription.TimecodeInsertion === 'PIC_TIMING_SEI' || videoDescription.TimecodeTrack === 'ENABLED') {
    const timecodeStart = getTimecodeStart(jobContext);
    let timecode = timecodeStart ?? '00:00:00:00';
    // DropFrameTimecode console default: ENABLED (drop-frame whenever the
    // rate calls for it). Drop-frame only exists for 29.97/59.94; ffmpeg
    // rejects ';' timecodes at other rates, so gate on the output fps.
    if (
      videoDescription.DropFrameTimecode !== 'DISABLED' &&
      /[:][0-9]+$/.test(timecode) &&
      isDropFrameRate(outputFps(videoDescription, jobContext))
    ) {
      timecode = timecode.replace(/:(\d+)$/, ';$1');
    }
    codecArgs.push(['timecode', timecode]);
    if (videoDescription.TimecodeInsertion === 'PIC_TIMING_SEI') {
      jobContext.warn(
        `${videoPath}.TimecodeInsertion`,
        'Timecode is written as container/tmcd metadata; pic_timing SEI timecodes are not directly insertable via the ffmpeg CLI.',
      );
    }
  }

  const videoSource = sourcePlan.videoSrc;
  const stream: StreamBuild = {
    kind: 'video',
    src: videoSource.startsWith('[') ? videoSource : videoSource,
    filterChain: filters,
    codecArgs,
    twoPass: codec.twoPass,
  };
  return stream;
}

function geometryFilters(videoDescription: VideoDescription, jobContext: JobContext, sourcePlan: SourcePlan, path: string): string[] {
  const filters: string[] = [];
  const width = videoDescription.Width;
  const height = videoDescription.Height;
  const position = videoDescription.Position ?? sourcePlan.inputPosition;

  // Output sample aspect ratio. MediaConvert's default (ParControl
  // INITIALIZE_FROM_SOURCE) keeps the SOURCE pixel aspect ratio on the output —
  // it resizes the raster to WxH and tags it with the source SAR (full raster,
  // no letterbox), rather than squaring to 1:1. So preserve the source SAR here
  // for anamorphic sources. ParControl=SPECIFIED is handled by the codec's
  // parArgs (a later setsar overrides this one). ±90 rotated sources keep 1:1
  // (their raster is fit directly; verified against MediaConvert).
  const rotation = Math.abs(sourcePlan.sourceRotation ?? 0) % 180;
  const outSar = sourcePlan.sourceSar && sourcePlan.sourceSar !== '1:1' && rotation !== 90 ? sourcePlan.sourceSar.replace(':', '/') : '1';
  const setsar = `setsar=${outSar}`;

  if (position && width && height) {
    filters.push(
      `scale=${position.Width}:${position.Height}`,
      `pad=${width}:${height}:${position.X ?? 0}:${position.Y ?? 0}:black`,
      setsar,
    );
    return filters;
  }
  if (position && (!width || !height)) {
    jobContext.warn(`${path}.Position`, 'Position requires output Width/Height; position ignored.', 'note');
  }
  if (!width || !height) return filters; // follow source

  switch (videoDescription.ScalingBehavior) {
    case 'STRETCH_TO_OUTPUT':
      filters.push(`scale=${width}:${height}`, setsar);
      break;
    case 'FIT':
      filters.push(`scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2`, setsar);
      break;
    case 'FIT_NO_UPSCALE':
      filters.push(`scale='min(${width},iw)':'min(${height},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`, setsar);
      break;
    case 'FILL':
      filters.push(`scale=${width}:${height}:force_original_aspect_ratio=increase`, `crop=${width}:${height}`, setsar);
      break;
    case 'DEFAULT':
    default:
      filters.push(
        `scale=${width}:${height}:force_original_aspect_ratio=decrease`,
        `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black`,
        setsar,
      );
      break;
  }
  return filters;
}

export const coverage: CoverageDecl = {
  'VideoDescription.CodecSettings': handled('dispatched to encoder mapping'),
  'VideoDescription.Width': handled('scale/pad'),
  'VideoDescription.Height': handled('scale/pad'),
  'VideoDescription.ScalingBehavior': handled('scale + pad/crop combinations'),
  'VideoDescription.Crop': handled('crop filter'),
  'VideoDescription.Position': handled('scale + pad placement'),
  'VideoDescription.Sharpness': handled('unsharp'),
  'VideoDescription.AntiAlias': handled('no-op: ffmpeg scalers always anti-alias'),
  'VideoDescription.ChromaPositionMode': handled('-chroma_sample_location'),
  'VideoDescription.ColorMetadata': handled('strip via unknown color tags when IGNORE'),
  'VideoDescription.DropFrameTimecode': handled('drop-frame separator in -timecode'),
  'VideoDescription.TimecodeInsertion': handled('-timecode (container metadata)'),
  'VideoDescription.TimecodeTrack': handled('-timecode -> mov tmcd track'),
  'VideoDescription.VideoPreprocessors': handled(),
  'VideoDescription.AfdSignaling': unsupported('AFD insertion is not supported by ffmpeg encoders'),
  'VideoDescription.FixedAfd': unsupported('AFD insertion is not supported by ffmpeg encoders'),
  'VideoDescription.RespondToAfd': unsupported('AFD-driven cropping requires AFD parsing, not available in ffmpeg'),
};
