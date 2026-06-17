/**
 * Output.CaptionDescriptions -> caption StreamBuilds / burn-in filters /
 * sidecar caption files.
 *
 * Strategy:
 *   - file-based text destinations (SRT / WEBVTT / TTML / IMSC) become sidecar
 *     outputs (their own container, written next to the main output).
 *   - muxed destinations (DVB_SUB into a transport stream, etc.) become extra
 *     subtitle streams of the main output.
 *   - BURN_IN renders the captions onto the video via the subtitles= filter
 *     (file sources) and produces no separate stream.
 *   - EMBEDDED 608/708 pass through the encoded video automatically (libx264
 *     A/53 SEI) and need no stream.
 */
import type { BurninDestinationSettings, CaptionDescription, Output } from '@aws-sdk/client-mediaconvert';
import { burninForceStyle, escapeFilterArg } from '@build/captions/style';
import type { JobContext } from '@build/context';
import type { CaptionResolved, SourcePlan } from '@build/inputs';
import { handled, unsupported, type CoverageDecl } from '@registry/helpers';
import type { FilterStep, KeyValueArg, StreamBuild } from '@types';

export interface SidecarCaption {
  /** file extension, e.g. "srt" */
  extension: string;
  stream: StreamBuild;
  muxArgs: KeyValueArg[];
  nameModifier?: string;
}

export interface CaptionBuild {
  streams: StreamBuild[];
  /** filters to append to the output's video filter chain (burn-in) */
  burnInFilters: FilterStep[];
  sidecars: SidecarCaption[];
}

/** Container extensions that natively carry muxed subtitle streams. */
const MUXED_SUB_CONTAINERS = new Set(['ts', 'm2ts', 'mkv', 'mp4', 'mov']);

export function buildCaptionStreams(
  output: Output,
  jobContext: JobContext,
  sourcePlan: SourcePlan,
  containerExt: string,
  path: string,
): CaptionBuild {
  const captionBuild: CaptionBuild = { streams: [], burnInFilters: [], sidecars: [] };
  const captionDescriptions = output.CaptionDescriptions ?? [];

  captionDescriptions.forEach((captionDescription, index) => {
    const captionPath = `${path}.CaptionDescriptions[${index}]`;
    const destinationSettings = captionDescription.DestinationSettings;
    const type =
      destinationSettings?.DestinationType ??
      (destinationSettings?.BurninDestinationSettings
        ? 'BURN_IN'
        : destinationSettings?.SrtDestinationSettings
          ? 'SRT'
          : destinationSettings?.WebvttDestinationSettings
            ? 'WEBVTT'
            : destinationSettings?.TtmlDestinationSettings
              ? 'TTML'
              : destinationSettings?.ImscDestinationSettings
                ? 'IMSC'
                : destinationSettings?.DvbSubDestinationSettings
                  ? 'DVB_SUB'
                  : destinationSettings?.EmbeddedDestinationSettings
                    ? 'EMBEDDED'
                    : destinationSettings?.SccDestinationSettings
                      ? 'SCC'
                      : destinationSettings?.TeletextDestinationSettings
                        ? 'TELETEXT'
                        : undefined);

    const selectorName = captionDescription.CaptionSelectorName;
    const resolved = selectorName ? sourcePlan.captionSrc(selectorName) : null;

    switch (type) {
      case 'BURN_IN':
        burnIn(captionBuild, captionDescription, resolved, destinationSettings?.BurninDestinationSettings, jobContext, captionPath);
        break;
      case 'SRT':
        sidecarText(captionBuild, captionDescription, resolved, 'srt', 'srt', jobContext, captionPath);
        break;
      case 'WEBVTT':
        sidecarText(captionBuild, captionDescription, resolved, 'vtt', 'webvtt', jobContext, captionPath);
        break;
      case 'TTML':
      case 'IMSC':
        // IMSC is TTML profile; ffmpeg ttml muxer emits the same XML.
        sidecarText(captionBuild, captionDescription, resolved, 'ttml', 'ttml', jobContext, captionPath);
        break;
      case 'DVB_SUB':
        muxedDvbSub(captionBuild, captionDescription, resolved, containerExt, jobContext, captionPath);
        break;
      case 'EMBEDDED':
      case 'EMBEDDED_PLUS_SCTE20':
      case 'SCTE20_PLUS_EMBEDDED':
        embeddedPassthrough(captionDescription, resolved, type, jobContext, captionPath);
        break;
      case 'SCC':
        jobContext.warn(
          captionPath,
          'SCC caption output is not supported (ffmpeg has no SCC encoder or muxer); consider an SRT or embedded destination instead.',
          'partial',
        );
        break;
      case 'TELETEXT':
        jobContext.warn(captionPath, 'Teletext caption output is not supported (ffmpeg has no teletext encoder).', 'partial');
        break;
      case 'SMI':
        jobContext.warn(captionPath, 'SAMI (SMI) caption output is not supported by ffmpeg; consider SRT or WebVTT.', 'partial');
        break;
      default:
        jobContext.warn(captionPath, 'Caption destination type could not be determined; no caption output produced.', 'note');
    }
  });

  return captionBuild;
}

// ---------------------------------------------------------------- BURN_IN
function burnIn(
  captionBuild: CaptionBuild,
  captionDescription: CaptionDescription,
  resolved: CaptionResolved | null,
  burninSettings: BurninDestinationSettings | undefined,
  jobContext: JobContext,
  captionPath: string,
): void {
  const style = burninSettings
    ? burninForceStyle(burninSettings, jobContext, `${captionPath}.DestinationSettings.BurninDestinationSettings`)
    : null;

  if (resolved?.kind === 'file' && resolved.fileUrl) {
    let subtitlesFilter = `subtitles='${escapeFilterArg(resolved.fileUrl)}'`;
    if (style) subtitlesFilter += `:force_style='${style}'`;
    captionBuild.burnInFilters.push(subtitlesFilter);
    return;
  }

  if (resolved?.kind === 'embedded-cc') {
    // Embedded 608/708 burn-in needs the captions rendered into a timed-text
    // file first; the subtitles= filter cannot read a lavfi subcc pad directly,
    // and the overlay wiring used elsewhere expects a single video pad.
    jobContext.warn(
      captionPath,
      'Burning in embedded 608/708 captions requires a two-step workflow: first extract them to an SRT file (ffmpeg -i SRC -map 0:s:0 captions.srt), then burn that file in with subtitles=. No single-command burn-in is emitted.',
      'partial',
    );
    return;
  }

  if (resolved?.kind === 'stream') {
    // graphic (DVB/teletext) or ancillary subtitle stream: libass cannot
    // rasterize from a bitmap stream specifier, and movie= cannot reliably
    // expose only the subtitle pad for overlay wiring.
    jobContext.warn(
      captionPath,
      'Burn-in from an embedded/graphic subtitle stream is not supported in a single command; extract the subtitle track to a sidecar file first, then burn it in with subtitles=.',
      'partial',
    );
    return;
  }

  jobContext.warn(captionPath, 'Burn-in caption selector could not be resolved to a source; no burn-in filter emitted.', 'note');
}

// ----------------------------------------------- file-based text sidecars
function sidecarText(
  captionBuild: CaptionBuild,
  captionDescription: CaptionDescription,
  resolved: CaptionResolved | null,
  extension: string,
  encoder: string,
  jobContext: JobContext,
  captionPath: string,
): void {
  const subtitleSource = resolved?.spec;
  if (!subtitleSource) {
    jobContext.warn(
      captionPath,
      `Caption selector could not be resolved to a subtitle stream; ${extension.toUpperCase()} sidecar not produced.`,
      'note',
    );
    return;
  }
  if (resolved?.kind === 'stream' && resolvedIsGraphic(resolved)) {
    jobContext.warn(
      captionPath,
      `Converting a graphic (bitmap) subtitle source to text ${extension.toUpperCase()} requires OCR, which ffmpeg cannot perform.`,
      'partial',
    );
    return;
  }
  const stream: StreamBuild = {
    kind: 'subtitle',
    src: subtitleSource,
    codecArgs: [['c:s', encoder]],
    metadata: captionMetadata(captionDescription),
  };
  captionBuild.sidecars.push({ extension, stream, muxArgs: [['f', encoder]] });
}

// --------------------------------------------------------------- DVB_SUB
function muxedDvbSub(
  captionBuild: CaptionBuild,
  captionDescription: CaptionDescription,
  resolved: CaptionResolved | null,
  containerExt: string,
  jobContext: JobContext,
  captionPath: string,
): void {
  const subtitleSource = resolved?.spec;
  if (!subtitleSource) {
    jobContext.warn(captionPath, 'Caption selector could not be resolved; DVB-Sub stream not produced.', 'note');
    return;
  }
  if (!MUXED_SUB_CONTAINERS.has(containerExt)) {
    jobContext.warn(
      captionPath,
      `DVB-Sub output requires a transport-stream/Matroska container; the current container (.${containerExt || '?'}) cannot carry a dvb_subtitle stream.`,
      'partial',
    );
    return;
  }
  captionBuild.streams.push({
    kind: 'subtitle',
    src: subtitleSource,
    codecArgs: [['c:s', 'dvb_subtitle']],
    metadata: captionMetadata(captionDescription),
  });
}

// --------------------------------------------------------------- EMBEDDED
function embeddedPassthrough(
  captionDescription: CaptionDescription,
  resolved: CaptionResolved | null,
  type: string,
  jobContext: JobContext,
  captionPath: string,
): void {
  if (type !== 'EMBEDDED') {
    jobContext.warn(
      captionPath,
      `${type}: SCTE-20 caption signalling is not emitted; only the embedded 608/708 captions pass through (via the encoder's A/53 SEI).`,
      'partial',
    );
  }
  jobContext.warn(
    captionPath,
    'Embedded 608/708 captions pass through into the encoded video automatically via the A/53 caption SEI (libx264/libx265 a53cc, enabled by default) when the source carries captions. No separate caption stream is added.',
    'note',
  );
}

// --------------------------------------------------------------- helpers
function resolvedIsGraphic(resolved: CaptionResolved): boolean {
  // LOW: detect graphic (bitmap) caption sources via the selector's SourceType.
  // DVB-Sub is always a bitmap subtitle; Teletext is decoded as a bitmap here
  // (we set txt_format=bitmap). Converting either to a text format (SRT/WebVTT)
  // needs OCR, which ffmpeg cannot do, so the caller skips the sidecar and
  // warns instead of emitting a `-c:s srt` command that fails at runtime.
  // ANCILLARY/EMBEDDED/SCC/TTML/IMSC/WebVTT remain text-convertible.
  const sourceType = resolved.selector?.SourceSettings?.SourceType;
  return sourceType === 'DVB_SUB' || sourceType === 'TELETEXT';
}

function captionMetadata(captionDescription: CaptionDescription): [string, string][] | undefined {
  const metadata: [string, string][] = [];
  const languageCode = captionDescription.CustomLanguageCode ?? captionDescription.LanguageCode;
  if (languageCode) metadata.push(['language', String(languageCode).toLowerCase()]);
  if (captionDescription.LanguageDescription) metadata.push(['title', captionDescription.LanguageDescription]);
  return metadata.length > 0 ? metadata : undefined;
}

// ----------------------------------------------------------------- coverage
export const coverage: CoverageDecl = {
  // ---- CaptionDescription
  'CaptionDescription.CaptionSelectorName': handled('resolves the source caption selector'),
  'CaptionDescription.CustomLanguageCode': handled('-metadata:s language'),
  'CaptionDescription.LanguageCode': handled('-metadata:s language'),
  'CaptionDescription.LanguageDescription': handled('-metadata:s title'),
  'CaptionDescription.DestinationSettings': handled(),

  // ---- CaptionDestinationSettings (dispatch)
  'CaptionDestinationSettings.DestinationType': handled('selects the encoder/sidecar/burn-in path'),
  'CaptionDestinationSettings.BurninDestinationSettings': handled(),
  'CaptionDestinationSettings.SrtDestinationSettings': handled(),
  'CaptionDestinationSettings.WebvttDestinationSettings': handled(),
  'CaptionDestinationSettings.TtmlDestinationSettings': handled(),
  'CaptionDestinationSettings.ImscDestinationSettings': handled(),
  'CaptionDestinationSettings.DvbSubDestinationSettings': handled(),
  'CaptionDestinationSettings.EmbeddedDestinationSettings': handled(),
  'CaptionDestinationSettings.SccDestinationSettings': unsupported('ffmpeg has no SCC (Scenarist Closed Caption) encoder or muxer'),
  'CaptionDestinationSettings.TeletextDestinationSettings': unsupported('ffmpeg has no teletext subtitle encoder'),

  // ---- BurninDestinationSettings (subtitles= force_style)
  'BurninDestinationSettings.FontSize': handled('ASS Fontsize'),
  'BurninDestinationSettings.FontColor': handled('ASS PrimaryColour'),
  'BurninDestinationSettings.HexFontColor': handled('ASS PrimaryColour when FontColor=HEX'),
  'BurninDestinationSettings.FontOpacity': handled('ASS PrimaryColour alpha'),
  'BurninDestinationSettings.OutlineColor': handled('ASS OutlineColour'),
  'BurninDestinationSettings.OutlineSize': handled('ASS Outline + BorderStyle=1'),
  'BurninDestinationSettings.BackgroundColor': handled('ASS BackColour + BorderStyle=3'),
  'BurninDestinationSettings.BackgroundOpacity': handled('ASS BackColour alpha'),
  'BurninDestinationSettings.ShadowColor': handled('approximated via ASS Shadow/BackColour (warned)'),
  'BurninDestinationSettings.ShadowOpacity': handled('ASS BackColour alpha for shadow'),
  'BurninDestinationSettings.ShadowXOffset': handled('ASS Shadow depth'),
  'BurninDestinationSettings.ShadowYOffset': handled('ASS Shadow depth'),
  'BurninDestinationSettings.Alignment': handled('ASS Alignment'),
  'BurninDestinationSettings.XPosition': handled('ASS MarginL/MarginR'),
  'BurninDestinationSettings.YPosition': handled('ASS MarginV'),
  'BurninDestinationSettings.FontFileRegular': handled('ASS Fontname'),
  'BurninDestinationSettings.FontFileBold': handled('no force_style equivalent; warned'),
  'BurninDestinationSettings.FontFileBoldItalic': handled('no force_style equivalent; warned'),
  'BurninDestinationSettings.FontFileItalic': handled('no force_style equivalent; warned'),
  'BurninDestinationSettings.FallbackFont': handled('libass auto-selects fallback; warned'),
  'BurninDestinationSettings.FontResolution': handled('libass derives DPI from resolution; warned'),
  'BurninDestinationSettings.FontScript': handled('not configurable in force_style; warned'),
  'BurninDestinationSettings.ApplyFontColor': handled('all-text only; WHITE_TEXT_ONLY warned'),
  'BurninDestinationSettings.TeletextSpacing': handled('not configurable in libass; warned'),
  'BurninDestinationSettings.StylePassthrough': handled('libass honours embedded styling; warned'),
  'BurninDestinationSettings.RemoveRubyReserveAttributes': handled('not applicable to libass; warned'),

  // ---- SrtDestinationSettings
  'SrtDestinationSettings.StylePassthrough': handled('subrip encoder retains inline markup regardless'),

  // ---- WebvttDestinationSettings
  'WebvttDestinationSettings.StylePassthrough': handled('webvtt encoder passes through cue styling'),
  'WebvttDestinationSettings.Accessibility': unsupported(
    'CHARACTERISTICS/accessibility manifest signalling is added by the packager, not the webvtt muxer',
  ),

  // ---- TtmlDestinationSettings
  'TtmlDestinationSettings.StylePassthrough': handled('ttml muxer carries styling from the source'),

  // ---- ImscDestinationSettings
  'ImscDestinationSettings.StylePassthrough': handled('ttml/imsc styling carried through'),
  'ImscDestinationSettings.Accessibility': unsupported('IMSC accessibility manifest signalling is added by the packager, not the muxer'),

  // ---- EmbeddedDestinationSettings
  'EmbeddedDestinationSettings.Destination608ChannelNumber': unsupported(
    'the encoder writes captions to CC1 via A/53 SEI; output 608 channel remapping is not possible',
  ),
  'EmbeddedDestinationSettings.Destination708ServiceNumber': unsupported(
    'output 708 service number assignment is not configurable in ffmpeg',
  ),

  // ---- DvbSubDestinationSettings (dvbsub encoder re-encodes decoded bitmaps)
  'DvbSubDestinationSettings.SubtitlingType': unsupported(
    'the dvbsub encoder does not expose the subtitling type (standard vs hearing-impaired) descriptor',
  ),
  'DvbSubDestinationSettings.DdsHandling': unsupported(
    'display definition segment handling is not configurable in the ffmpeg dvbsub encoder',
  ),
  'DvbSubDestinationSettings.DdsXCoordinate': unsupported('DDS display-window offset is not configurable in the ffmpeg dvbsub encoder'),
  'DvbSubDestinationSettings.DdsYCoordinate': unsupported('DDS display-window offset is not configurable in the ffmpeg dvbsub encoder'),
  'DvbSubDestinationSettings.Width': unsupported('the dvbsub encoder preserves the source bitmap dimensions; output width is not settable'),
  'DvbSubDestinationSettings.Height': unsupported(
    'the dvbsub encoder preserves the source bitmap dimensions; output height is not settable',
  ),
  'DvbSubDestinationSettings.StylePassthrough': unsupported(
    'the dvbsub encoder re-encodes decoded bitmaps; input style passthrough is not applicable',
  ),
  'DvbSubDestinationSettings.FontSize': unsupported(
    'text styling is not applied: the dvbsub encoder rasterizes from already-decoded bitmaps, not text',
  ),
  'DvbSubDestinationSettings.FontColor': unsupported('text styling is not applied by the bitmap-based dvbsub encoder'),
  'DvbSubDestinationSettings.HexFontColor': unsupported('text styling is not applied by the bitmap-based dvbsub encoder'),
  'DvbSubDestinationSettings.FontOpacity': unsupported('text styling is not applied by the bitmap-based dvbsub encoder'),
  'DvbSubDestinationSettings.FontResolution': unsupported('text styling is not applied by the bitmap-based dvbsub encoder'),
  'DvbSubDestinationSettings.FontScript': unsupported('text styling is not applied by the bitmap-based dvbsub encoder'),
  'DvbSubDestinationSettings.FontFileRegular': unsupported('custom fonts are not used by the bitmap-based dvbsub encoder'),
  'DvbSubDestinationSettings.FontFileBold': unsupported('custom fonts are not used by the bitmap-based dvbsub encoder'),
  'DvbSubDestinationSettings.FontFileBoldItalic': unsupported('custom fonts are not used by the bitmap-based dvbsub encoder'),
  'DvbSubDestinationSettings.FontFileItalic': unsupported('custom fonts are not used by the bitmap-based dvbsub encoder'),
  'DvbSubDestinationSettings.FallbackFont': unsupported('custom fonts are not used by the bitmap-based dvbsub encoder'),
  'DvbSubDestinationSettings.Alignment': unsupported('text positioning is not applied by the bitmap-based dvbsub encoder'),
  'DvbSubDestinationSettings.ApplyFontColor': unsupported('text styling is not applied by the bitmap-based dvbsub encoder'),
  'DvbSubDestinationSettings.BackgroundColor': unsupported('text styling is not applied by the bitmap-based dvbsub encoder'),
  'DvbSubDestinationSettings.BackgroundOpacity': unsupported('text styling is not applied by the bitmap-based dvbsub encoder'),
  'DvbSubDestinationSettings.OutlineColor': unsupported('text styling is not applied by the bitmap-based dvbsub encoder'),
  'DvbSubDestinationSettings.OutlineSize': unsupported('text styling is not applied by the bitmap-based dvbsub encoder'),
  'DvbSubDestinationSettings.ShadowColor': unsupported('text styling is not applied by the bitmap-based dvbsub encoder'),
  'DvbSubDestinationSettings.ShadowOpacity': unsupported('text styling is not applied by the bitmap-based dvbsub encoder'),
  'DvbSubDestinationSettings.ShadowXOffset': unsupported('text styling is not applied by the bitmap-based dvbsub encoder'),
  'DvbSubDestinationSettings.ShadowYOffset': unsupported('text styling is not applied by the bitmap-based dvbsub encoder'),
  'DvbSubDestinationSettings.TeletextSpacing': unsupported('text styling is not applied by the bitmap-based dvbsub encoder'),
  'DvbSubDestinationSettings.XPosition': unsupported('text positioning is not applied by the bitmap-based dvbsub encoder'),
  'DvbSubDestinationSettings.YPosition': unsupported('text positioning is not applied by the bitmap-based dvbsub encoder'),

  // ---- SccDestinationSettings (whole type unsupported)
  'SccDestinationSettings.Framerate': unsupported('ffmpeg has no SCC encoder, so its output framerate is moot'),

  // ---- TeletextDestinationSettings (whole type unsupported)
  'TeletextDestinationSettings.PageNumber': unsupported('ffmpeg has no teletext encoder'),
  'TeletextDestinationSettings.PageTypes': unsupported('ffmpeg has no teletext encoder'),
};
