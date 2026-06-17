/**
 * Video codec dispatch + per-codec mapping tests.
 */
import type { JobSettings, VideoCodecSettings, VideoDescription } from '@aws-sdk/client-mediaconvert';
import { buildVideoCodec, type VideoCodecOut } from '@build/codecs/video/index';
import { CommandBuilder, JobContext, resolveOptions } from '@build/context';
import { SourcePlan } from '@build/inputs';
import { convertJobSettings } from '@index';
import type { ConversionWarning } from '@types';
import { describe, expect, it } from 'vitest';

// ---- helpers ---------------------------------------------------------------

type RunResult = VideoCodecOut & { warnings: ConversionWarning[] };

/** Run buildVideoCodec with a minimal context/source. */
function run(codecSettings: VideoCodecSettings, videoDescription: VideoDescription = {}): RunResult {
  const settings: JobSettings = { Inputs: [{ FileInput: 'in.mp4' }] };
  const jobContext = new JobContext(settings, resolveOptions());
  const builder = new CommandBuilder(jobContext);
  const source = new SourcePlan(jobContext, builder, settings.Inputs ?? []);
  const codecOutput = buildVideoCodec(codecSettings, videoDescription, jobContext, source, 'uid0', 'V.CodecSettings');
  return Object.assign(codecOutput, { warnings: jobContext.warnings });
}

/** Map of codecArgs -> object for easy lookup; collapses suffixed keys. */
function argMap(codecOutput: VideoCodecOut): Record<string, string | null> {
  const argsByKey: Record<string, string | null> = {};
  for (const [key, value] of codecOutput.codecArgs) argsByKey[key] = value;
  return argsByKey;
}

/** Build a one-output FILE_GROUP job around the given codec settings. */
function fileJob(codecSettings: VideoCodecSettings): JobSettings {
  return {
    Inputs: [{ FileInput: 'in.mp4' }],
    OutputGroups: [
      {
        OutputGroupSettings: {
          Type: 'FILE_GROUP_SETTINGS',
          FileGroupSettings: { Destination: 's3://b/out' },
        },
        Outputs: [
          {
            ContainerSettings: { Container: 'MP4' },
            VideoDescription: { CodecSettings: codecSettings },
          },
        ],
      },
    ],
  };
}

// ---- dispatch --------------------------------------------------------------

describe('codec dispatch', () => {
  it('H_264 -> libx264', () => {
    expect(argMap(run({ Codec: 'H_264', H264Settings: {} }))['c:v']).toBe('libx264');
  });
  it('H_265 -> libx265', () => {
    expect(argMap(run({ Codec: 'H_265', H265Settings: {} }))['c:v']).toBe('libx265');
  });
  it('MPEG2 -> mpeg2video', () => {
    expect(argMap(run({ Codec: 'MPEG2', Mpeg2Settings: {} }))['c:v']).toBe('mpeg2video');
  });
  it('PRORES -> prores_ks', () => {
    expect(argMap(run({ Codec: 'PRORES', ProresSettings: {} }))['c:v']).toBe('prores_ks');
  });
  it('AV1 -> libsvtav1', () => {
    expect(argMap(run({ Codec: 'AV1', Av1Settings: {} }))['c:v']).toBe('libsvtav1');
  });
  it('AVC_INTRA -> libx264', () => {
    expect(argMap(run({ Codec: 'AVC_INTRA', AvcIntraSettings: { AvcIntraClass: 'CLASS_100' } }))['c:v']).toBe('libx264');
  });
  it('VP8 -> libvpx', () => {
    expect(argMap(run({ Codec: 'VP8', Vp8Settings: {} }))['c:v']).toBe('libvpx');
  });
  it('VP9 -> libvpx-vp9', () => {
    expect(argMap(run({ Codec: 'VP9', Vp9Settings: {} }))['c:v']).toBe('libvpx-vp9');
  });
  it('VC3 -> dnxhd', () => {
    expect(argMap(run({ Codec: 'VC3', Vc3Settings: { Vc3Class: 'CLASS_220_8BIT' } }))['c:v']).toBe('dnxhd');
  });
  it('XAVC -> libx264', () => {
    expect(argMap(run({ Codec: 'XAVC', XavcSettings: { Profile: 'XAVC_4K' } }))['c:v']).toBe('libx264');
  });
  it('UNCOMPRESSED I420 -> rawvideo yuv420p', () => {
    const argsByKey = argMap(run({ Codec: 'UNCOMPRESSED', UncompressedSettings: { Fourcc: 'I420' } }));
    expect(argsByKey['c:v']).toBe('rawvideo');
    expect(argsByKey['pix_fmt:v']).toBe('yuv420p');
  });
  it('UNCOMPRESSED I422 -> v210', () => {
    expect(argMap(run({ Codec: 'UNCOMPRESSED', UncompressedSettings: { Fourcc: 'I422' } }))['c:v']).toBe('v210');
  });
  it('GIF -> gif', () => {
    expect(argMap(run({ Codec: 'GIF', GifSettings: {} }))['c:v']).toBe('gif');
  });
  it('FRAME_CAPTURE -> mjpeg', () => {
    expect(argMap(run({ Codec: 'FRAME_CAPTURE', FrameCaptureSettings: {} }))['c:v']).toBe('mjpeg');
  });
  it('PASSTHROUGH -> copy', () => {
    expect(argMap(run({ Codec: 'PASSTHROUGH' }))['c:v']).toBe('copy');
  });
  it('falls back to libx264 when no codec settings', () => {
    const settings: JobSettings = { Inputs: [{ FileInput: 'in.mp4' }] };
    const jobContext = new JobContext(settings, resolveOptions());
    const builder = new CommandBuilder(jobContext);
    const source = new SourcePlan(jobContext, builder, settings.Inputs!);
    expect(argMap(buildVideoCodec(undefined, {}, jobContext, source, 'u', 'V'))['c:v']).toBe('libx264');
  });
  it('dispatches by present *Settings when Codec discriminator is absent', () => {
    expect(argMap(run({ H265Settings: {} }))['c:v']).toBe('libx265');
  });
});

// ---- H.264 rate control ----------------------------------------------------

describe('H.264 rate control', () => {
  it('CBR sets b:v, maxrate, bufsize and nal-hrd=cbr', () => {
    const codecOutput = run({ Codec: 'H_264', H264Settings: { RateControlMode: 'CBR', Bitrate: 4_000_000, HrdBufferSize: 8_000_000 } });
    const argsByKey = argMap(codecOutput);
    expect(argsByKey['b:v']).toBe('4000000');
    expect(argsByKey['maxrate:v']).toBe('4000000');
    expect(argsByKey['bufsize:v']).toBe('8000000');
    expect(argsByKey['x264-params:v']).toContain('nal-hrd=cbr');
  });
  it('VBR sets b:v only (no maxrate unless MaxBitrate given)', () => {
    const argsByKey = argMap(run({ Codec: 'H_264', H264Settings: { RateControlMode: 'VBR', Bitrate: 3_000_000 } }));
    expect(argsByKey['b:v']).toBe('3000000');
    expect(argsByKey['maxrate:v']).toBeUndefined();
  });
  it('QVBR maps QvbrQualityLevel to a -crf and omits b:v', () => {
    const argsByKey = argMap(run({ Codec: 'H_264', H264Settings: { RateControlMode: 'QVBR', QvbrSettings: { QvbrQualityLevel: 9 } } }));
    expect(argsByKey['crf:v']).toBeDefined();
    expect(Number(argsByKey['crf:v'])).toBeLessThan(20); // high quality
    expect(argsByKey['b:v']).toBeUndefined();
  });
  it('QVBR with MaxBitrate adds maxrate cap', () => {
    const argsByKey = argMap(
      run({ Codec: 'H_264', H264Settings: { RateControlMode: 'QVBR', QvbrSettings: { QvbrQualityLevel: 5 }, MaxBitrate: 6_000_000 } }),
    );
    expect(argsByKey['maxrate:v']).toBe('6000000');
  });
});

// ---- H.264 GOP / profile / features ---------------------------------------

describe('H.264 GOP and features', () => {
  it('GopSize FRAMES -> -g directly', () => {
    expect(argMap(run({ Codec: 'H_264', H264Settings: { GopSize: 60, GopSizeUnits: 'FRAMES' } }))['g:v']).toBe('60');
  });
  it('GopSize SECONDS -> round(fps*size) using SPECIFIED framerate', () => {
    const argsByKey = argMap(
      run({
        Codec: 'H_264',
        H264Settings: {
          GopSize: 2,
          GopSizeUnits: 'SECONDS',
          FramerateControl: 'SPECIFIED',
          FramerateNumerator: 30,
          FramerateDenominator: 1,
        },
      }),
    );
    expect(argsByKey['g:v']).toBe('60');
  });
  it('GopSize SECONDS without framerate warns a note and uses assumeFramerate', () => {
    const codecOutput = run({ Codec: 'H_264', H264Settings: { GopSize: 2, GopSizeUnits: 'SECONDS' } });
    expect(argMap(codecOutput)['g:v']).toBe('60'); // assumeFramerate default 30
    expect(codecOutput.warnings.some((warning) => warning.path.endsWith('.GopSize') && warning.code === 'note')).toBe(true);
  });
  it('profile HIGH_10BIT -> high10 + 10-bit pix_fmt', () => {
    const argsByKey = argMap(run({ Codec: 'H_264', H264Settings: { CodecProfile: 'HIGH_10BIT' } }));
    expect(argsByKey['profile:v']).toBe('high10');
    expect(argsByKey['pix_fmt:v']).toBe('yuv420p10le');
  });
  it('CABAC -> coder cabac; CAVLC -> coder cavlc', () => {
    expect(argMap(run({ Codec: 'H_264', H264Settings: { EntropyEncoding: 'CABAC' } }))['coder:v']).toBe('cabac');
    expect(argMap(run({ Codec: 'H_264', H264Settings: { EntropyEncoding: 'CAVLC' } }))['coder:v']).toBe('cavlc');
  });
  it('B-frames and reference frames map to bf/refs', () => {
    const argsByKey = argMap(run({ Codec: 'H_264', H264Settings: { NumberBFramesBetweenReferenceFrames: 3, NumberReferenceFrames: 4 } }));
    expect(argsByKey['bf:v']).toBe('3');
    expect(argsByKey['refs:v']).toBe('4');
  });
  it('CodecLevel LEVEL_4_1 -> -level 4.1', () => {
    expect(argMap(run({ Codec: 'H_264', H264Settings: { CodecLevel: 'LEVEL_4_1' } }))['level:v']).toBe('4.1');
  });
  it('SINGLE_PASS_HQ -> preset slow (single command)', () => {
    const codecOutput = run({ Codec: 'H_264', H264Settings: { QualityTuningLevel: 'SINGLE_PASS_HQ' } });
    expect(argMap(codecOutput)['preset:v']).toBe('slow');
    expect(codecOutput.twoPass).toBeUndefined();
  });
});

// ---- two-pass --------------------------------------------------------------

describe('two-pass encoding', () => {
  it('H.264 MULTI_PASS_HQ sets twoPass generic and yields pass1+pass2 commands', () => {
    const codecOutput = run({
      Codec: 'H_264',
      H264Settings: { QualityTuningLevel: 'MULTI_PASS_HQ', Bitrate: 5_000_000, RateControlMode: 'VBR' },
    });
    expect(codecOutput.twoPass).toEqual({ mode: 'generic', logId: 'uid0' });

    const result = convertJobSettings(
      fileJob({ Codec: 'H_264', H264Settings: { QualityTuningLevel: 'MULTI_PASS_HQ', Bitrate: 5_000_000, RateControlMode: 'VBR' } }),
    );
    expect(result.commands).toHaveLength(2);
    expect(result.commands[0].pass).toEqual({ num: 1, total: 2 });
    expect(result.commands[1].pass).toEqual({ num: 2, total: 2 });
    // pass args injected by the assembler
    expect(result.commands[0].args).toContain('-pass:v');
    expect(result.commands[0].args).toContain('1');
    expect(result.commands[1].args).toContain('2');
  });

  it('H.265 MULTI_PASS_HQ uses x265 two-pass mode (stats in x265-params)', () => {
    const codecOutput = run({ Codec: 'H_265', H265Settings: { QualityTuningLevel: 'MULTI_PASS_HQ' } });
    expect(codecOutput.twoPass?.mode).toBe('x265');

    const result = convertJobSettings(fileJob({ Codec: 'H_265', H265Settings: { QualityTuningLevel: 'MULTI_PASS_HQ' } }));
    expect(result.commands).toHaveLength(2);
    const command = result.commands[0].command;
    expect(command).toMatch(/pass=1/);
    expect(command).toMatch(/stats=/);
  });

  it('VP9 MULTI_PASS yields pass1+pass2 and quality best for HQ', () => {
    const result = convertJobSettings(fileJob({ Codec: 'VP9', Vp9Settings: { QualityTuningLevel: 'MULTI_PASS_HQ', Bitrate: 2_000_000 } }));
    expect(result.commands).toHaveLength(2);
    expect(result.commands[1].args).toContain('libvpx-vp9');
    expect(result.commands[1].command).toContain('-quality:v best');
  });

  it('MPEG2 MULTI_PASS yields two commands', () => {
    const result = convertJobSettings(
      fileJob({ Codec: 'MPEG2', Mpeg2Settings: { QualityTuningLevel: 'MULTI_PASS', Bitrate: 15_000_000 } }),
    );
    expect(result.commands).toHaveLength(2);
  });
});

// ---- H.265 -----------------------------------------------------------------

describe('H.265', () => {
  it('WriteMp4PackagingType HVC1 -> -tag:v hvc1', () => {
    expect(argMap(run({ Codec: 'H_265', H265Settings: { WriteMp4PackagingType: 'HVC1' } }))['tag:v']).toBe('hvc1');
  });
  it('CodecProfile MAIN10_MAIN -> profile main10 + 10-bit pix_fmt', () => {
    const argsByKey = argMap(run({ Codec: 'H_265', H265Settings: { CodecProfile: 'MAIN10_MAIN' } }));
    expect(argsByKey['profile:v']).toBe('main10');
    expect(argsByKey['pix_fmt:v']).toBe('yuv420p10le');
  });
  it('CBR uses x265 vbv-maxrate/bufsize and strict-cbr', () => {
    const argsByKey = argMap(run({ Codec: 'H_265', H265Settings: { RateControlMode: 'CBR', Bitrate: 4_000_000 } }));
    expect(argsByKey['x265-params:v']).toContain('strict-cbr=1');
    expect(argsByKey['x265-params:v']).toContain('vbv-maxrate=4000');
  });
  it('422 10-bit profile -> main422-10 + yuv422p10le', () => {
    const argsByKey = argMap(run({ Codec: 'H_265', H265Settings: { CodecProfile: 'MAIN_422_10BIT_MAIN' } }));
    expect(argsByKey['profile:v']).toBe('main422-10');
    expect(argsByKey['pix_fmt:v']).toBe('yuv422p10le');
  });
});

// ---- ProRes / AV1 / VC3 / XAVC / frame capture -----------------------------

describe('ProRes', () => {
  it('APPLE_PRORES_422_HQ -> profile 3 + 422 10-bit', () => {
    const argsByKey = argMap(run({ Codec: 'PRORES', ProresSettings: { CodecProfile: 'APPLE_PRORES_422_HQ' } }));
    expect(argsByKey['profile:v']).toBe('3');
    expect(argsByKey['pix_fmt:v']).toBe('yuv422p10le');
  });
  it('APPLE_PRORES_4444 -> profile 4 + 4:4:4 alpha pix_fmt', () => {
    const argsByKey = argMap(run({ Codec: 'PRORES', ProresSettings: { CodecProfile: 'APPLE_PRORES_4444' } }));
    expect(argsByKey['profile:v']).toBe('4');
    expect(argsByKey['pix_fmt:v']).toBe('yuva444p10le');
  });
  it('4444 + SUBSAMPLE_TO_422 downgrades pix_fmt to 4:2:2', () => {
    const argsByKey = argMap(
      run({ Codec: 'PRORES', ProresSettings: { CodecProfile: 'APPLE_PRORES_4444', ChromaSampling: 'SUBSAMPLE_TO_422' } }),
    );
    expect(argsByKey['pix_fmt:v']).toBe('yuv422p10le');
  });
});

describe('AV1', () => {
  it('FilmGrainSynthesis ENABLED -> svtav1-params film-grain', () => {
    const argsByKey = argMap(run({ Codec: 'AV1', Av1Settings: { FilmGrainSynthesis: 'ENABLED', QvbrSettings: { QvbrQualityLevel: 7 } } }));
    expect(argsByKey['svtav1-params:v']).toContain('film-grain=8');
  });
  it('BitDepth BIT_10 -> 10-bit pix_fmt and crf from QVBR', () => {
    const argsByKey = argMap(run({ Codec: 'AV1', Av1Settings: { BitDepth: 'BIT_10', QvbrSettings: { QvbrQualityLevel: 6 } } }));
    expect(argsByKey['pix_fmt:v']).toBe('yuv420p10le');
    expect(argsByKey['crf:v']).toBeDefined();
  });
  it('MaxBitrate warns partial and adds mbr', () => {
    const codecOutput = run({ Codec: 'AV1', Av1Settings: { MaxBitrate: 4_000_000, QvbrSettings: { QvbrQualityLevel: 6 } } });
    expect(argMap(codecOutput)['svtav1-params:v']).toContain('mbr=4000');
    expect(codecOutput.warnings.some((warning) => warning.path.endsWith('.MaxBitrate') && warning.code === 'partial')).toBe(true);
  });
});

describe('VC3 / XAVC / AVC-Intra', () => {
  it('VC3 CLASS_220_10BIT -> DNxHR HQX + 10-bit', () => {
    const argsByKey = argMap(run({ Codec: 'VC3', Vc3Settings: { Vc3Class: 'CLASS_220_10BIT' } }));
    expect(argsByKey['profile:v']).toBe('dnxhr_hqx');
    expect(argsByKey['pix_fmt:v']).toBe('yuv422p10le');
    expect(argsByKey['b:v']).toBeUndefined(); // DNxHR is profile-driven, not bitrate-table
  });
  it('XAVC HD_INTRA_CBG is all-intra (keyint=1) at the class bitrate', () => {
    const argsByKey = argMap(
      run({ Codec: 'XAVC', XavcSettings: { Profile: 'XAVC_HD_INTRA_CBG', XavcHdIntraCbgProfileSettings: { XavcClass: 'CLASS_100' } } }),
    );
    expect(argsByKey['x264-params:v']).toContain('keyint=1');
    expect(argsByKey['b:v']).toBe('100000000');
    expect(argsByKey['profile:v']).toBe('high422');
  });
  it('XAVC_4K long-GOP MULTI_PASS_HQ produces two commands', () => {
    const result = convertJobSettings(
      fileJob({
        Codec: 'XAVC',
        XavcSettings: {
          Profile: 'XAVC_4K',
          Xavc4kProfileSettings: { BitrateClass: 'BITRATE_CLASS_140', QualityTuningLevel: 'MULTI_PASS_HQ' },
        },
      }),
    );
    expect(result.commands).toHaveLength(2);
  });
  it('XAVC long-GOP console defaults: HIGH_422, slices 8/4, b-pyramid none', () => {
    const uhd = argMap(run({ Codec: 'XAVC', XavcSettings: { Profile: 'XAVC_4K' } }));
    expect(uhd['profile:v']).toBe('high422');
    expect(uhd['pix_fmt:v']).toBe('yuv422p10le');
    expect(uhd['slices:v']).toBe('8');
    expect(uhd['x264-params:v']).toContain('b-pyramid=none');
    const hd = argMap(run({ Codec: 'XAVC', XavcSettings: { Profile: 'XAVC_HD' } }));
    expect(hd['slices:v']).toBe('4');
    // explicit ENABLED still wins
    const en = argMap(run({ Codec: 'XAVC', XavcSettings: { Profile: 'XAVC_4K', Xavc4kProfileSettings: { GopBReference: 'ENABLED' } } }));
    expect(en['x264-params:v']).toContain('b-pyramid=normal');
  });
  it('AVC_INTRA CLASS_50 uses 4:2:0 8-bit; CLASS_100 uses 4:2:2 10-bit', () => {
    expect(argMap(run({ Codec: 'AVC_INTRA', AvcIntraSettings: { AvcIntraClass: 'CLASS_50' } }))['pix_fmt:v']).toBe('yuv420p');
    expect(argMap(run({ Codec: 'AVC_INTRA', AvcIntraSettings: { AvcIntraClass: 'CLASS_100' } }))['pix_fmt:v']).toBe('yuv422p10le');
  });
});

describe('frame capture', () => {
  it('emits mjpeg, fps capture filter, frames:v and a note', () => {
    const codecOutput = run({
      Codec: 'FRAME_CAPTURE',
      FrameCaptureSettings: { FramerateNumerator: 1, FramerateDenominator: 5, MaxCaptures: 10, Quality: 80 },
    });
    const argsByKey = argMap(codecOutput);
    expect(argsByKey['c:v']).toBe('mjpeg');
    expect(argsByKey['frames:v']).toBe('10');
    expect(codecOutput.filters).toContain('fps=1/5');
    expect(argsByKey['q:v']).toBeDefined();
    expect(codecOutput.warnings.some((warning) => warning.code === 'note')).toBe(true);
  });
});

describe('passthrough', () => {
  it('produces -c:v copy and a single command', () => {
    const result = convertJobSettings(fileJob({ Codec: 'PASSTHROUGH' }));
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toContain('-c:v copy');
  });
});

describe('timecode insertion drop-frame default', () => {
  const timecodeJob = (framerateFields: object, dropFrame?: string): JobSettings =>
    ({
      Inputs: [{ FileInput: 'in.mp4' }],
      OutputGroups: [
        {
          OutputGroupSettings: { Type: 'FILE_GROUP_SETTINGS', FileGroupSettings: { Destination: 's3://b/out' } },
          Outputs: [
            {
              ContainerSettings: { Container: 'MP4' },
              VideoDescription: {
                TimecodeTrack: 'ENABLED',
                ...(dropFrame ? { DropFrameTimecode: dropFrame } : {}),
                CodecSettings: {
                  Codec: 'H_264',
                  H264Settings: { RateControlMode: 'VBR', Bitrate: 1_000_000, FramerateControl: 'SPECIFIED', ...framerateFields },
                },
              },
            },
          ],
        },
      ],
    }) as unknown as JobSettings;
  const timecodeOf = (settings: JobSettings) => {
    const args = convertJobSettings(settings).commands[0].args;
    return args[args.indexOf('-timecode') + 1];
  };

  it('29.97 with the ENABLED default uses the drop-frame separator', () => {
    expect(timecodeOf(timecodeJob({ FramerateNumerator: 30000, FramerateDenominator: 1001 }))).toBe('00:00:00;00');
  });
  it('25 fps stays non-drop even though the default is ENABLED', () => {
    expect(timecodeOf(timecodeJob({ FramerateNumerator: 25, FramerateDenominator: 1 }))).toBe('00:00:00:00');
  });
  it('explicit DISABLED at 29.97 stays non-drop', () => {
    expect(timecodeOf(timecodeJob({ FramerateNumerator: 30000, FramerateDenominator: 1001 }, 'DISABLED'))).toBe('00:00:00:00');
  });
});

// ---- audit regression coverage ---------------------------------------------

/** All values emitted for a given codec arg key (does NOT collapse duplicates). */
function allArgs(codecOutput: VideoCodecOut, key: string): string[] {
  return codecOutput.codecArgs.filter(([argKey]) => argKey === key).map(([, value]) => value ?? '');
}

describe('audit regressions', () => {
  // H1: MPEG-2 flags:v must be merged into a single arg so none is dropped.
  it('H1: MPEG-2 D-10 + closed GOP + interlace merge into one +ildct+ilme+cgop flag', () => {
    const codecOutput = run({
      Codec: 'MPEG2',
      Mpeg2Settings: { Syntax: 'D_10', GopClosedCadence: 0, InterlaceMode: 'TOP_FIELD' },
    });
    const flags = allArgs(codecOutput, 'flags:v');
    expect(flags).toHaveLength(1); // exactly one -flags:v, nothing dropped
    expect(flags[0]).toContain('ildct');
    expect(flags[0]).toContain('ilme');
    expect(flags[0]).toContain('cgop');
  });

  // H2: AV1/VP8/VP9 must honor GopSizeUnits=SECONDS (round(fps*gopSize)).
  it('H2: AV1 GopSize in SECONDS becomes round(fps*seconds) frames, not the raw value', () => {
    const codecOutput = run({
      Codec: 'AV1',
      Av1Settings: {
        GopSize: 2,
        // GopSizeUnits is omitted from the typed model; raw jobs may set it.
        GopSizeUnits: 'SECONDS',
        FramerateControl: 'SPECIFIED',
        FramerateNumerator: 30,
        FramerateDenominator: 1,
        QvbrSettings: { QvbrQualityLevel: 7 },
      } as VideoCodecSettings['Av1Settings'],
    });
    expect(argMap(codecOutput)['g:v']).toBe('60'); // 30 fps * 2 s, NOT '2'
  });

  // H3: unknown ProRes profile / VC3 class must fall back instead of crashing.
  it('H3: unknown ProRes profile falls back to 422 without throwing', () => {
    let codecOutput!: VideoCodecOut;
    expect(() => {
      codecOutput = run({ Codec: 'PRORES', ProresSettings: { CodecProfile: 'FUTURE_UNKNOWN' as never } });
    }).not.toThrow();
    expect(argMap(codecOutput)['profile:v']).toBe('2'); // APPLE_PRORES_422
  });
  it('H3: unknown VC3 class falls back to CLASS_220_8BIT without throwing', () => {
    let codecOutput!: VideoCodecOut;
    expect(() => {
      codecOutput = run({ Codec: 'VC3', Vc3Settings: { Vc3Class: 'CLASS_FUTURE' as never } });
    }).not.toThrow();
    expect(argMap(codecOutput)['profile:v']).toBe('dnxhr_hq'); // CLASS_220_8BIT fallback
  });
});

// ---- end-to-end command shape ----------------------------------------------

describe('end-to-end', () => {
  it('a simple H.264 VBR job yields one ffmpeg command containing libx264', () => {
    const result = convertJobSettings(fileJob({ Codec: 'H_264', H264Settings: { RateControlMode: 'VBR', Bitrate: 5_000_000 } }));
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toContain('libx264');
    expect(result.commands[0].command).toContain('-b:v 5000000');
  });
});
