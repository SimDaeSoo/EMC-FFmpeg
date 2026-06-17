/**
 * Coverage registry primitives.
 *
 * Every property reachable from JobSettings (see coverage/fields.json) must be
 * classified by exactly one module as either:
 *   - handled:     mapped onto the generated ffmpeg command(s)
 *   - unsupported: ffmpeg has no equivalent -> excluded from the coverage
 *                  denominator; presence in a job produces a warning.
 */
import fields from '@coverage/fields.json' with { type: 'json' };

export type FieldStatus = { status: 'handled'; note?: string } | { status: 'unsupported'; reason: string };

/** "InterfaceName.PropName" -> status */
export type CoverageDecl = Record<string, FieldStatus>;

/** handled */
export const handled = (note?: string): FieldStatus => (note ? { status: 'handled', note } : { status: 'handled' });

/** unsupported by ffmpeg */
export const unsupported = (reason: string): FieldStatus => ({ status: 'unsupported', reason });

/** Classify every field of an interface as unsupported (whole-feature gaps). */
export function unsupportedAll(interfaceName: string, reason: string): CoverageDecl {
  const interfaceProps = (fields.interfaces as Record<string, Record<string, unknown>>)[interfaceName];
  if (!interfaceProps) throw new Error(`unsupportedAll: unknown interface ${interfaceName}`);
  const coverageDecl: CoverageDecl = {};
  for (const propName of Object.keys(interfaceProps)) {
    coverageDecl[`${interfaceName}.${propName}`] = unsupported(reason);
  }
  return coverageDecl;
}

export interface FieldMeta {
  type: string | null;
  isArray: boolean;
  isMap: boolean;
}

export const FIELDS = fields as unknown as {
  rootType: string;
  fieldCount: number;
  interfaces: Record<string, Record<string, FieldMeta>>;
};
