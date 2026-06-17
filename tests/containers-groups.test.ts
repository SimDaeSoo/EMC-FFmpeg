import type { JobSettings } from '@aws-sdk/client-mediaconvert';
import { convertJobSettings } from '@build/job';
import { describe, expect, it } from 'vitest';

/** Join one command's argv into a single inspectable string. */
function argsOf(settings: JobSettings, groupIndex = 0): string[] {
  const { commands } = convertJobSettings(settings, { destinationDir: '/out' });
  const command = commands.find((candidate) => candidate.groupIndex === groupIndex) ?? commands[0];
  if (!command) throw new Error('no command produced');
  return command.args;
}

/** Value following an option flag, e.g. arg('-f') -> 'mp4'. */
function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

const H264_VIDEO = {
  CodecSettings: { Codec: 'H_264', H264Settings: { Bitrate: 5_000_000, RateControlMode: 'CBR' } },
} as const;

const AAC_AUDIO = {
  CodecSettings: { Codec: 'AAC', AacSettings: { Bitrate: 128_000, SampleRate: 48_000, CodingMode: 'CODING_MODE_2_0' } },
} as const;

function fileJob(container: any, extra: Partial<JobSettings> = {}): JobSettings {
  return {
    Inputs: [{ FileInput: 's3://in/clip.mov' }],
    OutputGroups: [
      {
        OutputGroupSettings: { Type: 'FILE_GROUP_SETTINGS', FileGroupSettings: { Destination: 's3://bucket/out/movie' } },
        Outputs: [
          {
            VideoDescription: H264_VIDEO,
            AudioDescriptions: [AAC_AUDIO],
            ContainerSettings: container,
          },
        ],
      },
    ],
    ...extra,
  } as JobSettings;
}

describe('containers', () => {
  it('MP4 PROGRESSIVE_DOWNLOAD emits faststart and selects mp4', () => {
    const args = argsOf(fileJob({ Container: 'MP4', Mp4Settings: { MoovPlacement: 'PROGRESSIVE_DOWNLOAD', Mp4MajorBrand: 'isom' } }));
    expect(valueAfter(args, '-f')).toBe('mp4');
    expect(valueAfter(args, '-movflags')).toBe('+faststart');
    expect(valueAfter(args, '-brand')).toBe('isom');
    expect(args[args.length - 1]).toMatch(/\.mp4$/);
  });

  it('MOV with XDCAM fourcc emits -tag:v xd5b', () => {
    const args = argsOf(fileJob({ Container: 'MOV', MovSettings: { Mpeg2FourCCControl: 'XDCAM' } }));
    expect(valueAfter(args, '-f')).toBe('mov');
    // per-stream tag carried in muxArgs position
    expect(args.join(' ')).toMatch(/-tag:v(:0)? xd5b/);
  });

  it('M2TS emits muxrate, transport stream id, service id and SDT service_name metadata', () => {
    const args = argsOf(
      fileJob({
        Container: 'M2TS',
        M2tsSettings: {
          Bitrate: 7_500_000,
          RateMode: 'CBR',
          TransportStreamId: 101,
          ProgramNumber: 7,
          PmtPid: 480,
          PatInterval: 100,
          MaxPcrInterval: 40,
          DvbSdtSettings: { OutputSdt: 'SDT_MANUAL', ServiceName: 'MyChannel', ServiceProviderName: 'MyCo' },
        },
      }),
    );
    expect(valueAfter(args, '-f')).toBe('mpegts');
    expect(valueAfter(args, '-muxrate')).toBe('7500000');
    expect(valueAfter(args, '-mpegts_transport_stream_id')).toBe('101');
    expect(valueAfter(args, '-mpegts_service_id')).toBe('7');
    expect(valueAfter(args, '-mpegts_pmt_start_pid')).toBe('480');
    expect(valueAfter(args, '-pat_period')).toBe('0.1');
    expect(valueAfter(args, '-pcr_period')).toBe('40');
    // SDT service metadata + system_b flag
    expect(args.join(' ')).toContain('service_name=MyChannel');
    expect(args.join(' ')).toContain('service_provider=MyCo');
    expect(valueAfter(args, '-mpegts_flags')).toContain('system_b');
    expect(args[args.length - 1]).toMatch(/\.ts$/);
  });

  it('M2TS pins the MediaConvert initial PTS (default 2s, absolute for SECONDS/MILLISECONDS)', () => {
    // default: PtsOffsetMode AUTO -> 2s, on a 0 baseline (muxdelay 0)
    const defaultArgs = argsOf(fileJob({ Container: 'M2TS', M2tsSettings: {} }));
    expect(valueAfter(defaultArgs, '-muxdelay')).toBe('0');
    expect(valueAfter(defaultArgs, '-output_ts_offset')).toBe('2');
    // SECONDS: absolute target, not additive to ffmpeg's 1.4s baseline
    const secondsArgs = argsOf(
      fileJob({
        Container: 'M2TS',
        M2tsSettings: { PtsOffsetMode: 'SECONDS', PtsOffset: 5 },
      }),
    );
    expect(valueAfter(secondsArgs, '-output_ts_offset')).toBe('5');
    // MILLISECONDS: value is in ms
    const millisecondsArgs = argsOf(
      fileJob({
        Container: 'M2TS',
        M2tsSettings: { PtsOffsetMode: 'MILLISECONDS', PtsOffset: 1500 },
      }),
    );
    expect(valueAfter(millisecondsArgs, '-output_ts_offset')).toBe('1.5');
  });

  it('MXF profile D_10 selects the mxf_d10 muxer', () => {
    const args = argsOf(fileJob({ Container: 'MXF', MxfSettings: { Profile: 'D_10' } }));
    expect(valueAfter(args, '-f')).toBe('mxf_d10');
  });

  it('MXF default profile selects the mxf muxer', () => {
    const args = argsOf(fileJob({ Container: 'MXF', MxfSettings: { Profile: 'OP1A' } }));
    expect(valueAfter(args, '-f')).toBe('mxf');
  });

  it('F4V emits the f4v brand on an mp4 muxer', () => {
    const args = argsOf(fileJob({ Container: 'F4V', F4vSettings: { MoovPlacement: 'PROGRESSIVE_DOWNLOAD' } }));
    expect(valueAfter(args, '-f')).toBe('mp4');
    expect(valueAfter(args, '-brand')).toBe('f4v');
    expect(valueAfter(args, '-movflags')).toBe('+faststart');
  });

  it('CMFC emits a cmaf-fragmented mp4', () => {
    const args = argsOf(fileJob({ Container: 'CMFC', CmfcSettings: {} }));
    expect(valueAfter(args, '-f')).toBe('mp4');
    expect(valueAfter(args, '-movflags')).toContain('cmaf');
  });

  it('RAW container emits no -f', () => {
    const args = argsOf(fileJob({ Container: 'RAW' }));
    expect(args).not.toContain('-f');
  });
});

// ---------------------------------------------------------------------------

function hlsJob(groupSettings: any): JobSettings {
  return {
    Inputs: [{ FileInput: 's3://in/clip.mp4' }],
    OutputGroups: [
      {
        OutputGroupSettings: { Type: 'HLS_GROUP_SETTINGS', HlsGroupSettings: { Destination: 's3://bucket/hls/show', ...groupSettings } },
        Outputs: [
          {
            NameModifier: '_720',
            VideoDescription: { Width: 1280, Height: 720, ...H264_VIDEO },
            AudioDescriptions: [AAC_AUDIO],
            ContainerSettings: { Container: 'M3U8', M3u8Settings: { TransportStreamId: 55, ProgramNumber: 3 } },
            OutputSettings: { HlsSettings: {} },
          },
          {
            NameModifier: '_1080',
            VideoDescription: { Width: 1920, Height: 1080, ...H264_VIDEO },
            AudioDescriptions: [AAC_AUDIO],
            ContainerSettings: { Container: 'M3U8', M3u8Settings: {} },
            OutputSettings: { HlsSettings: {} },
          },
        ],
      },
    ],
  } as JobSettings;
}

describe('HLS group', () => {
  it('two-rendition job emits hls_time, master_pl_name and a var_stream_map', () => {
    const args = argsOf(hlsJob({ SegmentLength: 6 }));
    expect(valueAfter(args, '-f')).toBe('hls');
    expect(valueAfter(args, '-hls_time')).toBe('6');
    expect(valueAfter(args, '-master_pl_name')).toMatch(/\.m3u8$/);
    const varStreamMap = valueAfter(args, '-var_stream_map');
    expect(varStreamMap).toBeDefined();
    expect(varStreamMap!.split(' ').length).toBe(2); // two variants
  });

  it('keeps NameModifier subpaths verbatim (MC naming) and pre-creates their dirs', () => {
    const settings = {
      Inputs: [{ FileInput: 'in.mp4', AudioSelectors: { A1: { DefaultSelection: 'DEFAULT' } } }],
      OutputGroups: [
        {
          OutputGroupSettings: { Type: 'HLS_GROUP_SETTINGS', HlsGroupSettings: { Destination: 's3://b/out/preview', SegmentLength: 6 } },
          Outputs: [
            {
              NameModifier: '-1920x1080/segment',
              ContainerSettings: { Container: 'M3U8' },
              VideoDescription: {
                Width: 1920,
                Height: 1080,
                CodecSettings: { Codec: 'H_264', H264Settings: { RateControlMode: 'CBR', Bitrate: 6_000_000 } },
              },
            },
          ],
        },
      ],
    } as unknown as JobSettings;
    const result = convertJobSettings(settings, { destinationDir: '/out' });
    const args = result.commands[0].args;
    expect(valueAfter(args, '-var_stream_map')).toContain('name:-1920x1080/segment');
    expect(valueAfter(args, '-hls_segment_filename')).toBe('/out/preview%v_%05d.ts');
    expect(args[args.length - 1]).toBe('/out/preview%v.m3u8');
    expect(valueAfter(args, '-start_number')).toBe('1');
    expect(result.commands[0].preCreateDirs).toContain('/out/preview-1920x1080');
  });

  it('drops M3u8 mpegts options with a warning (ffmpeg 7+ removed hls_ts_options)', () => {
    const result = convertJobSettings(hlsJob({}));
    const args = result.commands[0].args;
    expect(args).not.toContain('-hls_ts_options');
    expect(args.join(' ')).not.toContain('mpegts_transport_stream_id');
    expect(result.warnings.some((warning) => warning.code === 'partial' && /hls_ts_options/.test(warning.message))).toBe(true);
  });

  it('ProgramDateTime INCLUDE and ManifestDurationFormat INTEGER are combined into one hls_flags', () => {
    const args = argsOf(hlsJob({ ProgramDateTime: 'INCLUDE', ManifestDurationFormat: 'INTEGER', SegmentLengthControl: 'EXACT' }));
    // exactly one -hls_flags entry
    const occurrences = args.filter((arg) => arg === '-hls_flags').length;
    expect(occurrences).toBe(1);
    const flags = valueAfter(args, '-hls_flags')!;
    expect(flags).toContain('program_date_time');
    expect(flags).toContain('round_durations');
    expect(flags).toContain('split_by_time');
  });

  it('BaseUrl is emitted as hls_base_url', () => {
    const args = argsOf(hlsJob({ BaseUrl: 'https://cdn.example.com/v/' }));
    expect(valueAfter(args, '-hls_base_url')).toBe('https://cdn.example.com/v/');
  });

  it('SINGLE_FILE segment control sets the single_file hls flag', () => {
    const args = argsOf(hlsJob({ SegmentControl: 'SINGLE_FILE' }));
    expect(valueAfter(args, '-hls_flags')).toContain('single_file');
  });

  it('STATIC_KEY encryption emits hls_key_info_file and a partial warning', () => {
    const settings = hlsJob({
      Encryption: { Type: 'STATIC_KEY', EncryptionMethod: 'AES128', StaticKeyProvider: { Url: 'https://k/key', StaticKeyValue: 'abcdef' } },
    });
    const { commands, warnings } = convertJobSettings(settings, { destinationDir: '/out' });
    const args = commands[0]!.args;
    expect(valueAfter(args, '-hls_key_info_file')).toBe('static.keyinfo');
    expect(warnings.some((warning) => warning.code === 'partial' && /key info file/i.test(warning.message))).toBe(true);
  });
});

// ---------------------------------------------------------------------------

function dashJob(type: 'DASH_ISO_GROUP_SETTINGS' | 'CMAF_GROUP_SETTINGS', groupSettings: any): JobSettings {
  const settingsKey = type === 'DASH_ISO_GROUP_SETTINGS' ? 'DashIsoGroupSettings' : 'CmafGroupSettings';
  const container = type === 'DASH_ISO_GROUP_SETTINGS' ? { Container: 'MPD' } : { Container: 'CMFC', CmfcSettings: {} };
  return {
    Inputs: [{ FileInput: 's3://in/clip.mp4' }],
    OutputGroups: [
      {
        OutputGroupSettings: { Type: type, [settingsKey]: { Destination: 's3://bucket/dash/show', ...groupSettings } },
        Outputs: [
          { VideoDescription: { Width: 1280, Height: 720, ...H264_VIDEO }, ContainerSettings: container, OutputSettings: {} },
          { AudioDescriptions: [AAC_AUDIO], ContainerSettings: container, OutputSettings: {} },
        ],
      },
    ],
  } as JobSettings;
}

describe('DASH group', () => {
  it('emits seg_duration, frag_duration and single_file when requested', () => {
    const args = argsOf(dashJob('DASH_ISO_GROUP_SETTINGS', { SegmentLength: 8, FragmentLength: 2, SegmentControl: 'SINGLE_FILE' }));
    expect(valueAfter(args, '-f')).toBe('dash');
    expect(valueAfter(args, '-seg_duration')).toBe('8');
    expect(valueAfter(args, '-frag_duration')).toBe('2');
    expect(valueAfter(args, '-single_file')).toBe('1');
  });
});

describe('CMAF group', () => {
  it('uses dash_segment_type mp4 and adds an HLS playlist when WriteHlsManifest is ENABLED', () => {
    const args = argsOf(dashJob('CMAF_GROUP_SETTINGS', { SegmentLength: 4, WriteHlsManifest: 'ENABLED' }));
    expect(valueAfter(args, '-f')).toBe('dash');
    expect(valueAfter(args, '-dash_segment_type')).toBe('mp4');
    expect(valueAfter(args, '-hls_playlist')).toBe('1');
    expect(valueAfter(args, '-hls_master_name')).toBe('master.m3u8');
  });

  it('omits the HLS playlist when WriteHlsManifest is DISABLED', () => {
    const args = argsOf(dashJob('CMAF_GROUP_SETTINGS', { WriteHlsManifest: 'DISABLED' }));
    expect(args).not.toContain('-hls_playlist');
  });
});

// ---------------------------------------------------------------------------

describe('MS Smooth group', () => {
  it('maps FragmentLength to min_frag_duration in microseconds', () => {
    const settings: JobSettings = {
      Inputs: [{ FileInput: 's3://in/clip.mp4' }],
      OutputGroups: [
        {
          OutputGroupSettings: {
            Type: 'MS_SMOOTH_GROUP_SETTINGS',
            MsSmoothGroupSettings: { Destination: 's3://bucket/mss/show', FragmentLength: 2 },
          },
          Outputs: [
            { VideoDescription: { Width: 1280, Height: 720, ...H264_VIDEO }, ContainerSettings: { Container: 'ISMV' }, OutputSettings: {} },
            { AudioDescriptions: [AAC_AUDIO], ContainerSettings: { Container: 'ISMV' }, OutputSettings: {} },
          ],
        },
      ],
    } as JobSettings;
    const args = argsOf(settings);
    expect(valueAfter(args, '-f')).toBe('smoothstreaming');
    expect(valueAfter(args, '-min_frag_duration')).toBe('2000000');
  });
});

// ---------------------------------------------------------------------------

describe('coverage warnings', () => {
  it('warns (unsupported) for SPEKE DRM in a DASH group', () => {
    const { warnings } = convertJobSettings(
      dashJob('DASH_ISO_GROUP_SETTINGS', { Encryption: { SpekeKeyProvider: { Url: 'https://drm', ResourceId: 'r1', SystemIds: ['x'] } } }),
      { destinationDir: '/out' },
    );
    expect(warnings.some((warning) => warning.code === 'unsupported' && /SPEKE/i.test(warning.message))).toBe(true);
  });

  it('warns (unsupported) for an S3 destination ACL on a file group', () => {
    const settings = fileJob({ Container: 'MP4' });
    (settings.OutputGroups![0]!.OutputGroupSettings!.FileGroupSettings as any).DestinationSettings = {
      S3Settings: { AccessControl: { CannedAcl: 'PUBLIC_READ' } },
    };
    const { warnings } = convertJobSettings(settings, { destinationDir: '/out' });
    expect(warnings.some((warning) => warning.code === 'unsupported' && /S3 destination storage/i.test(warning.message))).toBe(true);
  });
});
