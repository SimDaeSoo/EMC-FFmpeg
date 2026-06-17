import type { Input, JobSettings, Output } from '@aws-sdk/client-mediaconvert';
import { convertJobSettings } from '@build/job';
import { describe, expect, it } from 'vitest';

const H264 = {
  CodecSettings: { Codec: 'H_264', H264Settings: { Bitrate: 5_000_000, RateControlMode: 'CBR' } },
} as const;
const H265 = {
  CodecSettings: { Codec: 'H_265', H265Settings: { Bitrate: 5_000_000, RateControlMode: 'CBR' } },
} as const;

function job(output: any, inputs?: Input[], extra: Partial<JobSettings> = {}): JobSettings {
  return {
    Inputs: inputs ?? [{ FileInput: 's3://in/clip.mov' }],
    OutputGroups: [
      {
        OutputGroupSettings: { Type: 'FILE_GROUP_SETTINGS', FileGroupSettings: { Destination: 's3://b/out/movie' } },
        Outputs: [output as Output],
      },
    ],
    ...extra,
  } as JobSettings;
}

const SRT_INPUT: Input[] = [
  {
    FileInput: 's3://in/clip.mov',
    CaptionSelectors: {
      'Captions Selector 1': {
        SourceSettings: { SourceType: 'SRT', FileSourceSettings: { SourceFile: 's3://in/subs.srt' } },
      },
    },
  } as Input,
];

const EMBEDDED_INPUT: Input[] = [
  {
    FileInput: 's3://in/clip.mov',
    CaptionSelectors: {
      'Captions Selector 1': { SourceSettings: { SourceType: 'EMBEDDED' } },
    },
  } as Input,
];

function run(settings: JobSettings, options = {}) {
  return convertJobSettings(settings, { destinationDir: '/out', ...options });
}
/** filter_complex value of command[0]. */
function filterComplexOf(result: ReturnType<typeof run>): string {
  const args = result.commands[0].args;
  const index = args.indexOf('-filter_complex');
  return index >= 0 ? args[index + 1] : '';
}
/** the -filter:v value of command[0]. */
function videoFilterOf(result: ReturnType<typeof run>): string {
  const args = result.commands[0].args;
  const index = args.findIndex((arg) => arg.startsWith('-filter:v'));
  return index >= 0 ? args[index + 1] : '';
}
/** An Output whose VideoDescription is H265 + the given preprocessors. */
function withPreprocessors(preprocessors: any) {
  return { VideoDescription: { ...H265, VideoPreprocessors: preprocessors } };
}

// =========================================================== CAPTIONS
describe('captions: burn-in', () => {
  it('SRT source BURN_IN emits a subtitles= filter with force_style', () => {
    const result = run(
      job(
        {
          VideoDescription: H264,
          CaptionDescriptions: [
            {
              CaptionSelectorName: 'Captions Selector 1',
              DestinationSettings: {
                DestinationType: 'BURN_IN',
                BurninDestinationSettings: {
                  FontSize: 24,
                  FontColor: 'WHITE',
                  BackgroundColor: 'BLACK',
                  BackgroundOpacity: 128,
                  OutlineSize: 2,
                  Alignment: 'CENTERED',
                },
              },
            },
          ],
        },
        SRT_INPUT,
      ),
    );
    const videoFilter = videoFilterOf(result);
    expect(videoFilter).toContain('subtitles=');
    expect(videoFilter).toContain('subs.srt');
    expect(videoFilter).toContain('force_style=');
    expect(videoFilter).toContain('Fontsize=24');
    expect(videoFilter).toContain('PrimaryColour=&H00FFFFFF&'); // white, fully opaque
    expect(videoFilter).toMatch(/Outline=2/);
    // BackgroundOpacity 128 -> ASS alpha 127 (0x7F)
    expect(videoFilter).toContain('BackColour=&H7F000000&');
    expect(videoFilter).toContain('Alignment=2');
  });

  it('embedded-CC BURN_IN is not emitted as a single-command filter and warns partial', () => {
    const result = run(
      job(
        {
          VideoDescription: H264,
          CaptionDescriptions: [{ CaptionSelectorName: 'Captions Selector 1', DestinationSettings: { DestinationType: 'BURN_IN' } }],
        },
        EMBEDDED_INPUT,
      ),
    );
    expect(videoFilterOf(result)).not.toContain('subtitles=');
    expect(result.warnings.some((warning) => warning.code === 'partial' && /two-step|extract/i.test(warning.message))).toBe(true);
  });

  it('escapes an apostrophe in the SRT path for the subtitles= burn-in filter', () => {
    const result = run(
      job(
        {
          VideoDescription: H264,
          CaptionDescriptions: [{ CaptionSelectorName: 'Captions Selector 1', DestinationSettings: { DestinationType: 'BURN_IN' } }],
        },
        [
          {
            FileInput: 's3://in/clip.mov',
            CaptionSelectors: {
              'Captions Selector 1': {
                SourceSettings: { SourceType: 'SRT', FileSourceSettings: { SourceFile: "Bob's subs.srt" } },
              },
            },
          } as Input,
        ],
      ),
    );
    expect(videoFilterOf(result)).toContain("subtitles='Bob'\\\\\\''s subs.srt'");
  });
});

describe('captions: sidecars', () => {
  it('SRT destination produces a sidecar -> two outputs in one command with c:s srt and language metadata', () => {
    const result = run(
      job(
        {
          VideoDescription: H264,
          CaptionDescriptions: [
            {
              CaptionSelectorName: 'Captions Selector 1',
              LanguageCode: 'ENG',
              LanguageDescription: 'English',
              DestinationSettings: { DestinationType: 'SRT', SrtDestinationSettings: { StylePassthrough: 'ENABLED' } },
            },
          ],
        },
        SRT_INPUT,
      ),
    );
    expect(result.commands.length).toBe(1);
    const command = result.commands[0].command;
    // two -map blocks: the video and the subtitle sidecar
    expect(result.commands[0].args.filter((arg) => arg === '-map').length).toBe(2);
    expect(command).toMatch(/-c:s srt/);
    expect(command).toMatch(/-f srt/);
    expect(command).toMatch(/-metadata:s:s:0 language=eng/);
    expect(command).toMatch(/-metadata:s:s:0 title=English/);
    expect(command).toMatch(/movie\.srt/);
    // the main mp4 output is still present
    expect(command).toMatch(/movie\.mp4/);
  });

  it('WEBVTT destination produces a webvtt sidecar', () => {
    const result = run(
      job(
        {
          VideoDescription: H264,
          CaptionDescriptions: [{ CaptionSelectorName: 'Captions Selector 1', DestinationSettings: { DestinationType: 'WEBVTT' } }],
        },
        SRT_INPUT,
      ),
    );
    const command = result.commands[0].command;
    expect(command).toMatch(/-c:s webvtt/);
    expect(command).toMatch(/-f webvtt/);
    expect(command).toMatch(/movie\.vtt/);
  });

  it('TTML destination produces a ttml sidecar', () => {
    const result = run(
      job(
        {
          VideoDescription: H264,
          CaptionDescriptions: [{ CaptionSelectorName: 'Captions Selector 1', DestinationSettings: { DestinationType: 'TTML' } }],
        },
        SRT_INPUT,
      ),
    );
    const command = result.commands[0].command;
    expect(command).toMatch(/-c:s ttml/);
    expect(command).toMatch(/-f ttml/);
  });
});

describe('captions: embedded passthrough & unsupported types', () => {
  it('EMBEDDED destination adds no stream and emits a passthrough note', () => {
    const result = run(
      job(
        {
          VideoDescription: H264,
          CaptionDescriptions: [{ CaptionSelectorName: 'Captions Selector 1', DestinationSettings: { DestinationType: 'EMBEDDED' } }],
        },
        EMBEDDED_INPUT,
      ),
    );
    // no subtitle stream / sidecar -> only one -map (video)
    expect(result.commands[0].args.filter((arg) => arg === '-map').length).toBe(1);
    expect(result.warnings.some((warning) => warning.code === 'note' && /A\/53|pass through/i.test(warning.message))).toBe(true);
  });

  it('SCC destination is reported as unsupported (partial) and produces no stream', () => {
    const result = run(
      job(
        {
          VideoDescription: H264,
          CaptionDescriptions: [{ CaptionSelectorName: 'Captions Selector 1', DestinationSettings: { DestinationType: 'SCC' } }],
        },
        SRT_INPUT,
      ),
    );
    expect(result.commands[0].args.filter((arg) => arg === '-map').length).toBe(1);
    expect(result.warnings.some((warning) => /SCC/i.test(warning.message))).toBe(true);
  });

  it('TELETEXT destination is reported as unsupported', () => {
    const result = run(
      job(
        {
          VideoDescription: H264,
          CaptionDescriptions: [{ CaptionSelectorName: 'Captions Selector 1', DestinationSettings: { DestinationType: 'TELETEXT' } }],
        },
        SRT_INPUT,
      ),
    );
    expect(result.warnings.some((warning) => /teletext/i.test(warning.message))).toBe(true);
  });
});

// =========================================================== COLOR CORRECTOR
describe('preprocessors: color corrector', () => {
  it('brightness/contrast/saturation map to eq and hue to a hue filter', () => {
    const result = run(job(withPreprocessors({ ColorCorrector: { Brightness: 60, Contrast: 60, Saturation: 75, Hue: 30 } })));
    const videoFilter = videoFilterOf(result);
    expect(videoFilter).toContain('eq=');
    expect(videoFilter).toContain('brightness=0.0600'); // M7: ((60-50)/50)*0.3 scaled down for eq's ~±0.3 useful range
    expect(videoFilter).toContain('contrast=1.2000'); // 60/50
    expect(videoFilter).toContain('saturation=1.5000'); // 75/50
    expect(videoFilter).toContain('hue=h=30');
  });

  it('FORCE_709 conversion builds a zscale tone-map chain and sets bt709 color tags', () => {
    const result = run(job(withPreprocessors({ ColorCorrector: { ColorSpaceConversion: 'FORCE_709', MaxLuminance: 10_000_000 } })));
    const videoFilter = videoFilterOf(result);
    expect(videoFilter).toContain('zscale=t=linear:npl=1000'); // 10000000 / 10000
    expect(videoFilter).toMatch(/tonemap=/);
    expect(videoFilter).toContain('zscale=p=bt709:t=bt709:m=bt709:r=tv');
    const args = result.commands[0].args;
    expect(args).toContain('-color_primaries:v');
    expect(args[args.indexOf('-color_primaries:v') + 1]).toBe('bt709');
  });

  it('VideoSelector.MaxLuminance is converted from 0.0001-nit units for the tone-map npl', () => {
    const settings = job(withPreprocessors({ ColorCorrector: { ColorSpaceConversion: 'FORCE_709' } }));
    settings.Inputs![0].VideoSelector = { MaxLuminance: 40_000_000 }; // 4000 nits
    const result = run(settings);
    expect(videoFilterOf(result)).toContain('zscale=t=linear:npl=4000');
  });

  it('FORCE_HDR10 conversion warns (no dynamic range synthesis) and sets PQ/bt2020 tags', () => {
    const result = run(job(withPreprocessors({ ColorCorrector: { ColorSpaceConversion: 'FORCE_HDR10' } })));
    const videoFilter = videoFilterOf(result);
    expect(videoFilter).toContain('smpte2084');
    expect(videoFilter).toContain('bt2020');
    expect(result.warnings.some((warning) => warning.code === 'partial' && /HDR/i.test(warning.message))).toBe(true);
  });

  it('LIMITED_RANGE_CLIP with ClipLimits maps to a limiter filter', () => {
    const result = run(
      job(
        withPreprocessors({
          ColorCorrector: { SampleRangeConversion: 'LIMITED_RANGE_CLIP', ClipLimits: { MinimumYUV: 64, MaximumYUV: 940 } },
        }),
      ),
    );
    expect(videoFilterOf(result)).toContain('limiter=min=64:max=940');
  });

  it('HDR10 mastering metadata becomes an x265-params master-display string', () => {
    const result = run(
      job(
        withPreprocessors({
          ColorCorrector: {
            Hdr10Metadata: {
              RedPrimaryX: 34000,
              RedPrimaryY: 16000,
              GreenPrimaryX: 13250,
              GreenPrimaryY: 34500,
              BluePrimaryX: 7500,
              BluePrimaryY: 3000,
              WhitePointX: 15635,
              WhitePointY: 16450,
              MaxLuminance: 10000000,
              MinLuminance: 1,
              MaxContentLightLevel: 1000,
              MaxFrameAverageLightLevel: 400,
            },
          },
        }),
      ),
    );
    const args = result.commands[0].args;
    // the preprocessor emits its own -x265-params:v (the codec may emit another)
    const x265Params = args
      .map((arg, index) => [arg, index] as const)
      .filter(([arg]) => arg === '-x265-params:v')
      .map(([, index]) => args[index + 1]);
    const masterDisplay = x265Params.find((value) => value.includes('master-display='));
    expect(masterDisplay).toBeDefined();
    expect(masterDisplay!).toContain('master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1)');
    expect(masterDisplay!).toContain('max-cll=1000,400');
    // the note about manual merging of duplicate x265-params is surfaced
    expect(result.warnings.some((warning) => /x265-params/i.test(warning.message))).toBe(true);
  });
});

// =========================================================== DEINTERLACER
describe('preprocessors: deinterlacer', () => {
  it('INTERPOLATE maps to yadif', () => {
    const result = run(job(withPreprocessors({ Deinterlacer: { Algorithm: 'INTERPOLATE', Mode: 'DEINTERLACE' } })));
    expect(videoFilterOf(result)).toContain('yadif=mode=send_frame');
  });

  it('FORCE_ALL_FRAMES uses deint=all', () => {
    const result = run(job(withPreprocessors({ Deinterlacer: { Algorithm: 'INTERPOLATE', Control: 'FORCE_ALL_FRAMES' } })));
    expect(videoFilterOf(result)).toContain('deint=all');
  });

  it('INVERSE_TELECINE maps to fieldmatch + decimate', () => {
    const result = run(job(withPreprocessors({ Deinterlacer: { Mode: 'INVERSE_TELECINE' } })));
    const videoFilter = videoFilterOf(result);
    expect(videoFilter).toContain('fieldmatch');
    expect(videoFilter).toContain('decimate');
  });

  it('BLEND warns and uses bwdif', () => {
    const result = run(job(withPreprocessors({ Deinterlacer: { Algorithm: 'BLEND' } })));
    expect(videoFilterOf(result)).toContain('bwdif');
    expect(result.warnings.some((warning) => warning.code === 'partial' && /BLEND/i.test(warning.message))).toBe(true);
  });
});

// =========================================================== NOISE REDUCER
describe('preprocessors: noise reducer', () => {
  it('GAUSSIAN maps to gblur', () => {
    const result = run(job(withPreprocessors({ NoiseReducer: { Filter: 'GAUSSIAN', FilterSettings: { Strength: 3 } } })));
    expect(videoFilterOf(result)).toContain('gblur=sigma=');
  });
  it('BILATERAL maps to the bilateral filter', () => {
    const result = run(job(withPreprocessors({ NoiseReducer: { Filter: 'BILATERAL', FilterSettings: { Strength: 2 } } })));
    expect(videoFilterOf(result)).toContain('bilateral=');
  });
  it('MEAN maps to avgblur', () => {
    const result = run(job(withPreprocessors({ NoiseReducer: { Filter: 'MEAN' } })));
    expect(videoFilterOf(result)).toContain('avgblur=');
  });
  it('SPATIAL maps to hqdn3d spatial values', () => {
    const result = run(
      job(withPreprocessors({ NoiseReducer: { Filter: 'SPATIAL', SpatialFilterSettings: { Strength: 8, PostFilterSharpenStrength: 2 } } })),
    );
    const videoFilter = videoFilterOf(result);
    expect(videoFilter).toContain('hqdn3d=');
    expect(videoFilter).toContain('unsharp='); // post-filter sharpen
  });
  it('TEMPORAL maps to hqdn3d temporal values', () => {
    const result = run(job(withPreprocessors({ NoiseReducer: { Filter: 'TEMPORAL', TemporalFilterSettings: { Strength: 8 } } })));
    expect(videoFilterOf(result)).toMatch(/hqdn3d=0:0:/);
  });
});

// =========================================================== TIMECODE BURN-IN
describe('preprocessors: timecode burn-in', () => {
  it('drawtext carries timecode, rate (assumeFramerate), font size, prefix, and a position', () => {
    const result = run(
      job(withPreprocessors({ TimecodeBurnin: { FontSize: 36, Position: 'TOP_CENTER', Prefix: 'EZ-' } }), undefined, {
        TimecodeConfig: { Source: 'SPECIFIEDSTART', Start: '01:00:00:00' },
      }),
      { assumeFramerate: 25 },
    );
    const videoFilter = videoFilterOf(result);
    expect(videoFilter).toContain('drawtext=');
    expect(videoFilter).toContain("timecode='01\\:00\\:00\\:00'");
    expect(videoFilter).toContain('rate=25');
    expect(videoFilter).toContain('fontsize=36');
    expect(videoFilter).toContain("text='EZ- '");
    expect(videoFilter).toContain('x=(w-text_w)/2'); // top-center horizontal
    expect(videoFilter).toContain('y=10'); // top
    expect(result.warnings.some((warning) => /assumeFramerate/i.test(warning.message))).toBe(true);
  });
});

// =========================================================== IMAGE INSERTER
describe('preprocessors: image inserter', () => {
  it('produces an overlay with scale, opacity, fade and an enable window', () => {
    const result = run(
      job(
        withPreprocessors({
          ImageInserter: {
            InsertableImages: [
              {
                ImageInserterInput: 'logo.png',
                ImageX: 10,
                ImageY: 20,
                Width: 100,
                Opacity: 80,
                FadeIn: 500,
                Duration: 5000,
                StartTime: '00:00:02:00',
                Layer: 1,
              },
            ],
          },
        }),
      ),
    );
    const filterComplex = filterComplexOf(result);
    expect(filterComplex).toContain("movie='logo.png'");
    expect(filterComplex).toContain('scale=100:-1');
    expect(filterComplex).toContain('colorchannelmixer=aa=0.800'); // 80% opacity
    expect(filterComplex).toContain('fade=t=in:st=2.000:d=0.500:alpha=1');
    expect(filterComplex).toMatch(/overlay=10:20:enable='between\(t,2\.000,7\.000\)'/); // start 2s + 5s duration
  });

  it('orders images by Layer ascending (lower layer overlaid first)', () => {
    const result = run(
      job(
        withPreprocessors({
          ImageInserter: {
            InsertableImages: [
              { ImageInserterInput: 'top.png', Layer: 5, ImageX: 0, ImageY: 0 },
              { ImageInserterInput: 'bottom.png', Layer: 1, ImageX: 0, ImageY: 0 },
            ],
          },
        }),
      ),
    );
    const filterComplex = filterComplexOf(result);
    expect(filterComplex.indexOf('bottom.png')).toBeLessThan(filterComplex.indexOf('top.png'));
  });

  it('escapes an apostrophe in the image path so it survives both filtergraph parse passes', () => {
    const result = run(
      job(
        withPreprocessors({
          ImageInserter: { InsertableImages: [{ ImageInserterInput: "Bob's logo.png", ImageX: 0, ImageY: 0 }] },
        }),
      ),
    );
    // '\\\'' -> outer pass yields \' -> inner option parser unescapes to '
    expect(filterComplexOf(result)).toContain("movie='Bob'\\\\\\''s logo.png'");
  });

  it('escapes a colon in the image path (\\: survives the inner option pass)', () => {
    const result = run(
      job(
        withPreprocessors({
          ImageInserter: { InsertableImages: [{ ImageInserterInput: 'logo:final.png', ImageX: 0, ImageY: 0 }] },
        }),
      ),
    );
    expect(filterComplexOf(result)).toContain("movie='logo\\:final.png'");
  });
});

// =========================================================== VIDEO OVERLAY
describe('preprocessors: video overlay', () => {
  it('percentage position becomes main_w/main_h expressions with an enable window', () => {
    const result = run(
      job({ VideoDescription: H264 }, [
        {
          FileInput: 's3://in/clip.mov',
          VideoOverlays: [
            {
              Input: { FileInput: 'ov.mov' },
              StartTimecode: '00:00:01:00',
              EndTimecode: '00:00:10:00',
              Playback: 'ONCE',
              InitialPosition: { XPosition: 10, YPosition: 20, Unit: 'PERCENTAGE', Width: 50 },
            },
          ],
        } as Input,
      ]),
    );
    const filterComplex = filterComplexOf(result);
    // dedicated -i overlay input (not the movie filter); ONCE -> eof_action=pass
    const args = result.commands[0].args;
    const overlayInputIndex = args.indexOf('ov.mov');
    expect(overlayInputIndex).toBeGreaterThan(0);
    expect(args[overlayInputIndex - 1]).toBe('-i');
    expect(args.slice(0, overlayInputIndex)).not.toContain('-stream_loop');
    expect(filterComplex).toContain('scale=iw*50/100');
    expect(filterComplex).toContain('main_w*10/100');
    expect(filterComplex).toContain('main_h*20/100');
    expect(filterComplex).toContain('eof_action=pass');
    expect(filterComplex).toMatch(/enable='between\(t,1\.000,10\.000\)'/);
  });

  it('a transition animates the overlay x position with a t-dependent expression', () => {
    const result = run(
      job({ VideoDescription: H264 }, [
        {
          FileInput: 's3://in/clip.mov',
          VideoOverlays: [
            {
              Input: { FileInput: 'ov.mov' },
              InitialPosition: { XPosition: 10, Unit: 'PIXELS' },
              Transitions: [{ StartTimecode: '00:00:02:00', EndTimecode: '00:00:04:00', EndPosition: { XPosition: 200, Unit: 'PIXELS' } }],
            },
          ],
        } as Input,
      ]),
    );
    const filterComplex = filterComplexOf(result);
    // linear interpolation between 10 and 200 over [2,4]
    expect(filterComplex).toMatch(/if\(lt\(t,2\.000\),10,/);
    expect(filterComplex).toContain('(t-2.000)');
  });
});

// =========================================================== UNSUPPORTED FEATURES
describe('preprocessors: unsupported whole-features (surfaced via walker)', () => {
  it('Dolby Vision job surfaces an unsupported warning', () => {
    const result = run(job(withPreprocessors({ DolbyVision: { Profile: 'PROFILE_5' } })));
    expect(result.warnings.some((warning) => warning.code === 'unsupported' && /Dolby Vision/i.test(warning.message))).toBe(true);
  });

  it('HDR10+ job surfaces an unsupported warning', () => {
    const result = run(job(withPreprocessors({ Hdr10Plus: { MasteringMonitorNits: 1000, TargetMonitorNits: 400 } })));
    expect(result.warnings.some((warning) => warning.code === 'unsupported' && /HDR10\+/i.test(warning.message))).toBe(true);
  });

  it('PartnerWatermarking job surfaces an unsupported warning', () => {
    const result = run(
      job(withPreprocessors({ PartnerWatermarking: { NexguardFileMarkerSettings: { License: 'x', Payload: 1, Preset: 'p' } } })),
    );
    expect(result.warnings.some((warning) => warning.code === 'unsupported' && /NexGuard/i.test(warning.message))).toBe(true);
  });
});

// ---- motion image inserter (job-level overlay) -------------------------------

describe('motion image inserter', () => {
  const logo = 's3://assets/logo.mov';
  const videoOutput = { VideoDescription: { Width: 320, Height: 180, ...H264 } };

  it('REPEAT: dedicated -stream_loop -1 input, conformed before the overlay', () => {
    const result = run(
      job(videoOutput, undefined, {
        MotionImageInserter: { Input: logo, InsertionMode: 'MOV', Playback: 'REPEAT', Offset: { ImageX: 5, ImageY: 7 } },
      } as any),
    );
    const args = result.commands[0].args;
    const logoInputIndex = args.indexOf(logo);
    expect(logoInputIndex).toBeGreaterThan(0);
    expect(args[logoInputIndex - 1]).toBe('-i');
    expect(args.slice(0, logoInputIndex)).toContain('-stream_loop');
    const filterComplex = filterComplexOf(result);
    // logo branch conforms to the base matrix and is tagged to match it
    // (setparams) so overlay does not regrade the base — untagged base here -> unknown.
    expect(filterComplex).toContain(
      ':v]fps=30,scale=out_color_matrix=bt709:out_range=tv,format=yuva420p,setparams=colorspace=unknown:color_primaries=unknown:color_trc=unknown[',
    );
    expect(filterComplex).toContain('overlay=5:7:shortest=1');
    expect(filterComplex).not.toContain('eof_action=pass');
    expect(filterComplex).not.toContain('movie=');
  });

  it('ONCE (default): no loop, overlay stops at logo EOF (eof_action=pass)', () => {
    const result = run(
      job(videoOutput, undefined, {
        MotionImageInserter: { Input: logo, InsertionMode: 'MOV' },
      } as any),
    );
    const args = result.commands[0].args;
    expect(args).not.toContain('-stream_loop');
    expect(filterComplexOf(result)).toContain('eof_action=pass');
  });

  it('multi-rendition HLS shares ONE logo input across overlay branches', () => {
    const makeRendition = (width: number, height: number, nameModifier: string) => ({
      NameModifier: nameModifier,
      ContainerSettings: { Container: 'M3U8' },
      VideoDescription: { Width: width, Height: height, ...H264 },
    });
    const settings = {
      Inputs: [{ FileInput: 's3://in/clip.mov' }],
      MotionImageInserter: { Input: logo, InsertionMode: 'MOV', Playback: 'REPEAT' },
      OutputGroups: [
        {
          OutputGroupSettings: { Type: 'HLS_GROUP_SETTINGS', HlsGroupSettings: { Destination: 's3://b/out/m', SegmentLength: 6 } },
          Outputs: [makeRendition(1280, 720, '_hi'), makeRendition(640, 360, '_lo')],
        },
      ],
    } as unknown as JobSettings;
    const result = convertJobSettings(settings, { destinationDir: '/out' });
    const args = result.commands[0].args;
    expect(args.filter((arg) => arg === logo).length).toBe(1);
    expect((filterComplexOf(result).match(/overlay=/g) ?? []).length).toBe(2);
  });
});
