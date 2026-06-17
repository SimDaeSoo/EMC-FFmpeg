/**
 * Input side: Job Inputs, clipping/stitching, audio/caption selectors,
 * video generator, input filters. Produces a SourcePlan that output builders
 * use to reference source streams.
 */
import type { AudioSelector, CaptionSelector, Hdr10Metadata, Input, Rectangle } from '@aws-sdk/client-mediaconvert';
import { CommandBuilder, JobContext, secondsToTime, timecodeToSeconds, wireChain } from '@build/context';
import { applyImageInserter } from '@build/filters/image-inserter';
import { overlayBaseMatrix, resolveOutputMatrix } from '@build/filters/overlay-colorspace';
import { applyVideoOverlays } from '@build/filters/video-overlays';
import { handled, unsupported, unsupportedAll, type CoverageDecl } from '@registry/helpers';
import type { FilterStep, KeyValueArg } from '@types';

export interface CaptionResolved {
  kind: 'stream' | 'file' | 'embedded-cc' | 'none';
  /** ffmpeg map spec of the subtitle stream, when stream-addressable */
  spec?: string;
  /** original sidecar file (usable with the subtitles= filter) */
  fileUrl?: string;
  selector: CaptionSelector;
  channel?: number;
}

interface Segment {
  ffmpegInputIndex: number;
  /** job-level input index (probe lookup) */
  jobInputIndex: number;
  videoFilters: FilterStep[];
  /** selector name -> audio src (spec or [label]) */
  audio: Map<string, string>;
  /** best-known duration in seconds (clip range or probed duration) */
  durationHint: number | null;
}

export class SourcePlan {
  videoSrc = '0:v:0';
  inputPosition?: Rectangle;
  inputHdr10?: Hdr10Metadata;
  maxLuminance?: number;
  fallbackBase = 'output';
  /** true when the source is stitched/filtered through filter_complex */
  videoIsLabel = false;
  /** probed color transfer of the follow-source input (e.g. "smpte2084") */
  colorTrc: string | null = null;
  /** probed fps of the follow-source input */
  videoFps: number | null = null;
  /** probed sample aspect ratio of the follow-source input ("num:den"), null
   *  when square/unknown. Used to letterbox anamorphic sources like MediaConvert
   *  (which scales by display aspect, not raster pixels) — but only when the
   *  source is NOT ±90 rotated (see sourceRotation). */
  sourceSar: string | null = null;
  /** probed rotation (degrees) of the follow-source input. MediaConvert applies
   *  SAR-aware (display-aspect) scaling only for upright/180° sources; for ±90
   *  rotated sources it fits by the rotated RASTER aspect instead. */
  sourceRotation: number | null = null;
  /** container start time (s) of the follow-source. Non-zero (e.g. MPEG-TS
   *  broadcast PTS, or audio/video starting at different PTS) makes ffmpeg keep
   *  a leading offset → a black gap at the start; MediaConvert zeroes it. */
  sourceStartTime: number | null = null;
  /** audio conform target for stitching (from the follow-source input) */
  private audioConform: { rate: number; layout: string } | null = null;

  private segments: Segment[] = [];
  private selectorNames: string[] = [];
  /** Builder receiving lazily-created chains/inputs for the CURRENT command. */
  private activeBuilder: CommandBuilder;
  private audioCaches = new WeakMap<CommandBuilder, Map<string, string | null>>();
  private captionCaches = new WeakMap<CommandBuilder, Map<string, CaptionResolved | null>>();

  constructor(
    private jobContext: JobContext,
    private builder: CommandBuilder,
    private inputs: Input[],
  ) {
    this.activeBuilder = builder;
    this.plan();
  }

  /**
   * Total duration (s) of the stitched output timeline = the sum of every input
   * segment's duration. Inputs are concatenated, so an encode runs this SUM, not
   * the longest single input — using it as the progress total avoids the bar
   * shooting past 100% on multi-input jobs. Null when any segment's duration is
   * unknown (the caller then falls back to its own heuristic).
   */
  get outputDurationSeconds(): number | null {
    if (this.segments.length === 0) return null;
    let total = 0;
    for (const segment of this.segments) {
      if (segment.durationHint == null) return null;
      total += segment.durationHint;
    }
    return total;
  }

  /**
   * Point lazy resolution (audio selector chains, caption inputs) at the
   * builder of the command being assembled. Group assemblers MUST call this
   * after cloning the base builder, otherwise lazily-added filter chains and
   * -i inputs would land on the base builder instead of the cloned command.
   */
  useBuilder(builder: CommandBuilder): void {
    this.activeBuilder = builder;
  }

  private audioCache(): Map<string, string | null> {
    let cache = this.audioCaches.get(this.activeBuilder);
    if (!cache) {
      cache = new Map();
      this.audioCaches.set(this.activeBuilder, cache);
    }
    return cache;
  }

  private captionCache(): Map<string, CaptionResolved | null> {
    let cache = this.captionCaches.get(this.activeBuilder);
    if (!cache) {
      cache = new Map();
      this.captionCaches.set(this.activeBuilder, cache);
    }
    return cache;
  }

  // ---------------------------------------------------------------- planning
  private plan(): void {
    const { jobContext, builder } = this;
    if (this.inputs.length === 0) {
      jobContext.warn('Inputs', 'Job has no inputs; using placeholder INPUT.mp4', 'note');
      builder.addInput('INPUT.mp4');
      this.segments.push({ ffmpegInputIndex: 0, jobInputIndex: 0, videoFilters: [], audio: new Map(), durationHint: null });
      return;
    }

    const firstInput = this.inputs[0];
    this.selectorNames = Object.keys(firstInput.AudioSelectors ?? {});
    const firstInputUrl = this.jobContext.options.inputOverrides[0] ?? firstInput.FileInput ?? '';
    this.fallbackBase =
      firstInputUrl
        .split('/')
        .filter(Boolean)
        .pop()
        ?.replace(/\.[^.]+$/, '') || 'output';
    this.inputPosition = firstInput.Position;
    this.inputHdr10 = firstInput.VideoSelector?.Hdr10Metadata;
    this.maxLuminance = firstInput.VideoSelector?.MaxLuminance;

    // probe-derived facts about the follow-source input
    const followSourceIndex = Math.min(Math.max((this.jobContext.settings.FollowSource ?? 1) - 1, 0), this.inputs.length - 1);
    const followSourceProbe = this.jobContext.probe(followSourceIndex);
    this.colorTrc = followSourceProbe?.video?.colorTrc ?? null;
    this.videoFps = followSourceProbe?.video?.fps ?? null;
    this.sourceSar = followSourceProbe?.video?.sar ?? null;
    this.sourceRotation = followSourceProbe?.video?.rotation ?? null;
    this.sourceStartTime = followSourceProbe?.startTime ?? null;
    const firstAudioProbe =
      followSourceProbe?.audio[0] ??
      this.inputs.map((_, inputIndex) => this.jobContext.probe(inputIndex)?.audio[0]).find((audioProbe) => audioProbe);
    if (firstAudioProbe) {
      this.audioConform = {
        rate: firstAudioProbe.sampleRate || 48000,
        layout: firstAudioProbe.channelLayout || (firstAudioProbe.channels === 1 ? 'mono' : 'stereo'),
      };
    }

    this.inputs.forEach((input, inputIndex) => this.planInput(input, inputIndex));

    // conform mixed inputs to the follow-source specs before stitching
    if (this.segments.length > 1 && followSourceProbe?.video) {
      this.conformSegments(followSourceProbe.video, followSourceIndex);
    }

    // single plain segment -> direct specs; otherwise concat
    if (this.segments.length === 1) {
      const segment = this.segments[0];
      if (segment.videoFilters.length > 0) {
        this.videoSrc = wireChain(this.builder, this.videoBase(segment), segment.videoFilters, 'vin');
        this.videoIsLabel = this.videoSrc.startsWith('[');
      } else {
        this.videoSrc = this.videoBase(segment);
      }
      return;
    }

    // normalise each segment to a single colour matrix BEFORE concat. The concat
    // filter drops the matrix tag to `unknown` when its inputs disagree (verified:
    // bt709 intro + untagged feature -> unknown), and the encoder's `-colorspace`
    // flag then converts the untagged frame (assumed bt601) to the target, shifting
    // luma whole-frame (real job y1qwql: YAVG 136->125). MediaConvert normalises
    // every input to the output colour space; mirror that here.
    this.normalizeSegmentColorspaces();

    // ---- stitch segment video with the concat filter. Audio is concatenated
    // lazily per selector (and per per-input filter set) in audioSrc(), so
    // that output-level settings like loudness normalization can be applied
    // to EACH input segment before stitching, matching MediaConvert.
    const segmentCount = this.segments.length;
    const videoParts: string[] = [];
    for (const segment of this.segments) {
      let videoBaseSource = this.videoBase(segment);
      videoBaseSource =
        segment.videoFilters.length > 0 ? wireChain(this.builder, videoBaseSource, segment.videoFilters, 'vseg') : `[${videoBaseSource}]`;
      videoParts.push(videoBaseSource);
    }
    const videoConcatLabel = this.builder.newLabel('vcat');
    this.builder.addChain(`${videoParts.join('')}concat=n=${segmentCount}:v=1:a=0[${videoConcatLabel}]`);
    this.videoSrc = `[${videoConcatLabel}]`;
    this.videoIsLabel = true;
    if (this.inputs.length > 1 && !this.jobContext.probe(0)) {
      this.jobContext.warn(
        'Inputs',
        'Multiple inputs stitched with the concat filter without probe data: all inputs must share resolution/SAR/fps and audio sample rate/layout (pass inputProbes to conform automatically).',
        'note',
      );
    }
  }

  /**
   * Append scale/pad/SAR/fps conform filters to every segment that differs
   * from the follow-source input specs (probe-driven; replaces the manual
   * normalization that concat would otherwise require).
   */
  private conformSegments(target: NonNullable<import('@probe').InputProbe['video']>, followSourceIndex: number): void {
    const targetSar = target.sar ?? '1:1';
    const targetFps = target.fpsRational ?? (target.fps ? String(target.fps) : null);
    // ffmpeg auto-rotates by default, so a ±90° input is DECODED with its width
    // and height swapped. concat compares the post-rotation frame geometry, so
    // conform against the display (rotation-adjusted) dimensions — otherwise the
    // scale targets the raster size and concat fails to reinit on the mismatch.
    const displayDims = (video: { width: number; height: number; rotation: number | null }): [number, number] =>
      Math.abs(video.rotation ?? 0) % 180 === 90 ? [video.height, video.width] : [video.width, video.height];
    const [targetW, targetH] = displayDims(target);
    let conformedCount = 0;
    for (const segment of this.segments) {
      const sourceVideoProbe = this.jobContext.probe(segment.jobInputIndex)?.video;
      const sameFps = sourceVideoProbe?.fps != null && target.fps != null && Math.abs(sourceVideoProbe.fps - target.fps) < 0.001;
      // concat demands BYTE-identical geometry AND sample aspect ratio across
      // segments. A rotated/anamorphic follow-source changes its own SAR under
      // auto-rotation, so even the segment that "matches" the raster target can
      // differ post-rotation. Force scale+pad+setsar on EVERY segment (cheap
      // no-op when already correct) so the concat inputs are guaranteed uniform.
      segment.videoFilters.push(
        `scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease:force_divisible_by=2`,
        `pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2:black`,
        `setsar=${targetSar.replace(':', '/')}`,
      );
      conformedCount++;
      if (!sameFps && targetFps) segment.videoFilters.push(`fps=${targetFps}`);
    }
    if (conformedCount > 0) {
      this.jobContext.warn(
        'Inputs',
        `Inputs conformed to ${targetW}x${targetH}@${targetFps ?? '?'} (follow-source input ${followSourceIndex + 1}) before stitching.`,
        'note',
      );
    }
  }

  /**
   * RE-TAG every concat segment with the output colour matrix (metadata only, no
   * pixel conversion) so the concat filter keeps a consistent tag instead of
   * dropping it to `unknown`. A mismatched concat tag would otherwise make the
   * encoder's `-colorspace` flag auto-convert the frame and shift luma/chroma
   * (real job y1qwql: YAVG 136->125).
   *
   * This deliberately RELABELS only — it never runs a matrix conversion, even
   * when a segment's source matrix differs from the target. MediaConvert does
   * the same: verified on real job 1781176092054-0ktijg (smpte170m intro + bt709
   * feature -> smpte170m output), MC preserved the bt709 feature's pixel values
   * exactly (Y/U/V matched the source) and only retagged smpte170m. An earlier
   * version converted bt709->smpte170m here, which shifted the feature's colour
   * (Y 422->478, U 582->553) away from MC — MC NEVER converts the matrix, it only
   * retags. No-op when the output is left untagged (no `-colorspace` flag).
   */
  private normalizeSegmentColorspaces(): void {
    const target = resolveOutputMatrix(this.jobContext);
    if (!target) return; // untagged output -> no -colorspace flag -> nothing to guard against
    for (const segment of this.segments) {
      segment.videoFilters.push(`setparams=colorspace=${target}`);
    }
  }

  private videoBase(segment: Segment): string {
    const input = this.inputs[Math.min(segment.ffmpegInputIndex, this.inputs.length - 1)];
    const videoSelector = input?.VideoSelector;
    const programNumber = input?.ProgramNumber;
    if (videoSelector?.Pid !== undefined) return `${segment.ffmpegInputIndex}:i:${videoSelector.Pid}`;
    if (programNumber !== undefined) return `${segment.ffmpegInputIndex}:p:${programNumber}:v:0`;
    if (videoSelector?.Streams && videoSelector.Streams.length > 0) {
      if (videoSelector.Streams.length > 1) {
        this.jobContext.warn('Inputs.VideoSelector.Streams', 'Multiple video streams selected; only the first is used.');
      }
      return `${segment.ffmpegInputIndex}:v:${videoSelector.Streams[0] - 1}`;
    }
    return `${segment.ffmpegInputIndex}:v:0`;
  }

  private planInput(input: Input, inputIndex: number): void {
    const { jobContext, builder } = this;
    const path = `Inputs[${inputIndex}]`;

    // ---- video generator (black/colored synthetic input)
    if (input.VideoGenerator) {
      const videoGenerator = input.VideoGenerator;
      const durationSeconds = (videoGenerator.Duration ?? 1000) / 1000;
      const fps =
        videoGenerator.FramerateNumerator && videoGenerator.FramerateDenominator
          ? `${videoGenerator.FramerateNumerator}/${videoGenerator.FramerateDenominator}`
          : String(jobContext.timelineFps);
      const size = `${videoGenerator.Width ?? 1920}x${videoGenerator.Height ?? 1080}`;
      let ffmpegInputIndex: number;
      if (videoGenerator.ImageInput) {
        ffmpegInputIndex = builder.addInput(videoGenerator.ImageInput, [
          ['loop', '1'],
          ['t', String(durationSeconds)],
          ['framerate', fps],
        ]);
      } else {
        ffmpegInputIndex = builder.addInput(`color=black:s=${size}:r=${fps}:d=${durationSeconds}`, [['f', 'lavfi']]);
      }
      const audioInputIndex = builder.addInput(
        `anullsrc=r=${videoGenerator.SampleRate ?? 48000}:cl=${
          (videoGenerator.Channels ?? 2) === 1 ? 'mono' : `${videoGenerator.Channels ?? 2}c`
        }:d=${durationSeconds}`,
        [['f', 'lavfi']],
      );
      const audio = new Map<string, string>();
      for (const selectorName of this.selectorNames.length ? this.selectorNames : ['']) {
        audio.set(selectorName, `${audioInputIndex}:a:0`);
      }
      this.segments.push({ ffmpegInputIndex, jobInputIndex: inputIndex, videoFilters: [], audio, durationHint: durationSeconds });
      return;
    }

    const inputUrl = jobContext.options.inputOverrides[inputIndex] ?? input.FileInput ?? 'INPUT.mp4';
    if (/^s3:\/\//.test(inputUrl)) {
      jobContext.warn(`${path}.FileInput`, 'S3 URL kept as-is; download locally or pass inputOverrides.', 'note');
    }

    // ---- clipping: each clipping becomes its own ffmpeg input occurrence
    const probe = jobContext.probe(inputIndex);
    // MediaConvert ignores the rotation side-data of Matroska/WebM sources (it
    // keeps the raster), while ffmpeg auto-rotates by default. Disable
    // auto-rotation for these containers so Rotate=AUTO matches MediaConvert.
    // MOV/MP4 rotation metadata IS honored by both (verified across the corpus),
    // so leave auto-rotation on there; an explicit Rotate=DEGREES_* still
    // rotates via the transpose filter regardless of container.
    const isMatroska = /matroska|webm/i.test(probe?.container ?? '') || /\.(mkv|webm)$/i.test(inputUrl);
    const fps = jobContext.fpsFor(inputIndex); // probe fps, else assumeFramerate
    const timecodeSource = input.TimecodeSource ?? 'EMBEDDED';
    let timecodeOffsetSeconds = 0;
    if (timecodeSource === 'SPECIFIEDSTART' && input.TimecodeStart) {
      timecodeOffsetSeconds = timecodeToSeconds(input.TimecodeStart, fps) ?? 0;
    } else if (timecodeSource === 'EMBEDDED' && (input.InputClippings?.length ?? 0) > 0) {
      const embeddedTimecode = probe?.video?.startTimecode;
      if (embeddedTimecode) {
        timecodeOffsetSeconds = timecodeToSeconds(embeddedTimecode, fps) ?? 0;
      } else {
        jobContext.warn(
          `${path}.TimecodeSource`,
          'EMBEDDED timecode with clipping: embedded start timecode is assumed to be 00:00:00:00 (probe the input to use the real value).',
        );
      }
    }
    const clippings = input.InputClippings?.length ? input.InputClippings : [undefined];

    for (const clipping of clippings) {
      const args: KeyValueArg[] = [];
      let clipStartSeconds: number | null = null;
      let clipEndSeconds: number | null = null;
      if (clipping?.StartTimecode) {
        const startSeconds = timecodeToSeconds(clipping.StartTimecode, fps);
        if (startSeconds !== null) {
          clipStartSeconds = Math.max(0, startSeconds - timecodeOffsetSeconds);
          args.push(['ss', secondsToTime(clipStartSeconds)]);
        }
      }
      if (clipping?.EndTimecode) {
        const endSeconds = timecodeToSeconds(clipping.EndTimecode, fps);
        if (endSeconds !== null) {
          clipEndSeconds = Math.max(0, endSeconds - timecodeOffsetSeconds);
          args.push(['to', secondsToTime(clipEndSeconds)]);
        }
      }
      if (isMatroska) args.unshift(['noautorotate', null]);
      const ffmpegInputIndex = builder.addInput(inputUrl, args);
      const videoFilters = this.inputVideoFilters(input, inputIndex);
      const audio = new Map<string, string>();
      for (const [name, audioSelector] of Object.entries(input.AudioSelectors ?? {})) {
        // a probed input without any audio stream cannot satisfy a selector
        // (unless the selector brings its own external audio file)
        if (!audioSelector.ExternalAudioFileInput && probe && probe.audio.length === 0) continue;
        const audioSource = this.resolveAudioSelector(audioSelector, ffmpegInputIndex, `${path}.AudioSelectors["${name}"]`);
        if (audioSource) audio.set(name, audioSource);
      }
      const durationHint =
        clipEndSeconds !== null
          ? Math.max(0, clipEndSeconds - (clipStartSeconds ?? 0))
          : probe?.duration != null
            ? Math.max(0, probe.duration - (clipStartSeconds ?? 0))
            : null;
      this.segments.push({ ffmpegInputIndex, jobInputIndex: inputIndex, videoFilters, audio, durationHint });
    }
  }

  // ---- input-level video filters ------------------------------------------
  private inputVideoFilters(input: Input, inputIndex: number): FilterStep[] {
    const { jobContext } = this;
    const path = `Inputs[${inputIndex}]`;
    const filters: FilterStep[] = [];
    const videoSelector = input.VideoSelector;

    // Full-range (JPEG/pc) sources: MediaConvert keeps the pixel values but
    // writes its outputs flagged LIMITED range (verified against real jobs:
    // identical decoded values, mc=yuv420p vs ff=yuvj420p). Re-tag without
    // remapping so the encoder writes the same VUI as MediaConvert.
    if (this.jobContext.probe(inputIndex)?.video?.colorRange === 'pc') {
      filters.push('setrange=limited');
      jobContext.warn(`${path}`, 'Full-range input re-tagged as limited range without remapping (MediaConvert behavior).', 'note');
    }

    // rotation first (matches MediaConvert behavior)
    switch (videoSelector?.Rotate) {
      case 'DEGREES_90':
        filters.push('transpose=1');
        break;
      case 'DEGREES_180':
        filters.push('hflip', 'vflip');
        break;
      case 'DEGREES_270':
        filters.push('transpose=2');
        break;
      // AUTO / DEGREE_0: ffmpeg autorotates by default, which matches
      // MediaConvert for most sources (a few SD cases where MediaConvert keeps
      // the raster instead are an unresolved metadata-interpretation difference)
    }
    if (videoSelector?.AlphaBehavior === 'REMAP_TO_LUMA') filters.push('alphaextract');
    if (videoSelector?.SampleRange === 'FULL_RANGE') filters.push('setparams=range=pc');
    else if (videoSelector?.SampleRange === 'LIMITED_RANGE') filters.push('setparams=range=tv');

    if (videoSelector?.ColorSpaceUsage !== 'FALLBACK' && videoSelector?.ColorSpace && videoSelector.ColorSpace !== 'FOLLOW') {
      const colorSpaceFilterMap: Record<string, string> = {
        REC_601: 'colorspace=smpte170m:color_primaries=smpte170m:color_trc=smpte170m',
        REC_709: 'colorspace=bt709:color_primaries=bt709:color_trc=bt709',
        HDR10: 'colorspace=bt2020nc:color_primaries=bt2020:color_trc=smpte2084',
        HLG_2020: 'colorspace=bt2020nc:color_primaries=bt2020:color_trc=arib-std-b67',
        P3DCI: 'color_primaries=smpte431:color_trc=smpte428:colorspace=bt709',
        P3D65_SDR: 'color_primaries=smpte432:color_trc=bt709:colorspace=bt709',
        P3D65_HDR: 'color_primaries=smpte432:color_trc=smpte2084:colorspace=bt2020nc',
      };
      const colorSpaceFilter = colorSpaceFilterMap[videoSelector.ColorSpace];
      if (colorSpaceFilter) filters.push(`setparams=${colorSpaceFilter}`);
    } else {
      // FOLLOW mode (default): when the source has colour primaries/trc but no
      // matrix tag, pin the matrix on the frame so swscale and frame-based
      // encoders (prores_ks, vc3) use the correct YUV↔RGB coefficients.
      // prores_ks reads colorspace from frame side data; if the colr atom has
      // no matrix field the frame side data is null and prores_ks falls back to
      // the -colorspace:v codec flag (bt709). MC infers the matrix from
      // primaries (smpte170m → BT.601), so we must do the same.
      const inputProbe = jobContext.probe(inputIndex)?.video;
      if (inputProbe?.colorPrimaries && !inputProbe.colorSpace) {
        const primaries = inputProbe.colorPrimaries;
        const trc = inputProbe.colorTrc ?? '';
        let inferredMatrix: string;
        if (['smpte170m', 'bt470bg', 'bt470m', 'smpte240m'].includes(primaries)) inferredMatrix = 'smpte170m';
        else if (primaries.startsWith('bt2020') || ['smpte2084', 'arib-std-b67', 'smpte428'].includes(trc)) inferredMatrix = 'bt2020nc';
        else inferredMatrix = 'bt709';
        // Only inject when inferredMatrix differs from bt709: bt709 is both
        // prores_ks's built-in default and swscale's default for untagged HD,
        // so adding setparams=colorspace=bt709 would be a no-op and just noise.
        if (inferredMatrix !== 'bt709') filters.push(`setparams=colorspace=${inferredMatrix}`);
      }
    }
    if (input.InputScanType === 'PSF') filters.push('setfield=prog');

    // deblock / denoise honoring FilterEnable
    const filterEnable = input.FilterEnable ?? 'AUTO';
    const strength = input.FilterStrength ?? 0;
    if (filterEnable !== 'DISABLE') {
      const forceFilters = filterEnable === 'FORCE';
      if (input.DeblockFilter === 'ENABLED' || (forceFilters && input.DeblockFilter !== 'DISABLED')) {
        filters.push('deblock=filter=strong:block=8');
      }
      if (input.DenoiseFilter === 'ENABLED' || (forceFilters && input.DenoiseFilter !== 'DISABLED')) {
        const denoiseStrength = 2 + strength;
        filters.push(
          `hqdn3d=${denoiseStrength}:${denoiseStrength}:${Math.ceil(denoiseStrength * 1.5)}:${Math.ceil(denoiseStrength * 1.5)}`,
        );
      }
      if (input.AdvancedInputFilter === 'ENABLED') {
        const advancedSettings = input.AdvancedInputFilterSettings;
        const sharpenMap: Record<string, string> = { OFF: '', LOW: 'unsharp=5:5:0.5', HIGH: 'unsharp=5:5:1.2' };
        filters.push('hqdn3d=2:2:3:3');
        const sharpenFilter = sharpenMap[advancedSettings?.Sharpening ?? 'OFF'];
        if (sharpenFilter) filters.push(sharpenFilter);
        if (advancedSettings?.AddTexture === 'ENABLED' || advancedSettings?.AddTexture === undefined) {
          filters.push('noise=alls=1:allf=t');
        }
        jobContext.warn(
          `${path}.AdvancedInputFilter`,
          'Approximated with hqdn3d/unsharp/noise; MediaConvert uses a proprietary ML filter.',
        );
      }
    } else if (input.DeblockFilter === 'ENABLED' || input.DenoiseFilter === 'ENABLED') {
      jobContext.warn(`${path}.FilterEnable`, 'FilterEnable=DISABLE: deblock/denoise filters skipped.', 'note');
    }

    if (input.Crop) {
      const crop = input.Crop;
      filters.push(`crop=${crop.Width}:${crop.Height}:${crop.X}:${crop.Y}`);
    }
    // input.Position is applied at output composition time (see video.ts)

    if (input.ImageInserter) {
      // Input-level overlay composites on this input's frames (before any
      // output ColorSpaceConversion), so the base matrix is this input's.
      const baseMatrix = overlayBaseMatrix(jobContext, { inputIndex, videoSelector });
      applyImageInserter(filters, input.ImageInserter, jobContext, `${path}.ImageInserter`, baseMatrix);
    }
    if (input.VideoOverlays && input.VideoOverlays.length > 0) {
      applyVideoOverlays(filters, input.VideoOverlays, jobContext, `${path}.VideoOverlays`);
    }
    return filters;
  }

  // ---- audio selectors ------------------------------------------------------
  private resolveAudioSelector(audioSelector: AudioSelector, ffmpegInputIndex: number, path: string): string | null {
    const { jobContext, builder } = this;
    let specs: string[] = [];
    let inputIndex = ffmpegInputIndex;

    if (audioSelector.ExternalAudioFileInput) {
      const args: KeyValueArg[] = [];
      if (audioSelector.Offset) args.push(['itsoffset', String(audioSelector.Offset / 1000)]);
      inputIndex = builder.addInput(audioSelector.ExternalAudioFileInput, args);
      specs = [`${inputIndex}:a:0`];
    } else {
      const type =
        audioSelector.SelectorType ??
        (audioSelector.Pids?.length
          ? 'PID'
          : audioSelector.Tracks?.length
            ? 'TRACK'
            : audioSelector.LanguageCode
              ? 'LANGUAGE_CODE'
              : undefined);
      switch (type) {
        case 'PID':
          specs = (audioSelector.Pids ?? []).map((pid) => `${ffmpegInputIndex}:i:${pid}`);
          break;
        case 'TRACK':
          specs = (audioSelector.Tracks ?? [1]).map((track) => `${ffmpegInputIndex}:a:${track - 1}`);
          break;
        case 'LANGUAGE_CODE': {
          const languageCode = (audioSelector.CustomLanguageCode ?? audioSelector.LanguageCode ?? 'eng').toLowerCase();
          specs = [`${ffmpegInputIndex}:a:m:language:${languageCode}`];
          break;
        }
        case 'HLS_RENDITION_GROUP': {
          const renditionGroup = audioSelector.HlsRenditionGroupSettings;
          if (renditionGroup?.RenditionLanguageCode) {
            specs = [`${ffmpegInputIndex}:a:m:language:${renditionGroup.RenditionLanguageCode.toLowerCase()}`];
            jobContext.warn(
              `${path}.HlsRenditionGroupSettings`,
              'HLS rendition selected by language only; group-id/name matching is not possible with ffmpeg.',
            );
          } else {
            specs = [`${ffmpegInputIndex}:a:0`];
            jobContext.warn(`${path}.HlsRenditionGroupSettings`, 'HLS rendition group selection approximated with the first audio stream.');
          }
          break;
        }
        case 'ALL_PCM':
          specs = [`${ffmpegInputIndex}:a`];
          jobContext.warn(
            `${path}.SelectorType`,
            'ALL_PCM maps all audio streams; ffmpeg cannot merge an unknown number of PCM tracks into one.',
            'partial',
          );
          break;
        default:
          specs = [`${ffmpegInputIndex}:a:0`];
      }
      if (audioSelector.Streams && audioSelector.Streams.length > 0) {
        specs = audioSelector.Streams.map((streamNumber) => `${ffmpegInputIndex}:a:${streamNumber - 1}`);
      }
    }

    if (specs.length === 0) return null;
    let audioSource: string;
    const filters: string[] = [];

    if (specs.length > 1) {
      // merge multiple tracks into one selector (MediaConvert semantics)
      const mergeInputs = specs.map((spec) => `[${spec}]`).join('');
      const label = builder.newLabel('amrg');
      builder.addChain(`${mergeInputs}amerge=inputs=${specs.length}[${label}]`);
      audioSource = `[${label}]`;
    } else {
      audioSource = specs[0];
    }

    if (!audioSelector.ExternalAudioFileInput && audioSelector.Offset) {
      const offsetMs = audioSelector.Offset;
      filters.push(offsetMs > 0 ? `adelay=${offsetMs}:all=1` : `atrim=start=${(-offsetMs / 1000).toFixed(3)},asetpts=PTS-STARTPTS`);
    }
    if (audioSelector.RemixSettings) {
      const panFilters = remixToPan(audioSelector.RemixSettings, jobContext, `${path}.RemixSettings`);
      if (panFilters) filters.push(...panFilters);
    }
    if (filters.length > 0) {
      const inputLabel = audioSource.startsWith('[') ? audioSource : `[${audioSource}]`;
      const label = builder.newLabel('asel');
      builder.addChain(`${inputLabel}${filters.join(',')}[${label}]`);
      audioSource = `[${label}]`;
    }
    return audioSource;
  }

  // ---- public API -----------------------------------------------------------
  /**
   * Resolve the audio source for an output stream.
   *
   * `perInputFilters` are applied to EACH input segment BEFORE stitching.
   * This mirrors MediaConvert, which (verified empirically: the loudness log
   * resets at every input boundary) measures and corrects loudness per input
   * even though AudioNormalizationSettings lives on the output.
   */
  audioSrc(name?: string, perInputFilters?: string[] | ((jobInputIndex: number) => string[])): string | null {
    const filtersFunction = typeof perInputFilters === 'function' ? perInputFilters : () => perInputFilters ?? [];
    const cache = this.audioCache();
    const key =
      typeof perInputFilters === 'function'
        ? `${name ?? ''}|fn:${this.fnId(perInputFilters)}`
        : `${name ?? ''}|${(perInputFilters ?? []).join(',')}`;
    if (cache.has(key)) return cache.get(key)!;
    const result = this.buildAudioSrc(name, filtersFunction);
    cache.set(key, result);
    return result;
  }

  private fnIds = new WeakMap<object, number>();
  private fnSeq = 0;
  private fnId(callback: object): number {
    let id = this.fnIds.get(callback);
    if (id === undefined) {
      id = this.fnSeq++;
      this.fnIds.set(callback, id);
    }
    return id;
  }

  private buildAudioSrc(name: string | undefined, filtersFor: (jobInputIndex: number) => string[]): string | null {
    const segments = this.segments;
    if (segments.length === 0) return null;
    const audioConform = this.audioConform;

    // per-segment filters: user filters (loudnorm, possibly with per-input
    // measured values) + probe-driven conform to the follow-source sample
    // rate/layout (concat requires matching specs)
    const segmentFilters = (segment: Segment): string[] => {
      const filters = filtersFor(segment.jobInputIndex).filter((filterStep) => filterStep.length > 0);
      if (segments.length > 1 && audioConform) {
        // concat requires every segment to share sample format, rate AND layout.
        // Rate/layout may already match the conform target, but the source
        // sample format (e.g. s16p) can still differ from the fltp the other
        // (conformed or anullsrc) segments use, which fails concat with EINVAL.
        // So conform EVERY segment to fltp, not only the ones whose rate/layout
        // differ.
        filters.push(`aresample=${audioConform.rate}`, `aformat=sample_fmts=fltp:channel_layouts=${audioConform.layout}`);
      }
      return filters;
    };
    const wrapSegment = (source: string, segment: Segment): string => {
      const filters = segmentFilters(segment);
      return filters.length === 0 ? source : wireChain(this.activeBuilder, source, filters, 'anorm');
    };
    // A probed input with no audio still has to produce the requested audio
    // track (MediaConvert pads silence rather than dropping it). Emit a silent
    // lavfi source bounded to the input's duration so the track matches the
    // video length and, when stitched, keeps the timeline aligned.
    const makeSilence = (segment: Segment): string => {
      const rate = audioConform?.rate ?? 48000;
      const layout = audioConform?.layout ?? 'stereo';
      const durationSeconds = segment.durationHint ?? 1;
      const inputIndex = this.activeBuilder.addInput(`anullsrc=r=${rate}:cl=${layout}:d=${durationSeconds.toFixed(3)}`, [['f', 'lavfi']]);
      this.jobContext.warn(
        `Inputs[${segment.jobInputIndex}]`,
        `Input ${segment.jobInputIndex + 1} has no usable audio; ${durationSeconds.toFixed(1)}s of silence inserted to satisfy the requested audio output.`,
        'note',
      );
      return `${inputIndex}:a:0`;
    };

    if (segments.length === 1) {
      const resolved = this.segmentAudioSrc(segments[0], name);
      if (resolved === null) return makeSilence(segments[0]);
      // optional-stream suffix only usable as a plain -map spec
      if (resolved.isFallback && segmentFilters(segments[0]).length === 0) return `${resolved.src}?`;
      return wrapSegment(resolved.src, segments[0]);
    }

    const audioParts: string[] = [];
    for (const segment of segments) {
      const resolved = this.segmentAudioSrc(segment, name);
      const audioSource = resolved === null ? makeSilence(segment) : wrapSegment(resolved.src, segment);
      audioParts.push(audioSource.startsWith('[') ? audioSource : `[${audioSource}]`);
    }
    const label = this.activeBuilder.newLabel('acat');
    this.activeBuilder.addChain(`${audioParts.join('')}concat=n=${segments.length}:v=0:a=1[${label}]`);
    return `[${label}]`;
  }

  /** Per-segment selector / selector-group resolution (pre-stitch). */
  private segmentAudioSrc(segment: Segment, name?: string): { src: string; isFallback: boolean } | null {
    const groups = this.inputs[0]?.AudioSelectorGroups ?? {};
    if (name && groups[name]) {
      const members = (groups[name].AudioSelectorNames ?? [])
        .map((memberName) => segment.audio.get(memberName))
        .filter((source): source is string => source !== undefined);
      if (members.length === 0) return null;
      if (members.length === 1) return { src: members[0], isFallback: false };
      const label = this.activeBuilder.newLabel('agrp');
      this.activeBuilder.addChain(
        `${members.map((source) => (source.startsWith('[') ? source : `[${source}]`)).join('')}amerge=inputs=${members.length}[${label}]`,
      );
      return { src: `[${label}]`, isFallback: false };
    }

    const probe = this.jobContext.probe(segment.jobInputIndex);
    const hasNoAudio = probe !== null && probe.audio.length === 0;
    if (name) {
      const selectorSource = segment.audio.get(name);
      if (selectorSource) return { src: selectorSource, isFallback: false };
      if (!hasNoAudio) {
        this.jobContext.warn('AudioSourceName', `Audio selector "${name}" not found; using default audio stream.`, 'note');
      }
    }
    const firstSelectorName = this.selectorNames[0];
    if (firstSelectorName && segment.audio.get(firstSelectorName)) return { src: segment.audio.get(firstSelectorName)!, isFallback: false };
    if (segment.audio.get('')) return { src: segment.audio.get('')!, isFallback: false };
    if (hasNoAudio) return null; // probed: no audio exists in this input
    return { src: `${segment.ffmpegInputIndex}:a:0`, isFallback: true };
  }

  captionSrc(name: string): CaptionResolved | null {
    const cache = this.captionCache();
    if (cache.has(name)) return cache.get(name)!;
    const result = this.resolveCaptionSelector(name);
    cache.set(name, result);
    return result;
  }

  private resolveCaptionSelector(name: string): CaptionResolved | null {
    const jobContext = this.jobContext;
    const builder = this.activeBuilder; // caption inputs belong to the current command
    const input = this.inputs[0];
    const captionSelector = input?.CaptionSelectors?.[name];
    if (!captionSelector) {
      jobContext.warn('CaptionDescriptions', `Caption selector "${name}" not found.`, 'note');
      return null;
    }
    const path = `Inputs[0].CaptionSelectors["${name}"]`;
    const sourceSettings = captionSelector.SourceSettings;
    const inputUrl = jobContext.options.inputOverrides[0] ?? input.FileInput ?? 'INPUT.mp4';
    if (this.inputs.length > 1) {
      jobContext.warn(path, 'Captions are taken from the first input only when stitching multiple inputs.');
    }

    const fileSourceSettings = sourceSettings?.FileSourceSettings;
    if (fileSourceSettings?.SourceFile) {
      const args: KeyValueArg[] = [];
      if (fileSourceSettings.TimeDelta) {
        const seconds =
          fileSourceSettings.TimeDeltaUnits === 'MILLISECONDS' ? fileSourceSettings.TimeDelta / 1000 : fileSourceSettings.TimeDelta;
        args.push(['itsoffset', String(seconds)]);
      }
      if (fileSourceSettings.Framerate?.FramerateNumerator && fileSourceSettings.Framerate.FramerateDenominator) {
        args.push(['r', `${fileSourceSettings.Framerate.FramerateNumerator}/${fileSourceSettings.Framerate.FramerateDenominator}`]);
      }
      const inputIndex = builder.addInput(fileSourceSettings.SourceFile, args);
      return { kind: 'file', spec: `${inputIndex}:s:0`, fileUrl: fileSourceSettings.SourceFile, selector: captionSelector };
    }

    const embeddedSourceSettings = sourceSettings?.EmbeddedSourceSettings;
    if (embeddedSourceSettings || sourceSettings?.SourceType === 'EMBEDDED') {
      // M5: single-quote the movie= source like the other call sites so paths
      // containing ',', '[' or ']' do not break filtergraph parsing.
      const inputIndex = builder.addInput(`movie='${escapeFilterPath(inputUrl)}'[out0+subcc]`, [['f', 'lavfi']]);
      const channelNumber = embeddedSourceSettings?.Source608ChannelNumber ?? 1;
      if (channelNumber !== 1) {
        jobContext.warn(
          `${path}.SourceSettings.EmbeddedSourceSettings.Source608ChannelNumber`,
          'ffmpeg cc decoder extracts CC1 only; other 608 channels are not selectable.',
        );
      }
      if ((embeddedSourceSettings?.Source608TrackNumber ?? 1) !== 1) {
        jobContext.warn(
          `${path}.SourceSettings.EmbeddedSourceSettings.Source608TrackNumber`,
          'Only the first embedded caption track is extracted.',
        );
      }
      return { kind: 'embedded-cc', spec: `${inputIndex}:s:0`, selector: captionSelector, channel: channelNumber };
    }

    const ancillarySourceSettings = sourceSettings?.AncillarySourceSettings;
    if (ancillarySourceSettings || sourceSettings?.SourceType === 'ANCILLARY') {
      if ((ancillarySourceSettings?.SourceAncillaryChannelNumber ?? 1) !== 1) {
        jobContext.warn(
          `${path}.SourceSettings.AncillarySourceSettings.SourceAncillaryChannelNumber`,
          'Only CC1 from ancillary data is extracted.',
        );
      }
      return { kind: 'stream', spec: `0:s:0`, selector: captionSelector };
    }

    const teletextSourceSettings = sourceSettings?.TeletextSourceSettings;
    if (teletextSourceSettings || sourceSettings?.SourceType === 'TELETEXT') {
      if (teletextSourceSettings?.PageNumber) {
        builder.inputs[0]?.args.push(['txt_page', teletextSourceSettings.PageNumber]);
        builder.inputs[0]?.args.push(['txt_format', 'bitmap']);
      }
      return { kind: 'stream', spec: `0:s:0`, selector: captionSelector };
    }

    const dvbSubSourceSettings = sourceSettings?.DvbSubSourceSettings;
    if (dvbSubSourceSettings || sourceSettings?.SourceType === 'DVB_SUB') {
      const spec = dvbSubSourceSettings?.Pid ? `0:i:${dvbSubSourceSettings.Pid}` : '0:s:0';
      return { kind: 'stream', spec, selector: captionSelector };
    }

    const trackSourceSettings = sourceSettings?.TrackSourceSettings;
    if (trackSourceSettings || sourceSettings?.SourceType === 'IMSC' || sourceSettings?.SourceType === 'TTML') {
      const track = trackSourceSettings?.TrackNumber ?? trackSourceSettings?.StreamNumber ?? 1;
      return { kind: 'stream', spec: `0:s:${track - 1}`, selector: captionSelector };
    }

    const webvttSourceSettings = sourceSettings?.WebvttHlsSourceSettings;
    if (webvttSourceSettings || sourceSettings?.SourceType === 'WEBVTT') {
      if (webvttSourceSettings?.RenditionLanguageCode) {
        return {
          kind: 'stream',
          spec: `0:s:m:language:${webvttSourceSettings.RenditionLanguageCode.toLowerCase()}`,
          selector: captionSelector,
        };
      }
      if (webvttSourceSettings?.RenditionGroupId || webvttSourceSettings?.RenditionName) {
        jobContext.warn(
          `${path}.SourceSettings.WebvttHlsSourceSettings`,
          'WebVTT rendition group-id/name matching is not possible; using the first subtitle stream.',
        );
      }
      return { kind: 'stream', spec: '0:s:0', selector: captionSelector };
    }

    // SCC/SRT/SMI/STL... sidecar types without FileSourceSettings, or
    // stream subtitles (SCTE-20 etc.)
    return { kind: 'stream', spec: '0:s:0', selector: captionSelector };
  }
}

function escapeFilterPath(rawPath: string): string {
  // Emitted inside a single-quoted movie='...' token, parsed by libavfilter in
  // TWO passes (filtergraph split, then the filter option parser). `\`/`:` are
  // escaped to survive the inner pass; the outer quotes protect `, ; [ ]`. An
  // apostrophe is special at BOTH passes, so the plain '\'' close-reopen is
  // stripped by the inner parser and truncates the path; '\\\'' instead yields a
  // literal `\'` after the outer pass that the inner parser unescapes to `'`.
  return rawPath.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "'\\\\\\''");
}

export function remixToPan(
  remix: import('@aws-sdk/client-mediaconvert').RemixSettings,
  jobContext: JobContext,
  path: string,
): string[] | null {
  const outputChannelCount = remix.ChannelsOut ?? remix.ChannelMapping?.OutputChannels?.length;
  const mapping = remix.ChannelMapping?.OutputChannels;
  if (!outputChannelCount || !mapping) return null;
  if (remix.AudioDescriptionAudioChannel !== undefined || remix.AudioDescriptionDataChannel !== undefined) {
    jobContext.warn(`${path}`, 'Audio description (AD) channel signaling is not expressible in ffmpeg; channels are remixed only.');
  }
  const terms = mapping.map((outputChannel, channelIndex) => {
    // InputChannelsFineTune (dB, float) takes precedence over InputChannels (dB, int)
    const gains = outputChannel.InputChannelsFineTune ?? outputChannel.InputChannels ?? [];
    const expr = gains
      .map((decibels, sourceChannelIndex) => {
        if (decibels <= -60) return null; // -60 dB == mute
        const linearGain = Math.pow(10, decibels / 20);
        return `${linearGain.toFixed(4)}*c${sourceChannelIndex}`;
      })
      .filter(Boolean)
      .join('+');
    return `c${channelIndex}=${expr || '0*c0'}`;
  });
  return [`pan=${outputChannelCount}c|${terms.join('|')}`];
}

// ----------------------------------------------------------------- coverage
export const coverage: CoverageDecl = {
  'JobSettings.Inputs': handled(),

  'Input.FileInput': handled(),
  'Input.AudioSelectors': handled(),
  'Input.AudioSelectorGroups': handled(),
  'Input.CaptionSelectors': handled(),
  'Input.Crop': handled('crop filter'),
  'Input.Position': handled('scale+pad at output composition'),
  'Input.DeblockFilter': handled('deblock filter'),
  'Input.DenoiseFilter': handled('hqdn3d filter'),
  'Input.FilterEnable': handled(),
  'Input.FilterStrength': handled('scales hqdn3d strength'),
  'Input.AdvancedInputFilter': handled('approximated with hqdn3d+unsharp+noise'),
  'Input.ImageInserter': handled('overlay via movie source'),
  'Input.VideoOverlays': handled('overlay via movie source'),
  'Input.InputClippings': handled('-ss/-to per clip, stitched with concat'),
  'Input.InputScanType': handled('setfield=prog for PSF'),
  'Input.ProgramNumber': handled('p:N stream specifier'),
  'Input.TimecodeSource': handled('used in clipping math'),
  'Input.TimecodeStart': handled('used in clipping math'),
  'Input.VideoGenerator': handled('lavfi color/anullsrc sources'),
  'Input.VideoSelector': handled(),
  'Input.PsiControl': unsupported('ffmpeg mpegts demuxer always uses PSI; IGNORE_PSI is not available'),
  'Input.SupplementalImps': unsupported('IMF supplemental package resolution is not available in ffmpeg CLI'),
  'Input.DolbyVisionMetadataXml': unsupported('Dolby Vision studio metadata XML cannot be applied by ffmpeg'),
  'Input.DecryptionSettings': unsupported('AWS KMS-encrypted sources cannot be decrypted by ffmpeg'),
  'Input.TamsSettings': unsupported('TAMS (Time-Addressable Media Store) endpoints are not supported by ffmpeg'),
  'Input.DynamicAudioSelectors': unsupported('dynamic selector expansion requires probing source tracks at job time'),
  'Input.MultiViewSettings': unsupported('multi-view (MV-HEVC) encoding is not supported by ffmpeg'),
  'Input.AdvancedInputFilterSettings': handled(),

  'AdvancedInputFilterSettings.AddTexture': handled('noise filter approximation'),
  'AdvancedInputFilterSettings.Sharpening': handled('unsharp approximation'),

  ...unsupportedAll('InputDecryptionSettings', 'AWS KMS decryption of sources is not supported by ffmpeg'),
  ...unsupportedAll('InputTamsSettings', 'TAMS sources are not supported by ffmpeg'),
  ...unsupportedAll('MultiViewSettings', 'multi-view encoding is not supported by ffmpeg'),
  ...unsupportedAll('MultiViewInput', 'multi-view encoding is not supported by ffmpeg'),
  ...unsupportedAll('DynamicAudioSelector', 'dynamic audio selectors require runtime track probing'),

  'InputClipping.StartTimecode': handled('-ss'),
  'InputClipping.EndTimecode': handled('-to'),

  'InputVideoGenerator.Channels': handled('anullsrc cl='),
  'InputVideoGenerator.Duration': handled(),
  'InputVideoGenerator.FramerateDenominator': handled(),
  'InputVideoGenerator.FramerateNumerator': handled(),
  'InputVideoGenerator.Height': handled(),
  'InputVideoGenerator.Width': handled(),
  'InputVideoGenerator.ImageInput': handled('-loop 1 -t image input'),
  'InputVideoGenerator.SampleRate': handled('anullsrc r='),

  'VideoSelector.AlphaBehavior': handled('alphaextract for REMAP_TO_LUMA'),
  'VideoSelector.ColorSpace': handled('setparams color hints'),
  'VideoSelector.ColorSpaceUsage': handled(),
  'VideoSelector.Hdr10Metadata': handled('forwarded to encoder master-display'),
  'VideoSelector.MaxLuminance': handled('nominal peak hint for tone mapping'),
  'VideoSelector.Pid': handled('i:PID stream specifier'),
  'VideoSelector.ProgramNumber': handled('p:N stream specifier'),
  'VideoSelector.Rotate': handled('transpose/hflip/vflip'),
  'VideoSelector.SampleRange': handled('setparams=range'),
  'VideoSelector.SelectorType': handled(),
  'VideoSelector.Streams': handled('v:N stream specifier'),
  'VideoSelector.EmbeddedTimecodeOverride': unsupported('MDPM/VITC user-data timecode extraction is not available in ffmpeg'),
  'VideoSelector.PadVideo': unsupported('padding video to audio duration requires source probing; use tpad manually'),

  'Hdr10Metadata.BluePrimaryX': handled('master-display'),
  'Hdr10Metadata.BluePrimaryY': handled('master-display'),
  'Hdr10Metadata.GreenPrimaryX': handled('master-display'),
  'Hdr10Metadata.GreenPrimaryY': handled('master-display'),
  'Hdr10Metadata.RedPrimaryX': handled('master-display'),
  'Hdr10Metadata.RedPrimaryY': handled('master-display'),
  'Hdr10Metadata.WhitePointX': handled('master-display'),
  'Hdr10Metadata.WhitePointY': handled('master-display'),
  'Hdr10Metadata.MaxLuminance': handled('master-display'),
  'Hdr10Metadata.MinLuminance': handled('master-display'),
  'Hdr10Metadata.MaxContentLightLevel': handled('max-cll'),
  'Hdr10Metadata.MaxFrameAverageLightLevel': handled('max-cll'),

  'Rectangle.Height': handled(),
  'Rectangle.Width': handled(),
  'Rectangle.X': handled(),
  'Rectangle.Y': handled(),

  'AudioSelector.DefaultSelection': handled('selector fallback order'),
  'AudioSelector.ExternalAudioFileInput': handled('extra -i input'),
  'AudioSelector.CustomLanguageCode': handled('m:language specifier'),
  'AudioSelector.LanguageCode': handled('m:language specifier'),
  'AudioSelector.Offset': handled('adelay/atrim or -itsoffset'),
  'AudioSelector.Pids': handled('i:PID specifier'),
  'AudioSelector.SelectorType': handled(),
  'AudioSelector.Streams': handled('a:N specifier'),
  'AudioSelector.Tracks': handled('a:N specifier (+amerge for multiple)'),
  'AudioSelector.RemixSettings': handled('pan filter'),
  'AudioSelector.HlsRenditionGroupSettings': handled('language-based selection only'),
  'AudioSelector.ProgramSelection': unsupported('Dolby E program selection is not exposed by the ffmpeg CLI'),
  'AudioSelector.AudioDurationCorrection': unsupported('duration correction requires container timestamp analysis at job time'),

  'HlsRenditionGroupSettings.RenditionLanguageCode': handled('m:language specifier'),
  'HlsRenditionGroupSettings.RenditionGroupId': unsupported('HLS rendition group-id is not addressable in ffmpeg stream specifiers'),
  'HlsRenditionGroupSettings.RenditionName': unsupported('HLS rendition name is not addressable in ffmpeg stream specifiers'),

  'AudioSelectorGroup.AudioSelectorNames': handled('amerge of member selectors'),

  'RemixSettings.ChannelMapping': handled('pan filter'),
  'RemixSettings.ChannelsIn': handled('pan source channel count'),
  'RemixSettings.ChannelsOut': handled('pan output channel count'),
  'RemixSettings.AudioDescriptionAudioChannel': unsupported('AD channel signaling has no ffmpeg equivalent'),
  'RemixSettings.AudioDescriptionDataChannel': unsupported('AD data channel signaling has no ffmpeg equivalent'),
  'ChannelMapping.OutputChannels': handled('pan terms'),
  'OutputChannelMapping.InputChannels': handled('pan gains (dB)'),
  'OutputChannelMapping.InputChannelsFineTune': handled('pan gains (dB, float)'),

  'CaptionSelector.SourceSettings': handled(),
  'CaptionSelector.LanguageCode': handled('informational; used for stream metadata'),
  'CaptionSelector.CustomLanguageCode': handled('informational; used for stream metadata'),

  'CaptionSourceSettings.AncillarySourceSettings': handled(),
  'CaptionSourceSettings.DvbSubSourceSettings': handled(),
  'CaptionSourceSettings.EmbeddedSourceSettings': handled(),
  'CaptionSourceSettings.FileSourceSettings': handled(),
  'CaptionSourceSettings.SourceType': handled(),
  'CaptionSourceSettings.TeletextSourceSettings': handled(),
  'CaptionSourceSettings.TrackSourceSettings': handled(),
  'CaptionSourceSettings.WebvttHlsSourceSettings': handled(),

  'FileSourceSettings.SourceFile': handled('-i caption file'),
  'FileSourceSettings.TimeDelta': handled('-itsoffset'),
  'FileSourceSettings.TimeDeltaUnits': handled(),
  'FileSourceSettings.Framerate': handled('-r on caption input'),
  'FileSourceSettings.Convert608To708': handled('608 is decoded to text regardless'),
  'FileSourceSettings.ByteRateLimit': unsupported('caption byte-rate limiting is not available in ffmpeg'),
  'FileSourceSettings.ConvertPaintToPop': unsupported('608 paint-on to pop-on style conversion is not available in ffmpeg'),
  'FileSourceSettings.UpconvertSTLToTeletext': unsupported('STL to teletext upconversion is not available in ffmpeg'),
  'CaptionSourceFramerate.FramerateDenominator': handled(),
  'CaptionSourceFramerate.FramerateNumerator': handled(),

  'EmbeddedSourceSettings.Convert608To708': handled('cc is decoded to text regardless'),
  'EmbeddedSourceSettings.Source608ChannelNumber': handled('CC1 only; warns otherwise'),
  'EmbeddedSourceSettings.Source608TrackNumber': handled('first track only; warns otherwise'),
  'EmbeddedSourceSettings.TerminateCaptions': handled('no-op: ffmpeg always ends captions at end of input'),

  'AncillarySourceSettings.Convert608To708': handled('decoded to text regardless'),
  'AncillarySourceSettings.SourceAncillaryChannelNumber': handled('CC1 only; warns otherwise'),
  'AncillarySourceSettings.TerminateCaptions': handled('no-op'),

  'TrackSourceSettings.TrackNumber': handled('s:N specifier'),
  'TrackSourceSettings.StreamNumber': handled('s:N specifier fallback'),
  'TeletextSourceSettings.PageNumber': handled('-txt_page input option'),
  'DvbSubSourceSettings.Pid': handled('i:PID specifier'),

  'WebvttHlsSourceSettings.RenditionLanguageCode': handled('m:language specifier'),
  'WebvttHlsSourceSettings.RenditionGroupId': unsupported('not addressable in ffmpeg stream specifiers'),
  'WebvttHlsSourceSettings.RenditionName': unsupported('not addressable in ffmpeg stream specifiers'),
};
