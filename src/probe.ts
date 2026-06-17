/**
 * Input media probing: run ffprobe, normalize the JSON into an InputProbe.
 *
 * Probing is an explicit, optional pre-step (convertJob stays synchronous and
 * pure): call `probeJobInputs(settings, …)` first and pass the result via
 * ConvertOptions.inputProbes. With probes available the converter can use the
 * real source fps for timecode math, honor embedded start timecodes, conform
 * mixed inputs before stitching, insert silence for audio-less inputs, and
 * skip tone mapping for SDR sources.
 */
import type { CreateJobRequest, JobSettings } from '@aws-sdk/client-mediaconvert';
import { execFile } from 'child_process';
import { closeSync, fstatSync, openSync, readSync } from 'fs';

export interface ProbedVideo {
  width: number;
  height: number;
  /** numeric fps (avg_frame_rate preferred), null when indeterminate */
  fps: number | null;
  /** rational fps string, e.g. "30000/1001" */
  fpsRational: string | null;
  /** sample aspect ratio "num:den", null/"" treated as square */
  sar: string | null;
  codec: string;
  pixFmt: string | null;
  colorPrimaries: string | null;
  colorTrc: string | null;
  colorSpace: string | null;
  colorRange: string | null;
  fieldOrder: string | null;
  /** start timecode from stream/format tags (HH:MM:SS:FF / HH:MM:SS;FF) */
  startTimecode: string | null;
  rotation: number | null;
}

export interface ProbedAudio {
  /** index among audio streams (0-based) */
  index: number;
  codec: string;
  channels: number;
  channelLayout: string | null;
  sampleRate: number;
  language: string | null;
}

export interface ProbedSubtitle {
  index: number;
  codec: string;
  language: string | null;
}

/** BS.1770 measurement of the input's first audio stream (loudnorm 1st pass). */
export interface AudioLoudness {
  inputI: number;
  inputTP: number;
  inputLRA: number;
  inputThresh: number;
}

export interface InputProbe {
  url: string;
  container: string | null;
  duration: number | null;
  /** container start time in seconds (ffprobe format.start_time). Non-zero for
   *  e.g. MPEG-TS (broadcast PTS); MediaConvert zeroes the output timeline. */
  startTime?: number | null;
  /** source file size in bytes (ffprobe format.size), null when unknown */
  size?: number | null;
  video: ProbedVideo | null;
  audio: ProbedAudio[];
  subtitles: ProbedSubtitle[];
  /**
   * Optional measured loudness. The probe no longer measures this itself — supply
   * it from a separate measurement to have the converter bake a LINEAR loudnorm
   * (measured_* values) directly. Otherwise enable
   * ConvertOptions.loudnessMeasurementPass to emit the two-pass loudnorm, or the
   * converter falls back to 1-pass dynamic normalization.
   */
  audioLoudness?: AudioLoudness | null;
  /** full ffprobe JSON for anything not normalized above */
  raw: unknown;
}

// ---------------------------------------------------------------------------

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  sample_aspect_ratio?: string;
  pix_fmt?: string;
  color_primaries?: string;
  color_transfer?: string;
  color_space?: string;
  color_range?: string;
  field_order?: string;
  channels?: number;
  channel_layout?: string;
  sample_rate?: string;
  tags?: Record<string, string>;
  side_data_list?: Array<{ side_data_type?: string; rotation?: number }>;
  disposition?: { attached_pic?: number };
}

/**
 * ffprobe frame entry (-show_frames). Includes colour properties decoded from
 * container atoms (e.g. QuickTime colr) that some encoders do NOT surface in
 * -show_streams but DO propagate to the AVFrame as side-data.
 */
interface FfprobeFrame {
  media_type?: string;
  color_primaries?: string;
  color_transfer?: string;
  color_space?: string;
  color_range?: string;
}

interface FfprobeJson {
  format?: { format_name?: string; duration?: string; start_time?: string; size?: string; tags?: Record<string, string> };
  streams?: FfprobeStream[];
  frames?: FfprobeFrame[];
}

function parseRational(rational: string | undefined): { num: number; text: string } | null {
  if (!rational) return null;
  const match = rational.match(/^(\d+)\/(\d+)$/);
  if (!match) {
    const numericValue = Number(rational);
    return Number.isFinite(numericValue) && numericValue > 0 ? { num: numericValue, text: rational } : null;
  }
  const [, numerator, denominator] = match;
  if (Number(denominator) === 0 || Number(numerator) === 0) return null;
  return { num: Number(numerator) / Number(denominator), text: `${numerator}/${denominator}` };
}

function tagCaseInsensitive(tags: Record<string, string> | undefined, key: string): string | null {
  if (!tags) return null;
  for (const [tagKey, value] of Object.entries(tags)) {
    if (tagKey.toLowerCase() === key) return value;
  }
  return null;
}

/**
 * ISO 23001-8 / ITU-T H.273 numeric value → ffprobe-compatible string.
 * Used for QuickTime `colr` atom (nclc / nclx) which older ffprobe versions
 * do NOT expose in -show_streams or -show_frames JSON output.
 */
const NCL_PRIMARIES: Record<number, string> = {
  1: 'bt709',
  4: 'bt470m',
  5: 'bt470bg',
  6: 'smpte170m',
  7: 'smpte240m',
  8: 'film',
  9: 'bt2020',
  10: 'xyz',
  11: 'smpte431',
  12: 'smpte432',
};
const NCL_TRC: Record<number, string> = {
  1: 'bt709',
  4: 'gamma22',
  5: 'gamma28',
  6: 'smpte170m',
  7: 'smpte240m',
  8: 'linear',
  12: 'bt1361e',
  13: 'iec61966-2-1',
  14: 'bt2020-10',
  15: 'bt2020-12',
  16: 'smpte2084',
  18: 'arib-std-b67',
};
const NCL_MATRIX: Record<number, string> = {
  1: 'bt709',
  4: 'fcc',
  5: 'bt470bg',
  6: 'smpte170m',
  7: 'smpte240m',
  9: 'bt2020nc',
  10: 'bt2020c',
};

/**
 * Scan a buffer for a QuickTime/ISOBMFF `colr` atom (nclc or nclx) and
 * return the first match as ffprobe-compatible strings.
 */
function scanBufferForColr(data: Buffer): { primaries?: string; trc?: string; matrix?: string } | null {
  // We read up to i+13 (readUInt16BE at i+12 reads bytes i+12..i+13),
  // so the loop must run while i+13 < data.length, i.e. i < data.length-13.
  for (let i = 4; i < data.length - 13; i++) {
    if (data[i] === 0x63 && data[i + 1] === 0x6f && data[i + 2] === 0x6c && data[i + 3] === 0x72) {
      const colorType = data.subarray(i + 4, i + 8).toString('ascii');
      if (colorType === 'nclc' || colorType === 'nclx') {
        const primaries = data.readUInt16BE(i + 8);
        const transfer = data.readUInt16BE(i + 10);
        const matrix = data.readUInt16BE(i + 12);
        const result: { primaries?: string; trc?: string; matrix?: string } = {};
        if (NCL_PRIMARIES[primaries]) result.primaries = NCL_PRIMARIES[primaries];
        if (NCL_TRC[transfer]) result.trc = NCL_TRC[transfer];
        if (NCL_MATRIX[matrix]) result.matrix = NCL_MATRIX[matrix];
        if (result.primaries || result.trc || result.matrix) return result;
      }
    }
  }
  return null;
}

/**
 * Walk top-level QuickTime/ISOBMFF boxes to find the `moov` atom, then
 * scan its contents for a `colr` box.
 *
 * This is more robust than scanning a fixed byte range because MOV/MP4 files
 * often store `moov` at the END of the file (non-streamable masters can be
 * several GB; the moov is written only when encoding finishes). Walking the
 * box structure lets us seek directly to moov wherever it sits.
 *
 * Max moov read: 32 MB — enough for any realistic sample table.
 */
function readColrFromMov(filePath: string): { primaries?: string; trc?: string; matrix?: string } | null {
  if (!filePath.startsWith('/') && !filePath.startsWith('file://')) return null;
  const MAX_MOOV_READ = 32 * 1024 * 1024;
  try {
    const fd = openSync(filePath, 'r');
    const fileSize = fstatSync(fd).size;
    const header = Buffer.allocUnsafe(16); // enough for size(4) + type(4) + ext-size(8)
    let position = 0;

    while (position < fileSize - 8) {
      const headerBytesRead = readSync(fd, header, 0, 8, position);
      if (headerBytesRead < 8) break;

      const boxSize32 = header.readUInt32BE(0);
      const boxType = header.subarray(4, 8).toString('ascii');

      // Determine actual atom size and offset to atom data
      let atomSize: number; // total bytes of this atom (header + data)
      let dataOffset: number; // offset from atom start to data start

      if (boxSize32 === 1) {
        // 64-bit extended size
        if (readSync(fd, header, 0, 16, position) < 16) break;
        // Use only lower 32 bits — files > 4 GB are out of scope
        atomSize = header.readUInt32BE(12);
        dataOffset = 16;
      } else if (boxSize32 === 0) {
        // "extends to EOF" sentinel
        atomSize = fileSize - position;
        dataOffset = 8;
      } else {
        atomSize = boxSize32;
        dataOffset = 8;
      }

      if (atomSize < 8) break; // malformed

      if (boxType === 'moov') {
        const dataLength = Math.min(atomSize - dataOffset, MAX_MOOV_READ);
        const moovBuffer = Buffer.allocUnsafe(dataLength);
        const bytesRead = readSync(fd, moovBuffer, 0, dataLength, position + dataOffset);
        closeSync(fd);
        return scanBufferForColr(moovBuffer.subarray(0, bytesRead));
      }

      position += atomSize;
    }

    closeSync(fd);
    return null;
  } catch {
    return null;
  }
}

/** Normalize a raw ffprobe -print_format json result. */
export function parseProbe(json: unknown, url: string): InputProbe {
  const ffprobeJson = (json ?? {}) as FfprobeJson;
  const streams = ffprobeJson.streams ?? [];

  let video: ProbedVideo | null = null;
  const audio: ProbedAudio[] = [];
  const subtitles: ProbedSubtitle[] = [];

  for (const stream of streams) {
    // Skip ATTACHED PICTURES (cover art / thumbnails are flagged
    // disposition.attached_pic) rather than excluding mjpeg/png wholesale —
    // those codecs are also used for genuine MJPEG/PNG video tracks, which must
    // be probed as the real video stream (e.g. MJPEG-in-MOV).
    if (stream.codec_type === 'video' && !video && !stream.disposition?.attached_pic) {
      const fps = parseRational(stream.avg_frame_rate) ?? parseRational(stream.r_frame_rate);
      const sideDataRotation = stream.side_data_list?.find((sideData) => sideData.rotation !== undefined)?.rotation;
      // Some containers (QuickTime MOV) store colour info in a container-level
      // colr atom.  ffprobe older than 5.x does NOT parse the Apple-only `nclc`
      // colour-box variant and leaves all three fields null in -show_streams.
      // -show_frames is also unreliable for the same reason.
      // Final fallback: read the first 2 MB of the local file and scan for the
      // `colr` atom binary directly.  Only local paths are attempted; S3/http
      // URLs are skipped because the file is not yet available locally at parse
      // time (the caller downloads before probing, so url IS local at this point).
      const firstVideoFrame = (ffprobeJson.frames ?? []).find(
        (frame) => frame.media_type === 'video' && (frame.color_primaries || frame.color_transfer || frame.color_space),
      );
      // stream → first-frame → binary colr atom
      const colrBinary =
        !stream.color_primaries &&
        !stream.color_transfer &&
        !stream.color_space &&
        !firstVideoFrame?.color_primaries &&
        !firstVideoFrame?.color_transfer
          ? readColrFromMov(url)
          : null;
      const colrPrimaries = stream.color_primaries ?? firstVideoFrame?.color_primaries ?? colrBinary?.primaries ?? null;
      const colrTrc = stream.color_transfer ?? firstVideoFrame?.color_transfer ?? colrBinary?.trc ?? null;
      const colrSpace = stream.color_space ?? firstVideoFrame?.color_space ?? colrBinary?.matrix ?? null;
      const colrRange = stream.color_range ?? firstVideoFrame?.color_range ?? null;
      video = {
        width: stream.width ?? 0,
        height: stream.height ?? 0,
        fps: fps?.num ?? null,
        fpsRational: fps?.text ?? null,
        sar: stream.sample_aspect_ratio && stream.sample_aspect_ratio !== '0:1' ? stream.sample_aspect_ratio : null,
        codec: stream.codec_name ?? 'unknown',
        pixFmt: stream.pix_fmt ?? null,
        colorPrimaries: colrPrimaries,
        colorTrc: colrTrc,
        colorSpace: colrSpace,
        colorRange: colrRange,
        fieldOrder: stream.field_order ?? null,
        startTimecode: tagCaseInsensitive(stream.tags, 'timecode') ?? tagCaseInsensitive(ffprobeJson.format?.tags, 'timecode'),
        rotation:
          sideDataRotation ?? (tagCaseInsensitive(stream.tags, 'rotate') ? Number(tagCaseInsensitive(stream.tags, 'rotate')) : null),
      };
    } else if (stream.codec_type === 'audio') {
      audio.push({
        index: audio.length,
        codec: stream.codec_name ?? 'unknown',
        channels: stream.channels ?? 2,
        channelLayout: stream.channel_layout ?? null,
        sampleRate: Number(stream.sample_rate ?? 48000),
        language: tagCaseInsensitive(stream.tags, 'language'),
      });
    } else if (stream.codec_type === 'subtitle') {
      subtitles.push({
        index: subtitles.length,
        codec: stream.codec_name ?? 'unknown',
        language: tagCaseInsensitive(stream.tags, 'language'),
      });
    }
  }

  const sizeString = ffprobeJson.format?.size;
  const size = sizeString !== undefined && Number.isFinite(Number(sizeString)) ? Number(sizeString) : null;

  return {
    url,
    container: ffprobeJson.format?.format_name ?? null,
    duration: ffprobeJson.format?.duration ? Number(ffprobeJson.format.duration) : null,
    startTime: ffprobeJson.format?.start_time ? Number(ffprobeJson.format.start_time) : null,
    size,
    video,
    audio,
    subtitles,
    raw: json,
  };
}

/** Run ffprobe on a local/remote file and return the normalized probe. */
export function probeFile(url: string, ffprobePath = 'ffprobe'): Promise<InputProbe> {
  return new Promise((resolve, reject) => {
    execFile(
      ffprobePath,
      [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        // Decode the first video frame to pick up colour metadata from
        // container-level atoms (QuickTime colr, HEVC SEI) that ffprobe does
        // not surface in -show_streams for some codec/container combinations.
        '-show_frames',
        '-read_intervals',
        '%+#1',
        url,
      ],
      { maxBuffer: 32 * 1024 * 1024, timeout: 60_000 },
      (error, stdout) => {
        if (error) return reject(error);
        try {
          const probe = parseProbe(JSON.parse(stdout), url);
          // ffprobe omits format.size for some inputs; fall back to the local
          // file size so the input-bytes total stays accurate.
          if (probe.size == null && (url.startsWith('/') || url.startsWith('file://'))) {
            try {
              const fd = openSync(url.replace(/^file:\/\//, ''), 'r');
              probe.size = fstatSync(fd).size;
              closeSync(fd);
            } catch {
              /* leave size null */
            }
          }
          resolve(probe);
        } catch (error) {
          reject(error);
        }
      },
    );
  });
}

export async function probeJob(
  job: CreateJobRequest | { Settings?: JobSettings },
  options: {
    ffprobePath?: string;
    inputOverrides?: string[];
  } = {},
): Promise<(InputProbe | null)[]> {
  if (!job.Settings) {
    return [];
  }
  return probeJobInputs(job.Settings, options);
}

/**
 * Probe every job input (honoring inputOverrides). Returns one entry per
 * Inputs[i]: null for VideoGenerator inputs and for probe failures (the
 * converter then falls back to its no-probe behavior for that input).
 *
 * This reads metadata only (ffprobe). Loudness is NOT measured here — audio
 * normalization is handled by the converter's two-pass loudnorm
 * (ConvertOptions.loudnessMeasurementPass).
 */
export async function probeJobInputs(
  settings: JobSettings,
  options: {
    ffprobePath?: string;
    inputOverrides?: string[];
  } = {},
): Promise<(InputProbe | null)[]> {
  const inputs = settings.Inputs ?? [];
  return Promise.all(
    inputs.map(async (input, inputIndex) => {
      if (input.VideoGenerator) return null;
      const inputUrl = options.inputOverrides?.[inputIndex] ?? input.FileInput;
      if (!inputUrl) return null;
      try {
        return await probeFile(inputUrl, options.ffprobePath);
      } catch {
        return null;
      }
    }),
  );
}
