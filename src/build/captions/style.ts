/**
 * Helpers shared by caption builders: ASS force_style string generation for
 * burn-in (subtitles= filter) and path escaping for the lavfi filtergraph.
 */
import type { BurninDestinationSettings } from '@aws-sdk/client-mediaconvert';
import type { JobContext } from '@build/context';

/**
 * Escape a path for use inside a filter argument value (the subtitles= /
 * movie= filters). Backslashes, colons and single quotes are special inside
 * filtergraph option values.
 */
export function escapeFilterArg(rawPath: string): string {
  // The value is emitted inside a single-quoted subtitles='...' / movie='...'
  // token, which libavfilter parses in TWO passes (filtergraph split, then the
  // filter's own option parser). `\` and `:` are written escaped so they survive
  // the inner option pass; the outer single quotes protect `, ; [ ]`.
  //
  // An apostrophe is special at BOTH passes, so the plain close-reopen sequence
  // '\'' (which only survives the outer pass) gets stripped by the inner option
  // parser and truncates the path. Emit '\\\'' instead: the outer pass yields a
  // literal `\'`, which the inner option parser then unescapes back to `'`.
  // Verified against ffmpeg's movie= filter; subtitles= uses the same two-pass
  // option parsing.
  return rawPath.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "'\\\\\\''");
}

/** Named MediaConvert caption colors -> ASS &HBBGGRR& literal (no alpha). */
const NAMED_BGR: Record<string, string> = {
  WHITE: 'FFFFFF',
  BLACK: '000000',
  RED: '0000FF',
  GREEN: '00FF00',
  BLUE: 'FF0000',
  YELLOW: '00FFFF',
};

/** "#RRGGBB" / "RRGGBB" / "0xRRGGBB" -> ASS BGR hex, or null. */
function hexToBgr(hex: string | undefined): string | null {
  if (!hex) return null;
  const match = hex
    .replace(/^0x/i, '')
    .replace(/^#/, '')
    .match(/^([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i);
  if (!match) return null;
  const [, red, green, blue] = match;
  return `${blue}${green}${red}`.toUpperCase();
}

/**
 * Build an ASS &HAABBGGRR& colour literal. ASS alpha is inverted vs.
 * MediaConvert opacity: 0x00 alpha = fully opaque, 0xFF = transparent.
 * opacity is 0..255 (255 = opaque) per the SDK.
 */
function assColor(bgr: string, opacity255?: number): string {
  const invertedAlpha = opacity255 === undefined ? 0 : 255 - clamp(opacity255, 0, 255);
  return `&H${hex2(invertedAlpha)}${bgr}&`;
}

function hex2(value: number): string {
  return Math.round(value).toString(16).padStart(2, '0').toUpperCase().slice(-2);
}

function clamp(value: number, lowerBound: number, upperBound: number): number {
  return Math.min(upperBound, Math.max(lowerBound, value));
}

/** Resolve a named/HEX MediaConvert colour to an ASS BGR hex (no &H wrapper). */
function resolveBgr(named: string | undefined, hexFontColor: string | undefined): string | null {
  if (!named) return null;
  if (named === 'HEX') return hexToBgr(hexFontColor);
  if (named === 'AUTO' || named === 'NONE') return null;
  return NAMED_BGR[named] ?? null;
}

/**
 * Translate BurninDestinationSettings into an ASS force_style string for the
 * subtitles= filter. Returns the raw value (already-escaped colons) ready to
 * be embedded as :force_style='...'. Returns null when nothing maps.
 *
 * Unmappable fields are reported with precise reasons through ctx.warn.
 */
export function burninForceStyle(burninSettings: BurninDestinationSettings, jobContext: JobContext, path: string): string | null {
  const parts: string[] = [];

  if (burninSettings.FontSize !== undefined && burninSettings.FontSize > 0) parts.push(`Fontsize=${burninSettings.FontSize}`);

  // primary (font) colour
  const fontBgr = resolveBgr(burninSettings.FontColor, burninSettings.HexFontColor);
  if (fontBgr) parts.push(`PrimaryColour=${assColor(fontBgr, burninSettings.FontOpacity)}`);
  else if (burninSettings.FontColor === 'HEX' && !hexToBgr(burninSettings.HexFontColor)) {
    jobContext.warn(`${path}.HexFontColor`, 'FontColor=HEX requires a valid 6-digit HexFontColor; default colour used.', 'note');
  }

  // outline colour + size -> ASS OutlineColour + Outline + BorderStyle=1
  // LOW: the outline is opaque in MediaConvert; do NOT reuse FontOpacity here,
  // which would make the outline as translucent as a semi-transparent font.
  const outlineBgr = resolveBgr(burninSettings.OutlineColor, undefined);
  if (outlineBgr) parts.push(`OutlineColour=${assColor(outlineBgr, undefined)}`);
  if (burninSettings.OutlineSize !== undefined) {
    parts.push(`Outline=${burninSettings.OutlineSize}`, 'BorderStyle=1');
  }

  // background rectangle -> ASS opaque box (BorderStyle=3 + BackColour)
  const bgBgr = resolveBgr(burninSettings.BackgroundColor, undefined);
  if (burninSettings.BackgroundColor && burninSettings.BackgroundColor !== 'NONE' && burninSettings.BackgroundColor !== 'AUTO') {
    parts.push(`BackColour=${assColor(bgBgr ?? '000000', burninSettings.BackgroundOpacity)}`, 'BorderStyle=3');
  } else if (burninSettings.BackgroundOpacity !== undefined && burninSettings.BackgroundOpacity > 0) {
    parts.push(`BackColour=${assColor('000000', burninSettings.BackgroundOpacity)}`, 'BorderStyle=3');
  }

  // shadow
  if (burninSettings.ShadowColor && burninSettings.ShadowColor !== 'NONE' && burninSettings.ShadowColor !== 'AUTO') {
    const shadowBgr = resolveBgr(burninSettings.ShadowColor, undefined) ?? '000000';
    // libass merges shadow colour into BackColour when BorderStyle!=3; the
    // distinct ShadowColour cannot be set independently, so approximate depth.
    const depth = Math.max(Math.abs(burninSettings.ShadowXOffset ?? 0), Math.abs(burninSettings.ShadowYOffset ?? 0)) || 2;
    parts.push(`Shadow=${depth}`);
    if (!bgBgr) parts.push(`BackColour=${assColor(shadowBgr, burninSettings.ShadowOpacity)}`);
    jobContext.warn(
      `${path}.ShadowColor`,
      'libass renders the drop shadow using BackColour; an independent shadow colour distinct from the background is not supported.',
      'partial',
    );
  } else if (burninSettings.ShadowXOffset !== undefined || burninSettings.ShadowYOffset !== undefined) {
    const depth = Math.max(Math.abs(burninSettings.ShadowXOffset ?? 0), Math.abs(burninSettings.ShadowYOffset ?? 0));
    if (depth > 0) parts.push(`Shadow=${depth}`);
  }

  // alignment + position -> ASS Alignment (numpad) + MarginL/MarginV
  const align = burninAlignment(burninSettings.Alignment, burninSettings.XPosition, burninSettings.YPosition);
  if (align !== null) parts.push(`Alignment=${align}`);
  if (burninSettings.XPosition !== undefined) parts.push(`MarginL=${burninSettings.XPosition}`, `MarginR=${burninSettings.XPosition}`);
  if (burninSettings.YPosition !== undefined) parts.push(`MarginV=${burninSettings.YPosition}`);

  // fonts: a single regular font file maps to libass; bold/italic variants and
  // the named fallback families do not have a force_style equivalent.
  if (burninSettings.FontFileRegular) parts.push(`Fontname=${assFontNameFromPath(burninSettings.FontFileRegular)}`);

  // ---- fields with no ASS force_style equivalent
  if (burninSettings.FontFileBold || burninSettings.FontFileBoldItalic || burninSettings.FontFileItalic) {
    jobContext.warn(
      `${path}.FontFileBold`,
      'Per-style (bold/italic) font files are not selectable through libass force_style; only a single regular font file is applied.',
      'partial',
    );
  }
  if (burninSettings.FallbackFont) {
    jobContext.warn(
      `${path}.FallbackFont`,
      'Font fallback family (best-match/monospaced/proportional) is chosen by libass automatically and cannot be forced.',
      'note',
    );
  }
  if (burninSettings.FontResolution !== undefined) {
    jobContext.warn(
      `${path}.FontResolution`,
      'libass derives DPI from the video resolution; an explicit font DPI is not configurable.',
      'note',
    );
  }
  if (burninSettings.FontScript && burninSettings.FontScript !== 'AUTOMATIC') {
    jobContext.warn(
      `${path}.FontScript`,
      'Font script (Simplified/Traditional Chinese) hinting is not available in libass force_style.',
      'note',
    );
  }
  if (burninSettings.ApplyFontColor && burninSettings.ApplyFontColor !== 'ALL_TEXT') {
    jobContext.warn(
      `${path}.ApplyFontColor`,
      'WHITE_TEXT_ONLY (recolor only white source text) is not expressible in libass; the font colour is applied to all text.',
      'partial',
    );
  }
  if (burninSettings.TeletextSpacing && burninSettings.TeletextSpacing !== 'AUTO') {
    jobContext.warn(`${path}.TeletextSpacing`, 'Fixed-grid vs proportional teletext spacing is not configurable in libass.', 'note');
  }
  if (burninSettings.StylePassthrough === 'ENABLED') {
    jobContext.warn(
      `${path}.StylePassthrough`,
      'libass always honours embedded ASS styling; explicit force_style values you set here override the input style.',
      'note',
    );
  }
  if (burninSettings.RemoveRubyReserveAttributes && burninSettings.RemoveRubyReserveAttributes !== 'DISABLED') {
    jobContext.warn(
      `${path}.RemoveRubyReserveAttributes`,
      'Ruby reserve attribute removal (IMSC) is not applicable to libass burn-in.',
      'note',
    );
  }

  if (parts.length === 0) return null;
  // colons inside force_style separate ass fields-list items? No: force_style
  // uses commas; but the whole value sits inside subtitles=...:force_style=,
  // so any ':' in the value must be escaped. Our values contain none, but
  // escape defensively.
  return parts.join(',').replace(/:/g, '\\:');
}

/** ASS numpad alignment: 1=BL 2=BC 3=BR ... default bottom. */
function burninAlignment(alignment: string | undefined, xPosition: number | undefined, yPosition: number | undefined): number | null {
  // vertical band: top if y small? MediaConvert positions toward bottom by
  // default; only horizontal alignment is given by Alignment.
  const horizontal = alignment === 'LEFT' ? 1 : alignment === 'CENTERED' ? 2 : alignment === undefined ? null : 2;
  if (horizontal === null && xPosition === undefined && yPosition === undefined) return null;
  // bottom band (1..3) is the MediaConvert default origin.
  return (horizontal ?? 2) as number;
}

/** Derive a usable Fontname from a font file path (basename without ext). */
function assFontNameFromPath(fontPath: string): string {
  const base = fontPath.split('/').pop() ?? fontPath;
  return base.replace(/\.[^.]+$/, '').replace(/[,:]/g, ' ');
}
