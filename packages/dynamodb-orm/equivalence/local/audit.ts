// Local mode: the row audit, the only local-mode script allowed on a production account. In its own process, with
// the caller's read-only credentials, it scans every table of the models module to its end and checks each row in
// memory. It writes counts, schema paths and error classes only, to `.equivalence-local/audit-<stage>.json`: never a
// row value, a record key, an undeclared attribute name or an error message. The console gets counts and model names.
//
//   EQUIVALENCE_ACCOUNT=<the AWS account id the credentials must belong to>
//   EQUIVALENCE_PROJECT=<the PROJECT the codebase's table prefix reads>  EQUIVALENCE_STAGE=<its STAGE>
//   EQUIVALENCE_LIB_MODELS=<module exporting every ready model of this lib>
//   [EQUIVALENCE_AUDIT_RCU=100]  read capacity units per second, the budget of each table's scan. On a
//     provisioned table the budget is at most half its read capacity, so live traffic keeps the rest.
//   [EQUIVALENCE_AUDIT_PARALLEL=4]  segments of one table scanned at once
//   [EQUIVALENCE_AUDIT_SEGMENT_BYTES=1073741824]  table bytes per parallel scan segment
//   [EQUIVALENCE_AUDIT_MAX_SEGMENTS]  scan only the first segments of each table: a sample of its key hash
//     range, not of its newest or oldest rows. A table with more segments is marked `sampled`: a row shape
//     outside the scanned segments is not seen.
//   pnpm equivalence:audit
//
// Per table: a DescribeTable estimate, then a parallel Scan in segments, paced by the budget. Each finished segment's
// counts go to the output file at once. A rerun after a stop resumes: it skips the finished segments of an
// unfinished audit and merges their counts. A finished audit starts again. No scan position is ever written.
//
// Per row: the model's `fromStored`, then each top-level attribute's schema on its own, then the whole schema. A check
// that answers asynchronously counts as `checkThrew` with the class of the error Zod throws; a rejection it leaves is
// counted on the console, never printed.
//
// Throughput per table goes to `throughput` in the output file and to the console: read units, rows, pages, the
// average and the peak 10-second rate of read units, page latency, and throttles. The SDK does not retry: the script
// counts each throttle, then backs off and reads the page again, so no retry hides one. While the codebase runs, the console and both output streams only count
// writes. It exits 1 when it read no model, or fewer models than the module has to the end of their tables.
import {
  type AttributeValue,
  DescribeTableCommand,
  DynamoDBClient,
  ScanCommand
} from '@aws-sdk/client-dynamodb';
import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {def, unwrap} from '../../src/zod/walk.js';
import {difference} from '../comparator.js';
import {checkAccount} from './account.js';
import {fail, isLibModel, print, required} from './shared.js';

type StoredItem = Record<string, AttributeValue>;
// The codebase's own Zod schemas: read through their defs only.
type Schema = any;

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
// The class of an error, never its `name` or message: a check can set either from a stored value.
function classOf(e: unknown): string {
  const name = e instanceof Error ? e.constructor?.name : undefined;
  return typeof name === 'string' && IDENTIFIER.test(name) ? name : 'Error';
}
/** A failed DynamoDB call. Its `code` is the service's error code, so it tells a throttle from an expired token. */
class AwsCallError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

// Node would print the message of an error no code awaits.
let lateRejections = 0;
process.on('unhandledRejection', () => lateRejections++);
process.on('uncaughtException', (e) => fail(`stopped (${classOf(e)})`));

const STAGE = required('EQUIVALENCE_STAGE');
if (!/^[a-z0-9-]+$/i.test(STAGE)) fail('EQUIVALENCE_STAGE must be letters, digits and dashes');
Object.assign(process.env, {PROJECT: required('EQUIVALENCE_PROJECT'), STAGE});
const MODELS = resolve(required('EQUIVALENCE_LIB_MODELS'));
const positive = (name: string, fallback: number): number => {
  const n = Number(process.env[name] ?? fallback);
  return Number.isFinite(n) && n > 0 ? n : fail(`${name} must be a positive number`);
};
const RCU = positive('EQUIVALENCE_AUDIT_RCU', 100);
const SEGMENT_BYTES = positive('EQUIVALENCE_AUDIT_SEGMENT_BYTES', 2 ** 30);
const MAX_SEGMENTS = process.env.EQUIVALENCE_AUDIT_MAX_SEGMENTS
  ? positive('EQUIVALENCE_AUDIT_MAX_SEGMENTS', 1)
  : Infinity;
if (MAX_SEGMENTS !== Infinity && !Number.isInteger(MAX_SEGMENTS))
  fail('EQUIVALENCE_AUDIT_MAX_SEGMENTS must be a whole number');
/** The segments of a table this audit scans: the first ones, up to the cap. */
const scanned = (segments: readonly unknown[]) => segments.slice(0, MAX_SEGMENTS);
const OUT = resolve(dirname(fileURLToPath(import.meta.url)), '../../.equivalence-local');
const FILE = join(OUT, `audit-${STAGE}.json`);
const PARALLEL = positive('EQUIVALENCE_AUDIT_PARALLEL', 4);
if (!Number.isInteger(PARALLEL)) fail('EQUIVALENCE_AUDIT_PARALLEL must be a whole number');
const THROTTLES = new Set([
  'ThrottlingException',
  'ProvisionedThroughputExceededException',
  'RequestLimitExceeded'
]);
const MAX_THROTTLE_RETRIES = 10;
const BUCKET_MS = 10_000;
// A 1 MB page, the most one Scan reads, eventually consistent: 0.5 units per 4 KB.
const FULL_PAGE_UNITS = 128;

const READ_CAUSES = new Set(['unreadableNumber', 'unsupportedType', 'protoKey']);
const UNDECLARED = '<undeclared>';
const EACH: unique symbol = Symbol('each list element');
type Segment = string | typeof EACH;

interface Issue {
  path: string;
  code: string;
  expected?: string;
  received?: string;
  /** The union option an issue of an `invalid_union` comes from. */
  branch?: number;
  rows: number;
}
interface ErrorCount {
  class: string;
  cause: string;
  attribute: string;
  rows: number;
}
/** The counts of one scan segment. All of them add up across segments. */
interface Tally {
  rows: number;
  failingRows: number;
  issues: Issue[];
  /** `names`: distinct dotted names in one segment; across segments, the largest such count, so a lower bound. */
  dottedNames: {names: number; rows: number};
  present: Record<string, number>;
  unions: Record<string, Record<string, number>>;
  changed: Record<string, number>;
  /** Paths absent from the stored row that the schema fills, as a default does. */
  filled: Record<string, number>;
  errors: ErrorCount[];
}
/** One model's progress: a tally per finished segment, `null` per segment still to scan. */
/** How one table's scan read, in this run only: a resumed table counts only the segments this run scanned. */
interface Throughput {
  model: string;
  billing: string;
  /** The read units per second this table's scan was paced to. */
  budget: number;
  ms: number;
  units: number;
  rows: number;
  pages: number;
  throttles: number;
  unitsPerSecond: number;
  peakUnitsPerSecond: number;
  pageMsP50: number;
  pageMsP99: number;
}
interface Entry {
  model: string;
  table: string;
  segments?: Array<Tally | null>;
  error?: string;
}

const emptyTally = (): Tally => ({
  rows: 0,
  failingRows: 0,
  issues: [],
  dottedNames: {names: 0, rows: 0},
  present: {},
  unions: {},
  changed: {},
  filled: {},
  errors: []
});
const bump = (counts: Record<string, number>, key: string, n = 1) =>
  (counts[key] = (counts[key] ?? 0) + n);
const issueKey = (i: Issue) => JSON.stringify([i.path, i.code, i.expected, i.received, i.branch]);
const errorKey = (e: ErrorCount) => JSON.stringify([e.class, e.cause, e.attribute]);
function addCount<T extends {rows: number}>(list: T[], keyOf: (x: T) => string, x: T): void {
  const same = list.find((y) => keyOf(y) === keyOf(x));
  if (same) same.rows += x.rows;
  else list.push({...x});
}

function addTally(into: Tally, from: Tally): Tally {
  into.rows += from.rows;
  into.failingRows += from.failingRows;
  for (const i of from.issues) addCount(into.issues, issueKey, i);
  for (const e of from.errors) addCount(into.errors, errorKey, e);
  into.dottedNames.names = Math.max(into.dottedNames.names, from.dottedNames.names);
  into.dottedNames.rows += from.dottedNames.rows;
  for (const k of ['present', 'changed', 'filled'] as const)
    for (const [path, n] of Object.entries(from[k])) bump(into[k], path, n);
  for (const [path, branches] of Object.entries(from.unions))
    for (const [branch, n] of Object.entries(branches)) bump((into.unions[path] ??= {}), branch, n);
  // Sorted by their keys, so the output follows neither the scan order nor the segments.
  into.issues.sort((a, b) => (issueKey(a) < issueKey(b) ? -1 : 1));
  into.errors.sort((a, b) => (errorKey(a) < errorKey(b) ? -1 : 1));
  return into;
}

const typeName = (v: unknown): string =>
  v === null
    ? 'null'
    : Array.isArray(v)
      ? 'array'
      : v instanceof Date
        ? 'Date'
        : v instanceof Set
          ? 'Set'
          : v instanceof Map
            ? 'Map'
            : ArrayBuffer.isView(v)
              ? 'bytes'
              : typeof v;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  isRecord(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));

function valueAt(root: unknown, path: readonly PropertyKey[]): unknown {
  let v = root;
  for (const seg of path) v = (v as Record<PropertyKey, unknown> | undefined)?.[seg];
  return v;
}

/** The stored values at a declared path; `EACH` steps into every element of a list. */
function storedAt(item: StoredItem, segments: readonly Segment[]): AttributeValue[] {
  let values: AttributeValue[] = [{M: item}];
  for (const seg of segments)
    values = values.flatMap((v) =>
      seg === EACH ? (v.L ?? []) : v.M && Object.hasOwn(v.M, seg) ? [v.M[seg]!] : []
    );
  return values;
}

/** The read and the parsed values at a declared path, paired by list index. */
function pairsAt(
  read: unknown,
  parsed: unknown,
  segments: readonly Segment[]
): Array<[unknown, unknown]> {
  const list = (v: unknown) => (Array.isArray(v) ? v : []);
  const field = (v: unknown, k: string) => (isRecord(v) && Object.hasOwn(v, k) ? v[k] : undefined);
  let pairs: Array<[unknown, unknown]> = [[read, parsed]];
  for (const seg of segments)
    pairs = pairs.flatMap(([a, b]): Array<[unknown, unknown]> =>
      seg === EACH
        ? Array.from({length: Math.max(list(a).length, list(b).length)}, (_, i) => [
            list(a)[i],
            list(b)[i]
          ])
        : [[field(a, seg), field(b, seg)]]
    );
  return pairs;
}

/** Whether parsing changed what the row holds. A key only the parsed value has is a fill, not a change. */
function hasChanged(read: unknown, parsed: unknown): boolean {
  if (isPlainObject(read) && isPlainObject(parsed))
    return Object.keys(read).some((k) => hasChanged(read[k], parsed[k]));
  if (Array.isArray(read) && Array.isArray(parsed))
    return read.length !== parsed.length || read.some((v, i) => hasChanged(v, parsed[i]));
  return difference(read, parsed) !== undefined;
}

/** An issue path as schema names only: cut at a record, `any`, `custom` or an undeclared key, list indexes as `[]`. */
function cutPath(root: Schema, path: readonly PropertyKey[]): string {
  let node = root;
  let out = '';
  const named = (seg: PropertyKey, d: Schema) =>
    typeof seg === 'string' && d.type === 'object' && Object.hasOwn(d.shape, seg);
  for (const seg of path) {
    let d = def(unwrap(node));
    if (d.type === 'union') {
      const option = d.options
        .map((o: Schema) => def(unwrap(o)))
        .find((o: Schema) => named(seg, o) || (typeof seg === 'number' && o.type === 'array'));
      if (!option) break;
      d = option;
    }
    if (named(seg, d)) {
      out += out ? `.${String(seg)}` : String(seg);
      node = d.shape[seg as string];
    } else if (typeof seg === 'number' && (d.type === 'array' || d.type === 'tuple')) {
      out += '[]';
      node = d.type === 'array' ? d.element : (d.items[seg] ?? d.rest);
      if (!node) break;
    } else break;
  }
  return out || '$';
}

interface Declared {
  path: string;
  segments: Segment[];
  field: Schema;
}
/** The paths through objects, list elements (`items[]`) and the object options of unions. */
function declaredPaths(schema: Schema): Declared[] {
  const out = new Map<string, Declared>();
  // `stack`: the schemas on the way here, so a recursive schema ends.
  const walk = (s: Schema, path: string, segments: Segment[], stack: ReadonlySet<Schema>) => {
    const node = unwrap(s);
    if (stack.has(node)) return;
    const inner = new Set(stack).add(node);
    const d = def(node);
    const visit = (seg: Segment, field: Schema) => {
      const p = seg === EACH ? `${path}[]` : path ? `${path}.${seg}` : seg;
      const at: Segment[] = [...segments, seg];
      if (!out.has(p)) out.set(p, {path: p, segments: at, field});
      walk(field, p, at, inner);
    };
    if (d.type === 'object') for (const [k, f] of Object.entries<Schema>(d.shape)) visit(k, f);
    else if (d.type === 'array') visit(EACH, d.element);
    else if (d.type === 'union') for (const o of d.options) walk(o, path, segments, inner);
  };
  walk(schema, '', [], new Set());
  return [...out.values()];
}

/** Counts one segment's rows page by page, so no table is held whole. */
function auditorOf(M: any) {
  const schema: Schema = M.schema;
  const shape: Record<string, Schema> = def(unwrap(schema)).shape;
  const paths = declaredPaths(schema);
  const unions = paths.filter((p) => def(unwrap(p.field)).type === 'union');
  const tally = emptyTally();
  const dotted = new Set<string>();
  const audit = (raw: StoredItem) => {
    tally.rows++;
    const rowIssues = new Map<string, Issue>();
    const rowErrors = new Map<string, ErrorCount>();
    const error = (e: unknown, cause: string, attribute: string) => {
      const found = {class: classOf(e), cause, attribute, rows: 1};
      rowErrors.set(errorKey(found), found);
    };
    const issue = (input: unknown, x: any, prefix: PropertyKey[], branch?: number) => {
      const full = [...prefix, ...(Array.isArray(x.path) ? x.path : [])];
      const found: Issue = {
        path: cutPath(schema, full),
        code: typeof x.code === 'string' && /^[a-z_]+$/.test(x.code) ? x.code : 'unknown',
        ...(branch !== undefined && {branch}),
        rows: 1
      };
      if (found.code === 'invalid_type') {
        if (typeof x.expected === 'string' && /^[a-z_]+$/.test(x.expected))
          found.expected = x.expected;
        found.received = typeName(valueAt(input, full));
      }
      rowIssues.set(issueKey(found), found);
      // Each option's own issues, with their paths from the union's value.
      if (found.code === 'invalid_union' && Array.isArray(x.errors))
        x.errors.forEach((list: unknown, i: number) => {
          if (Array.isArray(list)) for (const y of list) issue(input, y, full, i);
        });
    };

    const names = Object.keys(raw).filter((k) => k.includes('.'));
    for (const n of names) dotted.add(n);
    if (names.length > 0) tally.dottedNames.rows++;
    for (const p of paths) if (storedAt(raw, p.segments).length > 0) bump(tally.present, p.path);

    let item: Record<string, unknown> | undefined;
    try {
      item = M.fromStored(raw);
    } catch (e) {
      const code = (e as {code?: unknown}).code;
      const top = (e as {path?: unknown[]}).path?.[0];
      error(
        e,
        classOf(e) === 'MarshallError' && typeof code === 'string' && READ_CAUSES.has(code)
          ? code
          : 'readThrew',
        typeof top === 'string' && Object.hasOwn(shape, top) ? top : UNDECLARED
      );
    }
    if (item) {
      const fieldOutputs: Record<string, unknown> = {};
      for (const [k, field] of Object.entries(shape)) {
        try {
          const r = field.safeParse(item[k]);
          if (r.success) fieldOutputs[k] = r.data;
          else for (const x of r.error.issues) issue(item, x, [k]);
        } catch (e) {
          error(e, 'checkThrew', k);
        }
      }
      // The whole schema's output, when it parses: it shows an object-level transform too.
      let parsed: unknown;
      try {
        const r = schema.safeParse(item);
        if (r.success) parsed = r.data;
        else for (const x of r.error.issues) issue(item, x, []);
      } catch (e) {
        // The attribute check that threw is already counted.
        if (rowErrors.size === 0) error(e, 'checkThrew', UNDECLARED);
      }
      for (const p of paths) {
        if (parsed === undefined && !Object.hasOwn(fieldOutputs, p.segments[0] as string)) continue;
        let isChanged = false;
        let isFilled = false;
        for (const [read, out] of pairsAt(item, parsed ?? fieldOutputs, p.segments)) {
          if (read !== undefined) isChanged ||= hasChanged(read, out);
          else if (out !== undefined) isFilled = true;
        }
        if (isChanged) bump(tally.changed, p.path);
        if (isFilled) bump(tally.filled, p.path);
      }
      for (const u of unions) {
        const branches = new Set<string>();
        for (const [value] of pairsAt(item, undefined, u.segments)) {
          if (value === undefined) continue;
          try {
            const options: Schema[] = def(unwrap(u.field)).options;
            const i = options.findIndex((o) => o.safeParse(value).success);
            branches.add(i >= 0 ? String(i) : 'none');
          } catch {
            branches.add('threw');
          }
        }
        for (const b of branches) bump((tally.unions[u.path] ??= {}), b);
      }
    }
    for (const i of rowIssues.values()) addCount(tally.issues, issueKey, i);
    for (const e of rowErrors.values()) addCount(tally.errors, errorKey, e);
    if (rowIssues.size > 0 || rowErrors.size > 0) tally.failingRows++;
  };
  return {
    add: (rows: readonly StoredItem[]) => rows.forEach(audit),
    finish(): Tally {
      tally.dottedNames.names = dotted.size;
      return addTally(emptyTally(), tally);
    }
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
/** Keeps a table's reads to `unitsPerSecond` on average: each page waits for the units the pages before it read. */
function pacerOf(unitsPerSecond: number) {
  let next = Date.now();
  return {
    wait: () => sleep(next - Date.now()),
    spend(units: number) {
      next = Math.max(next, Date.now()) + (units / unitsPerSecond) * 1000;
    }
  };
}

const throughput: Throughput[] = [];
const percentile = (sorted: readonly number[], p: number) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]! : 0;

/** Counts one table's reads: units, pages, throttles, page latency and units per 10-second bucket. */
function meterOf() {
  const started = Date.now();
  const buckets = new Map<number, number>();
  const pageMs: number[] = [];
  let units = 0;
  let rows = 0;
  let throttles = 0;
  return {
    page(ms: number, pageUnits: number, pageRows: number) {
      pageMs.push(ms);
      units += pageUnits;
      rows += pageRows;
      const bucket = Math.floor(Date.now() / BUCKET_MS);
      buckets.set(bucket, (buckets.get(bucket) ?? 0) + pageUnits);
    },
    throttle() {
      throttles++;
    },
    finish(model: string, billing: string, budget: number): Throughput {
      const ms = Date.now() - started;
      const sorted = [...pageMs].sort((a, b) => a - b);
      const round = (n: number) => Math.round(n * 10) / 10;
      return {
        model,
        billing,
        budget,
        ms,
        units: round(units),
        rows,
        pages: pageMs.length,
        throttles,
        unitsPerSecond: round(units / Math.max(ms / 1000, 0.001)),
        peakUnitsPerSecond: round(Math.max(0, ...buckets.values()) / (BUCKET_MS / 1000)),
        pageMsP50: percentile(sorted, 0.5),
        pageMsP99: percentile(sorted, 0.99)
      };
    }
  };
}
type Meter = ReturnType<typeof meterOf>;

function save(entries: readonly Entry[], {complete}: {complete: boolean}): void {
  const models = entries.map(({model, table, segments = [], error}) => ({
    model,
    table,
    segments: {done: segments.filter(Boolean).length, total: segments.length},
    ...(segments.length > MAX_SEGMENTS && {sampled: true}),
    ...segments.reduce<Tally>((t, s) => (s ? addTally(t, s) : t), emptyTally()),
    ...(error && {error})
  }));
  // A model with no segments yet starts from DescribeTable on a rerun.
  const progress = entries
    .filter(({segments}) => segments?.length)
    .map(({model, table, segments}) => ({model, table, segments}));
  mkdirSync(OUT, {recursive: true});
  // A stop between the two calls leaves the last whole file.
  const cap =
    MAX_SEGMENTS === Infinity ? {} : {maxSegments: MAX_SEGMENTS, segmentBytes: SEGMENT_BYTES};
  const run = {rcu: RCU, parallel: PARALLEL};
  writeFileSync(
    `${FILE}.tmp`,
    JSON.stringify({complete, ...cap, run, models, progress, throughput}, null, 2)
  );
  renameSync(`${FILE}.tmp`, FILE);
}

/** The entries of an unfinished audit in the output file; none for a finished one. */
function unfinishedEntries(): Entry[] {
  if (!existsSync(FILE)) return [];
  let saved: {complete?: unknown; progress?: unknown} | undefined;
  try {
    saved = JSON.parse(readFileSync(FILE, 'utf8'));
  } catch {
    fail(`cannot read ${FILE}: move it away to start a new audit`);
  }
  if (typeof saved?.complete !== 'boolean' || !Array.isArray(saved.progress))
    fail(`${FILE} is not an audit file of this script: move it away to start a new audit`);
  if (saved.complete) return [];
  print(`resuming the unfinished audit in ${FILE}`);
  return saved.progress as Entry[];
}

let swallowedWrites = 0;
/** From here on the console and both streams count writes; the script prints through `print` and `fail`. */
function muteOutput(): void {
  const swallow = () => {
    swallowedWrites++;
    return true;
  };
  // `Console` stays a class: a logger builds its own console from it, over the muted streams.
  for (const k of Object.keys(console) as Array<keyof Console>)
    if (typeof console[k] === 'function' && k !== 'Console') (console as any)[k] = swallow;
  process.stdout.write = swallow as typeof process.stdout.write;
  process.stderr.write = swallow as typeof process.stderr.write;
}

try {
  await checkAccount(fail);
  const previous = unfinishedEntries();
  muteOutput();
  // A module namespace lists its exports by name.
  const models = [...new Set(Object.values(await import(MODELS)).filter(isLibModel))] as any[];
  // No SDK retries: a retry would hide a throttle. scanSegment counts each one, then backs off.
  const client = new DynamoDBClient({maxAttempts: 1});
  const send: typeof client.send = async (command: any) => {
    try {
      return await client.send(command);
    } catch (e) {
      const {$metadata, name} = (e ?? {}) as {$metadata?: unknown; name?: unknown};
      throw new AwsCallError(
        $metadata && typeof name === 'string' && IDENTIFIER.test(name) ? name : classOf(e)
      );
    }
  };

  const scanPage = async (input: ConstructorParameters<typeof ScanCommand>[0], meter: Meter) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await send(new ScanCommand(input));
      } catch (e) {
        if (
          !(e instanceof AwsCallError) ||
          !THROTTLES.has(e.code) ||
          attempt >= MAX_THROTTLE_RETRIES
        )
          throw e;
        meter.throttle();
        await sleep(Math.min(20_000, 100 * 2 ** attempt) * (0.5 + Math.random() / 2));
      }
    }
  };

  const scanSegment = async (
    M: any,
    segment: number,
    total: number,
    pacer: Pacer,
    meter: Meter
  ) => {
    const auditor = auditorOf(M);
    let ExclusiveStartKey: StoredItem | undefined;
    do {
      await pacer.wait();
      const sent = Date.now();
      const page = await scanPage(
        {
          TableName: M.tableName,
          Segment: segment,
          TotalSegments: total,
          ReturnConsumedCapacity: 'TOTAL',
          ExclusiveStartKey
        },
        meter
      );
      const units = page.ConsumedCapacity?.CapacityUnits ?? FULL_PAGE_UNITS;
      pacer.spend(units);
      meter.page(Date.now() - sent, units, page.Items?.length ?? 0);
      auditor.add(page.Items ?? []);
      ExclusiveStartKey = page.LastEvaluatedKey;
    } while (ExclusiveStartKey);
    return auditor.finish();
  };

  // Every model's saved segments are in the list from the start, so a save keeps them all.
  const entries: Entry[] = models.map((M) => {
    const kept = previous.find(
      (p) =>
        p.model === M.name &&
        p.table === M.tableName &&
        Array.isArray(p.segments) &&
        p.segments.length > 0
    );
    return {model: M.name, table: M.tableName, segments: kept?.segments};
  });
  /** Scans the segments still to scan, a few at once; after a failed segment it starts no other. */
  const scanTable = async (
    M: any,
    entry: Entry & {segments: Array<Tally | null>},
    budget: number,
    meter: Meter
  ) => {
    const total = entry.segments.length;
    const todo = scanned(entry.segments).flatMap((s, i) => (s ? [] : [i]));
    const pacer = pacerOf(budget);
    let failure: {error: unknown} | undefined;
    const worker = async () => {
      for (let i = todo.shift(); i !== undefined && !failure; i = todo.shift()) {
        try {
          entry.segments[i] = await scanSegment(M, i, total, pacer, meter);
        } catch (error) {
          failure ??= {error};
          return;
        }
        save(entries, {complete: false});
        print(`${entry.model}: segment ${i + 1} of ${total} done`);
      }
    };
    await Promise.all(Array.from({length: Math.min(PARALLEL, todo.length)}, worker));
    if (failure) throw failure.error;
  };

  for (const [i, M] of models.entries()) {
    const entry = entries[i]!;
    const meter = meterOf();
    let billing = 'unknown';
    let budget = RCU;
    try {
      if (def(unwrap(M.schema))?.type !== 'object') throw new TypeError('not a Zod object schema');
      const {Table} = await send(new DescribeTableCommand({TableName: entry.table}));
      const bytes = Table?.TableSizeBytes ?? 0;
      billing = Table?.BillingModeSummary?.BillingMode ?? 'PROVISIONED';
      const provisioned = Table?.ProvisionedThroughput?.ReadCapacityUnits ?? 0;
      if (billing === 'PROVISIONED' && provisioned > 0)
        budget = Math.min(RCU, Math.max(1, provisioned / 2));
      // DynamoDB updates both about every six hours.
      print(
        `${entry.model}: about ${Table?.ItemCount ?? 0} items, ${(bytes / 2 ** 20).toFixed(1)} MiB`
      );
      // A resumed table keeps its segments: the size changes between runs.
      entry.segments ??= Array.from(
        {length: Math.max(1, Math.ceil(bytes / SEGMENT_BYTES))},
        () => null
      );
      await scanTable(M, entry as Entry & {segments: Array<Tally | null>}, budget, meter);
    } catch (e) {
      entry.error = e instanceof AwsCallError ? e.code : classOf(e);
    }
    const t = meter.finish(entry.model, billing, budget);
    throughput.push(t);
    print(
      `${entry.model}: read ${t.units} units in ${(t.ms / 1000).toFixed(1)} s (${t.unitsPerSecond}/s, peak ${t.peakUnitsPerSecond}/s, budget ${budget}/s, ${billing}), ${t.pages} pages, page p50 ${t.pageMsP50} ms p99 ${t.pageMsP99} ms, ${t.throttles} throttles`
    );
    const segments = entry.segments ?? [];
    const rows = segments.reduce((n, s) => n + (s?.rows ?? 0), 0);
    const failing = segments.reduce((n, s) => n + (s?.failingRows ?? 0), 0);
    print(
      `${entry.model}: ${rows} rows, ${failing} failing, ${segments.filter(Boolean).length} of ${segments.length} segments${segments.length > MAX_SEGMENTS ? ', sampled' : ''}${entry.error ? `, not read (${entry.error})` : ''}`
    );
  }
  client.destroy();
  // A late rejection settles after its row's turn.
  await sleep(10);
  const read = entries.filter(
    (e) => !e.error && e.segments?.length && scanned(e.segments).every(Boolean)
  ).length;
  const isComplete = read > 0 && read === models.length;
  save(entries, {complete: isComplete});
  if (lateRejections > 0) print(`late rejections of async checks: ${lateRejections}`);
  print(`writes of the codebase, swallowed: ${swallowedWrites}`);
  if (!isComplete) fail(`read ${read} of ${models.length} models`);
} catch (e) {
  fail(`stopped (${classOf(e)})`);
}

type Pacer = ReturnType<typeof pacerOf>;
