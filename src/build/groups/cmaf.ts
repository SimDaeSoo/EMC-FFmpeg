/**
 * CMAF_GROUP: dash muxer with CMAF (fMP4) segments; optional HLS playlist
 * generation alongside the MPD.
 */
import { containerArgs } from '@build/containers/index';
import { resolveDestination } from '@build/context';
import { cmafGroupOpts } from '@build/groups/settings';
import { collectOutputStreams, type GroupBuildArgs } from '@build/output-group';
import type { FfmpegCommand, KeyValueArg, StreamBuild } from '@types';

export function buildCmafGroup(groupBuildArgs: GroupBuildArgs): FfmpegCommand[] {
  const { group, groupIndex, jobContext, baseBuilder, sourcePlan, jobFilters, path } = groupBuildArgs;
  const cmafGroupSettings = group.OutputGroupSettings?.CmafGroupSettings ?? {};
  const groupOptions = cmafGroupOpts(cmafGroupSettings, jobContext, `${path}.OutputGroupSettings.CmafGroupSettings`);
  const builder = baseBuilder.clone();
  sourcePlan.useBuilder(builder);

  const streams: StreamBuild[] = [];
  const commands: FfmpegCommand[] = [];
  const extraMuxArgs: KeyValueArg[] = [];

  (group.Outputs ?? []).forEach((output, outputIndex) => {
    const outputPath = `${path}.Outputs[${outputIndex}]`;
    const container = containerArgs(output.ContainerSettings, jobContext, `${outputPath}.ContainerSettings`);
    for (const [key, value] of container.muxArgs) {
      if (key !== 'f' && key !== 'movflags' && !extraMuxArgs.some(([existingKey]) => existingKey === key)) extraMuxArgs.push([key, value]);
    }
    const collected = collectOutputStreams(output, jobContext, sourcePlan, jobFilters, `g${groupIndex}o${outputIndex}`, 'cmfc', outputPath);
    if (collected.streams.some((stream) => stream.kind === 'subtitle') || collected.sidecars.length > 0) {
      jobContext.warn(
        `${outputPath}.CaptionDescriptions`,
        'CMAF caption tracks are written as sidecar WebVTT files; manifest references must be added manually.',
        'partial',
      );
      const subtitleBuilder = baseBuilder.clone();
      sourcePlan.useBuilder(subtitleBuilder);
      const subtitleCollected = collectOutputStreams(
        output,
        jobContext,
        sourcePlan,
        jobFilters,
        `g${groupIndex}o${outputIndex}s`,
        'vtt',
        outputPath,
      );
      sourcePlan.useBuilder(builder);
      const sidecar = subtitleCollected.sidecars[0];
      const subtitleStream = subtitleCollected.streams.find((stream) => stream.kind === 'subtitle') ?? sidecar?.stream;
      if (subtitleStream) {
        const dest = resolveDestination(
          jobContext,
          groupOptions.destination,
          sidecar?.nameModifier ?? output.NameModifier,
          sidecar?.extension ?? 'vtt',
          sourcePlan.fallbackBase,
        );
        commands.push(
          ...subtitleBuilder.assemble({
            outputs: [{ dest, streams: [subtitleStream], muxArgs: sidecar?.muxArgs ?? [['f', 'webvtt']] }],
            description: `CMAF group ${groupIndex}: caption sidecar ${outputIndex}`,
            groupIndex,
          }),
        );
      }
    }
    for (const videoStream of collected.streams.filter((stream) => stream.kind === 'video')) {
      // segment-boundary IDRs (MediaConvert behavior)
      videoStream.codecArgs.push(['force_key_frames:v', `expr:gte(t,n_forced*${groupOptions.segmentLength ?? 10})`]);
    }
    streams.push(...collected.streams.filter((stream) => stream.kind !== 'subtitle'));
  });

  if (streams.length === 0) return commands;

  const dest = resolveDestination(jobContext, groupOptions.destination, undefined, 'mpd', sourcePlan.fallbackBase);
  const muxArgs: KeyValueArg[] = [
    ['f', 'dash'],
    ['dash_segment_type', 'mp4'],
    ['seg_duration', String(groupOptions.segmentLength ?? 10)],
    ['use_template', '1'],
    ['use_timeline', '1'],
    ['adaptation_sets', adaptationSets(streams)],
    ...groupOptions.muxArgs,
    ...extraMuxArgs,
  ];
  if (groupOptions.singleFile) {
    const index = muxArgs.findIndex(([key]) => key === 'use_template');
    muxArgs.splice(index, 2); // remove use_template + use_timeline
    muxArgs.push(['single_file', '1']);
  }

  commands.unshift(
    ...builder.assemble({
      outputs: [{ dest, streams, muxArgs }],
      description: `CMAF group ${groupIndex} (${streams.length} track(s))`,
      groupIndex,
    }),
  );
  return commands;
}

function adaptationSets(streams: StreamBuild[]): string {
  const hasVideo = streams.some((stream) => stream.kind === 'video');
  const hasAudio = streams.some((stream) => stream.kind === 'audio');
  if (hasVideo && hasAudio) return 'id=0,streams=v id=1,streams=a';
  return hasVideo ? 'id=0,streams=v' : 'id=0,streams=a';
}
