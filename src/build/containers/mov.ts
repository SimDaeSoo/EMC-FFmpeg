/**
 * MovSettings -> mov muxer options.
 *
 * Mpeg2FourCCControl XDCAM is expressed via a per-stream tag (`-tag:v xd5b`),
 * which is a valid output option in the muxArgs position.
 */
import type { MovSettings } from '@aws-sdk/client-mediaconvert';
import type { JobContext } from '@build/context';
import { handled, unsupported, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

export function movArgs(movSettings: MovSettings, jobContext: JobContext, path: string): KeyValueArg[] {
  const muxArgs: KeyValueArg[] = [];
  if (movSettings.Mpeg2FourCCControl === 'XDCAM') {
    // XDCAM fourcc for MPEG-2 video streams; applies only when the video codec
    // is MPEG-2 (the user must ensure that).
    // LOW: scope the tag to the FIRST video stream (:0) instead of all video
    // streams, so a multi-video MOV does not get xd5b forced onto every track.
    muxArgs.push(['tag:v:0', 'xd5b']);
    jobContext.warn(
      `${path}.Mpeg2FourCCControl`,
      'XDCAM fourcc (xd5b) applied via -tag:v:0 to the first video stream; only meaningful when that codec is MPEG-2.',
      'note',
    );
  }
  return muxArgs;
}

export const movCoverage: CoverageDecl = {
  'MovSettings.Mpeg2FourCCControl': handled('XDCAM → -tag:v xd5b (warned); MPEG keeps the default fourcc'),
  'MovSettings.CslgAtom': handled('the mov muxer writes ctts/cslg automatically; INCLUDE matches the default behaviour'),
  'MovSettings.ClapAtom': unsupported('the mov muxer does not write a clean-aperture (clap) atom on demand'),
  'MovSettings.PaddingControl': unsupported('Omneon-specific edit-list padding is not supported by the mov muxer'),
  'MovSettings.Reference': unsupported('external reference movies are not supported by the mov muxer; output is always self-contained'),
};
