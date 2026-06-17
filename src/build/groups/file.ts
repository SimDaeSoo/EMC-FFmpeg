/**
 * FILE_GROUP: one ffmpeg command per output (plus caption sidecar outputs in
 * the same command).
 */
import { containerArgs } from '@build/containers/index';
import { resolveDestination } from '@build/context';
import { fileGroupOpts } from '@build/groups/settings';
import { collectOutputStreams, type GroupBuildArgs } from '@build/output-group';
import type { FfmpegCommand, OutputFileBuild } from '@types';

export function buildFileGroup(groupBuildArgs: GroupBuildArgs): FfmpegCommand[] {
  const { group, groupIndex, jobContext, baseBuilder, sourcePlan, jobFilters, path } = groupBuildArgs;
  const groupOptions = fileGroupOpts(
    group.OutputGroupSettings?.FileGroupSettings,
    jobContext,
    `${path}.OutputGroupSettings.FileGroupSettings`,
  );
  const commands: FfmpegCommand[] = [];

  (group.Outputs ?? []).forEach((output, outputIndex) => {
    const builder = baseBuilder.clone();
    sourcePlan.useBuilder(builder); // lazy selector chains/inputs go to THIS command
    const outputPath = `${path}.Outputs[${outputIndex}]`;
    const container = containerArgs(output.ContainerSettings, jobContext, `${outputPath}.ContainerSettings`);
    const collected = collectOutputStreams(
      output,
      jobContext,
      sourcePlan,
      jobFilters,
      `g${groupIndex}o${outputIndex}`,
      container.extension,
      outputPath,
    );
    if (collected.streams.length === 0) {
      jobContext.warn(outputPath, 'Output produced no streams; skipped.', 'note');
      return;
    }
    let extension = output.Extension ?? container.extension;
    let muxArgs = [...container.muxArgs, ...groupOptions.muxArgs];
    let destOverride: string | null = null;

    // RAW container nuances (MediaConvert "No container"):
    const videoCodec = output.VideoDescription?.CodecSettings?.Codec;
    if (videoCodec === 'FRAME_CAPTURE') {
      // numbered image sequence, like MediaConvert's name.0000000.jpg
      extension = 'jpg';
      muxArgs = muxArgs.filter(([key]) => key !== 'f');
      muxArgs.push(['f', 'image2']);
      const base = resolveDestination(jobContext, groupOptions.destination, output.NameModifier, '', sourcePlan.fallbackBase).replace(
        /\.$/,
        '',
      );
      destOverride = `${base}.%07d.jpg`;
    } else if ((output.ContainerSettings?.Container ?? 'MP4') === 'RAW' && !output.Extension) {
      // extension/muxer from the elementary stream type
      const audioCodec = output.AudioDescriptions?.[0]?.CodecSettings?.Codec;
      if (!collected.hasVideo && audioCodec) {
        const extensionMap: Record<string, [string, string]> = {
          WAV: ['wav', 'wav'],
          AIFF: ['aif', 'aiff'],
          MP3: ['mp3', 'mp3'],
          FLAC: ['flac', 'flac'],
          AAC: ['aac', 'adts'],
          OPUS: ['opus', 'ogg'],
          VORBIS: ['ogg', 'ogg'],
          MP2: ['mp2', 'mp2'],
          AC3: ['ac3', 'ac3'],
          EAC3: ['eac3', 'eac3'],
        };
        const extensionEntry = extensionMap[audioCodec] ?? ['raw', ''];
        extension = extensionEntry[0];
        if (extensionEntry[1]) muxArgs.push(['f', extensionEntry[1]]);
      }
    }

    const dest =
      destOverride ?? resolveDestination(jobContext, groupOptions.destination, output.NameModifier, extension, sourcePlan.fallbackBase);

    const outputs: OutputFileBuild[] = [{ dest, streams: collected.streams, muxArgs }];
    for (const sidecar of collected.sidecars) {
      outputs.push({
        dest: resolveDestination(
          jobContext,
          groupOptions.destination,
          sidecar.nameModifier ?? output.NameModifier,
          sidecar.extension,
          sourcePlan.fallbackBase,
        ),
        streams: [sidecar.stream],
        muxArgs: sidecar.muxArgs,
      });
    }
    commands.push(
      ...builder.assemble({
        outputs,
        description: `File group ${groupIndex}, output ${outputIndex} (${extension})`,
        groupIndex,
      }),
    );
  });
  return commands;
}
