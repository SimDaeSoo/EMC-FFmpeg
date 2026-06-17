/**
 * F4vSettings -> mp4 muxer options (F4V is an MP4 brand variant).
 */
import type { F4vSettings } from '@aws-sdk/client-mediaconvert';
import { handled, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

export function f4vArgs(f4vSettings: F4vSettings): KeyValueArg[] {
  const muxArgs: KeyValueArg[] = [];
  if (f4vSettings.MoovPlacement === 'PROGRESSIVE_DOWNLOAD') muxArgs.push(['movflags', '+faststart']);
  return muxArgs;
}

export const f4vCoverage: CoverageDecl = {
  'F4vSettings.MoovPlacement': handled('PROGRESSIVE_DOWNLOAD → movflags +faststart; NORMAL is the default'),
};
