/**
 * Coverage gate: validate that the aggregated registry (src/registry/all.ts)
 * classifies EVERY field reachable from JobSettings (coverage/fields.json).
 *
 * Per registry/helpers.ts, every property must be classified by exactly one
 * module as `handled` or `unsupported`. This script is the check that keeps
 * that invariant honest:
 *   - UNCOVERED  field in fields.json but absent from fullRegistry      -> FAIL
 *   - STALE      entry in fullRegistry but absent from fields.json      -> FAIL
 *                (e.g. an SDK rename left a dangling coverage decl)
 * `unsupported` fields are excluded from the coverage denominator (ffmpeg has
 * no equivalent); coverage % = handled / (handled + uncovered).
 *
 *   npx tsx tools/check-coverage.ts            # report + exit 1 if gaps
 *   npx tsx tools/check-coverage.ts --list     # also list every uncovered field
 */
import { fullRegistry } from '@registry/all';
import { FIELDS, type FieldStatus } from '@registry/helpers';

const listAll = process.argv.includes('--list');

interface Bucket {
  handled: string[];
  unsupported: string[];
  uncovered: string[];
}

// ---- walk every field of every interface in the SDK graph ------------------
const byInterface = new Map<string, Bucket>();
let handled = 0;
let unsupported = 0;
const uncovered: string[] = [];

for (const [interfaceName, props] of Object.entries(FIELDS.interfaces)) {
  const bucket: Bucket = { handled: [], unsupported: [], uncovered: [] };
  for (const propName of Object.keys(props)) {
    const key = `${interfaceName}.${propName}`;
    const status: FieldStatus | undefined = fullRegistry[key];
    if (!status) {
      bucket.uncovered.push(key);
      uncovered.push(key);
    } else if (status.status === 'handled') {
      bucket.handled.push(key);
      handled++;
    } else {
      bucket.unsupported.push(key);
      unsupported++;
    }
  }
  byInterface.set(interfaceName, bucket);
}

// ---- stale registry entries: declared but no longer in the SDK graph -------
const validKeys = new Set<string>();
for (const [interfaceName, props] of Object.entries(FIELDS.interfaces)) {
  for (const propName of Object.keys(props)) validKeys.add(`${interfaceName}.${propName}`);
}
const stale = Object.keys(fullRegistry)
  .filter((key) => !validKeys.has(key))
  .sort();

// ---- report ----------------------------------------------------------------
const total = handled + unsupported + uncovered.length;
const denominator = handled + uncovered.length; // unsupported excluded
const percentage = denominator === 0 ? 100 : (handled / denominator) * 100;

const log = (message = '') => console.log(message);
log(`MediaConvert ${FIELDS.rootType} coverage`);
log('='.repeat(48));
log(`  fields total:   ${total}`);
log(`  handled:        ${handled}`);
log(`  unsupported:    ${unsupported}  (excluded from denominator)`);
log(`  uncovered:      ${uncovered.length}`);
log(`  coverage:       ${percentage.toFixed(2)}%  (handled / (handled + uncovered))`);

if (uncovered.length > 0) {
  log('');
  log(`UNCOVERED fields (${uncovered.length}) — must be classified handled/unsupported in a module:`);
  const groups = [...byInterface.entries()].filter(([, bucket]) => bucket.uncovered.length > 0).sort();
  for (const [interfaceName, bucket] of groups) {
    if (listAll) {
      log(`  ${interfaceName}:`);
      for (const key of bucket.uncovered.sort()) log(`      ${key.slice(interfaceName.length + 1)}`);
    } else {
      log(
        `  ${interfaceName} (${bucket.uncovered.length}): ${bucket.uncovered.map((key) => key.slice(interfaceName.length + 1)).join(', ')}`,
      );
    }
  }
}

if (stale.length > 0) {
  log('');
  log(`STALE registry entries (${stale.length}) — in fullRegistry but not in the SDK graph:`);
  for (const key of stale) log(`  ${key}`);
}

if (uncovered.length === 0 && stale.length === 0) {
  log('');
  log('✓ every field is classified and no stale entries — coverage gate passed.');
  process.exit(0);
}
process.exit(1);
