/**
 * Output group settings -> muxer-level option sets consumed by the group
 * assemblers (file/hls/dash/cmaf/mss).
 *
 * Each `*GroupOpts` returns the shared GroupOpts shape. The assemblers already
 * emit the core flags (-f, hls_time, seg_duration, master_pl_name, …); the
 * `muxArgs` returned here ADD to those. Repeated -hls_flags overrides, so any
 * hls_flags we emit are combined into a single ['hls_flags', '+a+b'] entry.
 *
 * Runtime warnings are emitted ONLY for handled-but-approximated fields that
 * are present. Unsupported fields are warned by the registry walker.
 */
import type {
  CmafGroupSettings,
  DashIsoGroupSettings,
  FileGroupSettings,
  HlsGroupSettings,
  MsSmoothGroupSettings,
} from '@aws-sdk/client-mediaconvert';
import type { JobContext } from '@build/context';
import { handled, unsupported, unsupportedAll, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

export interface GroupOpts {
  muxArgs: KeyValueArg[];
  destination?: string;
  /** seconds */
  segmentLength?: number;
  /** write a master/variant playlist file name */
  masterName?: string;
  /** segment filename pattern (hls) */
  segmentPattern?: string;
  /** put each variant in its own directory (hls DirectoryStructure) */
  perVariantSubdir?: boolean;
  singleFile?: boolean;
}

// ===========================================================================
// FILE
// ===========================================================================
export function fileGroupOpts(fileGroupSettings: FileGroupSettings | undefined, _jobContext: JobContext, _path: string): GroupOpts {
  return { muxArgs: [], destination: fileGroupSettings?.Destination };
}

// ===========================================================================
// HLS
// ===========================================================================
export function hlsGroupOpts(hlsGroupSettings: HlsGroupSettings, jobContext: JobContext, path: string): GroupOpts {
  const muxArgs: KeyValueArg[] = [];
  const flags: string[] = [];

  if (hlsGroupSettings.SegmentLengthControl === 'EXACT') flags.push('split_by_time');
  if (hlsGroupSettings.ProgramDateTime === 'INCLUDE') {
    flags.push('program_date_time');
    if (hlsGroupSettings.ProgramDateTimePeriod !== undefined) {
      jobContext.warn(
        `${path}.ProgramDateTimePeriod`,
        'The ffmpeg hls muxer writes EXT-X-PROGRAM-DATE-TIME per segment; a custom insertion period is not configurable.',
        'note',
      );
    }
  }
  // MediaConvert writes integer EXTINF durations unless FLOATING_POINT is
  // explicitly selected (verified against real job output).
  if (hlsGroupSettings.ManifestDurationFormat !== 'FLOATING_POINT') flags.push('round_durations');

  if (hlsGroupSettings.BaseUrl) muxArgs.push(['hls_base_url', hlsGroupSettings.BaseUrl]);

  // Encryption: STATIC_KEY -> hls_key_info_file (the user must create it).
  if (hlsGroupSettings.Encryption) hlsEncryption(hlsGroupSettings.Encryption, jobContext, `${path}.Encryption`, muxArgs);

  if (flags.length > 0) muxArgs.push(['hls_flags', '+' + flags.join('+')]);

  return {
    muxArgs,
    destination: hlsGroupSettings.Destination,
    segmentLength: hlsGroupSettings.SegmentLength ?? 10,
    masterName: 'master.m3u8',
    singleFile: hlsGroupSettings.SegmentControl === 'SINGLE_FILE',
  };
}

function hlsEncryption(
  encryption: NonNullable<HlsGroupSettings['Encryption']>,
  jobContext: JobContext,
  path: string,
  muxArgs: KeyValueArg[],
): void {
  if (encryption.Type === 'STATIC_KEY' || encryption.StaticKeyProvider) {
    const staticKeyProvider = encryption.StaticKeyProvider;
    const keyInfoFileName = 'static.keyinfo';
    muxArgs.push(['hls_key_info_file', keyInfoFileName]);
    const lines: string[] = [];
    lines.push(`line 1 = key URI (${staticKeyProvider?.Url ?? '<key URL>'})`);
    lines.push(
      'line 2 = local path to the 16-byte AES-128 key file' +
        (staticKeyProvider?.StaticKeyValue ? ` (hex key ${staticKeyProvider.StaticKeyValue})` : ''),
    );
    if (encryption.ConstantInitializationVector) lines.push(`line 3 = IV ${encryption.ConstantInitializationVector}`);
    jobContext.warn(
      path,
      `AES-128 HLS encryption: create a key info file "${keyInfoFileName}" with — ${lines.join('; ')} — before running ffmpeg.`,
      'partial',
    );
    if (encryption.EncryptionMethod === 'SAMPLE_AES') {
      jobContext.warn(
        `${path}.EncryptionMethod`,
        'The ffmpeg hls muxer only performs AES-128 segment encryption; SAMPLE-AES is not available.',
        'note',
      );
    }
  }
}

// ===========================================================================
// DASH
// ===========================================================================
export function dashGroupOpts(dashGroupSettings: DashIsoGroupSettings, jobContext: JobContext, path: string): GroupOpts {
  const muxArgs: KeyValueArg[] = [];

  if (dashGroupSettings.FragmentLength !== undefined) muxArgs.push(['frag_duration', String(dashGroupSettings.FragmentLength)]);
  if (dashGroupSettings.SegmentLengthControl === 'EXACT') {
    jobContext.warn(
      `${path}.SegmentLengthControl`,
      'The ffmpeg dash muxer splits segments at GOP boundaries; exact segment lengths are approximate.',
      'note',
    );
  }
  if (dashGroupSettings.MpdProfile === 'ON_DEMAND_PROFILE') {
    jobContext.warn(
      `${path}.MpdProfile`,
      'On-demand profile is approximated by single-file storage; enable Segment control SINGLE_FILE for a true single-file on-demand layout.',
      'note',
    );
  }
  if (dashGroupSettings.WriteSegmentTimelineInRepresentation === 'ENABLED') {
    jobContext.warn(
      `${path}.WriteSegmentTimelineInRepresentation`,
      'The ffmpeg dash muxer already writes the SegmentTimeline inside each Representation (use_timeline); its location is not configurable.',
      'note',
    );
  }

  return {
    muxArgs,
    destination: dashGroupSettings.Destination,
    segmentLength: dashGroupSettings.SegmentLength ?? 30,
    // console placeholder shows SINGLE_FILE as the server default for DASH
    singleFile: dashGroupSettings.SegmentControl !== 'SEGMENTED_FILES',
  };
}

// ===========================================================================
// CMAF
// ===========================================================================
export function cmafGroupOpts(cmafGroupSettings: CmafGroupSettings, jobContext: JobContext, path: string): GroupOpts {
  const muxArgs: KeyValueArg[] = [];

  if (cmafGroupSettings.FragmentLength !== undefined) muxArgs.push(['frag_duration', String(cmafGroupSettings.FragmentLength)]);
  // console defaults: both manifests ENABLED
  if (cmafGroupSettings.WriteHlsManifest !== 'DISABLED') {
    muxArgs.push(['hls_playlist', '1']);
    muxArgs.push(['hls_master_name', 'master.m3u8']);
  }
  if (cmafGroupSettings.SegmentLengthControl === 'EXACT') {
    jobContext.warn(
      `${path}.SegmentLengthControl`,
      'The ffmpeg dash muxer splits segments at GOP boundaries; exact segment lengths are approximate.',
      'note',
    );
  }
  if (cmafGroupSettings.MpdProfile === 'ON_DEMAND_PROFILE') {
    jobContext.warn(
      `${path}.MpdProfile`,
      'On-demand profile is approximated by single-file storage; enable Segment control SINGLE_FILE for a true single-file on-demand layout.',
      'note',
    );
  }
  if (cmafGroupSettings.WriteSegmentTimelineInRepresentation === 'ENABLED') {
    jobContext.warn(
      `${path}.WriteSegmentTimelineInRepresentation`,
      'The ffmpeg dash muxer already writes the SegmentTimeline inside each Representation (use_timeline).',
      'note',
    );
  }

  return {
    muxArgs,
    destination: cmafGroupSettings.Destination,
    segmentLength: cmafGroupSettings.SegmentLength ?? 10,
    // console default for CMAF is SINGLE_FILE
    singleFile: cmafGroupSettings.SegmentControl !== 'SEGMENTED_FILES',
  };
}

// ===========================================================================
// MS SMOOTH
// ===========================================================================
export function mssGroupOpts(msSmoothGroupSettings: MsSmoothGroupSettings, jobContext: JobContext, path: string): GroupOpts {
  if (msSmoothGroupSettings.ManifestEncoding === 'UTF16') {
    jobContext.warn(
      `${path}.ManifestEncoding`,
      'The ffmpeg smoothstreaming muxer writes a UTF-8 manifest; UTF-16 output is not available.',
      'partial',
    );
  }
  if (msSmoothGroupSettings.FragmentLengthControl === 'EXACT') {
    jobContext.warn(
      `${path}.FragmentLengthControl`,
      'The ffmpeg smoothstreaming muxer fragments at GOP boundaries; exact fragment lengths are approximate.',
      'note',
    );
  }
  return {
    muxArgs: [],
    destination: msSmoothGroupSettings.Destination,
    segmentLength: msSmoothGroupSettings.FragmentLength ?? 2,
  };
}

// ===========================================================================
// Coverage
// ===========================================================================
const NO_LOCAL_S3 = 'S3 destination storage options (ACL, storage class, server-side encryption) do not apply to local ffmpeg output';
const SPEKE = 'SPEKE DRM key exchange requires a DRM key provider and is not available in ffmpeg';
const ADDL_MANIFEST = 'generating additional/alternate manifests requires post-processing the ffmpeg output, not a muxer option';
const TRICKPLAY =
  'image-based trick play (sprite/thumbnail tiles + I-frame manifest) requires sprite generation and manifest post-processing, not available in ffmpeg';
const AUTO_ABR = 'automated ABR ladder generation is a MediaConvert ML feature; define explicit renditions for ffmpeg';

export const coverage: CoverageDecl = {
  // ---- automated ABR (group level) ---------------------------------------
  'OutputGroup.AutomatedEncodingSettings': unsupported(AUTO_ABR),

  // ---- FILE ---------------------------------------------------------------
  'FileGroupSettings.Destination': handled('resolved to a local output path'),
  'FileGroupSettings.DestinationSettings': unsupported(NO_LOCAL_S3),

  // ---- HLS group ----------------------------------------------------------
  'HlsGroupSettings.Destination': handled('resolved to a local output path'),
  'HlsGroupSettings.SegmentLength': handled('hls_time'),
  'HlsGroupSettings.SegmentLengthControl': handled('EXACT → hls_flags +split_by_time; GOP_MULTIPLE/MATCH use the keyframe-aligned default'),
  'HlsGroupSettings.SegmentControl': handled('SINGLE_FILE → hls_flags +single_file (byte-range segments)'),
  'HlsGroupSettings.BaseUrl': handled('hls_base_url'),
  'HlsGroupSettings.ProgramDateTime': handled('INCLUDE → hls_flags +program_date_time'),
  'HlsGroupSettings.ProgramDateTimePeriod': handled(
    'the muxer writes EXT-X-PROGRAM-DATE-TIME per segment; period is not configurable (warned)',
  ),
  'HlsGroupSettings.ManifestDurationFormat': handled('INTEGER → hls_flags +round_durations; FLOATING_POINT is the default'),
  'HlsGroupSettings.CodecSpecification': handled('the hls muxer derives RFC-compliant CODECS attributes automatically'),
  'HlsGroupSettings.StreamInfResolution': handled('the hls muxer writes the RESOLUTION attribute automatically'),
  'HlsGroupSettings.DestinationSettings': unsupported(NO_LOCAL_S3),
  'HlsGroupSettings.AdditionalManifests': unsupported(ADDL_MANIFEST),
  'HlsGroupSettings.AdMarkers': unsupported('SCTE-35 EXT-X-CUE ad markers are not written by the ffmpeg hls muxer'),
  'HlsGroupSettings.AudioOnlyHeader': unsupported(
    'audio-only header inclusion (FairPlay/Verimatrix workaround) is not controllable in the ffmpeg hls muxer',
  ),
  'HlsGroupSettings.CaptionLanguageMappings': unsupported(
    'CLOSED-CAPTIONS / EXT-X-MEDIA caption language groups are not written by the ffmpeg hls muxer',
  ),
  'HlsGroupSettings.CaptionLanguageSetting': unsupported(
    'CLOSED-CAPTIONS caption language settings are not written by the ffmpeg hls muxer',
  ),
  'HlsGroupSettings.CaptionSegmentLengthControl': unsupported(
    'WebVTT caption segment length is not separately controllable in the ffmpeg hls muxer',
  ),
  'HlsGroupSettings.ClientCache': unsupported('the EXT-X-ALLOW-CACHE tag is not written by the ffmpeg hls muxer'),
  'HlsGroupSettings.DirectoryStructure': unsupported(
    'per-variant subdirectories require constructing hls_segment_filename paths manually, not an hls muxer toggle',
  ),
  'HlsGroupSettings.SegmentsPerSubdirectory': unsupported('writing N segments per subdirectory is not supported by the ffmpeg hls muxer'),
  'HlsGroupSettings.Encryption': handled('STATIC_KEY → hls_key_info_file (the key info file must be created; warned)'),
  'HlsGroupSettings.ImageBasedTrickPlay': unsupported(TRICKPLAY),
  'HlsGroupSettings.ImageBasedTrickPlaySettings': unsupported(TRICKPLAY),
  'HlsGroupSettings.ImageBasedTrickPlayVariants': unsupported(TRICKPLAY),
  'HlsGroupSettings.ManifestCompression': unsupported('GZIP playlist compression is not supported by the ffmpeg hls muxer'),
  'HlsGroupSettings.MinFinalSegmentLength': unsupported(
    'merging a too-short final segment is an encoder-side feature, not an hls muxer option',
  ),
  'HlsGroupSettings.MinSegmentLength': unsupported('minimum segment length enforcement is not supported by the ffmpeg hls muxer'),
  'HlsGroupSettings.OutputSelection': unsupported(
    'suppressing the manifest while keeping segments (SEGMENTS_ONLY) requires removing master_pl_name manually',
  ),
  'HlsGroupSettings.ProgressiveWriteHlsManifest': unsupported(
    'writing manifests progressively while encoding is a MediaConvert live feature, not an hls muxer option',
  ),
  'HlsGroupSettings.TargetDurationCompatibilityMode': unsupported(
    'the EXT-X-TARGETDURATION rounding mode is not configurable in the ffmpeg hls muxer',
  ),
  'HlsGroupSettings.TimedMetadataId3Frame': unsupported('timed ID3 metadata insertion is not supported by the ffmpeg hls muxer'),
  'HlsGroupSettings.TimedMetadataId3Period': unsupported('timed ID3 metadata insertion is not supported by the ffmpeg hls muxer'),
  'HlsGroupSettings.TimestampDeltaMilliseconds': unsupported('a timed-metadata timestamp delta is not supported by the ffmpeg hls muxer'),

  // ---- HLS encryption -----------------------------------------------------
  'HlsEncryptionSettings.Type': handled('STATIC_KEY → key info file; SPEKE is unsupported'),
  'HlsEncryptionSettings.EncryptionMethod': handled('AES128 → hls_key_info_file AES-128; SAMPLE_AES is not available (warned)'),
  'HlsEncryptionSettings.ConstantInitializationVector': handled('written as the IV line of the key info file'),
  'HlsEncryptionSettings.StaticKeyProvider': handled('Url + StaticKeyValue feed the key info file'),
  'HlsEncryptionSettings.InitializationVectorInManifest': unsupported(
    'whether to write the IV into the manifest is not controllable in the ffmpeg hls muxer',
  ),
  'HlsEncryptionSettings.OfflineEncrypted': unsupported('offline-encrypted content signaling is not supported by the ffmpeg hls muxer'),
  'HlsEncryptionSettings.SpekeKeyProvider': unsupported(SPEKE),

  // ---- StaticKeyProvider (shared by HLS + CMAF; declared once) -----------
  'StaticKeyProvider.Url': handled('key URI line of the hls key info file'),
  'StaticKeyProvider.StaticKeyValue': handled('AES-128 key value referenced by the key info file'),
  'StaticKeyProvider.KeyFormat': unsupported('the EXT-X-KEY KEYFORMAT attribute is not configurable in the ffmpeg hls muxer'),
  'StaticKeyProvider.KeyFormatVersions': unsupported(
    'the EXT-X-KEY KEYFORMATVERSIONS attribute is not configurable in the ffmpeg hls muxer',
  ),

  // ---- DASH group ---------------------------------------------------------
  'DashIsoGroupSettings.Destination': handled('resolved to a local output path'),
  'DashIsoGroupSettings.SegmentLength': handled('seg_duration'),
  'DashIsoGroupSettings.FragmentLength': handled('frag_duration (seconds)'),
  'DashIsoGroupSettings.SegmentControl': handled('SINGLE_FILE → single_file (byte-range segments)'),
  'DashIsoGroupSettings.SegmentLengthControl': handled('EXACT approximated by GOP-aligned splitting (warned)'),
  'DashIsoGroupSettings.MpdProfile': handled('ON_DEMAND_PROFILE approximated by single-file storage (warned); MAIN_PROFILE is the default'),
  'DashIsoGroupSettings.WriteSegmentTimelineInRepresentation': handled(
    'SegmentTimeline is always written in each Representation via use_timeline (warned)',
  ),
  'DashIsoGroupSettings.DestinationSettings': unsupported(NO_LOCAL_S3),
  'DashIsoGroupSettings.AdditionalManifests': unsupported(ADDL_MANIFEST),
  'DashIsoGroupSettings.AudioChannelConfigSchemeIdUri': unsupported(
    'the AudioChannelConfiguration scheme URI is fixed to the MPEG standard by the ffmpeg dash muxer',
  ),
  'DashIsoGroupSettings.BaseUrl': unsupported('the ffmpeg dash muxer does not write a BaseURL element'),
  'DashIsoGroupSettings.DashIFrameTrickPlayNameModifier': unsupported(TRICKPLAY),
  'DashIsoGroupSettings.DashManifestStyle': unsupported(
    'manifest layout styles (BASIC/COMPACT/DISTINCT) are not selectable in the ffmpeg dash muxer',
  ),
  'DashIsoGroupSettings.Encryption': unsupported(SPEKE),
  'DashIsoGroupSettings.HbbtvCompliance': unsupported('HbbTV manifest compliance is not produced by the ffmpeg dash muxer'),
  'DashIsoGroupSettings.ImageBasedTrickPlay': unsupported(TRICKPLAY),
  'DashIsoGroupSettings.ImageBasedTrickPlaySettings': unsupported(TRICKPLAY),
  'DashIsoGroupSettings.ImageBasedTrickPlayVariants': unsupported(TRICKPLAY),
  'DashIsoGroupSettings.MinBufferTime': unsupported(
    'the MPD@minBufferTime attribute is set automatically and is not configurable in the ffmpeg dash muxer',
  ),
  'DashIsoGroupSettings.MinFinalSegmentLength': unsupported(
    'merging a too-short final segment is an encoder-side feature, not a dash muxer option',
  ),
  'DashIsoGroupSettings.MpdManifestBandwidthType': unsupported(
    'the bandwidth attribute type (AVERAGE/MAX) is not selectable in the ffmpeg dash muxer',
  ),
  'DashIsoGroupSettings.PtsOffsetHandlingForBFrames': unsupported(
    'B-frame PTS offset handling for the MPD is not configurable in the ffmpeg dash muxer',
  ),
  'DashIsoGroupSettings.VideoCompositionOffsets': unsupported(
    'signed/unsigned video composition offset signaling is not configurable in the ffmpeg dash muxer',
  ),

  'DashIsoEncryptionSettings.PlaybackDeviceCompatibility': unsupported(SPEKE),
  'DashIsoEncryptionSettings.SpekeKeyProvider': unsupported(SPEKE),

  // ---- CMAF group ---------------------------------------------------------
  'CmafGroupSettings.Destination': handled('resolved to a local output path'),
  'CmafGroupSettings.SegmentLength': handled('seg_duration'),
  'CmafGroupSettings.FragmentLength': handled('frag_duration (seconds)'),
  'CmafGroupSettings.SegmentControl': handled('SINGLE_FILE → single_file (byte-range segments)'),
  'CmafGroupSettings.SegmentLengthControl': handled('EXACT approximated by GOP-aligned splitting (warned)'),
  'CmafGroupSettings.WriteHlsManifest': handled('ENABLED → hls_playlist 1 + hls_master_name; DISABLED omits the HLS playlist'),
  'CmafGroupSettings.MpdProfile': handled('ON_DEMAND_PROFILE approximated by single-file storage (warned); MAIN_PROFILE is the default'),
  'CmafGroupSettings.WriteSegmentTimelineInRepresentation': handled(
    'SegmentTimeline is always written in each Representation via use_timeline (warned)',
  ),
  'CmafGroupSettings.StreamInfResolution': handled('the hls playlist RESOLUTION attribute is written automatically'),
  'CmafGroupSettings.DestinationSettings': unsupported(NO_LOCAL_S3),
  'CmafGroupSettings.AdditionalManifests': unsupported(ADDL_MANIFEST),
  'CmafGroupSettings.BaseUrl': unsupported('the ffmpeg dash muxer does not write a BaseURL element'),
  'CmafGroupSettings.ClientCache': unsupported('the EXT-X-ALLOW-CACHE tag is not written by the ffmpeg dash muxer HLS playlist'),
  'CmafGroupSettings.CodecSpecification': unsupported(
    'the HLS playlist CODECS specification (RFC-6381/4281) is not selectable in the ffmpeg dash muxer',
  ),
  'CmafGroupSettings.DashIFrameTrickPlayNameModifier': unsupported(TRICKPLAY),
  'CmafGroupSettings.DashManifestStyle': unsupported(
    'manifest layout styles (BASIC/COMPACT/DISTINCT) are not selectable in the ffmpeg dash muxer',
  ),
  'CmafGroupSettings.Encryption': unsupported(SPEKE),
  'CmafGroupSettings.ImageBasedTrickPlay': unsupported(TRICKPLAY),
  'CmafGroupSettings.ImageBasedTrickPlaySettings': unsupported(TRICKPLAY),
  'CmafGroupSettings.ImageBasedTrickPlayVariants': unsupported(TRICKPLAY),
  'CmafGroupSettings.ManifestCompression': unsupported('GZIP manifest compression is not supported by the ffmpeg dash muxer'),
  'CmafGroupSettings.ManifestDurationFormat': unsupported(
    'the HLS playlist duration format is not configurable when generated by the ffmpeg dash muxer',
  ),
  'CmafGroupSettings.MinBufferTime': unsupported(
    'the MPD@minBufferTime attribute is set automatically and is not configurable in the ffmpeg dash muxer',
  ),
  'CmafGroupSettings.MinFinalSegmentLength': unsupported(
    'merging a too-short final segment is an encoder-side feature, not a dash muxer option',
  ),
  'CmafGroupSettings.MpdManifestBandwidthType': unsupported(
    'the bandwidth attribute type (AVERAGE/MAX) is not selectable in the ffmpeg dash muxer',
  ),
  'CmafGroupSettings.PtsOffsetHandlingForBFrames': unsupported(
    'B-frame PTS offset handling for the MPD is not configurable in the ffmpeg dash muxer',
  ),
  'CmafGroupSettings.TargetDurationCompatibilityMode': unsupported(
    'the EXT-X-TARGETDURATION rounding mode is not configurable in the ffmpeg dash muxer HLS playlist',
  ),
  'CmafGroupSettings.VideoCompositionOffsets': unsupported(
    'signed/unsigned video composition offset signaling is not configurable in the ffmpeg dash muxer',
  ),
  'CmafGroupSettings.WriteDashManifest': unsupported('the ffmpeg dash muxer always writes an MPD; the DASH manifest cannot be suppressed'),

  'CmafEncryptionSettings.ClearLeadSegments': unsupported(SPEKE),
  'CmafEncryptionSettings.ConstantInitializationVector': unsupported(SPEKE),
  'CmafEncryptionSettings.EncryptionMethod': unsupported(SPEKE),
  'CmafEncryptionSettings.InitializationVectorInManifest': unsupported(SPEKE),
  'CmafEncryptionSettings.SpekeKeyProvider': unsupported(SPEKE),
  'CmafEncryptionSettings.StaticKeyProvider': unsupported(
    'CMAF static-key (clear-key) encryption is not performed by the ffmpeg dash muxer',
  ),
  'CmafEncryptionSettings.Type': unsupported(SPEKE),

  // ---- MS SMOOTH group ----------------------------------------------------
  'MsSmoothGroupSettings.Destination': handled('resolved to a local output directory'),
  'MsSmoothGroupSettings.FragmentLength': handled('min_frag_duration (seconds → µs)'),
  'MsSmoothGroupSettings.FragmentLengthControl': handled('EXACT approximated by GOP-aligned fragmenting (warned)'),
  'MsSmoothGroupSettings.ManifestEncoding': handled('the smoothstreaming muxer writes a UTF-8 manifest; UTF-16 is not available (warned)'),
  'MsSmoothGroupSettings.DestinationSettings': unsupported(NO_LOCAL_S3),
  'MsSmoothGroupSettings.AdditionalManifests': unsupported(ADDL_MANIFEST),
  'MsSmoothGroupSettings.AudioDeduplication': unsupported(
    'combining identical audio tracks is not supported by the ffmpeg smoothstreaming muxer',
  ),
  'MsSmoothGroupSettings.Encryption': unsupported(SPEKE),

  'MsSmoothEncryptionSettings.SpekeKeyProvider': unsupported(SPEKE),

  // ---- shared nested interfaces (declared exactly once) -------------------
  ...unsupportedAll('DestinationSettings', NO_LOCAL_S3),
  ...unsupportedAll('S3DestinationSettings', NO_LOCAL_S3),
  ...unsupportedAll('S3DestinationAccessControl', NO_LOCAL_S3),
  ...unsupportedAll('S3EncryptionSettings', NO_LOCAL_S3),

  ...unsupportedAll('SpekeKeyProvider', SPEKE),
  ...unsupportedAll('SpekeKeyProviderCmaf', SPEKE),
  ...unsupportedAll('EncryptionContractConfiguration', SPEKE),

  ...unsupportedAll('HlsAdditionalManifest', ADDL_MANIFEST),
  ...unsupportedAll('DashAdditionalManifest', ADDL_MANIFEST),
  ...unsupportedAll('CmafAdditionalManifest', ADDL_MANIFEST),
  ...unsupportedAll('MsSmoothAdditionalManifest', ADDL_MANIFEST),

  ...unsupportedAll(
    'HlsCaptionLanguageMapping',
    'CLOSED-CAPTIONS / EXT-X-MEDIA caption language groups are not written by the ffmpeg hls muxer',
  ),

  ...unsupportedAll('HlsImageBasedTrickPlaySettings', TRICKPLAY),
  ...unsupportedAll('HlsImageBasedTrickPlayVariant', TRICKPLAY),
  ...unsupportedAll('DashIsoImageBasedTrickPlaySettings', TRICKPLAY),
  ...unsupportedAll('DashIsoImageBasedTrickPlayVariant', TRICKPLAY),
  ...unsupportedAll('CmafImageBasedTrickPlaySettings', TRICKPLAY),
  ...unsupportedAll('CmafImageBasedTrickPlayVariant', TRICKPLAY),

  ...unsupportedAll('AutomatedEncodingSettings', AUTO_ABR),
  ...unsupportedAll('AutomatedAbrSettings', AUTO_ABR),
  ...unsupportedAll('AutomatedAbrRule', AUTO_ABR),
  ...unsupportedAll('AllowedRenditionSize', AUTO_ABR),
  ...unsupportedAll('ForceIncludeRenditionSize', AUTO_ABR),
  ...unsupportedAll('MinBottomRenditionSize', AUTO_ABR),
  ...unsupportedAll('MinTopRenditionSize', AUTO_ABR),
};
