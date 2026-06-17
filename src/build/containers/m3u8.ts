/**
 * M3u8Settings -> mpegts muxer options for HLS TS segments.
 *
 * NOTE: ffmpeg >= 7 removed the hls muxer's hls_ts_options pass-through, so
 * mpegts_* / muxrate / pcr_period / pat_period keys emitted here can no longer
 * reach the segments; the HLS group assembler drops them with a 'partial'
 * warning. They are therefore only emitted when EXPLICITLY set (defaults that
 * cannot be applied are omitted). Generic format options (muxdelay /
 * output_ts_offset) still apply on the outer hls muxer. Units as in m2ts.ts.
 */
import type { M3u8Settings } from '@aws-sdk/client-mediaconvert';
import { ptsOffsetArgs } from '@build/containers/m2ts';
import type { JobContext } from '@build/context';
import { handled, unsupported, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

export function m3u8Args(m3u8Settings: M3u8Settings, jobContext: JobContext, path: string): KeyValueArg[] {
  const muxArgs: KeyValueArg[] = [];

  if (m3u8Settings.TransportStreamId !== undefined) muxArgs.push(['mpegts_transport_stream_id', String(m3u8Settings.TransportStreamId)]);
  if (m3u8Settings.ProgramNumber !== undefined) muxArgs.push(['mpegts_service_id', String(m3u8Settings.ProgramNumber)]);
  // MediaConvert PID defaults (PMT 480 / first PID 481) are NOT emitted here:
  // they cannot be applied to hls segments anyway (see header note).
  if (m3u8Settings.PmtPid !== undefined) muxArgs.push(['mpegts_pmt_start_pid', String(m3u8Settings.PmtPid)]);
  if (m3u8Settings.VideoPid !== undefined) muxArgs.push(['mpegts_start_pid', String(m3u8Settings.VideoPid)]);
  if (m3u8Settings.VideoPid !== undefined) {
    jobContext.warn(
      `${path}.VideoPid`,
      'Mapped to mpegts_start_pid (first elementary PID); the ffmpeg mpegts muxer cannot pin individual stream PIDs.',
      'partial',
    );
  }
  if (m3u8Settings.PatInterval !== undefined && m3u8Settings.PatInterval > 0) {
    muxArgs.push(['pat_period', (m3u8Settings.PatInterval / 1000).toString()]);
  }
  if (m3u8Settings.PmtInterval !== undefined && m3u8Settings.PmtInterval > 0) {
    if (m3u8Settings.PatInterval === undefined || m3u8Settings.PatInterval === 0) {
      muxArgs.push(['pat_period', (m3u8Settings.PmtInterval / 1000).toString()]);
    }
    jobContext.warn(`${path}.PmtInterval`, 'The ffmpeg mpegts muxer uses a single pat_period for both PAT and PMT.', 'partial');
  }
  if (m3u8Settings.PcrControl === 'CONFIGURED_PCR_PERIOD' && m3u8Settings.MaxPcrInterval !== undefined) {
    muxArgs.push(['pcr_period', String(m3u8Settings.MaxPcrInterval)]);
  } else if (m3u8Settings.MaxPcrInterval !== undefined) {
    muxArgs.push(['pcr_period', String(m3u8Settings.MaxPcrInterval)]);
  }
  // muxdelay/output_ts_offset are generic format options: they stay on the
  // outer hls muxer (not folded into hls_ts_options) and apply to segments.
  muxArgs.push(...ptsOffsetArgs(m3u8Settings.PtsOffsetMode, m3u8Settings.PtsOffset));
  return muxArgs;
}

// ---------------------------------------------------------------------------
export const m3u8Coverage: CoverageDecl = {
  'M3u8Settings.TransportStreamId': handled('mpegts_transport_stream_id (dropped + warned: no hls pass-through in ffmpeg 7+)'),
  'M3u8Settings.ProgramNumber': handled('mpegts_service_id'),
  'M3u8Settings.PmtPid': handled('mpegts_pmt_start_pid'),
  'M3u8Settings.VideoPid': handled('mpegts_start_pid (first PID; warned)'),
  'M3u8Settings.PatInterval': handled('pat_period (ms→s)'),
  'M3u8Settings.PmtInterval': handled('shared pat_period (ms→s; warned)'),
  'M3u8Settings.PcrControl': handled('CONFIGURED_PCR_PERIOD → pcr_period'),
  'M3u8Settings.MaxPcrInterval': handled('pcr_period (ms)'),
  'M3u8Settings.PtsOffset': handled('muxdelay 0 + output_ts_offset (absolute; default 2 s)'),
  'M3u8Settings.PtsOffsetMode': handled('AUTO=2 s / SECONDS / MILLISECONDS → absolute output_ts_offset'),

  'M3u8Settings.AudioPids': unsupported('the ffmpeg mpegts muxer assigns audio PIDs sequentially and cannot pin arbitrary PIDs'),
  'M3u8Settings.PcrPid': unsupported('the ffmpeg mpegts muxer derives the PCR PID and cannot set an arbitrary one'),
  'M3u8Settings.Scte35Pid': unsupported('the ffmpeg mpegts muxer cannot assign an arbitrary SCTE-35 PID'),
  'M3u8Settings.PrivateMetadataPid': unsupported('the ffmpeg mpegts muxer cannot assign an arbitrary private metadata PID'),
  'M3u8Settings.TimedMetadataPid': unsupported('the ffmpeg mpegts muxer cannot assign an arbitrary ID3 metadata PID'),
  'M3u8Settings.AudioFramesPerPes': unsupported('the ffmpeg mpegts muxer controls PES payload by size, not by a fixed audio-frame count'),
  'M3u8Settings.AudioDuration': unsupported(
    'matching audio duration to video requires encoder-side probing/padding, not an ffmpeg muxer option',
  ),
  'M3u8Settings.AudioPtsOffsetDelta': unsupported('a per-track audio PTS delta is not settable on the ffmpeg mpegts muxer'),
  'M3u8Settings.DataPTSControl': unsupported(
    'the ffmpeg mpegts muxer cannot drop data/caption packets by PTS relative to the first video packet',
  ),
  'M3u8Settings.NielsenId3': unsupported('Nielsen inaudible-tone watermark detection and ID3 insertion is not available in ffmpeg'),
  'M3u8Settings.TimedMetadata': unsupported(
    'timed ID3 metadata passthrough requires mapping an input data stream, which is outside container option scope',
  ),
  'M3u8Settings.Scte35Source': unsupported(
    'SCTE-35 passthrough requires mapping the SCTE-35 data stream, which the ffmpeg mpegts muxer cannot do via container options',
  ),
};
