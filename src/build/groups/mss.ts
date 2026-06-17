/**
 * MS_SMOOTH_GROUP: smoothstreaming muxer.
 */
import { resolveDestination } from '@build/context';
import { mssGroupOpts } from '@build/groups/settings';
import { collectOutputStreams, type GroupBuildArgs } from '@build/output-group';
import type { FfmpegCommand, KeyValueArg, StreamBuild } from '@types';

export function buildMssGroup(groupBuildArgs: GroupBuildArgs): FfmpegCommand[] {
  const { group, groupIndex, jobContext, baseBuilder, sourcePlan, jobFilters, path } = groupBuildArgs;
  const msSmoothGroupSettings = group.OutputGroupSettings?.MsSmoothGroupSettings ?? {};
  const groupOptions = mssGroupOpts(msSmoothGroupSettings, jobContext, `${path}.OutputGroupSettings.MsSmoothGroupSettings`);
  const builder = baseBuilder.clone();
  sourcePlan.useBuilder(builder);

  const streams: StreamBuild[] = [];
  (group.Outputs ?? []).forEach((output, outputIndex) => {
    const outputPath = `${path}.Outputs[${outputIndex}]`;
    const collected = collectOutputStreams(output, jobContext, sourcePlan, jobFilters, `g${groupIndex}o${outputIndex}`, 'ismv', outputPath);
    const subtitleStreams = collected.streams.filter((stream) => stream.kind === 'subtitle');
    if (subtitleStreams.length > 0) {
      jobContext.warn(
        `${outputPath}.CaptionDescriptions`,
        'Smooth Streaming caption tracks are not supported by the ffmpeg smoothstreaming muxer.',
        'partial',
      );
    }
    streams.push(...collected.streams.filter((stream) => stream.kind !== 'subtitle'));
  });

  if (streams.length === 0) return [];

  // smoothstreaming muxer writes a directory
  const dest = resolveDestination(jobContext, groupOptions.destination, undefined, '', sourcePlan.fallbackBase).replace(/\.$/, '');
  const muxArgs: KeyValueArg[] = [
    ['f', 'smoothstreaming'],
    ['min_frag_duration', String((groupOptions.segmentLength ?? 2) * 1_000_000)],
    ...groupOptions.muxArgs,
  ];
  return builder.assemble({
    outputs: [{ dest, streams, muxArgs }],
    description: `MS Smooth group ${groupIndex} (${streams.length} track(s))`,
    groupIndex,
  });
}
