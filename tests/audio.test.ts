import type { Output } from '@aws-sdk/client-mediaconvert';
import { buildAudioStreams } from '@build/audio';
import { CommandBuilder, JobContext, resolveOptions } from '@build/context';
import { SourcePlan } from '@build/inputs';
import type { StreamBuild } from '@types';
import { describe, expect, it } from 'vitest';

/** Build a SourcePlan + jobContext with a single input that has one audio selector. */
function setup() {
  const jobContext = new JobContext({} as any, resolveOptions({}));
  const builder = new CommandBuilder(jobContext);
  const source = new SourcePlan(jobContext, builder, [
    { FileInput: 'in.mp4', AudioSelectors: { 'Audio Selector 1': { DefaultSelection: 'DEFAULT' } } } as any,
  ]);
  return { jobContext, source, builder };
}

function run(audioDescription: any): { streams: StreamBuild[]; jobContext: JobContext; builder: CommandBuilder } {
  const { jobContext, source, builder } = setup();
  const output = { AudioDescriptions: [audioDescription] } as unknown as Output;
  const streams = buildAudioStreams(output, jobContext, source, 'OG[0].Outputs[0]');
  return { streams, jobContext, builder };
}

/** Find a codecArg value by key (without the :a suffix matching exactly). */
function codecArgValue(stream: StreamBuild, key: string): string | null | undefined {
  const found = stream.codecArgs.find(([argKey]) => argKey === key);
  return found ? found[1] : undefined;
}

describe('AAC', () => {
  it('maps bitrate, channels, sample rate, and LC profile', () => {
    const { streams } = run({
      CodecSettings: {
        Codec: 'AAC',
        AacSettings: { Bitrate: 128000, CodingMode: 'CODING_MODE_2_0', SampleRate: 48000, CodecProfile: 'LC' },
      },
    });
    const stream = streams[0];
    expect(codecArgValue(stream, 'c:a')).toBe('aac');
    expect(codecArgValue(stream, 'b:a')).toBe('128000');
    expect(codecArgValue(stream, 'ac:a')).toBe('2');
    expect(codecArgValue(stream, 'ar:a')).toBe('48000');
    expect(codecArgValue(stream, 'profile:a')).toBe('aac_low');
  });

  it('maps 5.1 coding mode to 6 channels', () => {
    const { streams } = run({ CodecSettings: { Codec: 'AAC', AacSettings: { CodingMode: 'CODING_MODE_5_1' } } });
    expect(codecArgValue(streams[0], 'ac:a')).toBe('6');
  });

  it('maps VBR rate control to -q:a and warns on HE-AAC profile downgrade', () => {
    const { streams, jobContext } = run({
      CodecSettings: { Codec: 'AAC', AacSettings: { RateControlMode: 'VBR', VbrQuality: 'HIGH', CodecProfile: 'HEV1' } },
    });
    expect(codecArgValue(streams[0], 'q:a')).toBe('2'); // HIGH -> -q:a 2 (M8: realistic native-AAC VBR scale 0.5..2)
    expect(codecArgValue(streams[0], 'b:a')).toBeUndefined();
    expect(jobContext.warnings.some((warning) => /HE-AAC v1/.test(warning.message) && warning.code === 'partial')).toBe(true);
  });

  it('treats AD receiver mix as stereo with a warning', () => {
    const { streams, jobContext } = run({ CodecSettings: { Codec: 'AAC', AacSettings: { CodingMode: 'AD_RECEIVER_MIX' } } });
    expect(codecArgValue(streams[0], 'ac:a')).toBe('2');
    expect(jobContext.warnings.some((warning) => /Receiver Mix/.test(warning.message))).toBe(true);
  });
});

describe('AC3', () => {
  it('maps bitrate, coding mode channels, and dialnorm (negative dB)', () => {
    const { streams } = run({
      CodecSettings: { Codec: 'AC3', Ac3Settings: { Bitrate: 384000, CodingMode: 'CODING_MODE_3_2_LFE', Dialnorm: 27 } },
    });
    const stream = streams[0];
    expect(codecArgValue(stream, 'c:a')).toBe('ac3');
    expect(codecArgValue(stream, 'b:a')).toBe('384000');
    expect(codecArgValue(stream, 'ac:a')).toBe('6');
    expect(codecArgValue(stream, 'dialnorm:a')).toBe('-27');
  });

  it('clamps dialnorm into the -31..-1 range', () => {
    const { streams } = run({ CodecSettings: { Codec: 'AC3', Ac3Settings: { Dialnorm: 99 } } });
    expect(codecArgValue(streams[0], 'dialnorm:a')).toBe('-31');
  });

  it('warns (partial) on DRC profile fields', () => {
    const { jobContext } = run({ CodecSettings: { Codec: 'AC3', Ac3Settings: { DynamicRangeCompressionLine: 'FILM_LIGHT' } } });
    expect(jobContext.warnings.some((warning) => /dynamic range compression/i.test(warning.message) && warning.code === 'partial')).toBe(
      true,
    );
  });
});

describe('EAC3', () => {
  it('maps dialnorm, stereo downmix, and mix levels', () => {
    const { streams } = run({
      CodecSettings: {
        Codec: 'EAC3',
        Eac3Settings: { Dialnorm: 23, StereoDownmix: 'LO_RO', LtRtCenterMixLevel: 0, LoRoSurroundMixLevel: -60 },
      },
    });
    const stream = streams[0];
    expect(codecArgValue(stream, 'c:a')).toBe('eac3');
    expect(codecArgValue(stream, 'dialnorm:a')).toBe('-23');
    expect(codecArgValue(stream, 'dmix_mode:a')).toBe('loro');
    expect(codecArgValue(stream, 'ltrt_cmixlev:a')).toBe('1.0000'); // 0 dB -> linear 1
    expect(codecArgValue(stream, 'loro_surmixlev:a')).toBe('0'); // -60 dB -> mute
  });

  it('maps surround mode signaling', () => {
    const { streams } = run({ CodecSettings: { Codec: 'EAC3', Eac3Settings: { SurroundMode: 'ENABLED', SurroundExMode: 'DISABLED' } } });
    expect(codecArgValue(streams[0], 'dsur_mode:a')).toBe('on');
    expect(codecArgValue(streams[0], 'dsurex_mode:a')).toBe('off');
  });
});

describe('EAC3 Atmos / AC4 fallback', () => {
  it('falls back to eac3 with a partial warning for Atmos', () => {
    const { streams, jobContext } = run({
      CodecSettings: { Codec: 'EAC3_ATMOS', Eac3AtmosSettings: { Bitrate: 448000, CodingMode: 'CODING_MODE_7_1_4' } },
    });
    expect(codecArgValue(streams[0], 'c:a')).toBe('eac3');
    expect(codecArgValue(streams[0], 'b:a')).toBe('448000');
    expect(codecArgValue(streams[0], 'ac:a')).toBe('6'); // 7.1.4 clamped to 5.1
    expect(jobContext.warnings.some((warning) => /Atmos/.test(warning.message) && warning.code === 'partial')).toBe(true);
  });

  it('falls back to eac3 with a partial warning for AC4', () => {
    const { streams, jobContext } = run({
      CodecSettings: { Codec: 'AC4', Ac4Settings: { Bitrate: 256000, CodingMode: 'CODING_MODE_2_0' } },
    });
    expect(codecArgValue(streams[0], 'c:a')).toBe('eac3');
    expect(codecArgValue(streams[0], 'ac:a')).toBe('2');
    expect(jobContext.warnings.some((warning) => /AC-4/.test(warning.message) && warning.code === 'partial')).toBe(true);
  });
});

describe('MP3', () => {
  it('maps VBR to libmp3lame -q:a', () => {
    const { streams } = run({ CodecSettings: { Codec: 'MP3', Mp3Settings: { RateControlMode: 'VBR', VbrQuality: 2, Channels: 2 } } });
    const stream = streams[0];
    expect(codecArgValue(stream, 'c:a')).toBe('libmp3lame');
    expect(codecArgValue(stream, 'q:a')).toBe('2');
    expect(codecArgValue(stream, 'ac:a')).toBe('2');
    expect(codecArgValue(stream, 'b:a')).toBeUndefined();
  });

  it('maps CBR to -b:a', () => {
    const { streams } = run({ CodecSettings: { Codec: 'MP3', Mp3Settings: { RateControlMode: 'CBR', Bitrate: 192000 } } });
    expect(codecArgValue(streams[0], 'b:a')).toBe('192000');
  });
});

describe('MP2 / Opus / Vorbis', () => {
  it('MP2 maps to native mp2', () => {
    const { streams } = run({ CodecSettings: { Codec: 'MP2', Mp2Settings: { Bitrate: 256000, Channels: 2, SampleRate: 48000 } } });
    expect(codecArgValue(streams[0], 'c:a')).toBe('mp2');
    expect(codecArgValue(streams[0], 'b:a')).toBe('256000');
  });

  it('Opus omits non-native sample rates with a warning', () => {
    const { streams, jobContext } = run({ CodecSettings: { Codec: 'OPUS', OpusSettings: { Bitrate: 96000, SampleRate: 44100 } } });
    expect(codecArgValue(streams[0], 'c:a')).toBe('libopus');
    expect(codecArgValue(streams[0], 'ar:a')).toBeUndefined();
    expect(jobContext.warnings.some((warning) => /libopus only supports/.test(warning.message))).toBe(true);
  });

  it('Opus keeps native sample rate', () => {
    const { streams } = run({ CodecSettings: { Codec: 'OPUS', OpusSettings: { SampleRate: 48000 } } });
    expect(codecArgValue(streams[0], 'ar:a')).toBe('48000');
  });

  it('Vorbis maps VbrQuality to -q:a', () => {
    const { streams } = run({ CodecSettings: { Codec: 'VORBIS', VorbisSettings: { VbrQuality: 6, Channels: 2 } } });
    expect(codecArgValue(streams[0], 'c:a')).toBe('libvorbis');
    expect(codecArgValue(streams[0], 'q:a')).toBe('6');
  });
});

describe('WAV / AIFF / FLAC PCM', () => {
  it('WAV maps bit depths to little-endian pcm', () => {
    expect(codecArgValue(run({ CodecSettings: { Codec: 'WAV', WavSettings: { BitDepth: 16 } } }).streams[0], 'c:a')).toBe('pcm_s16le');
    expect(codecArgValue(run({ CodecSettings: { Codec: 'WAV', WavSettings: { BitDepth: 24 } } }).streams[0], 'c:a')).toBe('pcm_s24le');
    expect(codecArgValue(run({ CodecSettings: { Codec: 'WAV', WavSettings: { BitDepth: 32 } } }).streams[0], 'c:a')).toBe('pcm_s32le');
  });

  it('WAV RF64 format warns (muxer option)', () => {
    const { jobContext } = run({ CodecSettings: { Codec: 'WAV', WavSettings: { Format: 'RF64' } } });
    expect(jobContext.warnings.some((warning) => /RF64/.test(warning.message))).toBe(true);
  });

  it('AIFF maps bit depths to big-endian pcm', () => {
    expect(codecArgValue(run({ CodecSettings: { Codec: 'AIFF', AiffSettings: { BitDepth: 24 } } }).streams[0], 'c:a')).toBe('pcm_s24be');
  });

  it('FLAC maps bit depth to sample format', () => {
    const { streams } = run({ CodecSettings: { Codec: 'FLAC', FlacSettings: { BitDepth: 24, Channels: 2, SampleRate: 48000 } } });
    expect(codecArgValue(streams[0], 'c:a')).toBe('flac');
    expect(codecArgValue(streams[0], 'sample_fmt:a')).toBe('s32');
    expect(codecArgValue(run({ CodecSettings: { Codec: 'FLAC', FlacSettings: { BitDepth: 16 } } }).streams[0], 'sample_fmt:a')).toBe('s16');
  });
});

describe('PASSTHROUGH', () => {
  it('maps to -c:a copy', () => {
    const { streams } = run({ CodecSettings: { Codec: 'PASSTHROUGH' } });
    expect(codecArgValue(streams[0], 'c:a')).toBe('copy');
    expect(streams[0].filterChain).toBeUndefined();
  });

  it('drops filters and warns when passthrough has remix settings', () => {
    const { streams, jobContext } = run({
      CodecSettings: { Codec: 'PASSTHROUGH' },
      RemixSettings: { ChannelsOut: 2, ChannelMapping: { OutputChannels: [{ InputChannels: [0, -60] }, { InputChannels: [-60, 0] }] } },
    });
    expect(codecArgValue(streams[0], 'c:a')).toBe('copy');
    expect(streams[0].filterChain).toBeUndefined();
    expect(jobContext.warnings.some((warning) => /passthrough/i.test(warning.message) && warning.code === 'partial')).toBe(true);
  });
});

describe('Audio normalization (loudnorm)', () => {
  it('maps TargetLkfs/TruePeakLimiterThreshold to I/TP, applied per input segment in the graph', () => {
    const { streams, builder } = run({
      CodecSettings: { Codec: 'AAC' },
      AudioNormalizationSettings: { AlgorithmControl: 'CORRECT_AUDIO', TargetLkfs: -16, TruePeakLimiterThreshold: -2 },
    });
    // loudnorm now lives in the filter_complex graph (pre-stitch), not on the
    // output stream chain; the stream maps the normalized label.
    expect(streams[0].src.startsWith('[')).toBe(true);
    const graph = builder.complex.join(';');
    expect(graph).toContain('loudnorm=I=-16:TP=-2');
    expect(streams[0].filterChain ?? []).not.toContain('loudnorm=I=-16:TP=-2');
  });

  it('uses -23 LKFS default for 1770-2 and warns approximation for other algorithms', () => {
    const { jobContext, builder } = run({
      CodecSettings: { Codec: 'AAC' },
      AudioNormalizationSettings: { Algorithm: 'ITU_BS_1770_4', AlgorithmControl: 'CORRECT_AUDIO' },
    });
    const graph = builder.complex.join(';');
    expect(graph).toContain('loudnorm=I=-23');
    expect(jobContext.warnings.some((warning) => /1770_4/.test(warning.message) && warning.code === 'note')).toBe(true);
  });

  it('MEASURE_ONLY does NOT add a loudnorm filter and warns', () => {
    const { streams, jobContext } = run({
      CodecSettings: { Codec: 'AAC' },
      AudioNormalizationSettings: { AlgorithmControl: 'MEASURE_ONLY', TargetLkfs: -16 },
    });
    const chain = streams[0].filterChain ?? [];
    expect(chain.some((entry) => typeof entry === 'string' && entry.includes('loudnorm'))).toBe(false);
    expect(jobContext.warnings.some((warning) => /MEASURE_ONLY/.test(warning.message) && warning.code === 'partial')).toBe(true);
  });
});

describe('Remix pan', () => {
  it('produces a pan filter via remixToPan', () => {
    const { streams } = run({
      CodecSettings: { Codec: 'AAC' },
      RemixSettings: { ChannelsOut: 1, ChannelMapping: { OutputChannels: [{ InputChannels: [0, 0] }] } },
    });
    const chain = streams[0].filterChain ?? [];
    const pan = chain.find((entry) => typeof entry === 'string' && entry.startsWith('pan=')) as string | undefined;
    expect(pan).toBeDefined();
    expect(pan).toContain('pan=1c|');
  });
});

describe('Pitch correction', () => {
  it('adds atempo for slow PAL when enabled', () => {
    const { streams, jobContext } = run({
      CodecSettings: { Codec: 'AAC' },
      AudioPitchCorrectionSettings: { SlowPalPitchCorrection: 'ENABLED' },
    });
    const chain = streams[0].filterChain ?? [];
    expect(chain.includes('atempo=24/25')).toBe(true);
    expect(jobContext.warnings.some((warning) => /Slow PAL/.test(warning.message))).toBe(true);
  });

  it('omits atempo when disabled', () => {
    const { streams } = run({
      CodecSettings: { Codec: 'AAC' },
      AudioPitchCorrectionSettings: { SlowPalPitchCorrection: 'DISABLED' },
    });
    expect((streams[0].filterChain ?? []).includes('atempo=24/25')).toBe(false);
  });
});

describe('Language + title metadata', () => {
  it('writes language (USE_CONFIGURED) and title metadata', () => {
    const { streams } = run({
      CodecSettings: { Codec: 'AAC' },
      LanguageCode: 'ENG',
      LanguageCodeControl: 'USE_CONFIGURED',
      StreamName: 'Director Commentary',
    });
    const md = streams[0].metadata ?? [];
    expect(md).toContainEqual(['language', 'eng']);
    expect(md).toContainEqual(['title', 'Director Commentary']);
  });

  it('prefers CustomLanguageCode over LanguageCode', () => {
    const { streams } = run({
      CodecSettings: { Codec: 'AAC' },
      CustomLanguageCode: 'qaa',
      LanguageCode: 'ENG',
    });
    expect(streams[0].metadata ?? []).toContainEqual(['language', 'qaa']);
  });

  it('warns on FOLLOW_INPUT language semantics but still writes the code', () => {
    const { streams, jobContext } = run({
      CodecSettings: { Codec: 'AAC' },
      LanguageCode: 'FRA',
      LanguageCodeControl: 'FOLLOW_INPUT',
    });
    expect(streams[0].metadata ?? []).toContainEqual(['language', 'fra']);
    expect(jobContext.warnings.some((warning) => /FOLLOW_INPUT/.test(warning.message))).toBe(true);
  });
});

describe('Multiple descriptions + source resolution', () => {
  it('produces one stream per AudioDescription', () => {
    const { jobContext, source } = setup();
    const output = {
      AudioDescriptions: [{ CodecSettings: { Codec: 'AAC' } }, { CodecSettings: { Codec: 'AC3', Ac3Settings: { Bitrate: 192000 } } }],
    } as unknown as Output;
    const streams = buildAudioStreams(output, jobContext, source, 'OG[0].Outputs[0]');
    expect(streams).toHaveLength(2);
    expect(codecArgValue(streams[0], 'c:a')).toBe('aac');
    expect(codecArgValue(streams[1], 'c:a')).toBe('ac3');
    expect(streams[0].src).toBe('0:a:0');
  });

  it('handles an empty AudioDescriptions list', () => {
    const { jobContext, source } = setup();
    const streams = buildAudioStreams({ AudioDescriptions: [] } as unknown as Output, jobContext, source, 'OG[0].Outputs[0]');
    expect(streams).toHaveLength(0);
  });
});

describe('AudioType / channel tagging warnings', () => {
  it('warns that AudioType is not writable', () => {
    const { jobContext } = run({ CodecSettings: { Codec: 'AAC' }, AudioType: 3, AudioTypeControl: 'USE_CONFIGURED' });
    expect(jobContext.warnings.some((warning) => /audio_type/.test(warning.message) && warning.code === 'partial')).toBe(true);
  });

  it('warns that QuickTime channel tags are not settable', () => {
    const { jobContext } = run({ CodecSettings: { Codec: 'AAC' }, AudioChannelTaggingSettings: { ChannelTag: 'L' } });
    expect(jobContext.warnings.some((warning) => /QuickTime/.test(warning.message))).toBe(true);
  });
});
