/**
 * ffprobe-based input probing: parser, probe-driven conversion decisions, and
 * a real-ffmpeg execution of a mixed-spec stitch that would fail without
 * probe-driven conforming.
 */
import type { JobSettings } from '@aws-sdk/client-mediaconvert';
import type { InputProbe } from '@index';
import { convertJobSettings, parseProbe, probeFile } from '@index';
import { execFileSync, spawnSync } from 'child_process';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { beforeAll, describe, expect, it } from 'vitest';

// ---------------------------------------------------------------- parseProbe

describe('parseProbe', () => {
  const json = {
    format: { format_name: 'mov,mp4,m4a', duration: '12.5', tags: { timecode: '01:00:00:00' } },
    streams: [
      {
        codec_type: 'video',
        codec_name: 'h264',
        width: 1920,
        height: 1080,
        avg_frame_rate: '60000/1001',
        r_frame_rate: '60/1',
        sample_aspect_ratio: '1:1',
        pix_fmt: 'yuv420p10le',
        color_transfer: 'smpte2084',
        color_primaries: 'bt2020',
        field_order: 'progressive',
      },
      { codec_type: 'audio', codec_name: 'aac', channels: 6, channel_layout: '5.1', sample_rate: '44100', tags: { language: 'eng' } },
      { codec_type: 'subtitle', codec_name: 'mov_text', tags: { language: 'kor' } },
    ],
  };
  const probe = parseProbe(json, 'file.mp4');

  it('normalizes video/audio/subtitle facts', () => {
    expect(probe.video?.width).toBe(1920);
    expect(probe.video?.fps).toBeCloseTo(59.94, 2);
    expect(probe.video?.fpsRational).toBe('60000/1001');
    expect(probe.video?.colorTrc).toBe('smpte2084');
    expect(probe.video?.startTimecode).toBe('01:00:00:00');
    expect(probe.audio[0]).toMatchObject({ channels: 6, channelLayout: '5.1', sampleRate: 44100, language: 'eng' });
    expect(probe.subtitles[0].language).toBe('kor');
    expect(probe.duration).toBe(12.5);
  });
});

// ------------------------------------------------------- probe-driven logic
const probeOf = (
  video: Partial<NonNullable<InputProbe['video']>>,
  audio: InputProbe['audio'] = [{ index: 0, codec: 'aac', channels: 2, channelLayout: 'stereo', sampleRate: 48000, language: null }],
): InputProbe => ({
  url: 'x',
  container: 'mp4',
  duration: 10,
  video: {
    width: 1920,
    height: 1080,
    fps: 30,
    fpsRational: '30/1',
    sar: null,
    codec: 'h264',
    pixFmt: 'yuv420p',
    colorPrimaries: 'bt709',
    colorTrc: 'bt709',
    colorSpace: 'bt709',
    colorRange: 'tv',
    fieldOrder: 'progressive',
    startTimecode: null,
    rotation: null,
    ...video,
  },
  audio,
  subtitles: [],
  raw: {},
});

const baseJob = (inputs: object[]): JobSettings =>
  ({
    TimecodeConfig: { Source: 'ZEROBASED' },
    Inputs: inputs,
    OutputGroups: [
      {
        OutputGroupSettings: { Type: 'FILE_GROUP_SETTINGS', FileGroupSettings: { Destination: 's3://x/out/probe' } },
        Outputs: [
          {
            ContainerSettings: { Container: 'MP4' },
            VideoDescription: {
              CodecSettings: {
                Codec: 'H_264',
                H264Settings: { RateControlMode: 'QVBR', QvbrSettings: { QvbrQualityLevel: 7 }, MaxBitrate: 2000000 },
              },
            },
            AudioDescriptions: [
              {
                AudioSourceName: 'A1',
                CodecSettings: { Codec: 'AAC', AacSettings: { Bitrate: 96000, CodingMode: 'CODING_MODE_2_0', SampleRate: 48000 } },
              },
            ],
          },
        ],
      },
    ],
  }) as unknown as JobSettings;

const IN = { FileInput: 'a.mp4', TimecodeSource: 'ZEROBASED', AudioSelectors: { A1: { DefaultSelection: 'DEFAULT' } } };

describe('probe-driven conversion decisions', () => {
  it('uses the probed fps for HH:MM:SS:FF clipping math', () => {
    const settings = baseJob([{ ...IN, InputClippings: [{ StartTimecode: '00:00:01:30' }] }]);
    const result = convertJobSettings(settings, { inputProbes: [probeOf({ fps: 60, fpsRational: '60/1' })] });
    // frame 30 @60fps = 0.5s (would be 1.0s footnote at assumed 30fps)
    expect(result.commands[0].command).toContain('-ss 00:00:01.500');
  });

  it('honors the embedded start timecode from the probe', () => {
    const settings = baseJob([
      {
        ...IN,
        TimecodeSource: 'EMBEDDED',
        InputClippings: [{ StartTimecode: '01:00:05:00' }],
      },
    ]);
    const result = convertJobSettings(settings, {
      inputProbes: [probeOf({ startTimecode: '01:00:00:00' })],
    });
    expect(result.commands[0].command).toContain('-ss 00:00:05.000');
    expect(result.warnings.some((warning) => warning.message.includes('assumed to be 00:00:00:00'))).toBe(false);
  });

  it('conforms mixed inputs to the follow-source specs before stitching', () => {
    const settings = baseJob([{ ...IN }, { ...IN, FileInput: 'b.mp4' }]);
    const result = convertJobSettings(settings, {
      inputProbes: [
        probeOf({}), // 1920x1080@30
        probeOf({ width: 1280, height: 720, fps: 25, fpsRational: '25/1' }, [
          { index: 0, codec: 'aac', channels: 1, channelLayout: 'mono', sampleRate: 44100, language: null },
        ]),
      ],
    });
    const filterComplex = result.commands[0].args[result.commands[0].args.indexOf('-filter_complex') + 1];
    expect(filterComplex).toContain('scale=1920:1080:force_original_aspect_ratio=decrease');
    expect(filterComplex).toContain('fps=30/1');
    expect(filterComplex).toContain('aresample=48000');
    expect(filterComplex).toContain('channel_layouts=stereo');
    expect(result.warnings.some((warning) => warning.message.includes('conformed to 1920x1080'))).toBe(true);
    // first input matches the target -> no fps filter before its concat leg
    expect(filterComplex.match(/fps=30\/1/g)).toHaveLength(1);
  });

  it('inserts silence for a probed input without audio', () => {
    const settings = baseJob([{ ...IN }, { ...IN, FileInput: 'b.mp4' }]);
    const result = convertJobSettings(settings, {
      inputProbes: [probeOf({}), probeOf({}, [])],
    });
    expect(result.commands[0].command).toContain('anullsrc=r=48000:cl=stereo');
    expect(result.warnings.some((warning) => warning.message.includes('silence inserted'))).toBe(true);
  });

  it('inserts silence for a single probed input without audio (MediaConvert pads silence, not drop)', () => {
    const settings = baseJob([{ ...IN }]);
    const result = convertJobSettings(settings, { inputProbes: [probeOf({}, [])] });
    // the requested audio track is satisfied with a silent lavfi source, not dropped
    expect(result.commands[0].command).toContain('anullsrc=r=48000:cl=stereo');
    expect(result.commands[0].command).toContain('-c:a');
    expect(result.commands[0].command).toContain('1:a:0');
    expect(result.commands[0].command).not.toContain('0:a'); // never maps the (absent) source audio
    expect(result.warnings.some((warning) => warning.message.includes('silence inserted'))).toBe(true);
  });

  it('skips tone mapping for probed SDR sources on FORCE_709', () => {
    const settings = baseJob([{ ...IN }]);
    const output = settings.OutputGroups![0].Outputs![0] as Record<string, any>;
    output.VideoDescription.VideoPreprocessors = { ColorCorrector: { ColorSpaceConversion: 'FORCE_709' } };
    const sdrResult = convertJobSettings(settings, { inputProbes: [probeOf({ colorTrc: 'bt601' })] });
    expect(sdrResult.commands[0].command).not.toContain('tonemap');
    const hdrResult = convertJobSettings(settings, { inputProbes: [probeOf({ colorTrc: 'smpte2084' })] });
    expect(hdrResult.commands[0].command).toContain('tonemap');
    const unknownResult = convertJobSettings(settings);
    expect(unknownResult.commands[0].command).toContain('tonemap');
  });
});

// --------------------------------------------------- real ffmpeg execution
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

describe.skipIf(!hasFfmpeg)('probe + mixed-spec stitch executes on real ffmpeg', () => {
  let work: string;
  let fileA: string;
  let fileB: string;

  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), 'mc2ff-probe-'));
    fileA = join(work, 'a.mp4');
    fileB = join(work, 'b.mp4');
    // A: 640x360 @30, 48 kHz stereo. B: 320x180 @25, 44.1 kHz mono, no... with audio.
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=640x360:rate=30:duration=2',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000:duration=2',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-c:a',
        'aac',
        '-ar',
        '48000',
        '-shortest',
        fileA,
      ],
      { stdio: 'pipe' },
    );
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=320x180:rate=25:duration=1',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=880:sample_rate=44100:duration=1',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-c:a',
        'aac',
        '-ar',
        '44100',
        '-ac',
        '1',
        '-shortest',
        fileB,
      ],
      { stdio: 'pipe' },
    );
  }, 120_000);

  it('probes real files and the conformed stitch runs end-to-end', async () => {
    const probeA = await probeFile(fileA);
    const probeB = await probeFile(fileB);
    expect(probeA.video?.width).toBe(640);
    expect(probeA.video?.fps).toBe(30);
    expect(probeB.audio[0].sampleRate).toBe(44100);

    const settings = baseJob([{ ...IN }, { ...IN, FileInput: 'b' }]);
    const result = convertJobSettings(settings, {
      inputProbes: [probeA, probeB],
      inputOverrides: [fileA, fileB],
      destinationDir: work,
    });
    execFileSync(result.commands[0].args[0], result.commands[0].args.slice(1), { stdio: 'pipe', timeout: 120_000 });

    const outputProbe = await probeFile(join(work, 'probe.mp4'));
    expect(outputProbe.video?.width).toBe(640);
    expect(outputProbe.video?.fps).toBe(30);
    expect(outputProbe.audio[0].sampleRate).toBe(48000);
    expect(outputProbe.duration).toBeGreaterThan(2.5);
    expect(outputProbe.duration).toBeLessThan(3.5);
  }, 120_000);
});

// ---- binary colr atom fallback (nclc / nclx) ----------------------------
// Some QuickTime sources carry colour only in an Apple `nclc`/`nclx` colr box
// that ffprobe leaves null in -show_streams/-show_frames (older ffprobe never
// parsed nclc; current ffmpeg ProRes no longer even writes one). When all three
// stream/frame colour fields are absent, parseProbe must read the colr atom
// binary from the container. We synthesise a minimal `moov > colr` MOV so the
// test exercises that fallback directly and stays independent of whatever the
// local ffmpeg encoder/ffprobe version happens to emit.
describe('parseProbe binary colr atom fallback', () => {
  const work = mkdtempSync(join(tmpdir(), 'mc2ff-colr-'));

  // ISO/H.273 codes: 1 = bt709, 6 = smpte170m
  function writeColrMov(name: string, primaries: number, trc: number, matrix: number): string {
    const colr = Buffer.alloc(18);
    colr.writeUInt32BE(18, 0); // box size
    colr.write('colr', 4, 'ascii');
    colr.write('nclc', 8, 'ascii'); // Apple nclc colour type
    colr.writeUInt16BE(primaries, 12);
    colr.writeUInt16BE(trc, 14);
    colr.writeUInt16BE(matrix, 16);
    const moov = Buffer.alloc(8);
    moov.writeUInt32BE(8 + colr.length, 0);
    moov.write('moov', 4, 'ascii');
    const file = join(work, name);
    writeFileSync(file, Buffer.concat([moov, colr]));
    return file;
  }

  // a video stream with NO colour fields → parseProbe opens the binary fallback
  const colourlessVideo = (codec: string, width: number, height: number) => ({
    streams: [{ codec_type: 'video', codec_name: codec, width, height }],
  });

  it('reads smpte170m from nclc colr atom when ffprobe stream fields are absent', () => {
    const file = writeColrMov('smpte170m.mov', 6, 6, 6);
    const result = parseProbe(colourlessVideo('prores', 320, 240), file);
    expect(result.video?.colorPrimaries).toBe('smpte170m');
    expect(result.video?.colorTrc).toBe('smpte170m');
    expect(result.video?.colorSpace).toBe('smpte170m');
  });

  it('reads bt709 from nclc colr atom', () => {
    const file = writeColrMov('bt709.mov', 1, 1, 1);
    const result = parseProbe(colourlessVideo('prores', 1920, 1080), file);
    expect(result.video?.colorPrimaries).toBe('bt709');
    expect(result.video?.colorTrc).toBe('bt709');
    expect(result.video?.colorSpace).toBe('bt709');
  });

  it('does not crash for files without a colr atom', () => {
    const file = join(work, 'nocolr.mp4');
    writeFileSync(file, Buffer.from('not a real container with no colr box'));
    const result = parseProbe(colourlessVideo('h264', 640, 360), file);
    expect(result.video).toBeDefined();
    expect(result.video?.colorPrimaries).toBeNull(); // safe default downstream
  });
});
