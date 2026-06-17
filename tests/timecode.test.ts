/**
 * Regression tests for the timecode <-> seconds helpers (audit H4 / M1).
 */
import { secondsToTime, timecodeToSeconds } from '@build/context';
import { describe, expect, it } from 'vitest';

describe('secondsToTime (H4: rounding carry)', () => {
  it('does not produce "60.000" seconds; carries into minutes', () => {
    // 59.9996 rounds to 60.000 ms which must carry to 00:01:00.000
    expect(secondsToTime(59.9996)).toBe('00:01:00.000');
  });

  it('carries a full minute into the hour at the 59:59.9999 boundary', () => {
    expect(secondsToTime(3599.9999)).toBe('01:00:00.000');
  });

  it('formats a normal value unchanged', () => {
    expect(secondsToTime(125.5)).toBe('00:02:05.500');
  });

  it('handles negative values with a leading sign', () => {
    expect(secondsToTime(-1.25)).toBe('-00:00:01.250');
  });

  it('millisecond precision is preserved without spurious carry', () => {
    expect(secondsToTime(59.1234)).toBe('00:00:59.123');
  });
});

describe('timecodeToSeconds (M1: drop-frame)', () => {
  it('non-drop (":") uses linear frames/fps math', () => {
    // 1 frame at 30 fps = 1/30 s
    expect(timecodeToSeconds('00:00:00:15', 30)).toBeCloseTo(15 / 30, 6);
  });

  it('drop-frame (";") at 29.97 applies SMPTE frame-number math', () => {
    // At the first drop boundary 00:01:00;00 the frame number skips 00 and 01,
    // so the real frame number is (60*30) - 2 = 1798, i.e. 1798/29.97 s.
    const fps = 30000 / 1001;
    const expected = (60 * 30 - 2) / fps;
    expect(timecodeToSeconds('00:01:00;00', fps)).toBeCloseTo(expected, 6);
  });

  it('drop-frame does NOT drop frames on the tenth minute', () => {
    // 00:10:00;00 -> dropped = 2 * (10 - floor(10/10)) = 2 * 9 = 18 frames.
    const fps = 30000 / 1001;
    const droppedFrames = 2 * (10 - Math.floor(10 / 10));
    const expected = (10 * 60 * 30 - droppedFrames) / fps;
    expect(timecodeToSeconds('00:10:00;00', fps)).toBeCloseTo(expected, 6);
  });

  it('drop-frame at a non-DF rate (25) falls back to linear math', () => {
    // A ';' separator at 25 fps is not a valid DF rate -> treat as linear.
    expect(timecodeToSeconds('00:00:01;05', 25)).toBeCloseTo(1 + 5 / 25, 6);
  });

  it('returns null for an unparseable timecode', () => {
    expect(timecodeToSeconds('not-a-timecode', 30)).toBeNull();
  });
});
