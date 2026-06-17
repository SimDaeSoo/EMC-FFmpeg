/**
 * Regressions found by comparing real MediaConvert jobs (compare/ harness).
 */
import type { JobSettings } from '@aws-sdk/client-mediaconvert';
import type { InputProbe } from '@index';
import { convertJobSettings } from '@index';
import { describe, expect, it } from 'vitest';

const IN = (over: object = {}) => ({
  FileInput: 'a.mov',
  TimecodeSource: 'ZEROBASED',
  AudioSelectors: { A1: { DefaultSelection: 'DEFAULT' } },
  ...over,
});

describe('pass-1 commands carry only the chains their streams consume', () => {
  // real case 1779951371020-c96e0a: 2-pass + loudnorm -> pass1 had an
  // unconnected [anormN] output and ffmpeg aborted.
  const settings = {
    Inputs: [IN()],
    OutputGroups: [
      {
        OutputGroupSettings: { Type: 'FILE_GROUP_SETTINGS', FileGroupSettings: { Destination: 's3://x/o/v' } },
        Outputs: [
          {
            ContainerSettings: { Container: 'MP4' },
            VideoDescription: {
              Width: 640,
              Height: 360,
              CodecSettings: {
                Codec: 'H_264',
                H264Settings: { RateControlMode: 'CBR', Bitrate: 1000000, QualityTuningLevel: 'MULTI_PASS_HQ' },
              },
            },
            AudioDescriptions: [
              {
                AudioSourceName: 'A1',
                AudioNormalizationSettings: { AlgorithmControl: 'CORRECT_AUDIO', TargetLkfs: -24 },
                CodecSettings: { Codec: 'AAC', AacSettings: { Bitrate: 128000, CodingMode: 'CODING_MODE_2_0', SampleRate: 48000 } },
              },
            ],
          },
        ],
      },
    ],
  } as unknown as JobSettings;

  it('pass1 has no loudnorm chain; pass2 keeps it', () => {
    const result = convertJobSettings(settings);
    expect(result.commands).toHaveLength(2);
    const pass1Command = result.commands[0].command;
    const pass2Command = result.commands[1].command;
    expect(pass1Command).not.toContain('loudnorm');
    expect(pass1Command).not.toContain('anorm');
    expect(pass2Command).toContain('loudnorm=I=-24');
  });
});

describe('audio-only multi-input jobs reference no video streams', () => {
  // real case 1780624467141-sunofj: RAW/WAV stitching job failed with
  // "Stream specifier ':v:0' matches no streams" from the unused video concat.
  const settings = {
    Inputs: [IN(), IN({ FileInput: 'b.mov' })],
    OutputGroups: [
      {
        OutputGroupSettings: { Type: 'FILE_GROUP_SETTINGS', FileGroupSettings: { Destination: 's3://x/o/a' } },
        Outputs: [
          {
            ContainerSettings: { Container: 'RAW' },
            AudioDescriptions: [
              {
                AudioSourceName: 'A1',
                CodecSettings: { Codec: 'WAV', WavSettings: { BitDepth: 24, Channels: 2, SampleRate: 48000 } },
              },
            ],
          },
        ],
      },
    ],
  } as unknown as JobSettings;

  it('drops the video concat from filter_complex entirely', () => {
    const result = convertJobSettings(settings);
    const command = result.commands[0].command;
    expect(command).not.toContain(':v:0');
    expect(command).not.toContain('v=1:a=0');
    expect(command).toContain('concat=n=2:v=0:a=1');
    expect(command).toContain('.wav');
  });
});

describe('h264 always pins a profile-compatible pix_fmt', () => {
  // real case 1779348131953-3f4jv2: ProRes 4:2:2 source + -profile:v main
  // -> "main profile doesn't support 4:2:2", encoder failed to open.
  const job = (profile?: string): JobSettings =>
    ({
      Inputs: [IN()],
      OutputGroups: [
        {
          OutputGroupSettings: { Type: 'FILE_GROUP_SETTINGS', FileGroupSettings: { Destination: 's3://x/o/v' } },
          Outputs: [
            {
              ContainerSettings: { Container: 'MP4' },
              VideoDescription: {
                CodecSettings: {
                  Codec: 'H_264',
                  H264Settings: {
                    RateControlMode: 'QVBR',
                    QvbrSettings: { QvbrQualityLevel: 7 },
                    MaxBitrate: 2000000,
                    ...(profile ? { CodecProfile: profile } : {}),
                  },
                },
              },
            },
          ],
        },
      ],
    }) as unknown as JobSettings;

  it.each([
    [undefined, 'yuv420p'],
    ['MAIN', 'yuv420p'],
    ['HIGH', 'yuv420p'],
    ['HIGH_10BIT', 'yuv420p10le'],
  ])('profile %s -> pix_fmt %s', (profile, pixFmt) => {
    const result = convertJobSettings(job(profile as string | undefined));
    expect(result.commands[0].command).toContain(`-pix_fmt:v ${pixFmt}`);
  });
});

describe('interlaced output keeps the source frame rate', () => {
  // real cases r5wvhx (ProRes) / lws0jn (XDCAM MXF): tinterlace weave halved
  // 29.97p -> 14.985i; MXF then rejected "frame rate 12/1".
  const settings = {
    Inputs: [IN()],
    OutputGroups: [
      {
        OutputGroupSettings: { Type: 'FILE_GROUP_SETTINGS', FileGroupSettings: { Destination: 's3://x/o/v' } },
        Outputs: [
          {
            ContainerSettings: { Container: 'MOV' },
            VideoDescription: {
              Width: 1920,
              Height: 1080,
              CodecSettings: {
                Codec: 'PRORES',
                ProresSettings: {
                  CodecProfile: 'APPLE_PRORES_422_HQ',
                  InterlaceMode: 'TOP_FIELD',
                  FramerateControl: 'SPECIFIED',
                  FramerateNumerator: 30000,
                  FramerateDenominator: 1001,
                },
              },
            },
          },
        ],
      },
    ],
  } as unknown as JobSettings;

  it('emits field flags without the rate-halving tinterlace weave', () => {
    const result = convertJobSettings(settings);
    const command = result.commands[0].command;
    expect(command).not.toContain('tinterlace');
    expect(command).toContain('setfield=tff');
    // ProRes is frame-based: +ildct+ilme are MPEG-style field DCT flags that
    // cause comb artifacts on thin horizontal edges (text outlines) when
    // applied to a frame-coded codec. ProRes signals interlacing via container
    // field-order flags (-top:v 1) only, so these flags must NOT be emitted.
    expect(command).not.toContain('+ildct+ilme');
    expect(command).toContain('-top:v');
    expect(command).toContain('fps=30000/1001');
  });
});

describe('measured input loudness switches loudnorm to linear mode', () => {
  const probe = (audioLoudness: InputProbe['audioLoudness']): InputProbe => ({
    url: 'x',
    container: 'mov',
    duration: 60,
    video: {
      width: 1920,
      height: 1080,
      fps: 29.97,
      fpsRational: '30000/1001',
      sar: null,
      codec: 'prores',
      pixFmt: 'yuv422p10le',
      colorPrimaries: 'bt709',
      colorTrc: 'bt709',
      colorSpace: 'bt709',
      colorRange: 'tv',
      fieldOrder: 'progressive',
      startTimecode: null,
      rotation: null,
    },
    audio: [{ index: 0, codec: 'pcm_s16le', channels: 2, channelLayout: 'stereo', sampleRate: 48000, language: null }],
    subtitles: [],
    audioLoudness,
    raw: {},
  });

  const settings = {
    Inputs: [IN()],
    OutputGroups: [
      {
        OutputGroupSettings: { Type: 'FILE_GROUP_SETTINGS', FileGroupSettings: { Destination: 's3://x/o/v' } },
        Outputs: [
          {
            ContainerSettings: { Container: 'MOV' },
            AudioDescriptions: [
              {
                AudioSourceName: 'A1',
                AudioNormalizationSettings: { AlgorithmControl: 'CORRECT_AUDIO', TargetLkfs: -24, TruePeakLimiterThreshold: -1 },
                CodecSettings: { Codec: 'WAV', WavSettings: { BitDepth: 24, Channels: 2, SampleRate: 48000 } },
              },
            ],
          },
        ],
      },
    ],
  } as unknown as JobSettings;

  it('uses measured_* + linear=true when measurement exists', () => {
    const result = convertJobSettings(settings, {
      inputProbes: [probe({ inputI: -30.2, inputTP: -8.1, inputLRA: 9.4, inputThresh: -40.6 })],
    });
    const command = result.commands[0].command;
    // LRA target is raised above the measured LRA: loudnorm would otherwise
    // silently fall back to dynamic mode (real case g1pfup: measured 16.9).
    expect(command).toContain(
      'loudnorm=I=-24:TP=-1:LRA=11:measured_I=-30.2:measured_TP=-8.1:measured_LRA=9.4:measured_thresh=-40.6:linear=true',
    );
  });

  it('raises the LRA target above large measured LRA values', () => {
    const result = convertJobSettings(settings, {
      inputProbes: [probe({ inputI: -14.07, inputTP: -3.38, inputLRA: 16.9, inputThresh: -28.14 })],
    });
    expect(result.commands[0].command).toContain(':LRA=18:measured_I=');
    expect(result.commands[0].command).toContain('measured_LRA=16.9');
    expect(result.commands[0].command).toContain('linear=true');
  });

  it('FieldEncoding is ignored for progressive output (real case g1pfup)', () => {
    const progressiveJob = {
      Inputs: [IN()],
      OutputGroups: [
        {
          OutputGroupSettings: { Type: 'FILE_GROUP_SETTINGS', FileGroupSettings: { Destination: 's3://x/o/v' } },
          Outputs: [
            {
              ContainerSettings: { Container: 'MP4' },
              VideoDescription: {
                CodecSettings: {
                  Codec: 'H_264',
                  H264Settings: { RateControlMode: 'CBR', Bitrate: 1000000, InterlaceMode: 'PROGRESSIVE', FieldEncoding: 'PAFF' },
                },
              },
            },
          ],
        },
      ],
    } as unknown as JobSettings;
    const result = convertJobSettings(progressiveJob);
    expect(result.commands[0].command).not.toContain('interlaced=1');
    const topFieldJob = JSON.parse(JSON.stringify(progressiveJob)) as Record<string, never>;
    (topFieldJob as any).OutputGroups[0].Outputs[0].VideoDescription.CodecSettings.H264Settings.InterlaceMode = 'TOP_FIELD';
    const topFieldResult = convertJobSettings(topFieldJob as unknown as JobSettings);
    expect(topFieldResult.commands[0].command).toContain('interlaced=1');
  });

  it('falls back to dynamic loudnorm without measurement', () => {
    const result = convertJobSettings(settings, { inputProbes: [probe(null)] });
    const command = result.commands[0].command;
    expect(command).toContain('loudnorm=I=-24:TP=-1');
    expect(command).not.toContain('linear=true');
  });
});

describe('color matrix (colorspace) inference from primaries when source has no matrix tag', () => {
  // real case 1781176092054-0ktijg: source INT-221121-03.mov has smpte170m
  // primaries/trc in its QuickTime colr atom but no matrix field. ffprobe
  // returns colorSpace=null. Our fallback used to be bt709 unconditionally.
  // MediaConvert FOLLOW reads the primaries and infers smpte170m (BT.601)
  // matrix, producing SD (6-1-6) vs our bt709 SD (6-1-1) in QuickTime Finder.
  // Fix: infer matrix from primaries in video.ts and pin it via setparams in
  // the filter chain (inputs.ts) so prores_ks reads it from frame side data.

  const makeProbe = (colorPrimaries: string, colorTrc: string, colorSpace: string | null): InputProbe => ({
    url: 'x',
    container: 'mov',
    duration: 60,
    video: {
      width: 1920,
      height: 1080,
      fps: 29.97,
      fpsRational: '30000/1001',
      sar: null,
      codec: 'prores',
      pixFmt: 'yuv422p10le',
      colorPrimaries,
      colorTrc,
      colorSpace,
      colorRange: 'tv',
      fieldOrder: 'progressive',
      startTimecode: null,
      rotation: null,
    },
    audio: [],
    subtitles: [],
    audioLoudness: null,
    raw: {},
  });

  const proresJob = {
    Inputs: [IN()],
    OutputGroups: [
      {
        OutputGroupSettings: { Type: 'FILE_GROUP_SETTINGS', FileGroupSettings: { Destination: 's3://x/o/v' } },
        Outputs: [
          {
            ContainerSettings: { Container: 'MOV' },
            VideoDescription: {
              CodecSettings: { Codec: 'PRORES', ProresSettings: { CodecProfile: 'APPLE_PRORES_422_HQ' } },
            },
          },
        ],
      },
    ],
  } as unknown as JobSettings;

  it('smpte170m primaries + null matrix → infers smpte170m output tag', () => {
    const result = convertJobSettings(proresJob, {
      inputProbes: [makeProbe('smpte170m', 'smpte170m', null)],
    });
    const command = result.commands[0].command;
    expect(command).toContain('-colorspace:v smpte170m');
    expect(command).not.toContain('-colorspace:v bt709');
  });

  it('smpte170m primaries + null matrix → setparams pins matrix in filter chain', () => {
    const result = convertJobSettings(proresJob, {
      inputProbes: [makeProbe('smpte170m', 'smpte170m', null)],
    });
    const command = result.commands[0].command;
    expect(command).toContain('setparams=colorspace=smpte170m');
  });

  it('bt470bg primaries + null matrix → infers smpte170m (BT.601)', () => {
    const result = convertJobSettings(proresJob, {
      inputProbes: [makeProbe('bt470bg', 'bt470bg', null)],
    });
    expect(result.commands[0].command).toContain('-colorspace:v smpte170m');
  });

  it('bt709 primaries + null matrix → bt709, matrix pinned on the filter chain', () => {
    const result = convertJobSettings(proresJob, {
      inputProbes: [makeProbe('bt709', 'bt709', null)],
    });
    const command = result.commands[0].command;
    expect(command).toContain('-colorspace:v bt709');
    // setparams=colorspace=bt709 IS required: concat / some scale paths drop the
    // matrix tag, so the frame reaches the encoder as colorspace=unknown. With
    // `-colorspace:v bt709` the encoder then auto-converts the untagged frame
    // (assumed bt601) to bt709, shifting luma whole-frame (real job y1qwql:
    // YAVG 136→125). Pinning the frame matrix to bt709 prevents the conversion.
    expect(command).toContain('setparams=colorspace=bt709');
  });

  it('bt2020 primaries + null matrix → infers bt2020nc', () => {
    const result = convertJobSettings(proresJob, {
      inputProbes: [makeProbe('bt2020', 'smpte2084', null)],
    });
    expect(result.commands[0].command).toContain('-colorspace:v bt2020nc');
  });

  it('explicit smpte170m matrix tag → setparams added to prevent encoder matrix conversion', () => {
    const result = convertJobSettings(proresJob, {
      inputProbes: [makeProbe('smpte170m', 'smpte170m', 'smpte170m')],
    });
    const command = result.commands[0].command;
    expect(command).toContain('-colorspace:v smpte170m');
    // setparams=colorspace=X is intentionally added on the output filter chain for any
    // non-bt709 colorspace so that encoders like prores_ks do NOT perform a YUV matrix
    // conversion (MC only retags; it does not convert pixels).
    expect(command).toContain('setparams=colorspace=smpte170m');
  });
});

describe('output is pinned to limited (tv) range to match MediaConvert', () => {
  // real cluster 3lubw8 / txosqw / y1qwql / btlhvn: production H.264 inputs
  // carry an UNSPECIFIED color_range. The input-side setrange=limited fix only
  // fires on an explicit `pc` tag, so the range slipped through and libx264
  // emitted the output as full range (pc → yuvj420p) while MediaConvert writes
  // limited (tv → yuv420p). The tag mismatch shifts luma across the whole frame
  // (Y MAE 6–16, ~90% of pixels). Fix: always pin -color_range:v tv on the
  // INSERT colour path (retag only; pixel values unchanged).
  const h264Job = {
    Inputs: [IN()],
    OutputGroups: [
      {
        OutputGroupSettings: { Type: 'FILE_GROUP_SETTINGS', FileGroupSettings: { Destination: 's3://x/o/v' } },
        Outputs: [
          {
            ContainerSettings: { Container: 'MP4' },
            VideoDescription: {
              Width: 1920,
              Height: 1080,
              CodecSettings: { Codec: 'H_264', H264Settings: { RateControlMode: 'CBR', Bitrate: 8000000 } },
            },
          },
        ],
      },
    ],
  } as unknown as JobSettings;

  const probeRange = (colorRange: string | null): InputProbe => ({
    url: 'x',
    container: 'mov',
    duration: 60,
    video: {
      width: 1920,
      height: 1080,
      fps: 29.97,
      fpsRational: '30000/1001',
      sar: null,
      codec: 'h264',
      pixFmt: 'yuv420p',
      colorPrimaries: null,
      colorTrc: null,
      colorSpace: null,
      colorRange,
      fieldOrder: 'progressive',
      startTimecode: null,
      rotation: null,
    },
    audio: [],
    subtitles: [],
    audioLoudness: null,
    raw: {},
  });

  it.each([
    ['unspecified-range input', null],
    ['full-range input', 'pc'],
    ['limited-range input', 'tv'],
  ])('untagged-matrix source (%s) → output forced FULLY UNSPECIFIED to match MC', (_label, colorRange) => {
    // real case 3lubw8: ColorMetadata=INSERT + fully untagged source. MC copies
    // the source tags (none) → fully untagged output. We must mirror that and
    // explicitly strip every colour field: a leftover tag (fabricated bt709, or
    // bt709 leaked from the logo overlay's out_color_matrix, or a libx264 range
    // tag) makes QuickTime/ColorSync colour-manage ours but not MC's untagged
    // output → visible shift (skin ff=#DB774C vs mc=#E57E4C) despite matching pixels.
    const command = convertJobSettings(h264Job, { inputProbes: [probeRange(colorRange as string | null)] }).commands.at(-1)!.command;
    expect(command).toContain('-color_range:v unspecified');
    expect(command).toContain('-colorspace:v unspecified');
    expect(command).toContain('-color_primaries:v unspecified');
    expect(command).not.toContain('-colorspace:v bt709');
    expect(command).not.toContain('-color_range:v tv');
    // The encoder flags above are NOT sufficient: `unspecified` (enum 2) is
    // indistinguishable from the default, so ffmpeg copies the filtergraph
    // frame's colour props into the VUI. When the logo overlay stamped bt709/tv
    // (real 3lubw8 output came out color_space=bt709/range=tv DESPITE these
    // flags), the only reliable strip is resetting the frame metadata itself at
    // the end of the chain. Lock that in.
    expect(command).toContain('setparams=color_primaries=unknown:color_trc=unknown:colorspace=unknown:range=tv');
  });

  it('untagged-range source → input pinned to limited (tv) so swscale cannot expand range', () => {
    // real case 3lubw8 follow-up: even after the metadata tags matched (both
    // untagged), the production ff output still differed from MC because some
    // ffmpeg builds GUESS an untagged source as full range and expand
    // limited->full in the scale filter (ff shadows YLOW 77->61 / YAVG 156->146
    // vs MC's preserved Y 12-241). Pin the untagged input to limited up front so
    // the sample range is preserved deterministically, matching MC.
    const command = convertJobSettings(h264Job, { inputProbes: [probeRange(null)] }).commands.at(-1)!.command;
    expect(command).toContain('setparams=range=tv');
  });

  it('full-range (pc) source → re-tagged limited, NOT double-pinned', () => {
    const command = convertJobSettings(h264Job, { inputProbes: [probeRange('pc')] }).commands.at(-1)!.command;
    expect(command).toContain('setrange=limited');
    // the untagged-default pin must not also fire for an explicitly pc-tagged source
    expect(command).not.toContain('setparams=range=tv');
  });

  it('tagged source → matrix/primaries propagated (not dropped)', () => {
    const taggedProbe: InputProbe = {
      url: 'x',
      container: 'mov',
      duration: 60,
      video: {
        width: 1920,
        height: 1080,
        fps: 29.97,
        fpsRational: '30000/1001',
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
      },
      audio: [],
      subtitles: [],
      audioLoudness: null,
      raw: {},
    };
    const command = convertJobSettings(h264Job, { inputProbes: [taggedProbe] }).commands.at(-1)!.command;
    expect(command).toContain('-colorspace:v bt709');
    expect(command).toContain('-color_primaries:v bt709');
  });

  it('FRAME_CAPTURE (mjpeg) output is NOT pinned to tv range (JPEG needs full range)', () => {
    // real case 1780293271580-r9rrsj: -color_range:v tv on the mjpeg thumbnail
    // encoder → "Non full-range YUV is non-standard", ff_frame_thread_encoder_init
    // failed, cmd exited 234. mjpeg/png must keep full range.
    const captureJob = {
      Inputs: [IN()],
      OutputGroups: [
        {
          OutputGroupSettings: { Type: 'FILE_GROUP_SETTINGS', FileGroupSettings: { Destination: 's3://x/o/t' } },
          Outputs: [
            {
              ContainerSettings: { Container: 'RAW' },
              VideoDescription: {
                Width: 1920,
                Height: 1080,
                CodecSettings: {
                  Codec: 'FRAME_CAPTURE',
                  FrameCaptureSettings: { FramerateNumerator: 64, FramerateDenominator: 184, MaxCaptures: 64, Quality: 80 },
                },
              },
            },
          ],
        },
      ],
    } as unknown as JobSettings;
    const result = convertJobSettings(captureJob, { inputProbes: [probeRange('tv')] });
    const command = result.commands[0].command;
    expect(command).toContain('-c:v mjpeg');
    expect(command).not.toContain('-color_range:v tv');
  });

  it('IGNORE strips colour metadata and does not pin tv range', () => {
    const ignoreJob = {
      Inputs: [IN()],
      OutputGroups: [
        {
          OutputGroupSettings: { Type: 'FILE_GROUP_SETTINGS', FileGroupSettings: { Destination: 's3://x/o/v' } },
          Outputs: [
            {
              ContainerSettings: { Container: 'MP4' },
              VideoDescription: {
                Width: 1920,
                Height: 1080,
                ColorMetadata: 'IGNORE',
                CodecSettings: { Codec: 'H_264', H264Settings: { RateControlMode: 'CBR', Bitrate: 8000000 } },
              },
            },
          ],
        },
      ],
    } as unknown as JobSettings;
    const result = convertJobSettings(ignoreJob, { inputProbes: [probeRange(null)] });
    const command = result.commands.at(-1)!.command;
    expect(command).not.toContain('-color_range:v tv');
    // IGNORE strips the MATRIX/primaries/trc so the logo overlay's bt709 stamp
    // cannot leak into the VUI. RANGE stays at the source range (tv here, no
    // SampleRange) rather than unspecified, so the encoder-feed swscale cannot
    // expand the limited samples to full.
    expect(command).toContain('setparams=color_primaries=unknown:color_trc=unknown:colorspace=unknown:range=tv');
  });
});
