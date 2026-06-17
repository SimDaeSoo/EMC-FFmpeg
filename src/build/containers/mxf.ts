/**
 * MxfSettings -> mxf muxer selection.
 *
 * The MXF profile (shim) selects the ffmpeg format:
 *   D_10 -> mxf_d10 (D-10 / IMX mapping)
 *   everything else (OP1A, XDCAM, XAVC, XDCAM_RDD9) -> mxf
 * Returns { format, args } so index.ts can override `-f`.
 */
import type { MxfSettings } from '@aws-sdk/client-mediaconvert';
import type { JobContext } from '@build/context';
import { handled, unsupported, unsupportedAll, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

export function mxfArgs(mxfSettings: MxfSettings, jobContext: JobContext, path: string): { format: string; args: KeyValueArg[] } {
  let format = 'mxf';
  if (mxfSettings.Profile === 'D_10') {
    format = 'mxf_d10';
  } else if (mxfSettings.Profile === 'XDCAM' || mxfSettings.Profile === 'XDCAM_RDD9') {
    jobContext.warn(
      `${path}.Profile`,
      `MXF profile ${mxfSettings.Profile} is written with the generic mxf muxer; XDCAM-specific descriptor constraints are not enforced.`,
      'note',
    );
  } else if (mxfSettings.Profile === 'XAVC') {
    jobContext.warn(
      `${path}.Profile`,
      'MXF XAVC profile is written with the generic mxf muxer; XAVC-specific OP1a constraints are not enforced.',
      'note',
    );
  }
  return { format, args: [] };
}

export const mxfCoverage: CoverageDecl = {
  'MxfSettings.Profile': handled('D_10 → mxf_d10; OP1A/XDCAM/XAVC/XDCAM_RDD9 → mxf (warned)'),
  'MxfSettings.AfdSignaling': unsupported('the ffmpeg mxf muxer does not copy AFD signaling into the MXF wrapper'),
  'MxfSettings.UncompressedAudioWrapping': unsupported('the ffmpeg mxf muxer does not expose BWF/AES3 PCM frame-wrapping selection'),
  'MxfSettings.XavcProfileSettings': unsupported('XAVC-in-MXF profile tuning is not supported by the ffmpeg mxf muxer'),
  ...unsupportedAll(
    'MxfXavcProfileSettings',
    'XAVC-in-MXF profile tuning (duration mode / ANC data size) is not supported by the ffmpeg mxf muxer',
  ),
};
