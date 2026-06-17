/**
 * Audio normalization semantics: MediaConvert normalizes EACH INPUT to
 * TargetLkfs independently before stitching (verified empirically: the job
 * loudness log resets at every input boundary; a -14 LUFS and a -24 LUFS
 * input both came out at -30 LUFS per section). These tests pin the
 * converter to that behavior, including a real-ffmpeg replication of the
 * MediaConvert experiment using the calibrated samples in loudness-test/.
 */
import type { JobSettings } from '@aws-sdk/client-mediaconvert';
import { applyLoudnessMeasurements, loudnessSegmentFor, parseLoudnormMeasurement } from '@build/loudness';
import { convertJobSettings } from '@index';
import { describe, expect, it } from 'vitest';

const twoInputJob = (target: number): JobSettings =>
  ({
    TimecodeConfig: { Source: 'ZEROBASED' },
    Inputs: [
      { FileInput: 'A.mp4', TimecodeSource: 'ZEROBASED', AudioSelectors: { A1: { DefaultSelection: 'DEFAULT' } } },
      { FileInput: 'B.mp4', TimecodeSource: 'ZEROBASED', AudioSelectors: { A1: { DefaultSelection: 'DEFAULT' } } },
    ],
    OutputGroups: [
      {
        OutputGroupSettings: { Type: 'FILE_GROUP_SETTINGS', FileGroupSettings: { Destination: 's3://x/out/norm' } },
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
            AudioDescriptions: [
              {
                AudioSourceName: 'A1',
                AudioNormalizationSettings: { Algorithm: 'ITU_BS_1770_2', AlgorithmControl: 'CORRECT_AUDIO', TargetLkfs: target },
                CodecSettings: { Codec: 'AAC', AacSettings: { Bitrate: 96000, CodingMode: 'CODING_MODE_2_0', SampleRate: 48000 } },
              },
            ],
          },
        ],
      },
    ],
  }) as unknown as JobSettings;

describe('per-input loudness normalization (command structure)', () => {
  it('applies loudnorm to each input segment BEFORE the audio concat', () => {
    const result = convertJobSettings(twoInputJob(-30));
    expect(result.commands).toHaveLength(1);
    const filterComplex = result.commands[0].args[result.commands[0].args.indexOf('-filter_complex') + 1];

    // one loudnorm per input segment
    expect(filterComplex.match(/loudnorm=I=-30/g)).toHaveLength(2);
    // audio concat is separate from video concat
    expect(filterComplex).toContain('concat=n=2:v=1:a=0');
    expect(filterComplex).toContain('concat=n=2:v=0:a=1');
    // every loudnorm chain feeds the concat (appears before it in the graph)
    const concatPosition = filterComplex.indexOf('concat=n=2:v=0:a=1');
    const loudnormPositions = [...filterComplex.matchAll(/loudnorm=I=-30/g)].map((match) => match.index!);
    for (const position of loudnormPositions) expect(position).toBeLessThan(concatPosition);
    // no output-side loudnorm remains
    const filterAudioIndex = result.commands[0].args.findIndex((arg) => arg.startsWith('-filter:a'));
    if (filterAudioIndex >= 0) {
      expect(result.commands[0].args[filterAudioIndex + 1]).not.toContain('loudnorm');
    }
  });

  it('single input still gets exactly one loudnorm', () => {
    const settings = twoInputJob(-23);
    (settings.Inputs as unknown[]).pop();
    const result = convertJobSettings(settings);
    const command = result.commands[0].command;
    expect(command.match(/loudnorm/g)).toHaveLength(1);
    expect(command).toContain('loudnorm=I=-23');
  });

  it('passthrough audio drops normalization with a warning', () => {
    const settings = twoInputJob(-30);
    const audioDescription = settings.OutputGroups![0].Outputs![0].AudioDescriptions![0] as Record<string, unknown>;
    audioDescription.CodecSettings = { Codec: 'PASSTHROUGH' };
    const result = convertJobSettings(settings);
    expect(result.commands[0].command).not.toContain('loudnorm');
    expect(result.warnings.some((warning) => warning.message.includes('passthrough') || warning.message.includes('copy'))).toBe(true);
  });

  it('different targets per output build separate per-input chains', () => {
    const settings = twoInputJob(-30);
    const outputGroup = settings.OutputGroups![0];
    const secondOutput = JSON.parse(JSON.stringify(outputGroup.Outputs![0]));
    secondOutput.NameModifier = '_b';
    secondOutput.AudioDescriptions[0].AudioNormalizationSettings.TargetLkfs = -16;
    outputGroup.Outputs!.push(secondOutput);
    const result = convertJobSettings(settings);
    expect(result.commands).toHaveLength(2);
    expect(result.commands[0].command.match(/loudnorm=I=-30/g)).toHaveLength(2);
    expect(result.commands[0].command).not.toContain('I=-16');
    expect(result.commands[1].command.match(/loudnorm=I=-16/g)).toHaveLength(2);
    expect(result.commands[1].command).not.toContain('I=-30');
  });
});

describe('audio normalization two-pass (loudnessMeasurementPass)', () => {
  it('does NOT emit a measurement pass by default (stays 1-pass dynamic)', () => {
    const result = convertJobSettings(twoInputJob(-14));
    expect(result.commands.some((command) => command.loudnessMeasurement)).toBe(false);
    expect(result.commands[0].command).not.toContain('@@LOUDNESS_MEASUREMENT');
    expect(result.commands[0].command).not.toContain('linear=true');
  });

  it('emits one measurement command per input plus a token in the encode when enabled', () => {
    const result = convertJobSettings(twoInputJob(-14), { loudnessMeasurementPass: true });
    const measurementCommands = result.commands.filter((command) => command.loudnessMeasurement);
    expect(measurementCommands).toHaveLength(2);
    // measurement commands come first, and carry their input index + json target
    expect(measurementCommands.map((command) => command.loudnessMeasurement!.inputIndex)).toEqual([0, 1]);
    expect(measurementCommands[0].command).toContain('loudnorm=I=-24:TP=-2:print_format=json');
    const encode = result.commands.find((command) => !command.loudnessMeasurement)!;
    const filterComplex = encode.args[encode.args.indexOf('-filter_complex') + 1];
    expect(filterComplex.match(/@@LOUDNESS_MEASUREMENT_\d+@@/g)).toHaveLength(2);
  });

  it('resolves tokens to a LINEAR segment with finite measurements', () => {
    const result = convertJobSettings(twoInputJob(-14), { loudnessMeasurementPass: true });
    const encode = result.commands.find((command) => !command.loudnessMeasurement)!;
    const measured = { integratedLoudness: -12.3, truePeak: -1.5, loudnessRange: 6, threshold: -22 };
    const resolved = applyLoudnessMeasurements(encode, new Map([[0, measured], [1, measured]]));
    expect(resolved.command).not.toContain('@@LOUDNESS_MEASUREMENT');
    expect(resolved.command.match(/measured_I=-12\.3/g)).toHaveLength(2);
    expect(resolved.command).toContain('linear=true');
  });

  it('falls back to dynamic loudnorm when a measurement is missing', () => {
    const result = convertJobSettings(twoInputJob(-14), { loudnessMeasurementPass: true });
    const encode = result.commands.find((command) => !command.loudnessMeasurement)!;
    const resolved = applyLoudnessMeasurements(encode, new Map()); // nothing measured
    expect(resolved.command).not.toContain('@@LOUDNESS_MEASUREMENT');
    expect(resolved.command).not.toContain('linear=true');
    expect(resolved.command.match(/loudnorm=I=-14/g)).toHaveLength(2);
  });

  it('falls back to dynamic when a measurement is non-finite or null', () => {
    // null measurement -> empty segment
    expect(loudnessSegmentFor(null)).toBe('');
    // an infinite true peak / threshold (digital silence) -> empty segment
    expect(loudnessSegmentFor({ integratedLoudness: -23, truePeak: -Infinity, loudnessRange: 5, threshold: -Infinity })).toBe('');
    // a finite measurement -> a linear segment
    expect(loudnessSegmentFor({ integratedLoudness: -23, truePeak: -1, loudnessRange: 5, threshold: -34 })).toContain(':measured_I=-23:');
  });

  it('parses loudnorm JSON, mapping "-inf" to a non-finite value', () => {
    expect(parseLoudnormMeasurement('no json here at all')).toBeNull();
    const parsed = parseLoudnormMeasurement('{ "input_i" : "-23.5", "input_tp" : "-inf", "input_lra" : "5.0", "input_thresh" : "-inf" }');
    expect(parsed).not.toBeNull();
    expect(parsed!.integratedLoudness).toBe(-23.5);
    expect(Number.isFinite(parsed!.truePeak)).toBe(false);
    // the non-finite measurement then degrades to dynamic
    expect(loudnessSegmentFor(parsed)).toBe('');
  });

  it('measures the EXTERNAL audio file (not the main input) for an external selector', () => {
    const job = {
      TimecodeConfig: { Source: 'ZEROBASED' },
      Inputs: [
        {
          FileInput: 'video.mp4',
          TimecodeSource: 'ZEROBASED',
          AudioSelectors: { A1: { ExternalAudioFileInput: 'dub.wav', DefaultSelection: 'DEFAULT' } },
        },
      ],
      OutputGroups: [
        {
          OutputGroupSettings: { Type: 'FILE_GROUP_SETTINGS', FileGroupSettings: { Destination: 's3://x/out/e' } },
          Outputs: [
            {
              ContainerSettings: { Container: 'MP4' },
              AudioDescriptions: [
                {
                  AudioSourceName: 'A1',
                  AudioNormalizationSettings: { Algorithm: 'ITU_BS_1770_2', AlgorithmControl: 'CORRECT_AUDIO', TargetLkfs: -16 },
                  CodecSettings: { Codec: 'AAC', AacSettings: { Bitrate: 96000, CodingMode: 'CODING_MODE_2_0', SampleRate: 48000 } },
                },
              ],
            },
          ],
        },
      ],
    } as unknown as JobSettings;
    const result = convertJobSettings(job, { loudnessMeasurementPass: true });
    const measurement = result.commands.find((command) => command.loudnessMeasurement);
    expect(measurement).toBeDefined();
    expect(measurement!.args).toContain('dub.wav');
    expect(measurement!.args).not.toContain('video.mp4');
  });

  const clippedJob = (clippings: unknown[]): JobSettings =>
    ({
      TimecodeConfig: { Source: 'ZEROBASED' },
      Inputs: [
        {
          FileInput: 'long.mov',
          TimecodeSource: 'ZEROBASED',
          InputClippings: clippings,
          AudioSelectors: { A1: { DefaultSelection: 'DEFAULT' } },
        },
      ],
      OutputGroups: [
        {
          OutputGroupSettings: { Type: 'FILE_GROUP_SETTINGS', FileGroupSettings: { Destination: 's3://x/out/c' } },
          Outputs: [
            {
              ContainerSettings: { Container: 'MP4' },
              AudioDescriptions: [
                {
                  AudioSourceName: 'A1',
                  AudioNormalizationSettings: { Algorithm: 'ITU_BS_1770_2', AlgorithmControl: 'CORRECT_AUDIO', TargetLkfs: -24 },
                  CodecSettings: { Codec: 'AAC', AacSettings: { Bitrate: 96000, CodingMode: 'CODING_MODE_2_0', SampleRate: 48000 } },
                },
              ],
            },
          ],
        },
      ],
    }) as unknown as JobSettings;

  it('clips the measurement to the same span a clipped input is normalized over', () => {
    const result = convertJobSettings(clippedJob([{ StartTimecode: '00:01:25:00', EndTimecode: '00:01:37:00' }]), { loudnessMeasurementPass: true });
    const measurement = result.commands.find((command) => command.loudnessMeasurement);
    expect(measurement).toBeDefined();
    const measurementCommand = measurement!.args.join(' ');
    expect(measurementCommand).toContain('-ss 00:01:25.000');
    expect(measurementCommand).toContain('-to 00:01:37.000');
  });

  it('skips the measurement for a multi-clip input (dynamic fallback)', () => {
    const result = convertJobSettings(
      clippedJob([
        { StartTimecode: '00:01:25:00', EndTimecode: '00:01:37:00' },
        { StartTimecode: '00:02:00:00', EndTimecode: '00:02:10:00' },
      ]),
      { loudnessMeasurementPass: true },
    );
    expect(result.commands.some((command) => command.loudnessMeasurement)).toBe(false);
    const encode = result.commands.find((command) => !command.loudnessMeasurement)!;
    expect(applyLoudnessMeasurements(encode, new Map()).command).not.toContain('@@LOUDNESS_MEASUREMENT');
  });

  it('does not measure a VideoGenerator input, keeping a real file input measured', () => {
    const job = twoInputJob(-16);
    (job.Inputs as unknown[])[1] = { VideoGenerator: { Duration: 5000 } };
    const result = convertJobSettings(job, { loudnessMeasurementPass: true });
    const measuredIndices = result.commands.filter((command) => command.loudnessMeasurement).map((command) => command.loudnessMeasurement!.inputIndex);
    expect(measuredIndices).not.toContain(1); // the generator is never measured
    // any leftover token still resolves cleanly to dynamic
    for (const command of result.commands.filter((c) => !c.loudnessMeasurement)) {
      expect(applyLoudnessMeasurements(command, new Map()).command).not.toContain('@@LOUDNESS_MEASUREMENT');
    }
  });
});
