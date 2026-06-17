/**
 * Encode progress total: a multi-input job concatenates its inputs, so the
 * output timeline is the SUM of input durations (not the longest one). The
 * converter tags encode commands with that sum as expectedDurationSeconds so a
 * runner's progress bar doesn't shoot past 100% on stitched jobs.
 */
import type { JobSettings } from '@aws-sdk/client-mediaconvert';
import { convertJobSettings } from '@index';
import type { InputProbe } from '@probe';
import { describe, expect, it } from 'vitest';

function probeWithDuration(duration: number): InputProbe {
  return {
    url: 'x',
    container: 'mov',
    duration,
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
    },
    audio: [],
    subtitles: [],
    raw: {},
  };
}

const multiInputJob = (inputCount: number): JobSettings =>
  ({
    TimecodeConfig: { Source: 'ZEROBASED' },
    Inputs: Array.from({ length: inputCount }, (_unused, index) => ({ FileInput: `in${index}.mov`, TimecodeSource: 'ZEROBASED' })),
    OutputGroups: [
      {
        OutputGroupSettings: { Type: 'FILE_GROUP_SETTINGS', FileGroupSettings: { Destination: 's3://x/out/m' } },
        Outputs: [
          {
            ContainerSettings: { Container: 'MP4' },
            VideoDescription: {
              Width: 320,
              Height: 180,
              CodecSettings: {
                Codec: 'H_264',
                H264Settings: { RateControlMode: 'QVBR', QvbrSettings: { QvbrQualityLevel: 6 }, MaxBitrate: 800000 },
              },
            },
          },
        ],
      },
    ],
  }) as unknown as JobSettings;

describe('encode expectedDurationSeconds (stitched output = sum of inputs)', () => {
  it('is the SUM of input durations for a concat job (not the longest)', () => {
    const result = convertJobSettings(multiInputJob(3), {
      inputProbes: [probeWithDuration(100), probeWithDuration(200), probeWithDuration(50)],
    });
    const encode = result.commands.find((command) => !command.loudnessMeasurement)!;
    expect(encode.expectedDurationSeconds).toBeCloseTo(350, 3);
  });

  it('is omitted when any input duration is unknown (runner falls back)', () => {
    const result = convertJobSettings(multiInputJob(2), { inputProbes: [probeWithDuration(100), null] });
    const encode = result.commands.find((command) => !command.loudnessMeasurement)!;
    expect(encode.expectedDurationSeconds).toBeUndefined();
  });
});
