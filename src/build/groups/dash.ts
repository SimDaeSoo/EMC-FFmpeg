/**
 * DASH_ISO_GROUP: single ffmpeg command using the dash muxer.
 */
import { containerArgs } from '@build/containers/index';
import { resolveDestination } from '@build/context';
import { dashGroupOpts } from '@build/groups/settings';
import { collectOutputStreams, type GroupBuildArgs } from '@build/output-group';
import type { FfmpegCommand, KeyValueArg, StreamBuild } from '@types';

export function buildDashGroup(groupBuildArgs: GroupBuildArgs): FfmpegCommand[] {
  const { group, groupIndex, jobContext, baseBuilder, sourcePlan, jobFilters, path } = groupBuildArgs;
  const dashGroupSettings = group.OutputGroupSettings?.DashIsoGroupSettings ?? {};
  const groupOptions = dashGroupOpts(dashGroupSettings, jobContext, `${path}.OutputGroupSettings.DashIsoGroupSettings`);
  const builder = baseBuilder.clone();
  sourcePlan.useBuilder(builder);

  const streams: StreamBuild[] = [];
  const commands: FfmpegCommand[] = [];
  const extraMuxArgs: KeyValueArg[] = [];

  (group.Outputs ?? []).forEach((output, outputIndex) => {
    const outputPath = `${path}.Outputs[${outputIndex}]`;
    const container = containerArgs(output.ContainerSettings, jobContext, `${outputPath}.ContainerSettings`);
    for (const [key, value] of container.muxArgs) {
      if (key !== 'f' && !extraMuxArgs.some(([existingKey]) => existingKey === key)) extraMuxArgs.push([key, value]);
    }
    const collected = collectOutputStreams(output, jobContext, sourcePlan, jobFilters, `g${groupIndex}o${outputIndex}`, 'mpd', outputPath);
    if (collected.streams.some((stream) => stream.kind === 'subtitle') || collected.sidecars.length > 0) {
      jobContext.warn(
        `${outputPath}.CaptionDescriptions`,
        'ffmpeg dash muxer does not mux subtitle representations; captions written as sidecar files.',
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
            description: `DASH group ${groupIndex}: caption sidecar ${outputIndex}`,
            groupIndex,
          }),
        );
      }
    }
    for (const videoStream of collected.streams.filter((stream) => stream.kind === 'video')) {
      // segment-boundary IDRs (MediaConvert behavior)
      videoStream.codecArgs.push(['force_key_frames:v', `expr:gte(t,n_forced*${groupOptions.segmentLength ?? 30})`]);
    }
    streams.push(...collected.streams.filter((stream) => stream.kind !== 'subtitle'));
  });

  if (streams.length === 0) return commands;

  const dest = resolveDestination(jobContext, groupOptions.destination, undefined, 'mpd', sourcePlan.fallbackBase);
  const muxArgs: KeyValueArg[] = [
    ['f', 'dash'],
    ['seg_duration', String(groupOptions.segmentLength ?? 30)],
    ['use_template', '1'],
    ['use_timeline', '1'],
    ['init_seg_name', 'init-stream$RepresentationID$.$ext$'],
    ['media_seg_name', 'chunk-stream$RepresentationID$-$Number%05d$.$ext$'],
    ['adaptation_sets', 'id=0,streams=v id=1,streams=a'],
    ...groupOptions.muxArgs,
    ...extraMuxArgs,
  ];
  if (groupOptions.singleFile) {
    // single-sidx single file per representation
    const index = muxArgs.findIndex(([key]) => key === 'use_template');
    muxArgs.splice(index, 2);
    muxArgs.push(['single_file', '1']);
  }
  if (!streams.some((stream) => stream.kind === 'audio')) {
    const index = muxArgs.findIndex(([key]) => key === 'adaptation_sets');
    muxArgs[index] = ['adaptation_sets', 'id=0,streams=v'];
  } else if (!streams.some((stream) => stream.kind === 'video')) {
    const index = muxArgs.findIndex(([key]) => key === 'adaptation_sets');
    muxArgs[index] = ['adaptation_sets', 'id=0,streams=a'];
  }

  commands.unshift(
    ...builder.assemble({
      outputs: [{ dest, streams, muxArgs }],
      description: `DASH group ${groupIndex} (${streams.length} representation(s))`,
      groupIndex,
    }),
  );
  return commands;
}
