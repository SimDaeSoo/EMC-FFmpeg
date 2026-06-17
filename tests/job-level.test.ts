/**
 * Job-level settings: 3D LUT color conversion, timecode start resolution,
 * the motion-image inserter step, and the registry-driven "unsupported"
 * warnings for ESAM / Nielsen / Kantar / SCTE-35 / timed-metadata features.
 */
import type { JobSettings, Output } from '@aws-sdk/client-mediaconvert';
import { JobContext, resolveOptions } from '@build/context';
import { convertJobSettings } from '@build/job';
import { getTimecodeStart, jobLevelVideoFilters } from '@build/job-level';
import type { FilterStep } from '@types';
import { describe, expect, it } from 'vitest';

// ---- helpers ---------------------------------------------------------------

function makeJobContext(settings: JobSettings): JobContext {
  return new JobContext(settings, resolveOptions());
}

/** Run jobLevelVideoFilters and split string vs overlay steps. */
function jobFilters(settings: JobSettings) {
  const jobContext = makeJobContext({ Inputs: [{ FileInput: 'in.mp4' }], ...settings });
  const steps = jobLevelVideoFilters(jobContext);
  return {
    strings: steps.filter((step) => typeof step === 'string') as string[],
    overlays: steps.filter((step) => typeof step !== 'string') as Exclude<FilterStep, string>[],
    warnings: jobContext.warnings,
  };
}

/** A full job carrying the given job-level extras (for the registry walker). */
function job(extra: Partial<JobSettings>): JobSettings {
  return {
    Inputs: [{ FileInput: 's3://in/clip.mov' }],
    OutputGroups: [
      {
        OutputGroupSettings: { Type: 'FILE_GROUP_SETTINGS', FileGroupSettings: { Destination: 's3://b/out/movie' } },
        Outputs: [
          {
            ContainerSettings: { Container: 'MP4' },
            VideoDescription: { CodecSettings: { Codec: 'H_264', H264Settings: { Bitrate: 5_000_000, RateControlMode: 'CBR' } } },
          } as Output,
        ],
      },
    ],
    ...extra,
  };
}

// ---- 3D LUT ----------------------------------------------------------------

describe('jobLevelVideoFilters: 3D LUT', () => {
  it('emits a lut3d=file filter and a verification note', () => {
    const result = jobFilters({ ColorConversion3DLUTSettings: [{ FileInput: 's3://luts/grade.cube' }] });
    expect(result.strings).toContain("lut3d=file='s3://luts/grade.cube'");
    expect(result.warnings.some((warning) => warning.code === 'note' && /unconditionally/.test(warning.message))).toBe(true);
  });

  it('escapes an apostrophe in the LUT path', () => {
    const result = jobFilters({ ColorConversion3DLUTSettings: [{ FileInput: "s3://lut's/g.cube" }] });
    expect(result.strings).toContain("lut3d=file='s3://lut\\'s/g.cube'");
  });

  it('warns and uses only the first LUT when several are defined', () => {
    const result = jobFilters({
      ColorConversion3DLUTSettings: [
        { FileInput: 'a.cube', InputColorSpace: 'REC_709' },
        { FileInput: 'b.cube', InputColorSpace: 'HDR10' },
      ],
    });
    expect(result.strings).toContain("lut3d=file='a.cube'");
    expect(result.strings.some((filter) => filter.includes('b.cube'))).toBe(false);
    expect(result.warnings.some((warning) => /2 LUTs defined/.test(warning.message))).toBe(true);
  });

  it('no LUT settings -> no lut3d filter', () => {
    const result = jobFilters({});
    expect(result.strings.some((filter) => filter.startsWith('lut3d'))).toBe(false);
  });
});

// ---- timecode start --------------------------------------------------------

describe('getTimecodeStart', () => {
  it('SPECIFIEDSTART returns the configured Start', () => {
    expect(getTimecodeStart(makeJobContext({ TimecodeConfig: { Source: 'SPECIFIEDSTART', Start: '01:00:00:00' } }))).toBe('01:00:00:00');
  });
  it('SPECIFIEDSTART without Start defaults to zero', () => {
    expect(getTimecodeStart(makeJobContext({ TimecodeConfig: { Source: 'SPECIFIEDSTART' } }))).toBe('00:00:00:00');
  });
  it('ZEROBASED returns zero', () => {
    expect(getTimecodeStart(makeJobContext({ TimecodeConfig: { Source: 'ZEROBASED' } }))).toBe('00:00:00:00');
  });
  it('EMBEDDED returns null (ffmpeg copies embedded timecode)', () => {
    expect(getTimecodeStart(makeJobContext({ TimecodeConfig: { Source: 'EMBEDDED' } }))).toBeNull();
  });
  it('no TimecodeConfig returns null', () => {
    expect(getTimecodeStart(makeJobContext({}))).toBeNull();
  });
});

// ---- motion image inserter -------------------------------------------------

describe('jobLevelVideoFilters: motion image inserter', () => {
  it('REPEAT becomes an infinite -stream_loop input that ends with the main (shortest=1)', () => {
    const result = jobFilters({
      MotionImageInserter: { Input: 'logo.mov', InsertionMode: 'MOV', Playback: 'REPEAT', Offset: { ImageX: 8, ImageY: 12 } },
    });
    expect(result.overlays).toHaveLength(1);
    const step = result.overlays[0];
    expect(step.overlaySrc).toBe('logo.mov');
    expect(step.overlayInputArgs).toContainEqual(['stream_loop', '-1']);
    expect(step.overlayArgs).toContain('8:12');
    expect(step.overlayArgs).toContain('shortest=1');
  });

  it('ONCE uses eof_action=pass (graphic stops, base continues)', () => {
    const result = jobFilters({ MotionImageInserter: { Input: 'logo.mov', InsertionMode: 'MOV', Playback: 'ONCE' } });
    expect(result.overlays[0].overlayArgs).toContain('eof_action=pass');
    expect(result.overlays[0].overlayInputArgs?.some(([key]) => key === 'stream_loop')).toBe(false);
  });

  it('an image-sequence input (%d) adds -f image2', () => {
    const result = jobFilters({ MotionImageInserter: { Input: 'frames%04d.png', InsertionMode: 'PNG' } });
    expect(result.overlays[0].overlayInputArgs).toContainEqual(['f', 'image2']);
  });

  it('StartTime gates the overlay with enable=gte(t,start)', () => {
    const result = jobFilters({ MotionImageInserter: { Input: 'logo.mov', InsertionMode: 'MOV', StartTime: '00:00:02:00' } });
    expect(result.overlays[0].overlayArgs).toContain("enable='gte(t,2.000)'");
  });

  it('no Input -> no overlay step', () => {
    const result = jobFilters({ MotionImageInserter: { InsertionMode: 'MOV' } });
    expect(result.overlays).toHaveLength(0);
  });
});

// ---- unsupported job-level features (registry walker) ----------------------

describe('unsupported job-level features produce warnings', () => {
  const cases: Array<[string, Partial<JobSettings>, RegExp]> = [
    ['NielsenConfiguration', { NielsenConfiguration: { DistributorId: 'x' } }, /Nielsen/i],
    ['NielsenNonLinearWatermark', { NielsenNonLinearWatermark: { SourceId: 1 } }, /Nielsen/i],
    ['Esam', { Esam: { ManifestConfirmConditionNotification: { MccXml: '<x/>' } } }, /ESAM/i],
    ['KantarWatermark', { KantarWatermark: { ChannelName: 'ch' } }, /Kantar/i],
    ['ExtendedDataServices', { ExtendedDataServices: { CopyProtectionAction: 'PASSTHROUGH' } }, /XDS|CGMS/i],
    ['AvailBlanking', { AvailBlanking: { AvailBlankingImage: 's3://x.png' } }, /ad-avail|SCTE-35/i],
    ['TimedMetadataInsertion', { TimedMetadataInsertion: { Id3Insertions: [{ Id3: 'aGk=', Timecode: '00:00:01:00' }] } }, /ID3|timed/i],
  ];

  for (const [name, extra, pattern] of cases) {
    it(`${name} -> unsupported warning`, () => {
      const { warnings } = convertJobSettings(job(extra), { destinationDir: '/out' });
      const unsupportedWarnings = warnings.filter((warning) => warning.code === 'unsupported');
      expect(unsupportedWarnings.some((warning) => warning.path.startsWith(name) && pattern.test(warning.message))).toBe(true);
    });
  }

  it('AdAvailOffset -> unsupported', () => {
    const { warnings } = convertJobSettings(job({ AdAvailOffset: 100 }), { destinationDir: '/out' });
    expect(warnings.some((warning) => warning.code === 'unsupported' && warning.path === 'AdAvailOffset')).toBe(true);
  });

  it('TimecodeConfig.Anchor -> unsupported', () => {
    const { warnings } = convertJobSettings(job({ TimecodeConfig: { Source: 'ZEROBASED', Anchor: '00:00:00:00' } }), {
      destinationDir: '/out',
    });
    expect(warnings.some((warning) => warning.code === 'unsupported' && warning.path === 'TimecodeConfig.Anchor')).toBe(true);
  });

  it('a clean job emits no unsupported job-level warnings', () => {
    const { warnings } = convertJobSettings(job({}), { destinationDir: '/out' });
    const offenders = warnings.filter((warning) => warning.code === 'unsupported' && /Nielsen|ESAM|Kantar|XDS|ID3/.test(warning.message));
    expect(offenders).toEqual([]);
  });
});
