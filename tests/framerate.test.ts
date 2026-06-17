/**
 * Shared framerate / PAR / interlace helper tests.
 * Covers the frame-rate conversion algorithms, the "source already at target"
 * skip guard, SAR mapping, and the interlace / telecine / scan-type branches.
 */
import type { JobSettings } from '@aws-sdk/client-mediaconvert';
import { JobContext, resolveOptions } from '@build/context';
import { framerateArgs, interlaceArgs, parArgs, type FramerateFields, type InterlaceFields } from '@build/shared/framerate';
import type { InputProbe } from '@probe';
import { describe, expect, it } from 'vitest';

// ---- helpers ---------------------------------------------------------------

/** A minimal probe whose video stream runs at `fps`. */
function probeAtFps(fps: number): InputProbe {
  return {
    container: null,
    durationSec: null,
    video: {
      width: 1920,
      height: 1080,
      fps,
      fpsRational: `${fps}/1`,
      sar: null,
      codec: 'h264',
      colorPrimaries: null,
      colorTransfer: null,
      colorSpace: null,
      colorRange: null,
      startTimecode: null,
    },
    audio: [],
    subtitles: [],
  } as unknown as InputProbe;
}

/** JobContext with an optional probe driving the timeline fps. */
function jobContextWith(probe?: InputProbe): JobContext {
  const settings: JobSettings = { Inputs: [{ FileInput: 'in.mp4' }] };
  return new JobContext(settings, resolveOptions(probe ? { inputProbes: [probe] } : {}));
}

function run(fields: FramerateFields, probe?: InputProbe) {
  const jobContext = jobContextWith(probe);
  const framerateResult = framerateArgs(fields, jobContext, 'V.CodecSettings');
  return { ...framerateResult, warnings: jobContext.warnings };
}

// ---- frame rate conversion -------------------------------------------------

describe('framerateArgs: conversion algorithms', () => {
  it('INTERPOLATE -> framerate filter', () => {
    const result = run({
      FramerateControl: 'SPECIFIED',
      FramerateNumerator: 60,
      FramerateDenominator: 1,
      FramerateConversionAlgorithm: 'INTERPOLATE',
    });
    expect(result.filters).toEqual(['framerate=fps=60/1']);
    expect(result.fps).toBe('60/1');
  });

  it('DUPLICATE_DROP -> plain fps filter', () => {
    const result = run({
      FramerateControl: 'SPECIFIED',
      FramerateNumerator: 24,
      FramerateDenominator: 1,
      FramerateConversionAlgorithm: 'DUPLICATE_DROP',
    });
    expect(result.filters).toEqual(['fps=24/1']);
  });

  it('no algorithm specified defaults to plain fps filter', () => {
    const result = run({ FramerateControl: 'SPECIFIED', FramerateNumerator: 25, FramerateDenominator: 1 });
    expect(result.filters).toEqual(['fps=25/1']);
  });

  it('FRAMEFORMER -> motion-compensated minterpolate with a warning', () => {
    const result = run({
      FramerateControl: 'SPECIFIED',
      FramerateNumerator: 60,
      FramerateDenominator: 1,
      FramerateConversionAlgorithm: 'FRAMEFORMER',
    });
    expect(result.filters).toEqual(['minterpolate=fps=60/1:mi_mode=mci']);
    expect(result.warnings.some((warning) => /FRAMEFORMER/.test(warning.message))).toBe(true);
  });

  it('MAINTAIN_FRAME_COUNT is treated as the frameformer family (minterpolate)', () => {
    const result = run({
      FramerateControl: 'SPECIFIED',
      FramerateNumerator: 30,
      FramerateDenominator: 1,
      FramerateConversionAlgorithm: 'MAINTAIN_FRAME_COUNT',
    });
    expect(result.filters).toEqual(['minterpolate=fps=30/1:mi_mode=mci']);
  });

  it('29.97 (30000/1001) keeps the fractional fps verbatim', () => {
    const result = run({ FramerateControl: 'SPECIFIED', FramerateNumerator: 30000, FramerateDenominator: 1001 });
    expect(result.filters).toEqual(['fps=30000/1001']);
    expect(result.fps).toBe('30000/1001');
  });
});

describe('framerateArgs: control mode gating', () => {
  it('INITIALIZE_FROM_SOURCE emits no filter and no fps', () => {
    const result = run({ FramerateControl: 'INITIALIZE_FROM_SOURCE', FramerateNumerator: 60, FramerateDenominator: 1 });
    expect(result.filters).toEqual([]);
    expect(result.fps).toBeUndefined();
  });

  it('a bare FramerateNumerator (no control) is treated as SPECIFIED', () => {
    const result = run({ FramerateNumerator: 50, FramerateDenominator: 1 });
    expect(result.filters).toEqual(['fps=50/1']);
  });

  it('defaults numerator/denominator to 30/1 when omitted under SPECIFIED', () => {
    const result = run({ FramerateControl: 'SPECIFIED' });
    expect(result.fps).toBe('30/1');
    expect(result.filters).toEqual(['fps=30/1']);
  });
});

describe('framerateArgs: "source already at target" skip guard', () => {
  it('drops the redundant filter when a PROBED source already runs at the target', () => {
    const result = run(
      { FramerateControl: 'SPECIFIED', FramerateNumerator: 30, FramerateDenominator: 1, FramerateConversionAlgorithm: 'INTERPOLATE' },
      probeAtFps(30),
    );
    expect(result.filters).toEqual([]); // no conversion needed
    expect(result.fps).toBe('30/1'); // still returned for GOP-in-seconds math
  });

  it('keeps the filter for a genuine 30 -> 29.97 conversion (|Δ| above threshold)', () => {
    const result = run(
      { FramerateControl: 'SPECIFIED', FramerateNumerator: 30000, FramerateDenominator: 1001, FramerateConversionAlgorithm: 'INTERPOLATE' },
      probeAtFps(30),
    );
    expect(result.filters).toEqual(['framerate=fps=30000/1001']);
  });

  it('keeps the filter when fps is NOT from a probe (assumeFramerate default)', () => {
    const result = run({ FramerateControl: 'SPECIFIED', FramerateNumerator: 30, FramerateDenominator: 1 });
    expect(result.filters).toEqual(['fps=30/1']);
  });
});

// ---- pixel aspect ratio ----------------------------------------------------

describe('parArgs', () => {
  it('SPECIFIED with numerator/denominator -> setsar', () => {
    expect(parArgs({ ParControl: 'SPECIFIED', ParNumerator: 40, ParDenominator: 33 })).toEqual(['setsar=40/33']);
  });
  it('INITIALIZE_FROM_SOURCE -> no filter', () => {
    expect(parArgs({ ParControl: 'INITIALIZE_FROM_SOURCE', ParNumerator: 40, ParDenominator: 33 })).toEqual([]);
  });
  it('SPECIFIED without both numbers -> no filter', () => {
    expect(parArgs({ ParControl: 'SPECIFIED', ParNumerator: 40 })).toEqual([]);
  });
});

// ---- interlace / telecine / scan-type --------------------------------------

function interlace(fields: InterlaceFields, options = {}) {
  const jobContext = jobContextWith();
  const interlaceResult = interlaceArgs(fields, jobContext, 'V.CodecSettings', options);
  return { ...interlaceResult, warnings: jobContext.warnings };
}

describe('interlaceArgs', () => {
  it('TOP_FIELD -> setfield tff + ildct/ilme flags + top:v 1 (rate preserved, no tinterlace)', () => {
    const result = interlace({ InterlaceMode: 'TOP_FIELD' });
    expect(result.filters).toEqual(['setfield=tff']);
    expect(result.codecArgs).toContainEqual(['flags:v', '+ildct+ilme']);
    expect(result.codecArgs).toContainEqual(['top:v', '1']);
  });

  it('BOTTOM_FIELD -> setfield bff + top:v 0', () => {
    const result = interlace({ InterlaceMode: 'BOTTOM_FIELD' });
    expect(result.filters).toEqual(['setfield=bff']);
    expect(result.codecArgs).toContainEqual(['top:v', '0']);
  });

  it('skipDctFlags omits the MPEG ildct/ilme hints (frame-based codecs)', () => {
    const result = interlace({ InterlaceMode: 'TOP_FIELD' }, { skipDctFlags: true });
    expect(result.codecArgs).not.toContainEqual(['flags:v', '+ildct+ilme']);
    expect(result.codecArgs).toContainEqual(['top:v', '1']);
  });

  it('FOLLOW_TOP_FIELD emits encode flags only with a warning', () => {
    const result = interlace({ InterlaceMode: 'FOLLOW_TOP_FIELD' });
    expect(result.filters).toEqual([]);
    expect(result.codecArgs).toContainEqual(['flags:v', '+ildct+ilme']);
    expect(result.warnings.some((warning) => /FOLLOW_\*_FIELD/.test(warning.message))).toBe(true);
  });

  it('PROGRESSIVE (default) emits nothing', () => {
    const result = interlace({});
    expect(result.filters).toEqual([]);
    expect(result.codecArgs).toEqual([]);
  });

  it('HARD telecine -> telecine=pattern=23 filter', () => {
    const result = interlace({ Telecine: 'HARD' });
    expect(result.filters).toContain('telecine=pattern=23');
  });

  it('SOFT telecine is skipped with a partial warning', () => {
    const result = interlace({ Telecine: 'SOFT' });
    expect(result.filters).not.toContain('telecine=pattern=23');
    expect(result.warnings.some((warning) => warning.code === 'partial' && /SOFT telecine/.test(warning.message))).toBe(true);
  });

  it('ScanTypeConversionMode INTERLACED_OPTIMIZE emits a note', () => {
    const result = interlace({ ScanTypeConversionMode: 'INTERLACED_OPTIMIZE' });
    expect(result.warnings.some((warning) => warning.code === 'note' && /INTERLACED_OPTIMIZE/.test(warning.message))).toBe(true);
  });
});
