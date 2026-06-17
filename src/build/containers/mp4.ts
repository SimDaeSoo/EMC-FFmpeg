/**
 * Mp4Settings -> mov/mp4 muxer options.
 */
import type { Mp4Settings } from '@aws-sdk/client-mediaconvert';
import { handled, unsupported, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

export function mp4Args(mp4Settings: Mp4Settings): KeyValueArg[] {
  const muxArgs: KeyValueArg[] = [];
  const movflags: string[] = [];
  // console default is PROGRESSIVE_DOWNLOAD; only NORMAL keeps moov at the end
  if (mp4Settings.MoovPlacement !== 'NORMAL') movflags.push('faststart');
  if (movflags.length > 0) muxArgs.push(['movflags', '+' + movflags.join('+')]);
  if (mp4Settings.Mp4MajorBrand) muxArgs.push(['brand', mp4Settings.Mp4MajorBrand]);
  return muxArgs;
}

export const mp4Coverage: CoverageDecl = {
  'Mp4Settings.MoovPlacement': handled('PROGRESSIVE_DOWNLOAD → movflags +faststart; NORMAL is the mov muxer default'),
  'Mp4Settings.Mp4MajorBrand': handled('-brand'),
  'Mp4Settings.CslgAtom': handled('the mov muxer writes ctts/cslg automatically; INCLUDE matches the default behaviour'),
  'Mp4Settings.FreeSpaceBox': unsupported('the mov muxer does not write a free-space (free) box after moov on demand'),
  'Mp4Settings.AudioDuration': unsupported(
    'matching audio duration to video requires encoder-side probing/padding, not a mov muxer option',
  ),
  'Mp4Settings.CttsVersion': unsupported('the mov muxer does not expose a ctts box version toggle'),
  'Mp4Settings.C2paManifest': unsupported('C2PA manifest generation and signing is not supported by ffmpeg'),
  'Mp4Settings.CertificateSecret': unsupported('C2PA signing certificates (AWS Secrets Manager) are not used by ffmpeg'),
  'Mp4Settings.SigningKmsKey': unsupported('C2PA manifest signing with an AWS KMS key is not supported by ffmpeg'),
};
