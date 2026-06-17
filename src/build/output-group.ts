/**
 * OutputGroup dispatch + shared per-output stream collection.
 */
import type { Output, OutputGroup } from '@aws-sdk/client-mediaconvert';
import { buildAudioStreams } from '@build/audio';
import { buildCaptionStreams, type SidecarCaption } from '@build/captions';
import { CommandBuilder, JobContext } from '@build/context';
import { buildCmafGroup } from '@build/groups/cmaf';
import { buildDashGroup } from '@build/groups/dash';
import { buildFileGroup } from '@build/groups/file';
import { buildHlsGroup } from '@build/groups/hls';
import { buildMssGroup } from '@build/groups/mss';
import type { SourcePlan } from '@build/inputs';
import { buildVideoStream } from '@build/video';
import { handled, unsupported, type CoverageDecl } from '@registry/helpers';
import type { FfmpegCommand, FilterStep, StreamBuild } from '@types';

export interface CollectedOutput {
  output: Output;
  streams: StreamBuild[];
  sidecars: SidecarCaption[];
  hasVideo: boolean;
  audioCount: number;
}

export function collectOutputStreams(
  output: Output,
  jobContext: JobContext,
  sourcePlan: SourcePlan,
  jobFilters: FilterStep[],
  outputId: string,
  containerExt: string,
  path: string,
): CollectedOutput {
  const captions = buildCaptionStreams(output, jobContext, sourcePlan, containerExt, path);
  const video = buildVideoStream(output, jobContext, sourcePlan, outputId, path, captions.burnInFilters);
  if (video && jobFilters.length > 0) {
    video.filterChain = [...jobFilters, ...(video.filterChain ?? [])];
  }
  const audio = buildAudioStreams(output, jobContext, sourcePlan, path);
  const streams: StreamBuild[] = [];
  if (video) streams.push(video);
  streams.push(...audio);
  streams.push(...captions.streams);
  return {
    output,
    streams,
    sidecars: captions.sidecars,
    hasVideo: video !== null,
    audioCount: audio.length,
  };
}

export function buildOutputGroup(
  group: OutputGroup,
  groupIndex: number,
  jobContext: JobContext,
  baseBuilder: CommandBuilder,
  sourcePlan: SourcePlan,
  jobFilters: FilterStep[],
): FfmpegCommand[] {
  const groupSettings = group.OutputGroupSettings;
  const path = `OutputGroups[${groupIndex}]`;
  const type =
    groupSettings?.Type ??
    (groupSettings?.HlsGroupSettings
      ? 'HLS_GROUP_SETTINGS'
      : groupSettings?.DashIsoGroupSettings
        ? 'DASH_ISO_GROUP_SETTINGS'
        : groupSettings?.CmafGroupSettings
          ? 'CMAF_GROUP_SETTINGS'
          : groupSettings?.MsSmoothGroupSettings
            ? 'MS_SMOOTH_GROUP_SETTINGS'
            : 'FILE_GROUP_SETTINGS');

  sourcePlan.useBuilder(baseBuilder); // reset lazy resolution to the group base
  const groupBuildArgs = { group, groupIndex, jobContext, baseBuilder, sourcePlan, jobFilters, path };
  switch (type) {
    case 'HLS_GROUP_SETTINGS':
      return buildHlsGroup(groupBuildArgs);
    case 'DASH_ISO_GROUP_SETTINGS':
      return buildDashGroup(groupBuildArgs);
    case 'CMAF_GROUP_SETTINGS':
      return buildCmafGroup(groupBuildArgs);
    case 'MS_SMOOTH_GROUP_SETTINGS':
      return buildMssGroup(groupBuildArgs);
    case 'FILE_GROUP_SETTINGS':
    default:
      return buildFileGroup(groupBuildArgs);
  }
}

export interface GroupBuildArgs {
  group: OutputGroup;
  groupIndex: number;
  jobContext: JobContext;
  baseBuilder: CommandBuilder;
  sourcePlan: SourcePlan;
  jobFilters: FilterStep[];
  path: string;
}

export const coverage: CoverageDecl = {
  'OutputGroup.Name': handled('descriptive only'),
  'OutputGroup.CustomName': handled('descriptive only'),
  'OutputGroup.OutputGroupSettings': handled(),
  'OutputGroup.Outputs': handled(),

  'OutputGroupSettings.Type': handled('selects the group assembler'),
  'OutputGroupSettings.FileGroupSettings': handled(),
  'OutputGroupSettings.HlsGroupSettings': handled(),
  'OutputGroupSettings.DashIsoGroupSettings': handled(),
  'OutputGroupSettings.CmafGroupSettings': handled(),
  'OutputGroupSettings.MsSmoothGroupSettings': handled(),
  'OutputGroupSettings.PerFrameMetrics': unsupported(
    'per-frame quality metrics are a MediaConvert reporting feature, not part of encoding',
  ),

  'Output.VideoDescription': handled(),
  'Output.AudioDescriptions': handled(),
  'Output.CaptionDescriptions': handled(),
  'Output.ContainerSettings': handled(),
  'Output.Extension': handled('output file extension override'),
  'Output.NameModifier': handled('appended to destination basename'),
  'Output.OutputSettings': handled(),
  'Output.Preset': unsupported('server-side preset references cannot be resolved offline; expand the preset into Settings first'),
};
