/**
 * PASSTHROUGH -> stream copy (-c:a copy).
 *
 * No transcoding; remix/loudnorm filters cannot apply to a copied stream (the
 * caller drops them and warns).
 */
import type { AudioCodecOut } from '@build/codecs/audio/common';
import type { KeyValueArg } from '@types';

export function buildPassthrough(): AudioCodecOut {
  const codecArgs: KeyValueArg[] = [['c:a', 'copy']];
  return { codecArgs, filters: [] };
}
