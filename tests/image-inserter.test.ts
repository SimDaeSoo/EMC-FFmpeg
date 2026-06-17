/**
 * ImageInserter (InsertableImage -> movie= + overlay) unit tests.
 * Exercises opacity, scaling, fades, timing enable windows, layer ordering,
 * the SdrReferenceWhiteLevel warning, the empty-input skip, and the tricky
 * two-pass libavfilter path escaping in the movie='...' source.
 */
import type { ImageInserter, JobSettings } from '@aws-sdk/client-mediaconvert';
import { JobContext, resolveOptions } from '@build/context';
import { applyImageInserter } from '@build/filters/image-inserter';
import type { FilterStep } from '@types';
import { describe, expect, it } from 'vitest';

// ---- helpers ---------------------------------------------------------------

type OverlayStep = Exclude<FilterStep, string>;

function run(inserter: ImageInserter) {
  const settings: JobSettings = { Inputs: [{ FileInput: 'in.mp4' }] };
  const jobContext = new JobContext(settings, resolveOptions());
  const filters: FilterStep[] = [];
  applyImageInserter(filters, inserter, jobContext, 'P.ImageInserter');
  return { steps: filters.filter((step) => typeof step !== 'string') as OverlayStep[], warnings: jobContext.warnings };
}

const pre = (step: OverlayStep) => step.overlayPre ?? [];

// ---- basics ----------------------------------------------------------------

describe('ImageInserter: single image', () => {
  it('emits one overlay step sourced from a movie= expression at ImageX:ImageY', () => {
    const { steps } = run({ InsertableImages: [{ ImageInserterInput: 'logo.png', ImageX: 10, ImageY: 20 }] });
    expect(steps).toHaveLength(1);
    expect(steps[0].overlaySrc).toBe("movie='logo.png'");
    expect(steps[0].overlayArgs.startsWith('10:20')).toBe(true);
  });

  it('always inserts an rgba format step for the alpha plane', () => {
    const { steps } = run({ InsertableImages: [{ ImageInserterInput: 'logo.png' }] });
    expect(pre(steps[0])).toContain('format=rgba');
  });

  it('Opacity < 100 scales the alpha via colorchannelmixer', () => {
    const { steps } = run({ InsertableImages: [{ ImageInserterInput: 'logo.png', Opacity: 70 }] });
    expect(pre(steps[0])).toContain('colorchannelmixer=aa=0.700');
  });

  it('Opacity 100 omits the alpha scale', () => {
    const { steps } = run({ InsertableImages: [{ ImageInserterInput: 'logo.png', Opacity: 100 }] });
    expect(pre(steps[0]).some((filter) => filter.startsWith('colorchannelmixer'))).toBe(false);
  });

  it('Width/Height add a scale (-1 keeps aspect on the omitted axis)', () => {
    const { steps } = run({ InsertableImages: [{ ImageInserterInput: 'logo.png', Width: 320 }] });
    expect(pre(steps[0])).toContain('scale=320:-1');
  });
});

// ---- timing ----------------------------------------------------------------

describe('ImageInserter: timing', () => {
  it('StartTime + Duration produce an enable=between() window', () => {
    // 30 fps timeline: 00:00:01:00 -> 1.000s; Duration 2000ms -> end 3.000s
    const { steps } = run({ InsertableImages: [{ ImageInserterInput: 'logo.png', StartTime: '00:00:01:00', Duration: 2000 }] });
    expect(steps[0].overlayArgs).toContain("enable='between(t,1.000,3.000)'");
  });

  it('StartTime alone keeps the overlay on to the end of timeline (1e9)', () => {
    const { steps } = run({ InsertableImages: [{ ImageInserterInput: 'logo.png', StartTime: '00:00:05:00' }] });
    expect(steps[0].overlayArgs).toContain("enable='between(t,5.000,1e9)'");
  });

  it('no StartTime/Duration -> no enable expression', () => {
    const { steps } = run({ InsertableImages: [{ ImageInserterInput: 'logo.png', ImageX: 4, ImageY: 4 }] });
    expect(steps[0].overlayArgs).toBe('4:4');
  });

  it('FadeIn adds an alpha fade-in at the start', () => {
    const { steps } = run({ InsertableImages: [{ ImageInserterInput: 'logo.png', StartTime: '00:00:01:00', FadeIn: 500 }] });
    expect(pre(steps[0])).toContain('fade=t=in:st=1.000:d=0.500:alpha=1');
  });

  it('FadeOut anchors to the end of the visible window', () => {
    const { steps } = run({ InsertableImages: [{ ImageInserterInput: 'logo.png', Duration: 4000, FadeOut: 1000 }] });
    // start 0, end 4.0, fadeOut 1.0 -> starts at 3.0
    expect(pre(steps[0])).toContain('fade=t=out:st=3.000:d=1.000:alpha=1');
  });
});

// ---- layering & multiple images --------------------------------------------

describe('ImageInserter: layering', () => {
  it('orders overlays ascending by Layer (higher layer overlaid last/on top)', () => {
    const { steps } = run({
      InsertableImages: [
        { ImageInserterInput: 'top.png', Layer: 2 },
        { ImageInserterInput: 'bottom.png', Layer: 1 },
      ],
    });
    expect(steps.map((step) => step.overlaySrc)).toEqual(["movie='bottom.png'", "movie='top.png'"]);
  });

  it('stable-sorts equal layers by declaration order', () => {
    const { steps } = run({
      InsertableImages: [
        { ImageInserterInput: 'a.png', Layer: 0 },
        { ImageInserterInput: 'b.png', Layer: 0 },
      ],
    });
    expect(steps.map((step) => step.overlaySrc)).toEqual(["movie='a.png'", "movie='b.png'"]);
  });
});

// ---- warnings / edge cases -------------------------------------------------

describe('ImageInserter: warnings and edges', () => {
  it('an image with no ImageInserterInput is skipped with a note', () => {
    const { steps, warnings } = run({ InsertableImages: [{ ImageX: 1 }] });
    expect(steps).toHaveLength(0);
    expect(warnings.some((warning) => warning.code === 'note' && /no ImageInserterInput/.test(warning.message))).toBe(true);
  });

  it('empty InsertableImages list contributes nothing', () => {
    const { steps } = run({ InsertableImages: [] });
    expect(steps).toHaveLength(0);
  });

  it('SdrReferenceWhiteLevel emits a partial warning (not expressible as an overlay)', () => {
    const { warnings } = run({ InsertableImages: [{ ImageInserterInput: 'logo.png' }], SdrReferenceWhiteLevel: 100 });
    expect(warnings.some((warning) => warning.code === 'partial' && /SdrReferenceWhiteLevel|white-level/i.test(warning.message))).toBe(
      true,
    );
  });
});

// ---- path escaping (two-pass libavfilter) ----------------------------------

describe('ImageInserter: movie= path escaping', () => {
  it("escapes an apostrophe so the inner option parser yields a literal '", () => {
    const { steps } = run({ InsertableImages: [{ ImageInserterInput: "/a/b's/logo.png" }] });
    // close-reopen would truncate the path; the escaped form survives both passes
    expect(steps[0].overlaySrc).toContain("'\\\\\\''");
    expect(steps[0].overlaySrc.startsWith("movie='")).toBe(true);
  });

  it('escapes a colon so it is not parsed as a movie option separator', () => {
    const { steps } = run({ InsertableImages: [{ ImageInserterInput: 'C:/logo.png' }] });
    expect(steps[0].overlaySrc).toContain('C\\:/logo.png');
  });

  it('escapes a backslash', () => {
    const { steps } = run({ InsertableImages: [{ ImageInserterInput: 'a\\b.png' }] });
    expect(steps[0].overlaySrc).toContain('a\\\\b.png');
  });
});
