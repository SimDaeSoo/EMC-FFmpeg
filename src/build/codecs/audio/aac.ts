/**
 * AAC -> native ffmpeg "aac" encoder.
 *
 * The native encoder produces AAC-LC only (sample format fltp). HE-AAC
 * (HEV1/HEV2) and xHE-AAC (XHE) are not available, so those profiles degrade
 * to plain LC with a warning.
 */
import type { AacSettings } from '@aws-sdk/client-mediaconvert';
import { bitrateArg, sampleRateArg, type AudioCodecOut } from '@build/codecs/audio/common';
import type { JobContext } from '@build/context';
import { handled, unsupported, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

/**
 * AacVbrQuality -> ffmpeg native AAC -q:a.
 *
 * M8: the native ffmpeg AAC encoder's VBR is experimental and its useful -q:a
 * scale is roughly 0.1..2 (NOT 1..5). Map the four MediaConvert quality buckets
 * to realistic values 0.5/1/1.5/2 (higher = better quality). This correlation
 * is approximate.
 */
const VBR_QUALITY: Record<string, string> = {
  LOW: '0.5',
  MEDIUM_LOW: '1',
  MEDIUM_HIGH: '1.5',
  HIGH: '2',
};

export function buildAac(
  aacSettings: AacSettings | undefined,
  jobContext: JobContext,
  path: string,
): AudioCodecOut {
  const settings = aacSettings ?? {};
  const codecArgs: KeyValueArg[] = [['c:a', 'aac']];

  // Profile: native encoder only supports AAC-LC.
  switch (settings.CodecProfile) {
    case 'LC':
    case undefined:
      codecArgs.push(['profile:a', 'aac_low']);
      break;
    case 'HEV1':
      codecArgs.push(['profile:a', 'aac_low']);
      jobContext.warn(
        `${path}.CodecProfile`,
        "HE-AAC v1 (HEV1) is not available in ffmpeg's native AAC encoder; encoding as AAC-LC instead.",
        'partial',
      );
      break;
    case 'HEV2':
      codecArgs.push(['profile:a', 'aac_low']);
      jobContext.warn(
        `${path}.CodecProfile`,
        "HE-AAC v2 (HEV2) is not available in ffmpeg's native AAC encoder; encoding as AAC-LC instead.",
        'partial',
      );
      break;
    case 'XHE':
      codecArgs.push(['profile:a', 'aac_low']);
      jobContext.warn(
        `${path}.CodecProfile`,
        'xHE-AAC (USAC) is not available in ffmpeg; encoding as AAC-LC instead.',
        'partial',
      );
      break;
  }

  // Coding mode -> channel count.
  switch (settings.CodingMode) {
    case 'CODING_MODE_1_0':
      codecArgs.push(['ac:a', '1']);
      break;
    case 'CODING_MODE_1_1':
      // M11: dual-mono (1+1) is encoded as a 2-channel stream; ffmpeg's AAC
      // encoder cannot signal the dual-mono channel configuration, so players
      // will treat the two channels as a stereo L/R pair.
      codecArgs.push(['ac:a', '2']);
      jobContext.warn(
        `${path}.CodingMode`,
        'Dual-mono (CODING_MODE_1_1) is emitted as a 2-channel stream; the dual-mono channel-configuration signaling is lost, so players treat it as stereo L/R.',
        'partial',
      );
      break;
    case 'CODING_MODE_2_0':
      codecArgs.push(['ac:a', '2']);
      break;
    case 'CODING_MODE_5_1':
      codecArgs.push(['ac:a', '6']);
      break;
    case 'AD_RECEIVER_MIX':
      codecArgs.push(['ac:a', '2']);
      jobContext.warn(
        `${path}.CodingMode`,
        '1.0 Audio Description (Receiver Mix) is treated as a 2-channel stereo pair; ffmpeg cannot generate the ETSI TS 101 154 receiver-mix metadata.',
        'partial',
      );
      break;
    default:
      // MediaConvert console default is CODING_MODE_2_0 (stereo); ffmpeg
      // would otherwise follow the source channel count.
      codecArgs.push(['ac:a', '2']);
      break;
  }

  // console default: 48 kHz
  codecArgs.push(sampleRateArg(settings.SampleRate ?? 48000)!);

  // Rate control: VBR uses -q:a, CBR uses -b:a.
  if (settings.RateControlMode === 'VBR') {
    const vbrQuality = VBR_QUALITY[settings.VbrQuality ?? 'MEDIUM_HIGH'] ?? '1.5';
    codecArgs.push(['q:a', vbrQuality]);
    jobContext.warn(
      `${path}.VbrQuality`,
      "ffmpeg's native AAC VBR is experimental; the -q:a value is an approximate mapping of the MediaConvert quality bucket and will not match the MediaConvert bitrate exactly.",
      'partial',
    );
  } else {
    // CBR (default): map Bitrate (console default 96 kb/s).
    const bitrate = bitrateArg(settings.Bitrate ?? 96000);
    if (bitrate) codecArgs.push(bitrate);
  }

  return { codecArgs, filters: [] };
}

export const coverage: CoverageDecl = {
  'AacSettings.Bitrate': handled('-b:a (CBR)'),
  'AacSettings.CodecProfile': handled('profile:a aac_low; HE/xHE downgraded to LC with warning'),
  'AacSettings.CodingMode': handled('-ac:a 1/2/6'),
  'AacSettings.RateControlMode': handled('VBR -> -q:a, CBR -> -b:a'),
  'AacSettings.SampleRate': handled('-ar:a'),
  'AacSettings.VbrQuality': handled('LOW..HIGH -> -q:a 0.5..2 (approximate; native AAC VBR is experimental)'),
  'AacSettings.AudioDescriptionBroadcasterMix': unsupported(
    'broadcaster-mixed AD signaling sets the MPEG audio_type descriptor to 3; ffmpeg cannot write this stream-level metadata',
  ),
  'AacSettings.RawFormat': unsupported(
    'LATM/LOAS raw AAC framing is a muxer concern (the latm muxer) and is not selectable per audio stream',
  ),
  'AacSettings.Specification': unsupported(
    'MPEG-2 vs MPEG-4 ADTS signaling toggle is not exposed by the ffmpeg AAC encoder',
  ),
  'AacSettings.LoudnessMeasurementMode': unsupported(
    'xHE-AAC loudness measurement mode (program/anchor) requires the unavailable xHE-AAC encoder',
  ),
  'AacSettings.RapInterval': unsupported(
    'xHE-AAC random-access-point interval requires the unavailable xHE-AAC encoder',
  ),
  'AacSettings.TargetLoudnessRange': unsupported(
    'xHE-AAC loudness target requires the unavailable xHE-AAC encoder',
  ),
};
