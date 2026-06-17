/**
 * Generate coverage/fields.json — the full field graph reachable from
 * JobSettings in @aws-sdk/client-mediaconvert. This is the coverage DENOMINATOR
 * consumed by registry/helpers.ts (FIELDS), the runtime walker
 * (registry/walker.ts), and tools/check-coverage.ts.
 *
 * Each property is recorded as { type, isArray, isMap }:
 *   - type:    the referenced SDK interface name (so consumers recurse into it),
 *              or null for leaves (scalars, enums, dates, blobs).
 *   - isArray: property is `T[]`.
 *   - isMap:   property is `Record<string, T>`.
 * Enums live in the SDK's enums.d.ts as type aliases, not interfaces, so they
 * resolve to leaves (type=null) — exactly what the walker wants (don't recurse).
 *
 * Also regenerates coverage/enums.json ({ EnumName: [allowed values] }) used by
 * the defaults tooling.
 *
 *   npx tsx tools/extract-fields.ts
 */
import { writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { Project, type InterfaceDeclaration } from 'ts-morph';
import { fileURLToPath } from 'url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT_TYPE = 'JobSettings';
// override with MC_SDK_MODELS when the SDK lives elsewhere (e.g. pnpm store).
const MODELS_DIR = process.env.MC_SDK_MODELS ?? join(ROOT, 'node_modules/@aws-sdk/client-mediaconvert/dist-types/models');

interface FieldMeta {
  type: string | null;
  isArray: boolean;
  isMap: boolean;
}

const project = new Project({
  skipAddingFilesFromTsConfig: true,
  compilerOptions: { skipLibCheck: true, noLib: true },
});
project.addSourceFilesAtPaths(join(MODELS_DIR, '*.d.ts'));

// index every interface by name (across all model files)
const interfaceDecls = new Map<string, InterfaceDeclaration>();
for (const sourceFile of project.getSourceFiles()) {
  for (const decl of sourceFile.getInterfaces()) interfaceDecls.set(decl.getName(), decl);
}

/** Strip `| undefined`, peel Record<string,T> and T[], return the element type
 *  name plus its container flags. */
function classifyType(typeText: string): { name: string; isArray: boolean; isMap: boolean } {
  let text = typeText.replace(/\s*\|\s*undefined\s*$/, '').trim();
  let isMap = false;
  let isArray = false;
  const mapMatch = text.match(/^Record<\s*string\s*,\s*([\s\S]+)>$/);
  if (mapMatch) {
    isMap = true;
    text = mapMatch[1].trim();
  }
  if (text.endsWith('[]')) {
    isArray = true;
    text = text.slice(0, -2).trim();
  }
  // unwrap a parenthesised element type, e.g. (Foo | undefined)[]
  text = text
    .replace(/^\((.+)\)$/, '$1')
    .replace(/\s*\|\s*undefined\s*$/, '')
    .trim();
  return { name: text, isArray, isMap };
}

const interfaces: Record<string, Record<string, FieldMeta>> = {};
const queue: string[] = [ROOT_TYPE];
const visited = new Set<string>();

while (queue.length > 0) {
  const interfaceName = queue.shift()!;
  if (visited.has(interfaceName)) continue;
  visited.add(interfaceName);
  const decl = interfaceDecls.get(interfaceName);
  if (!decl) continue; // not an interface (enum/scalar) — leaf, nothing to expand

  const props: Record<string, FieldMeta> = {};
  for (const prop of decl.getProperties()) {
    const typeNode = prop.getTypeNode();
    const { name, isArray, isMap } = classifyType(typeNode ? typeNode.getText() : prop.getType().getText());
    const referenced = interfaceDecls.has(name) ? name : null;
    props[prop.getName()] = { type: referenced, isArray, isMap };
    if (referenced) queue.push(referenced);
  }
  interfaces[interfaceName] = props;
}

const fieldCount = Object.values(interfaces).reduce((sum, props) => sum + Object.keys(props).length, 0);
const fields = { rootType: ROOT_TYPE, fieldCount, interfaces };
writeFileSync(join(ROOT, 'coverage/fields.json'), JSON.stringify(fields, null, 1) + '\n');

// ---- enums.json: every enum alias and its string members --------------------
const enums: Record<string, string[]> = {};
for (const sourceFile of project.getSourceFiles()) {
  // SDK enums are ambient consts whose VALUES live in the type annotation:
  //   export declare const Name: { readonly CBR: "CBR"; readonly VBR: "VBR" };
  // (there is no `= {...}` initializer), so read the members off the type node.
  for (const decl of sourceFile.getVariableDeclarations()) {
    const typeText = decl.getTypeNode()?.getText() ?? '';
    const values = [...typeText.matchAll(/:\s*"([^"]+)"/g)].map((match) => match[1]);
    if (values.length > 0) enums[decl.getName()] = values;
  }
}
writeFileSync(join(ROOT, 'coverage/enums.json'), JSON.stringify(enums, null, 1) + '\n');

console.log(`fields.json: ${Object.keys(interfaces).length} interfaces, ${fieldCount} fields (root ${ROOT_TYPE})`);
console.log(`enums.json:  ${Object.keys(enums).length} enums`);
