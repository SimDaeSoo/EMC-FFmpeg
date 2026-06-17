/**
 * Input-level video filters (deblock / denoise / advanced filter / scan type /
 * crop / program selection), output-level Sharpness, and audio channel
 * remixing (RemixSettings -> pan).
 */
import type { Input, JobSettings, Output, RemixSettings } from '@aws-sdk/client-mediaconvert';
import { JobContext, resolveOptions } from '@build/context';
import { remixToPan } from '@build/inputs';
import { convertJobSettings } from '@build/job';
import { describe, expect, it } from 'vitest';

// ---- helpers ---------------------------------------------------------------

const H264: Output = {
  ContainerSettings: { Container: 'MP4' },
  VideoDescription: { CodecSettings: { Codec: 'H_264', H264Settings: { Bitrate: 5_000_000, RateControlMode: 'CBR' } } },
} as Output;

function job(input: Input, output: Output = H264): JobSettings {
  return {
    Inputs: [input],
    OutputGroups: [
      {
        OutputGroupSettings: { Type: 'FILE_GROUP_SETTINGS', FileGroupSettings: { Destination: 's3://b/out/movie' } },
        Outputs: [output],
      },
    ],
  };
}

/** All args of all commands joined — robust to where a filter lands. */
function allArgs(result: ReturnType<typeof convertJobSettings>): string {
  return result.commands.map((command) => command.args.join(' ')).join(' \n ');
}
const run = (settings: JobSettings) => convertJobSettings(settings, { destinationDir: '/out' });

// ---- deblock / denoise -----------------------------------------------------

describe('input deblock / denoise', () => {
  it('DeblockFilter ENABLED -> deblock filter', () => {
    const result = run(job({ FileInput: 's3://in/a.mp4', DeblockFilter: 'ENABLED' }));
    expect(allArgs(result)).toContain('deblock=filter=strong:block=8');
  });

  it('DenoiseFilter ENABLED -> hqdn3d scaled by FilterStrength', () => {
    // strength 4 -> denoise 6 -> "hqdn3d=6:6:9:9"
    const result = run(job({ FileInput: 's3://in/a.mp4', DenoiseFilter: 'ENABLED', FilterStrength: 4 }));
    expect(allArgs(result)).toContain('hqdn3d=6:6:9:9');
  });

  it('FilterEnable DISABLE skips deblock/denoise with a note', () => {
    const result = run(job({ FileInput: 's3://in/a.mp4', DeblockFilter: 'ENABLED', FilterEnable: 'DISABLE' }));
    expect(allArgs(result)).not.toContain('deblock=');
    expect(result.warnings.some((warning) => warning.code === 'note' && /FilterEnable=DISABLE/.test(warning.message))).toBe(true);
  });

  it('FilterEnable FORCE applies deblock even when the field is unset (not DISABLED)', () => {
    const result = run(job({ FileInput: 's3://in/a.mp4', FilterEnable: 'FORCE' }));
    expect(allArgs(result)).toContain('deblock=filter=strong:block=8');
  });
});

// ---- advanced input filter -------------------------------------------------

describe('advanced input filter', () => {
  it('ENABLED with HIGH sharpening adds hqdn3d + unsharp + a warning', () => {
    const result = run(
      job({
        FileInput: 's3://in/a.mp4',
        AdvancedInputFilter: 'ENABLED',
        AdvancedInputFilterSettings: { Sharpening: 'HIGH', AddTexture: 'DISABLED' },
      }),
    );
    const args = allArgs(result);
    expect(args).toContain('hqdn3d=2:2:3:3');
    expect(args).toContain('unsharp=5:5:1.2');
    expect(result.warnings.some((warning) => /proprietary ML filter/.test(warning.message))).toBe(true);
  });

  it('AddTexture ENABLED adds a noise filter', () => {
    const result = run(
      job({
        FileInput: 's3://in/a.mp4',
        AdvancedInputFilter: 'ENABLED',
        AdvancedInputFilterSettings: { Sharpening: 'OFF', AddTexture: 'ENABLED' },
      }),
    );
    expect(allArgs(result)).toContain('noise=alls=1:allf=t');
  });
});

// ---- scan type / crop ------------------------------------------------------

describe('input scan type / crop', () => {
  it('InputScanType PSF -> setfield=prog', () => {
    const result = run(job({ FileInput: 's3://in/a.mp4', InputScanType: 'PSF' }));
    expect(allArgs(result)).toContain('setfield=prog');
  });

  it('Crop -> crop filter with WxH+XY', () => {
    const result = run(job({ FileInput: 's3://in/a.mp4', Crop: { Width: 1280, Height: 720, X: 10, Y: 20 } }));
    expect(allArgs(result)).toContain('crop=1280:720:10:20');
  });
});

// ---- program selection -----------------------------------------------------

describe('program selection', () => {
  it('ProgramNumber selects the program video stream (p:N:v:0)', () => {
    const result = run(job({ FileInput: 's3://in/multi.ts', ProgramNumber: 3 }));
    expect(allArgs(result)).toContain('0:p:3:v:0');
  });
});

// ---- output Sharpness ------------------------------------------------------

describe('VideoDescription.Sharpness', () => {
  const sharpJob = (sharpness: number) =>
    job({ FileInput: 's3://in/a.mp4' }, {
      ContainerSettings: { Container: 'MP4' },
      VideoDescription: {
        Sharpness: sharpness,
        CodecSettings: { Codec: 'H_264', H264Settings: { Bitrate: 5_000_000, RateControlMode: 'CBR' } },
      },
    } as Output);

  it('50 (neutral) emits no unsharp', () => {
    expect(allArgs(run(sharpJob(50)))).not.toContain('unsharp');
  });
  it('100 maps to a subtle +0.10 unsharp', () => {
    expect(allArgs(run(sharpJob(100)))).toContain('unsharp=5:5:0.10:5:5:0');
  });
  it('0 maps to a negative (softening) -0.10 unsharp', () => {
    expect(allArgs(run(sharpJob(0)))).toContain('unsharp=5:5:-0.10:5:5:0');
  });
});

// ---- audio remix (pan) -----------------------------------------------------

describe('remixToPan', () => {
  const makeJobContext = () => new JobContext({ Inputs: [{ FileInput: 'a.mp4' }] }, resolveOptions());

  it('maps per-output channel gains (dB -> linear) to a pan filter', () => {
    const remix: RemixSettings = {
      ChannelsOut: 2,
      ChannelMapping: { OutputChannels: [{ InputChannels: [0, -60] }, { InputChannels: [-60, 0] }] },
    };
    const panFilters = remixToPan(remix, makeJobContext(), 'Remix')!;
    // 0 dB -> 1.0000 gain; -60 dB == mute (dropped)
    expect(panFilters).toEqual(['pan=2c|c0=1.0000*c0|c1=1.0000*c1']);
  });

  it('InputChannelsFineTune takes precedence over InputChannels', () => {
    const remix: RemixSettings = {
      ChannelsOut: 1,
      ChannelMapping: { OutputChannels: [{ InputChannels: [0, 0], InputChannelsFineTune: [-6.0, -60] }] },
    };
    const panFilters = remixToPan(remix, makeJobContext(), 'Remix')!;
    // -6 dB -> ~0.5012; second channel muted
    expect(panFilters![0]).toBe('pan=1c|c0=0.5012*c0');
  });

  it('a fully-muted output channel falls back to silence (0*c0)', () => {
    const remix: RemixSettings = {
      ChannelsOut: 1,
      ChannelMapping: { OutputChannels: [{ InputChannels: [-60] }] },
    };
    expect(remixToPan(remix, makeJobContext(), 'Remix')).toEqual(['pan=1c|c0=0*c0']);
  });

  it('AD channel signaling produces a warning', () => {
    const jobContext = makeJobContext();
    const remix: RemixSettings = {
      ChannelsOut: 1,
      AudioDescriptionAudioChannel: 1,
      ChannelMapping: { OutputChannels: [{ InputChannels: [0] }] },
    };
    remixToPan(remix, jobContext, 'Remix');
    expect(jobContext.warnings.some((warning) => /Audio description/i.test(warning.message))).toBe(true);
  });

  it('returns null without an output channel count / mapping', () => {
    expect(remixToPan({}, makeJobContext(), 'Remix')).toBeNull();
  });
});
