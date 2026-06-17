/**
 * ContainerSettings -> ffmpeg muxer args (`-f` + format options) + file
 * extension.
 *
 * Output routing (see hls/dash/cmaf/file assemblers):
 *  - FILE group: muxArgs are appended verbatim to the output (so `-f`,
 *    `-movflags`, `-brand`, mpegts options, etc. all apply directly).
 *  - HLS group: keys starting with `mpegts_` (plus muxrate/pcr_period/
 *    pat_period) are DROPPED with a warning -- ffmpeg >= 7 removed the hls
 *    muxer's hls_ts_options pass-through. Generic format options still apply.
 *  - DASH/CMAF groups: non-`f` keys are appended to the dash muxer args.
 *
 * Container -> ffmpeg format / extension table covers every ContainerType enum
 * value (CMFC, F4V, GIF, ISMV, M2TS, M3U8, MOV, MP4, MPD, MXF, OGG, RAW, WEBM,
 * Y4M).
 */
import type { ContainerSettings } from '@aws-sdk/client-mediaconvert';
import type { JobContext } from '@build/context';
import { handled, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

import { cmfcArgs, cmfcCoverage } from '@build/containers/cmfc';
import { f4vArgs, f4vCoverage } from '@build/containers/f4v';
import { m2tsArgs, m2tsCoverage } from '@build/containers/m2ts';
import { m3u8Args, m3u8Coverage } from '@build/containers/m3u8';
import { movArgs, movCoverage } from '@build/containers/mov';
import { mp4Args, mp4Coverage } from '@build/containers/mp4';
import { mpdArgs, mpdCoverage } from '@build/containers/mpd';
import { mxfArgs, mxfCoverage } from '@build/containers/mxf';

export interface ContainerOut {
  muxArgs: KeyValueArg[];
  extension: string;
}

/** Static container -> { format, extension }. `format` null means no `-f`. */
const TABLE: Record<string, { format: string | null; extension: string }> = {
  MP4: { format: 'mp4', extension: 'mp4' },
  MOV: { format: 'mov', extension: 'mov' },
  M2TS: { format: 'mpegts', extension: 'ts' },
  M3U8: { format: 'hls', extension: 'm3u8' },
  MXF: { format: 'mxf', extension: 'mxf' },
  WEBM: { format: 'webm', extension: 'webm' },
  MPD: { format: 'dash', extension: 'mpd' },
  CMFC: { format: 'mp4', extension: 'cmfc' },
  F4V: { format: 'mp4', extension: 'f4v' },
  ISMV: { format: 'ismv', extension: 'ismv' },
  OGG: { format: 'ogg', extension: 'ogg' },
  Y4M: { format: 'yuv4mpegpipe', extension: 'y4m' },
  GIF: { format: 'gif', extension: 'gif' },
  RAW: { format: null, extension: 'raw' },
};

export function containerArgs(containerSettings: ContainerSettings | undefined, jobContext: JobContext, path: string): ContainerOut {
  const container = containerSettings?.Container;
  const tableEntry = (container && TABLE[container]) || TABLE.MP4;
  const muxArgs: KeyValueArg[] = [];
  let format = tableEntry.format;

  // MXF profile may switch the format to mxf_d10.
  if (container === 'MXF' && containerSettings?.MxfSettings) {
    const mxfResult = mxfArgs(containerSettings.MxfSettings, jobContext, `${path}.MxfSettings`);
    format = mxfResult.format;
    pushUnique(muxArgs, mxfResult.args);
  }

  if (format !== null) muxArgs.unshift(['f', format]);

  switch (container) {
    case 'MP4':
      // M3: even with no Mp4Settings, MediaConvert's default MoovPlacement is
      // PROGRESSIVE_DOWNLOAD (faststart). Always call mp4Args (with {} default)
      // so a bare {Container:'MP4'} still emits -movflags +faststart.
      pushUnique(muxArgs, mp4Args(containerSettings?.Mp4Settings ?? {}));
      break;
    case 'MOV':
      if (containerSettings?.MovSettings) pushUnique(muxArgs, movArgs(containerSettings.MovSettings, jobContext, `${path}.MovSettings`));
      break;
    case 'M2TS':
      if (containerSettings?.M2tsSettings)
        pushUnique(muxArgs, m2tsArgs(containerSettings.M2tsSettings, jobContext, `${path}.M2tsSettings`));
      break;
    case 'M3U8':
      if (containerSettings?.M3u8Settings)
        pushUnique(muxArgs, m3u8Args(containerSettings.M3u8Settings, jobContext, `${path}.M3u8Settings`));
      break;
    case 'F4V':
      // F4V is an MP4 brand; emit f4v major brand + faststart.
      pushUnique(muxArgs, [['brand', 'f4v']]);
      if (containerSettings?.F4vSettings) pushUnique(muxArgs, f4vArgs(containerSettings.F4vSettings));
      break;
    case 'CMFC':
      // Standalone fragmented MP4 with CMAF structure.
      pushUnique(muxArgs, [['movflags', '+cmaf+separate_moof']]);
      if (containerSettings?.CmfcSettings) pushUnique(muxArgs, cmfcArgs(containerSettings.CmfcSettings));
      break;
    case 'MPD':
      if (containerSettings?.MpdSettings) pushUnique(muxArgs, mpdArgs(containerSettings.MpdSettings));
      break;
    case 'RAW':
      jobContext.warn(
        path,
        'RAW container has no ffmpeg muxer; ffmpeg selects the format from the codec/extension. No -f is emitted.',
        'note',
      );
      break;
    default:
      break;
  }

  return { muxArgs, extension: tableEntry.extension };
}

/** Append KVs, skipping keys already present (first wins), except repeatable keys. */
const REPEATABLE = new Set(['metadata', 'map']);
function pushUnique(destination: KeyValueArg[], source: KeyValueArg[]): void {
  for (const keyValue of source) {
    if (!REPEATABLE.has(keyValue[0]) && destination.some(([key]) => key === keyValue[0])) continue;
    destination.push(keyValue);
  }
}

// ---------------------------------------------------------------------------
export const coverage: CoverageDecl = {
  'ContainerSettings.Container': handled('selects the ffmpeg muxer (-f) and file extension'),
  'ContainerSettings.Mp4Settings': handled(),
  'ContainerSettings.MovSettings': handled(),
  'ContainerSettings.M2tsSettings': handled(),
  'ContainerSettings.M3u8Settings': handled(),
  'ContainerSettings.MxfSettings': handled(),
  'ContainerSettings.F4vSettings': handled(),
  'ContainerSettings.CmfcSettings': handled(),
  'ContainerSettings.MpdSettings': handled(),
  ...mp4Coverage,
  ...movCoverage,
  ...m2tsCoverage,
  ...m3u8Coverage,
  ...mxfCoverage,
  ...f4vCoverage,
  ...cmfcCoverage,
  ...mpdCoverage,
};
