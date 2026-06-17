/**
 * Runtime walker: traverses an actual JobSettings object alongside the type
 * graph and emits a warning for every *present* field that is classified as
 * unsupported. Handlers therefore never need to emit "unsupported" warnings
 * themselves.
 */
import { FIELDS, type CoverageDecl } from '@registry/helpers';
import type { ConversionWarning } from '@types';

export function walkUnsupported(settings: unknown, registry: CoverageDecl, warnings: ConversionWarning[]): void {
  const seen = new Set<unknown>();

  const visit = (value: unknown, interfaceName: string, path: string): void => {
    if (value === null || value === undefined || typeof value !== 'object') return;
    if (seen.has(value)) return;
    seen.add(value);

    const interfaceProps = FIELDS.interfaces[interfaceName];
    if (!interfaceProps) return;

    for (const [key, rawValue] of Object.entries(value as Record<string, unknown>)) {
      if (rawValue === undefined || rawValue === null) continue;
      const fieldMeta = interfaceProps[key];
      const fieldPath = path ? `${path}.${key}` : key;
      if (!fieldMeta) {
        warnings.push({
          path: fieldPath,
          code: 'note',
          message: `Unknown field (not in SDK ${FIELDS.rootType} graph); ignored.`,
        });
        continue;
      }
      const fieldStatus = registry[`${interfaceName}.${key}`];
      if (fieldStatus?.status === 'unsupported') {
        warnings.push({
          path: fieldPath,
          code: 'unsupported',
          message: `Not supported by ffmpeg: ${fieldStatus.reason}`,
        });
        // still recurse so nested unsupported reasons are also surfaced
      }
      if (!fieldMeta.type) continue;
      if (fieldMeta.isArray && Array.isArray(rawValue)) {
        rawValue.forEach((item, index) => visit(item, fieldMeta.type!, `${fieldPath}[${index}]`));
      } else if (fieldMeta.isMap && typeof rawValue === 'object') {
        for (const [mapKey, mapValue] of Object.entries(rawValue as Record<string, unknown>)) {
          visit(mapValue, fieldMeta.type!, `${fieldPath}["${mapKey}"]`);
        }
      } else {
        visit(rawValue, fieldMeta.type!, fieldPath);
      }
    }
  };

  visit(settings, FIELDS.rootType, '');
}
