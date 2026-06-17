/**
 * HLS_GROUP: single ffmpeg command using the hls muxer with var_stream_map
 * (ABR ladder + audio rendition groups). Caption outputs become separate
 * sidecar commands.
 */
import { containerArgs } from '@build/containers/index';
import { resolveDestination } from '@build/context';
import { hlsGroupOpts } from '@build/groups/settings';
import { collectOutputStreams, type GroupBuildArgs } from '@build/output-group';
import { handled, unsupported, type CoverageDecl } from '@registry/helpers';
import type { FfmpegCommand, KeyValueArg, OutputFileBuild, StreamBuild } from '@types';

export function buildHlsGroup(groupBuildArgs: GroupBuildArgs): FfmpegCommand[] {
  const { group, groupIndex, jobContext, baseBuilder, sourcePlan, jobFilters, path } = groupBuildArgs;
  const hlsGroupSettings = group.OutputGroupSettings?.HlsGroupSettings ?? {};
  const groupOptions = hlsGroupOpts(hlsGroupSettings, jobContext, `${path}.OutputGroupSettings.HlsGroupSettings`);
  const builder = baseBuilder.clone();
  sourcePlan.useBuilder(builder);

  const streams: StreamBuild[] = [];
  const variantMaps: string[] = [];
  const commands: FfmpegCommand[] = [];
  let videoIndex = 0;
  let audioIndex = 0;
  const transportStreamOptions: string[] = [];
  // H7: generic format options (muxdelay / output_ts_offset) computed by the
  // m3u8 container ARE applicable on the outer hls muxer and set the initial
  // PTS for the segments. The HLS assembler rebuilds muxArgs from scratch, so
  // capture these here and append them below instead of silently dropping them.
  const ptsOffsetMuxArgs: KeyValueArg[] = [];

  (group.Outputs ?? []).forEach((output, outputIndex) => {
    const outputPath = `${path}.Outputs[${outputIndex}]`;
    const hlsSettings = output.OutputSettings?.HlsSettings ?? {};
    const container = containerArgs(output.ContainerSettings, jobContext, `${outputPath}.ContainerSettings`);
    const collected = collectOutputStreams(output, jobContext, sourcePlan, jobFilters, `g${groupIndex}o${outputIndex}`, 'm3u8', outputPath);

    // mpegts-level options cannot reach HLS segments: ffmpeg >= 7 removed the
    // hls muxer's hls_ts_options pass-through. Collect them only to warn.
    if (transportStreamOptions.length === 0) {
      for (const [key, value] of container.muxArgs) {
        if (key.startsWith('mpegts_') || key === 'muxrate' || key === 'pcr_period' || key === 'pat_period') {
          transportStreamOptions.push(`${key}=${value}`);
        } else if ((key === 'muxdelay' || key === 'output_ts_offset') && !ptsOffsetMuxArgs.some(([existingKey]) => existingKey === key)) {
          // H7: keep the initial-PTS offset options for the outer hls muxer.
          ptsOffsetMuxArgs.push([key, value]);
        }
      }
      if (transportStreamOptions.length > 0) {
        jobContext.warn(
          `${outputPath}.ContainerSettings`,
          `TS mux options (${transportStreamOptions.map((option) => option.split('=')[0]).join(', ')}) are not applied: ffmpeg 7+ removed the hls muxer's hls_ts_options pass-through, so segment PIDs/intervals use the mpegts defaults.`,
          'partial',
        );
      }
    }

    const name = output.NameModifier !== undefined ? hlsVariantSuffix(output.NameModifier) : `_out${outputIndex}`;
    if (collected.hasVideo) {
      // MediaConvert inserts an IDR at every segment boundary so segments
      // honor SegmentLength exactly; without this ffmpeg splits at whatever
      // GOP keyframe comes next (observed 11.8s segments for hls_time 6).
      for (const videoStream of collected.streams.filter((stream) => stream.kind === 'video')) {
        videoStream.codecArgs.push(['force_key_frames:v', `expr:gte(t,n_forced*${groupOptions.segmentLength ?? 10})`]);
      }
      const entry: string[] = [`v:${videoIndex}`];
      const audioStreams = collected.streams.filter((stream) => stream.kind === 'audio');
      let renditionGroup: string | null = null;
      if (hlsSettings.AudioRenditionSets) {
        const renditionSets = hlsSettings.AudioRenditionSets.split(',').map((renditionSet) => renditionSet.trim());
        if (renditionSets.length > 1) {
          jobContext.warn(
            `${outputPath}.OutputSettings.HlsSettings.AudioRenditionSets`,
            'ffmpeg var_stream_map supports one audio group per variant; using the first.',
          );
        }
        renditionGroup = sanitizeName(renditionSets[0]);
        entry.push(`agroup:${renditionGroup}`);
      } else if (audioStreams.length > 0) {
        entry.push(`a:${audioIndex}`);
      }
      entry.push(`name:${name}`);
      variantMaps.push(entry.join(','));
      streams.push(...collected.streams.filter((stream) => stream.kind === 'video'));
      videoIndex++;
      for (const audioStream of audioStreams) {
        streams.push(audioStream);
        // H6: when this video variant references an audio rendition group, any
        // inline audio streams on the SAME output must get their own
        // a:N,agroup:<set> var_stream_map entry. Otherwise ffmpeg leaves them
        // unmapped ("Unable to map ... to any variant stream") or shifts the
        // audio index for later renditions.
        if (renditionGroup) {
          variantMaps.push([`a:${audioIndex}`, `agroup:${renditionGroup}`, `name:${name}_a${audioIndex}`].join(','));
        }
        audioIndex++;
      }
    } else if (collected.audioCount > 0) {
      // audio-only rendition
      const entry: string[] = [`a:${audioIndex}`];
      if (hlsSettings.AudioGroupId) entry.push(`agroup:${sanitizeName(hlsSettings.AudioGroupId)}`);
      const languageCode = output.AudioDescriptions?.[0]?.LanguageCode ?? output.AudioDescriptions?.[0]?.CustomLanguageCode;
      if (languageCode) entry.push(`language:${languageCode.toLowerCase()}`);
      entry.push(`name:${name}`);
      if (hlsSettings.AudioTrackType === 'ALTERNATE_AUDIO_AUTO_SELECT_DEFAULT') entry.push('default:yes');
      else if (hlsSettings.AudioTrackType === 'AUDIO_ONLY_VARIANT_STREAM') {
        // standalone variant (not part of a group): leave agroup off
      }
      variantMaps.push(entry.join(','));
      streams.push(...collected.streams.filter((stream) => stream.kind === 'audio'));
      audioIndex++;
      if (hlsSettings.AudioOnlyContainer === 'M2TS') {
        jobContext.warn(
          `${outputPath}.OutputSettings.HlsSettings.AudioOnlyContainer`,
          'ffmpeg hls muxer uses one segment container for all variants.',
          'note',
        );
      }
    } else if (collected.streams.some((stream) => stream.kind === 'subtitle') || collected.sidecars.length > 0) {
      // caption-only rendition -> separate sidecar command (webvtt).
      // Re-resolve on a fresh clone so caption inputs land on that command.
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
      if (!subtitleStream) return;
      const extension = sidecar?.extension ?? 'vtt';
      const dest = resolveDestination(
        jobContext,
        groupOptions.destination,
        sidecar?.nameModifier ?? output.NameModifier,
        extension,
        sourcePlan.fallbackBase,
      );
      commands.push(
        ...subtitleBuilder.assemble({
          outputs: [{ dest, streams: [subtitleStream], muxArgs: sidecar?.muxArgs ?? [['f', 'webvtt']] }],
          description: `HLS group ${groupIndex}: caption rendition ${outputIndex} (manifest reference must be added manually)`,
          groupIndex,
        }),
      );
      jobContext.warn(
        `${outputPath}.CaptionDescriptions`,
        'HLS caption rendition written as a standalone WebVTT file; ffmpeg does not add it to the master playlist.',
      );
      return;
    }
    if (hlsSettings.SegmentModifier) {
      jobContext.warn(
        `${outputPath}.OutputSettings.HlsSettings.SegmentModifier`,
        'Per-output segment modifiers are folded into the shared segment filename pattern.',
        'note',
      );
    }
  });

  if (streams.length === 0) return commands;

  const dir = jobContext.options.destinationDir.replace(/\/+$/, '');
  const base = destBase(groupOptions.destination, sourcePlan.fallbackBase);
  // %v expands to the variant name = base + raw NameModifier (subdirs kept,
  // exactly like MediaConvert). Segments are numbered from 1 (MC behavior).
  const muxArgs: KeyValueArg[] = [
    ['f', 'hls'],
    ['hls_time', String(groupOptions.segmentLength ?? 10)],
    ['hls_playlist_type', 'vod'],
    ['hls_list_size', '0'],
    ['start_number', '1'],
    ['master_pl_name', `${base}.m3u8`],
    ['hls_segment_filename', `${dir}/${base}%v_%05d.ts`],
    ...ptsOffsetMuxArgs,
    ...groupOptions.muxArgs,
  ];
  if (groupOptions.singleFile) {
    muxArgs.push(['hls_flags', '+single_file']);
  }
  // ffmpeg keeps only the LAST -hls_flags: merge all entries into one
  const flagEntries = muxArgs.filter(([key]) => key === 'hls_flags');
  if (flagEntries.length > 1) {
    const mergedFlags = '+' + [...new Set(flagEntries.flatMap(([, value]) => (value ?? '').split('+').filter(Boolean)))].join('+');
    for (let index = muxArgs.length - 1; index >= 0; index--) {
      if (muxArgs[index][0] === 'hls_flags') muxArgs.splice(index, 1);
    }
    muxArgs.push(['hls_flags', mergedFlags]);
  }
  if (variantMaps.length > 0) muxArgs.push(['var_stream_map', variantMaps.join(' ')]);

  // NameModifiers with subpaths need their directories to exist before
  // ffmpeg runs (the hls muxer does not create them).
  const variantDirectories = [
    ...new Set(
      variantMaps
        .map((variantMap) => variantMap.match(/name:([^,]+)/)?.[1] ?? '')
        .filter((name) => name.includes('/'))
        .map((name) => `${dir}/${(base + name).slice(0, (base + name).lastIndexOf('/'))}`),
    ),
  ];

  const outputFile: OutputFileBuild = {
    dest: `${dir}/${base}%v.m3u8`,
    streams,
    muxArgs,
  };
  commands.unshift(
    ...builder.assemble({
      outputs: [outputFile],
      description: `HLS group ${groupIndex} (${videoIndex} video variant(s), ${audioIndex} audio rendition(s))`,
      groupIndex,
      preCreateDirs: variantDirectories,
    }),
  );
  return commands;
}

function sanitizeName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+/, '') || 'out';
}

/**
 * MediaConvert appends the NameModifier VERBATIM to the destination base
 * name -- including subdirectories ("-1920x1080/segment" makes
 * "<base>-1920x1080/segment.m3u8"). Keep '/' and friends; replace only the
 * characters that would break ffmpeg's var_stream_map syntax (space = group
 * separator, comma = field separator, colon = key separator).
 */
export function hlsVariantSuffix(nameModifier: string): string {
  return nameModifier.replace(/[,:\s]+/g, '_');
}

function destBase(destination: string | undefined, fallback: string): string {
  if (!destination) return fallback;
  const stripped = destination.replace(/^[a-z0-9]+:\/\/[^/]+\/?/i, '');
  const last = stripped.split('/').filter(Boolean).pop() ?? '';
  return destination.endsWith('/') || !last ? fallback : last;
}

export const coverage: CoverageDecl = {
  'OutputSettings.HlsSettings': handled(),
  'HlsSettings.AudioGroupId': handled('var_stream_map agroup'),
  'HlsSettings.AudioRenditionSets': handled('var_stream_map agroup reference'),
  'HlsSettings.AudioTrackType': handled('var_stream_map default:yes / variant placement'),
  'HlsSettings.AudioOnlyContainer': handled('single segment container per group (warned)'),
  'HlsSettings.SegmentModifier': handled('folded into shared segment pattern (warned)'),
  'HlsSettings.DescriptiveVideoServiceFlag': unsupported('CHARACTERISTICS attributes are not supported by the ffmpeg hls muxer'),
  'HlsSettings.IFrameOnlyManifest': unsupported('EXT-X-I-FRAME-STREAM-INF generation is not supported by the ffmpeg hls muxer'),
};
