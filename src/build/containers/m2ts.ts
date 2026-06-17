/**
 * M2tsSettings -> ffmpeg mpegts muxer options.
 *
 * These options are emitted as muxer option KVs. For a FILE-group output they
 * are appended directly to the mpegts output (`-f mpegts`). In an HLS group
 * the mpegts-level keys CANNOT be applied (ffmpeg >= 7 removed the hls muxer's
 * hls_ts_options pass-through); the HLS assembler drops them with a warning.
 *
 * Unit references (ffmpeg `-h muxer=mpegts`):
 *   muxrate     bits/sec      (MediaConvert Bitrate is also bits/sec)
 *   pat_period  seconds       (MediaConvert PatInterval/PmtInterval are ms)
 *   sdt_period  seconds
 *   pcr_period  milliseconds  (MediaConvert MaxPcrInterval is also ms)
 */
import type { M2tsSettings } from '@aws-sdk/client-mediaconvert';
import type { JobContext } from '@build/context';
import { handled, unsupported, unsupportedAll, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

/**
 * MediaConvert initial PTS: PtsOffsetMode AUTO (the default) -> 2 s;
 * SECONDS / MILLISECONDS use PtsOffset in that unit (console placeholder 2).
 * The ffmpeg mpegts/hls muxers start at 1.4 s (2x the default 0.7 s muxdelay)
 * and output_ts_offset is ADDITIVE on that baseline (verified empirically),
 * so pin the baseline to 0 with muxdelay and set the absolute target.
 */
export function ptsOffsetArgs(mode: string | undefined, value: number | undefined): KeyValueArg[] {
  const target = mode === 'SECONDS' ? (value ?? 2) : mode === 'MILLISECONDS' ? (value ?? 2000) / 1000 : 2; // AUTO (docs + console default)
  return [
    ['muxdelay', '0'],
    ['output_ts_offset', String(target)],
  ];
}

export function m2tsArgs(m2tsSettings: M2tsSettings, jobContext: JobContext, path: string): KeyValueArg[] {
  const muxArgs: KeyValueArg[] = [];
  const flags: string[] = [];

  // ---- bitrate / rate control -------------------------------------------
  if (m2tsSettings.Bitrate !== undefined && m2tsSettings.Bitrate > 0) {
    muxArgs.push(['muxrate', String(m2tsSettings.Bitrate)]);
  }
  // Console default: CBR. MediaConvert then pads to a (possibly computed)
  // mux rate with null packets; ffmpeg only pads when muxrate is set.
  if ((m2tsSettings.RateMode ?? 'CBR') === 'CBR') {
    if (m2tsSettings.Bitrate === undefined || m2tsSettings.Bitrate === 0) {
      jobContext.warn(
        `${path}.RateMode`,
        'CBR (the MediaConvert default) pads to a computed mux rate; without a Bitrate the ffmpeg mpegts muxer emits VBR.',
        m2tsSettings.RateMode ? 'partial' : 'note',
      );
    }
  } else if (m2tsSettings.RateMode === 'VBR') {
    jobContext.warn(
      `${path}.RateMode`,
      'VBR: muxrate acts as a ceiling; the ffmpeg mpegts muxer treats muxrate as a target fill rate.',
      'note',
    );
  }

  // ---- PIDs / table identifiers -----------------------------------------
  if (m2tsSettings.TransportStreamId !== undefined) muxArgs.push(['mpegts_transport_stream_id', String(m2tsSettings.TransportStreamId)]);
  if (m2tsSettings.ProgramNumber !== undefined) muxArgs.push(['mpegts_service_id', String(m2tsSettings.ProgramNumber)]);
  // MediaConvert defaults the PMT PID to 480 (docs); ffmpeg's default is 4096
  muxArgs.push(['mpegts_pmt_start_pid', String(m2tsSettings.PmtPid ?? 480)]);
  muxArgs.push(['mpegts_start_pid', String(m2tsSettings.VideoPid ?? 481)]);
  if (m2tsSettings.VideoPid !== undefined) {
    jobContext.warn(
      `${path}.VideoPid`,
      'Mapped to mpegts_start_pid (first elementary PID); the ffmpeg mpegts muxer assigns the remaining PIDs sequentially and cannot pin individual stream PIDs.',
      'partial',
    );
  }

  // ---- table retransmission intervals -----------------------------------
  // Console default 100 ms == ffmpeg pat_period default 0.1 s, so leaving
  // PatInterval/PmtInterval unset already matches MediaConvert.
  if (m2tsSettings.PatInterval !== undefined && m2tsSettings.PatInterval > 0) {
    muxArgs.push(['pat_period', (m2tsSettings.PatInterval / 1000).toString()]);
  }
  if (m2tsSettings.PmtInterval !== undefined && m2tsSettings.PmtInterval > 0) {
    if (m2tsSettings.PatInterval === undefined || m2tsSettings.PatInterval === 0) {
      muxArgs.push(['pat_period', (m2tsSettings.PmtInterval / 1000).toString()]);
    }
    jobContext.warn(
      `${path}.PmtInterval`,
      'The ffmpeg mpegts muxer uses a single pat_period for both PAT and PMT retransmission; PAT and PMT cannot use different intervals.',
      'partial',
    );
  }

  // ---- PCR ---------------------------------------------------------------
  // Console default PcrControl=PCR_EVERY_PES_PACKET; ffmpeg's automatic PCR
  // cadence (~20 ms) is at least as frequent, so unset already conforms.
  if (m2tsSettings.PcrControl === 'CONFIGURED_PCR_PERIOD' && m2tsSettings.MaxPcrInterval !== undefined) {
    muxArgs.push(['pcr_period', String(m2tsSettings.MaxPcrInterval)]);
  } else if (m2tsSettings.MaxPcrInterval !== undefined) {
    muxArgs.push(['pcr_period', String(m2tsSettings.MaxPcrInterval)]);
  }

  // ---- PTS offset --------------------------------------------------------
  muxArgs.push(...ptsOffsetArgs(m2tsSettings.PtsOffsetMode, m2tsSettings.PtsOffset));

  // ---- DVB SDT -----------------------------------------------------------
  if (m2tsSettings.DvbSdtSettings) muxArgs.push(...dvbSdtArgs(m2tsSettings.DvbSdtSettings, flags));
  // ---- DVB NIT -----------------------------------------------------------
  if (m2tsSettings.DvbNitSettings) muxArgs.push(...dvbNitArgs(m2tsSettings.DvbNitSettings, jobContext, `${path}.DvbNitSettings`));

  if (m2tsSettings.AudioBufferModel === 'DVB') {
    if (!flags.includes('system_b')) flags.push('system_b');
  }

  if (flags.length > 0) muxArgs.push(['mpegts_flags', '+' + flags.join('+')]);
  return muxArgs;
}

function dvbSdtArgs(dvbSdtSettings: NonNullable<M2tsSettings['DvbSdtSettings']>, flags: string[]): KeyValueArg[] {
  const muxArgs: KeyValueArg[] = [];
  // ffmpeg writes the SDT (System B / DVB) when configured with service metadata.
  if (dvbSdtSettings.OutputSdt && dvbSdtSettings.OutputSdt !== 'SDT_NONE') {
    if (!flags.includes('system_b')) flags.push('system_b');
  }
  if (dvbSdtSettings.ServiceName) muxArgs.push(['metadata', `service_name=${dvbSdtSettings.ServiceName}`]);
  if (dvbSdtSettings.ServiceProviderName) muxArgs.push(['metadata', `service_provider=${dvbSdtSettings.ServiceProviderName}`]);
  if (dvbSdtSettings.SdtInterval !== undefined && dvbSdtSettings.SdtInterval > 0) {
    muxArgs.push(['sdt_period', (dvbSdtSettings.SdtInterval / 1000).toString()]);
  }
  return muxArgs;
}

function dvbNitArgs(dvbNitSettings: NonNullable<M2tsSettings['DvbNitSettings']>, jobContext: JobContext, path: string): KeyValueArg[] {
  const muxArgs: KeyValueArg[] = [];
  if (dvbNitSettings.NetworkId !== undefined) muxArgs.push(['mpegts_original_network_id', String(dvbNitSettings.NetworkId)]);
  if (dvbNitSettings.NetworkName) {
    jobContext.warn(
      `${path}.NetworkName`,
      'The ffmpeg mpegts muxer sets the original_network_id but does not write a configurable NIT network name.',
      'partial',
    );
  }
  return muxArgs;
}

// ---------------------------------------------------------------------------
export const m2tsCoverage: CoverageDecl = {
  'M2tsSettings.Bitrate': handled('muxrate'),
  'M2tsSettings.RateMode': handled('CBR padding via muxrate / VBR ceiling (warned)'),
  'M2tsSettings.TransportStreamId': handled('mpegts_transport_stream_id'),
  'M2tsSettings.ProgramNumber': handled('mpegts_service_id'),
  'M2tsSettings.PmtPid': handled('mpegts_pmt_start_pid'),
  'M2tsSettings.VideoPid': handled('mpegts_start_pid (first PID; warned)'),
  'M2tsSettings.PatInterval': handled('pat_period (ms→s)'),
  'M2tsSettings.PmtInterval': handled('shared pat_period (ms→s; warned)'),
  'M2tsSettings.PcrControl': handled('CONFIGURED_PCR_PERIOD → pcr_period'),
  'M2tsSettings.MaxPcrInterval': handled('pcr_period (ms)'),
  'M2tsSettings.PtsOffset': handled('muxdelay 0 + output_ts_offset (absolute; default 2 s)'),
  'M2tsSettings.PtsOffsetMode': handled('AUTO=2 s / SECONDS / MILLISECONDS → absolute output_ts_offset'),
  'M2tsSettings.AudioBufferModel': handled('DVB → mpegts_flags +system_b (default ATSC = unset)'),
  'M2tsSettings.DvbSdtSettings': handled('SDT service metadata + system_b flag'),
  'M2tsSettings.DvbNitSettings': handled('original_network_id'),
  'M2tsSettings.DvbTdtSettings': unsupported('the ffmpeg mpegts muxer does not write a configurable DVB TDT'),

  // PIDs the mpegts muxer cannot pin individually
  'M2tsSettings.AudioPids': unsupported('the ffmpeg mpegts muxer assigns audio elementary PIDs sequentially and cannot pin arbitrary PIDs'),
  'M2tsSettings.PcrPid': unsupported(
    'the ffmpeg mpegts muxer derives the PCR PID from the first stream and cannot set an arbitrary PCR PID',
  ),
  'M2tsSettings.Scte35Pid': unsupported('the ffmpeg mpegts muxer cannot assign an arbitrary SCTE-35 PID'),
  'M2tsSettings.DvbSubPids': unsupported('the ffmpeg mpegts muxer cannot assign arbitrary DVB subtitle PIDs'),
  'M2tsSettings.DvbTeletextPid': unsupported('the ffmpeg mpegts muxer cannot assign an arbitrary DVB teletext PID'),
  'M2tsSettings.TimedMetadataPid': unsupported('the ffmpeg mpegts muxer cannot assign an arbitrary ID3 metadata PID'),
  'M2tsSettings.PrivateMetadataPid': unsupported('the ffmpeg mpegts muxer cannot assign an arbitrary private metadata PID'),

  // EBP / segmentation belong to a segmenting muxer, not the bare mpegts muxer
  'M2tsSettings.EbpAudioInterval': unsupported('Encoder Boundary Point (EBP) markers are not supported by the ffmpeg mpegts muxer'),
  'M2tsSettings.EbpPlacement': unsupported('Encoder Boundary Point (EBP) markers are not supported by the ffmpeg mpegts muxer'),
  'M2tsSettings.MinEbpInterval': unsupported('Encoder Boundary Point (EBP) markers are not supported by the ffmpeg mpegts muxer'),
  'M2tsSettings.ForceTsVideoEbpOrder': unsupported('Encoder Boundary Point (EBP) markers are not supported by the ffmpeg mpegts muxer'),
  'M2tsSettings.SegmentationMarkers': unsupported(
    'segmentation markers (RAI/EBP/PSI) are produced by a segmenting muxer, not the ffmpeg mpegts muxer',
  ),
  'M2tsSettings.SegmentationStyle': unsupported(
    'segment cadence styles are a segmenting-muxer concern, not available in the ffmpeg mpegts muxer',
  ),
  'M2tsSettings.SegmentationTime': unsupported(
    'segment duration belongs to the HLS/DASH segmenter; the bare mpegts muxer does not segment',
  ),
  'M2tsSettings.FragmentTime': unsupported('EBP fragment duration is not supported by the ffmpeg mpegts muxer'),

  // misc TS behaviours with no ffmpeg toggle
  'M2tsSettings.BufferModel': unsupported('the ffmpeg mpegts muxer does not expose a selectable interleaving buffer model'),
  'M2tsSettings.NullPacketBitrate': unsupported(
    'null-packet stuffing is performed automatically when muxrate is set; the rate of extra null packets is not separately configurable',
  ),
  'M2tsSettings.EsRateInPes': unsupported('the ffmpeg mpegts muxer does not write the ES_rate field in the PES header'),
  'M2tsSettings.AudioFramesPerPes': unsupported(
    'the ffmpeg mpegts muxer controls PES payload by size (pes_payload_size), not by a fixed audio-frame count',
  ),
  'M2tsSettings.PreventBufferUnderflow': unsupported(
    'automatic decoder-buffer-underflow prevention is a MediaConvert encoder feature, not an ffmpeg muxer option',
  ),
  'M2tsSettings.DataPTSControl': unsupported(
    'the ffmpeg mpegts muxer cannot drop data/caption packets by PTS relative to the first video packet',
  ),
  'M2tsSettings.AudioDuration': unsupported(
    'matching audio duration to video requires probing/padding done by the MediaConvert encoder, not the ffmpeg mpegts muxer',
  ),
  'M2tsSettings.AudioPtsOffsetDelta': unsupported('a per-track audio PTS delta is not settable on the ffmpeg mpegts muxer'),
  'M2tsSettings.NielsenId3': unsupported('Nielsen inaudible-tone watermark detection and ID3 insertion is not available in ffmpeg'),
  'M2tsSettings.KlvMetadata': unsupported(
    'KLV metadata passthrough requires mapping an input data stream (-map 0:d -c:d copy), which is outside container option scope',
  ),
  'M2tsSettings.Scte35Source': unsupported(
    'SCTE-35 passthrough requires mapping the SCTE-35 data stream, which the ffmpeg mpegts muxer cannot do via container options',
  ),
  'M2tsSettings.Scte35Esam': unsupported('SCTE-35 insertion from an ESAM XML document is not supported by ffmpeg'),

  // DVB SDT
  'DvbSdtSettings.OutputSdt': handled('mpegts_flags +system_b enables the SDT'),
  'DvbSdtSettings.ServiceName': handled('-metadata service_name'),
  'DvbSdtSettings.ServiceProviderName': handled('-metadata service_provider'),
  'DvbSdtSettings.SdtInterval': handled('sdt_period (ms→s)'),

  // DVB NIT
  'DvbNitSettings.NetworkId': handled('mpegts_original_network_id'),
  'DvbNitSettings.NetworkName': unsupported('the ffmpeg mpegts muxer does not write a configurable NIT network name'),
  'DvbNitSettings.NitInterval': unsupported(
    'the ffmpeg mpegts muxer does not write a configurable DVB NIT, so its interval is not settable',
  ),

  // DVB TDT
  'DvbTdtSettings.TdtInterval': unsupported('the ffmpeg mpegts muxer does not write a configurable DVB TDT'),

  ...unsupportedAll('M2tsScte35Esam', 'SCTE-35 insertion from an ESAM XML document is not supported by ffmpeg'),
};
