/**
 * MpdSettings -> options for a standalone DASH (.mpd) output.
 *
 * MpdSettings describe MPD/manifest features (caption containers, eMSG/ID3
 * signaling, SCTE-35) that the ffmpeg dash muxer cannot express, so all are
 * unsupported. Segment/profile behaviour is governed by the group settings.
 */
import type { MpdSettings } from '@aws-sdk/client-mediaconvert';
import { unsupported, type CoverageDecl } from '@registry/helpers';
import type { KeyValueArg } from '@types';

export function mpdArgs(_mpdSettings: MpdSettings): KeyValueArg[] {
  return [];
}

const NO_EMSG = 'eMSG/ID3 event-message insertion into the DASH MPD is not supported by the ffmpeg dash muxer';

export const mpdCoverage: CoverageDecl = {
  'MpdSettings.AccessibilityCaptionHints': unsupported(
    'the ffmpeg dash muxer does not write accessibility Role/Accessibility descriptors for captions',
  ),
  'MpdSettings.AudioDuration': unsupported(
    'matching audio duration to video requires encoder-side probing/padding, not a dash muxer option',
  ),
  'MpdSettings.CaptionContainerType': unsupported(
    'the ffmpeg dash muxer does not mux caption representations; captions are written as sidecar files elsewhere',
  ),
  'MpdSettings.KlvMetadata': unsupported('KLV metadata passthrough into eMSG boxes is not supported by the ffmpeg dash muxer'),
  'MpdSettings.ManifestMetadataSignaling': unsupported('InbandEventStream manifest signaling is not produced by the ffmpeg dash muxer'),
  'MpdSettings.Scte35Esam': unsupported('SCTE-35 insertion from an ESAM XML document is not supported by ffmpeg'),
  'MpdSettings.Scte35Source': unsupported('SCTE-35 passthrough into DASH requires emsg insertion not supported by ffmpeg'),
  'MpdSettings.TimedMetadata': unsupported(NO_EMSG),
  'MpdSettings.TimedMetadataBoxVersion': unsupported(NO_EMSG),
  'MpdSettings.TimedMetadataSchemeIdUri': unsupported(NO_EMSG),
  'MpdSettings.TimedMetadataValue': unsupported(NO_EMSG),
  'MpdSettings.C2paManifest': unsupported('C2PA manifest generation and signing is not supported by ffmpeg'),
  'MpdSettings.CertificateSecret': unsupported('C2PA signing certificates (AWS Secrets Manager) are not used by ffmpeg'),
  'MpdSettings.SigningKmsKey': unsupported('C2PA manifest signing with an AWS KMS key is not supported by ffmpeg'),
};
