import type { CreateJobRequest, JobSettings } from '@aws-sdk/client-mediaconvert';

/** Single ffmpeg invocation. */
export interface FfmpegCommand {
  /** argv list, starting with the ffmpeg binary. Suitable for spawn(). */
  args: string[];
  /** Shell-quoted single-line command. */
  command: string;
  /** Human readable description, e.g. "File group output 1 (pass 1/2)". */
  description: string;
  /** Output group index this command belongs to. */
  groupIndex: number;
  /** Pass info when this command is part of a multi-pass encode. */
  pass?: { num: number; total: number };
  /**
   * Directories that must exist before running this command (ffmpeg does not
   * create output subdirectories, e.g. HLS NameModifiers with "/" or FILE
   * NameModifier subpaths). Create each with mkdir -p.
   */
  preCreateDirs?: string[];
  /**
   * Set when this is a loudnorm MEASUREMENT pass (pass 1 of the audio-
   * normalization two-pass). The runner should execute it, parse the loudnorm
   * JSON from its stderr (parseLoudnormMeasurement), write that JSON to
   * `jsonPath`, and feed the result to applyLoudnessMeasurements so the encode
   * commands' "@@LOUDNESS_MEASUREMENT_<inputIndex>@@" tokens are resolved.
   * Produces no output file (writes to the null muxer).
   */
  loudnessMeasurement?: { inputIndex: number; jsonPath: string };
  /**
   * Expected output duration in seconds (the stitched timeline = sum of input
   * durations). A progress hint only: lets the runner show an accurate percent
   * for multi-input/concat jobs, where ffmpeg's per-input `Duration:` lines
   * would otherwise undercount the total. Absent when the duration is unknown.
   */
  expectedDurationSeconds?: number;
}

export type WarningCode = 'unsupported' | 'partial' | 'note';

export interface ConversionWarning {
  /** JSON path into the job settings, e.g. "Inputs[0].VideoSelector.Pid". */
  path: string;
  code: WarningCode;
  message: string;
}

export interface ConversionResult {
  commands: FfmpegCommand[];
  warnings: ConversionWarning[];
}

export interface ConvertOptions {
  /** ffmpeg binary. Default: "ffmpeg". */
  ffmpegPath?: string;
  /** Local directory that replaces the S3 destination prefix. Default: ".". */
  destinationDir?: string;
  /** Replace Input[i].FileInput with a local path, by index. */
  inputOverrides?: string[];
  /**
   * Frame rate used to convert HH:MM:SS:FF timecodes when the source fps is
   * unknown. Default: 30. Superseded per input by `inputProbes`.
   */
  assumeFramerate?: number;
  /** Null sink for pass-1 commands. Default: "/dev/null". */
  nullDevice?: string;
  /** Add -y. Default: true. */
  overwrite?: boolean;
  /**
   * Emit -filter_threads/-filter_complex_threads. ffmpeg already defaults
   * both to auto (one slice-thread pool per filter, sized to the CPU count);
   * set this only to pin or limit filter threading explicitly.
   */
  filterThreads?: number;
  /**
   * ffprobe results per job input (from `probeJobInputs`). When present the
   * converter uses real source metadata: fps-accurate timecode math, embedded
   * start timecodes, automatic conform of mixed inputs before stitching,
   * silence insertion for audio-less inputs, SDR/HDR-aware color conversion.
   */
  inputProbes?: (import('@probe').InputProbe | null)[];
  /**
   * When true, audio-normalization outputs are emitted as a TWO-PASS loudnorm
   * even without a pre-measured loudness: the converter prepends a measurement
   * command per audio input (pass 1) and leaves a
   * "@@LOUDNESS_MEASUREMENT_<inputIndex>@@" token in the encode (pass 2) for the
   * runner to resolve. When false (default), an input is normalized linearly
   * only if its `inputProbes[i].audioLoudness` is already supplied; otherwise it
   * falls back to 1-pass dynamic loudnorm. Has no effect on MEASURE_ONLY.
   */
  loudnessMeasurementPass?: boolean;
}

/** [optionName, value]. value === null means a value-less flag. */
export type KeyValueArg = [string, string | null];

export interface TwoPassSpec {
  /** generic: -pass N -passlogfile; x265: pass=N inside -x265-params; libvpx: -pass N */
  mode: 'generic' | 'x265' | 'libvpx';
  logId: string;
}

/**
 * One step in a video filter chain: either a plain filter string ("scale=..")
 * or an overlay step that pulls in a secondary source (logo, motion graphic).
 *
 * Two source forms:
 *  - movie filter: overlaySrc is a movie expression ("movie=logo.png");
 *  - dedicated input (overlayInputArgs set): overlaySrc is a FILE/URL added
 *    as a real `-i` input, decoded on its own demuxer/decoder thread. Used
 *    for motion graphics, where the movie filter's loop implementation
 *    (rewind + PTS reset) stalled on real-world qtrle/ARGB logos.
 */
export type FilterStep =
  | string
  | {
      /** movie source expression, or a file path/url when overlayInputArgs is set */
      overlaySrc: string;
      /** overlay filter args, e.g. "10:10:enable='between(t,0,5)'" */
      overlayArgs: string;
      /** optional filters applied to the overlay source before overlaying */
      overlayPre?: string[];
      /** when set, overlaySrc becomes a dedicated -i input with these input options */
      overlayInputArgs?: KeyValueArg[];
    };

/** One mapped output stream inside an ffmpeg output. */
export interface StreamBuild {
  kind: 'video' | 'audio' | 'subtitle';
  /**
   * Source: either an input stream specifier ("0:v:0", "0:a:m:language:eng")
   * or a filter_complex label ("[vout0]").
   */
  src: string;
  /** Filters applied to this stream (joined with ","). */
  filterChain?: FilterStep[];
  /**
   * Per-stream options. Keys should already carry the media suffix where
   * applicable ("c:v", "b:a", "profile:v", "x265-params:v"). When the output
   * contains more than one stream of the same kind the assembler appends
   * ":<index>".
   */
  codecArgs: KeyValueArg[];
  /** "-metadata:s:<a|v|s>:<index> key=value" pairs: [key, value]. */
  metadata?: [string, string][];
  /** Disposition flags, e.g. ["default"]. */
  disposition?: string[];
  twoPass?: TwoPassSpec;
}

/** One ffmpeg output file (one -map ... <dest> section). */
export interface OutputFileBuild {
  dest: string;
  streams: StreamBuild[];
  /** Muxer/format options for this output (-f, -movflags, -hls_time, ...). */
  muxArgs: KeyValueArg[];
}

export type { CreateJobRequest, JobSettings };
