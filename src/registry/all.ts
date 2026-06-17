/**
 * Aggregated coverage registry (single source for the runtime walker).
 * tools/check-coverage.ts additionally scans all modules to validate this
 * aggregation is complete.
 */
import { coverage as audio } from '@build/audio';
import { coverage as captions } from '@build/captions';
import { coverage as videoCodecs } from '@build/codecs/video/index';
import { coverage as containers } from '@build/containers/index';
import { coverage as imageInserter } from '@build/filters/image-inserter';
import { coverage as videoOverlays } from '@build/filters/video-overlays';
import { coverage as videoPreprocessors } from '@build/filters/video-preprocessors';
import { coverage as hls } from '@build/groups/hls';
import { coverage as groupSettings } from '@build/groups/settings';
import { coverage as inputs } from '@build/inputs';
import { coverage as jobLevel } from '@build/job-level';
import { coverage as outputGroup } from '@build/output-group';
import { coverage as video } from '@build/video';
import type { CoverageDecl } from '@registry/helpers';

export const fullRegistry: CoverageDecl = {
  ...inputs,
  ...jobLevel,
  ...video,
  ...outputGroup,
  ...audio,
  ...captions,
  ...videoCodecs,
  ...containers,
  ...hls,
  ...groupSettings,
  ...imageInserter,
  ...videoOverlays,
  ...videoPreprocessors,
};
