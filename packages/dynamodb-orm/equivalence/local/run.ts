// Local mode: runs every model of a codebase on items sampled from its non-production tables, on DynamoDB Local
// only: the codebase on its own dynamoose build (the old side) against the codebase ported to this lib. Each side
// comes from a module of ready models, so the codebase's own model factory and extra methods run. All output stays in
// the gitignored `.equivalence-local/`.
//
//   EQUIVALENCE_MODELS=<module exporting every ready dynamoose model of the old side>
//   EQUIVALENCE_LIB_MODELS=<module exporting every ready model of this lib's side>
//   EQUIVALENCE_INSTANCE=<module exporting the codebase's `dynamoose` instance>
//   EQUIVALENCE_ORACLE=<the dynamoose package directory that module resolves, e.g. under .equivalence-local/>
//   EQUIVALENCE_PROJECT=<the PROJECT the codebase's table prefix reads>  [EQUIVALENCE_STAGE=dev, never prod]
//   [EQUIVALENCE_STEPS=<module whose default export maps a step name to a ConsumerStep (bridge.ts)>]
//   [EQUIVALENCE_REASONS=<JSON file mapping a key to a reason: `<model>` (no sample), `<model>:<path>` (uncovered path),
//     `<model>:<step>:<path>:<old error>/<new error>` (refused write), `<model>:<step>:uncompared` (consumer step)>]
//   [EQUIVALENCE_DROP_LOCAL_TABLES=1: drop a table of a pair that DynamoDB Local already holds, as a stopped run leaves]
//   [EQUIVALENCE_ALLOW_LIB_OLD_SIDE=1: tests only, models of this lib on the old side]
//   pnpm equivalence:local [samples file]
//
// Models pair by table name. Per sampled item, each side reads it, writes it back, writes back the item the other
// side wrote back, and runs the built-in updates and the consumer steps (bridge.ts); each write starts from the
// sampled item. A difference fails the run, and no reason excuses it. A model with no sample, a Date, Set, combine or
// index path no sample shows, a write both sides refuse, and a consumer step that compares no write on a sampled model
// fail it too, unless EQUIVALENCE_REASONS gives a reason.
//
// With a samples file (any path, in sample.ts's format), the run reads it instead of `.equivalence-local/samples.json`,
// and writes `manifest-<file>.json`, `report-<file>.json` and `summary-<file>.md` next to the default ones.
//
// The first run writes `.equivalence-local/manifest.json` and stops. `sample.ts` then reads the tables it names, with
// read-only credentials, in a separate process. The second run compares.
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {basename, dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {fail, isLibModel, isPresent, required} from './shared.js';

// Only sample.ts reads AWS; the stage names the tables the manifest lists for it.
const STAGE = process.env.EQUIVALENCE_STAGE ?? 'dev';
if (STAGE.toLowerCase() === 'prod')
  fail('EQUIVALENCE_STAGE=prod is refused: sample a non-production stage');

// Before any import that can build an AWS client: no real credentials, DynamoDB Local only.
const ENDPOINT = process.env.DYNAMODB_LOCAL_ENDPOINT ?? 'http://127.0.0.1:8000';
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(ENDPOINT))
  fail(`${ENDPOINT} is not a local endpoint`);
for (const k of Object.keys(process.env)) if (k.startsWith('AWS_')) delete process.env[k];
Object.assign(process.env, {
  AWS_ACCESS_KEY_ID: 'local',
  AWS_SECRET_ACCESS_KEY: 'local',
  AWS_REGION: 'local',
  AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
  AWS_CONFIG_FILE: '/dev/null',
  AWS_ENDPOINT_URL_DYNAMODB: ENDPOINT,
  PROJECT: required('EQUIVALENCE_PROJECT'),
  STAGE
});

// Only Date is frozen, as in the CI corpus.
const RealDate = Date;
const NOW = RealDate.parse('2026-01-02T03:04:05.999Z');
class FrozenDate extends RealDate {
  constructor(...args: unknown[]) {
    super(...((args.length === 0 ? [NOW] : args) as [number]));
  }
  static override now = () => NOW;
  // dynamoose recognizes a Date attribute type by its source text, `function Date() { [native code] }`.
  static override toString = () => RealDate.toString();
}
globalThis.Date = FrozenDate as DateConstructor;

const OUT = resolve(dirname(fileURLToPath(import.meta.url)), '../../.equivalence-local');
const SAMPLES_ARG = process.argv[2];
const SAMPLES = SAMPLES_ARG ? resolve(SAMPLES_ARG) : join(OUT, 'samples.json');
const RUN = SAMPLES_ARG ? `-${basename(SAMPLES_ARG).replace(/\.json$/, '')}` : '';
const SUMMARY = join(OUT, `summary${RUN}.md`);
// Models run in parallel, each on its own table.
const PARALLEL = 4;

const {ListTablesCommand} = await import('@aws-sdk/client-dynamodb');
const {createTable, deleteTable, localClient, uniqueTableName} =
  await import('../../tests/integration/setup.js');
const {isDynamooseModel, runPair, sideOf} = await import('./bridge.js');
type Side = import('./bridge.js').Side;
type ConsumerStep = import('./bridge.js').ConsumerStep;
type PairResult = import('./bridge.js').PairResult;
type StoredItem = Record<string, import('@aws-sdk/client-dynamodb').AttributeValue>;

const instancePath = resolve(required('EQUIVALENCE_INSTANCE'));
// The oracle is the codebase's own dynamoose build: the instance must be that package's module.
const oracle = resolve(required('EQUIVALENCE_ORACLE'));
const oracleModule = createRequire(join(oracle, 'package.json'))(oracle);
const {dynamoose: d} = await import(instancePath);
if (d.Schema !== oracleModule.Schema)
  fail("EQUIVALENCE_ORACLE is not the dynamoose package the codebase's instance comes from");

// The codebase's own instance must reach DynamoDB Local: a marker table only this run created must be listed.
const client = localClient();
const marker = uniqueTableName('equivalence_marker');
await createTable(client, {
  TableName: marker,
  AttributeDefinitions: [{AttributeName: 'id', AttributeType: 'S'}],
  KeySchema: [{AttributeName: 'id', KeyType: 'HASH'}],
  BillingMode: 'PAY_PER_REQUEST'
});
const instanceClient = d.aws.ddb();
const listed: string[] = (await instanceClient.send(new ListTablesCommand({}))).TableNames ?? [];
await deleteTable(client, marker);
if (!listed.includes(marker))
  fail("the codebase's dynamoose instance does not reach DynamoDB Local");
if ((await instanceClient.config.credentials()).accessKeyId !== 'local')
  fail('the codebase resolved real AWS credentials');

// Each model once, however many names export it.
const readyModels = async (path: string, accept: (v: unknown) => boolean): Promise<unknown[]> => [
  ...new Set(Object.values(await import(resolve(path))).filter(accept))
];
const oldModels = await readyModels(
  required('EQUIVALENCE_MODELS'),
  (v) => isDynamooseModel(v) || isLibModel(v)
);
const oldLibModels = oldModels.filter(isLibModel).length;
// A lib model on the old side compares this lib with itself: a pass that proves nothing.
if (oldLibModels > 0 && process.env.EQUIVALENCE_ALLOW_LIB_OLD_SIDE !== '1')
  fail(
    `EQUIVALENCE_MODELS exports ${oldLibModels} models of this lib: the old side takes dynamoose models only`
  );
const libModels = await readyModels(required('EQUIVALENCE_LIB_MODELS'), isLibModel);
const consumerSteps: Record<string, ConsumerStep> = process.env.EQUIVALENCE_STEPS
  ? (await import(resolve(process.env.EQUIVALENCE_STEPS))).default
  : {};
const reasons: Record<string, string> = process.env.EQUIVALENCE_REASONS
  ? JSON.parse(readFileSync(resolve(process.env.EQUIVALENCE_REASONS), 'utf8'))
  : {};

interface Entry {
  name: string;
  table: string;
  sides: Partial<Record<'old' | 'new', Side>>;
  paths: string[];
  error?: string;
}

// Attribute paths each model must show in at least one sample: Dates, Sets, combine targets, index keys.
function coveragePaths(options: import('../../src/options.js').ResolvedOptions): string[] {
  const paths = new Set<string>([
    ...Object.keys(options.dates),
    ...Object.keys(options.sets),
    ...Object.keys(options.combine)
  ]);
  for (const i of options.indexes) for (const k of [i.hashKey, i.rangeKey]) if (k) paths.add(k);
  return [...paths].sort();
}

const entries = new Map<string, Entry>();
const condition = () => new d.Condition();
for (const [which, models] of [
  ['old', oldModels],
  ['new', libModels]
] as const) {
  for (const m of models) {
    const side = sideOf(m, condition);
    const entry = entries.get(side.table) ?? {
      name: side.name,
      table: side.table,
      sides: {},
      paths: []
    };
    if (entry.sides[which]) entry.error = `two models of the ${which} side name this table`;
    entry.sides[which] = side;
    if (which === 'new') entry.name = side.name;
    entries.set(side.table, entry);
  }
}
for (const entry of entries.values()) {
  if (!entry.sides.old) entry.error ??= 'no model on the old side names this table';
  if (!entry.sides.new) entry.error ??= "no model on this lib's side names this table";
  try {
    if (entry.sides.new) entry.paths = coveragePaths(entry.sides.new.model.options);
  } catch (error) {
    entry.error ??= error instanceof Error ? error.message : String(error);
  }
}
const byName = (a: {name: string}, b: {name: string}) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
const sorted = [...entries.values()].sort(byName);
if (!sorted.some((e) => e.sides.old && e.sides.new))
  fail('no model pairs: no table has a model on each side');

mkdirSync(OUT, {recursive: true});
writeFileSync(
  join(OUT, `manifest${RUN}.json`),
  JSON.stringify(
    {
      stage: STAGE,
      models: sorted.map(({name, table, paths, error}) => ({name, table, paths, error}))
    },
    null,
    2
  )
);

let samples: Record<string, StoredItem[]>;
try {
  // sample.ts writes B and BS as base64 strings, as DynamoDB JSON does. A plain Uint8Array, as the SDK reads them: the
  // comparator tells a Buffer from a Uint8Array.
  const decodeBase64 = (v: string) => new Uint8Array(Buffer.from(v, 'base64'));
  samples = JSON.parse(readFileSync(SAMPLES, 'utf8'), (key, value) =>
    key === 'B' && typeof value === 'string'
      ? decodeBase64(value)
      : key === 'BS' && Array.isArray(value)
        ? value.map(decodeBase64)
        : value
  );
} catch {
  if (SAMPLES_ARG) fail(`cannot read the samples file ${SAMPLES}`);
  console.log(
    `wrote ${join(OUT, 'manifest.json')}; now run sample.ts with read-only credentials, then run this again`
  );
  process.exit(2);
}

interface Result extends Partial<PairResult> {
  name: string;
  table: string;
  items: number;
  /** The reason a model with no sample does not fail the run. */
  noSampleReason?: string;
  uncovered: Array<{path: string; reason?: string}>;
  refused?: Array<PairResult['refused'][number] & {reason?: string}>;
  /** The consumer steps that compared no write on this model. */
  uncompared?: Array<{step: string; reason?: string}>;
  error?: string;
}

const addReason = <T extends object>(value: T, key: string): T & {reason?: string} =>
  reasons[key] ? {...value, reason: reasons[key]} : value;

async function runEntry(entry: Entry): Promise<Result> {
  const items = samples[entry.name] ?? [];
  const result: Result = {
    name: entry.name,
    table: entry.table,
    items: items.length,
    // A model with no sample is one gap, not one per path.
    uncovered: (items.length === 0 ? [] : entry.paths)
      .filter((p) => !items.some((item) => isPresent(item, p)))
      .map((path) => addReason({path}, `${entry.name}:${path}`)),
    ...(entry.error && {error: entry.error})
  };
  if (items.length === 0 && reasons[entry.name]) result.noSampleReason = reasons[entry.name];
  if (entry.error || items.length === 0) return result;
  try {
    const pair = await runPair(
      client,
      entry.sides as Record<'old' | 'new', Side>,
      items,
      consumerSteps,
      {dropExisting: process.env.EQUIVALENCE_DROP_LOCAL_TABLES === '1'}
    );
    Object.assign(result, pair, {
      refused: pair.refused.map((r) => addReason(r, `${entry.name}:${r.step}:${r.path}:${r.kind}`)),
      uncompared: Object.entries(pair.consumer)
        .filter(([, c]) => c.compared === 0)
        .map(([step]) => addReason({step}, `${entry.name}:${step}:uncompared`))
    });
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
  }
  return result;
}

const results: Result[] = [];
const queue = [...sorted];
await Promise.all(
  Array.from({length: PARALLEL}, async () => {
    for (let entry = queue.shift(); entry; entry = queue.shift()) {
      const r = await runEntry(entry);
      results.push(r);
      console.log(
        `${r.name}: ${r.items} items, ${r.problems?.length ?? 0} problems, ${r.refused?.length ?? 0} refusals, ${r.uncovered.length} uncovered${r.error ? `, error: ${r.error}` : ''}`
      );
    }
  })
);
client.destroy();
results.sort(byName);
writeFileSync(join(OUT, `report${RUN}.json`), JSON.stringify(results, null, 2));

const gaps = (r: Result) => ({
  noSample: !r.error && r.items === 0 && !r.noSampleReason,
  uncovered: r.uncovered.filter((u) => !u.reason).length,
  refused: (r.refused ?? []).filter((x) => !x.reason).length,
  uncompared: (r.uncompared ?? []).filter((x) => !x.reason).length
});

// The summary names no model, attribute or value: only counts, and the kind of each problem.
const kinds = new Map<string, number>();
for (const r of results)
  for (const p of r.problems ?? []) kinds.set(p.kind, (kinds.get(p.kind) ?? 0) + 1);
// Quoted and parenthesized parts can name attributes.
const errors = new Map<string, number>();
for (const r of results) {
  if (!r.error) continue;
  const kind = r.error.replace(/'[^']*'/g, "'…'").replace(/\([^)]+\)/g, '(…)');
  errors.set(kind, (errors.get(kind) ?? 0) + 1);
}
const refusals = new Map<string, number>();
for (const r of results)
  for (const x of r.refused ?? []) {
    const key = `${x.step}: ${x.kind}${x.reason ? ' (with a reason)' : ''}`;
    refusals.set(key, (refusals.get(key) ?? 0) + x.count);
  }
const sum = (f: (r: Result) => number) => results.reduce((n, r) => n + f(r), 0);
const consumerNames = Object.keys(consumerSteps);
const lines = [
  '# Local equivalence run',
  '',
  `Run on ${new RealDate().toISOString().slice(0, 10)}, stage ${STAGE}, on DynamoDB Local: the codebase on its own dynamoose build against the codebase ported to this lib, both from modules of ready models, over items sampled read-only from the tables of a non-production account (\`sample.ts\`). Generated by \`equivalence/local/run.ts\`; model, attribute and table names are left out.`,
  '',
  `- models: ${results.length}; on the old side: ${oldModels.length - oldLibModels} dynamoose models, ${oldLibModels} models of this lib`,
  `- models the run could not handle: ${results.filter((r) => r.error).length}`,
  `- models with no sampled item: ${results.filter((r) => !r.error && r.items === 0).length} (${results.filter((r) => gaps(r).noSample).length} without a reason)`,
  `- sampled items: ${sum((r) => r.items)}`,
  `- built-in steps run: ${sum((r) => r.builtInSteps ?? 0)}, consumer steps run: ${sum((r) => consumerNames.reduce((n, c) => n + (r.consumer?.[c]?.ran ?? 0), 0))}`,
  ...consumerNames.map(
    (n, i) =>
      `- consumer step ${i + 1}: ${sum((r) => r.consumer?.[n]?.ran ?? 0)} run, ${sum((r) => r.consumer?.[n]?.compared ?? 0)} accepted by both sides and compared, ${sum((r) => r.consumer?.[n]?.matched ?? 0)} equal; ${results.filter((r) => r.uncompared?.some((u) => u.step === n)).length} sampled models where it compared no write (${sum((r) => (r.uncompared ?? []).filter((u) => u.step === n && !u.reason).length)} without a reason)`
  ),
  `- writes both sides refuse: ${sum((r) => (r.refused ?? []).reduce((n, x) => n + x.count, 0))}, in ${results.filter((r) => (r.refused ?? []).length > 0).length} models (${sum((r) => gaps(r).refused)} step, path and kind without a reason)`,
  `- models with every step equal: ${results.filter((r) => !r.error && r.items > 0 && (r.problems ?? []).length === 0).length}`,
  `- models with a difference: ${results.filter((r) => (r.problems ?? []).length > 0).length} (${sum((r) => (r.problems ?? []).length)} differences)`,
  `- Date, Set, combine or index paths seen in no sample: ${sum((r) => r.uncovered.length)}, in ${results.filter((r) => r.uncovered.length > 0).length} models (${sum((r) => gaps(r).uncovered)} without a reason)`,
  '',
  '## Differences by kind',
  '',
  ...(kinds.size === 0
    ? ['None.']
    : [...kinds].sort((a, b) => b[1] - a[1]).map(([k, n]) => `- ${k}: ${n}`)),
  '',
  '## Refusals by step and kind',
  '',
  ...(refusals.size === 0
    ? ['None.']
    : [...refusals].sort((a, b) => b[1] - a[1]).map(([k, n]) => `- ${k}: ${n}`)),
  '',
  '## Models not run',
  '',
  ...(errors.size === 0 ? ['None.'] : [...errors].map(([k, n]) => `- ${n}: ${k}`)),
  ''
];
writeFileSync(SUMMARY, lines.join('\n'));
console.log(lines.join('\n'));
const failed = results.some((r) => {
  const g = gaps(r);
  return (
    r.error ||
    (r.problems ?? []).length > 0 ||
    g.noSample ||
    g.uncovered > 0 ||
    g.refused > 0 ||
    g.uncompared > 0
  );
});
process.exit(failed ? 1 : 0);
