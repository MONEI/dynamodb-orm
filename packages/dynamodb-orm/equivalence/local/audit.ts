// Local mode: the row audit, the only local-mode script allowed on a production account. In its own process, with
// the caller's read-only credentials, it scans every table of the models module to its end and checks each row in
// memory. It writes counts, schema paths and error classes only, to `.equivalence-local/audit-<stage>.json`: never a
// row value, a record key, an undeclared attribute name or an error message. The console gets counts and model names.
//
//   EQUIVALENCE_ACCOUNT=<the AWS account id the credentials must belong to>
//   EQUIVALENCE_PROJECT=<the PROJECT the codebase's table prefix reads>  EQUIVALENCE_STAGE=<its STAGE>
//   EQUIVALENCE_LIB_MODELS=<module exporting every ready model of this lib>
//   pnpm equivalence:audit
//
// Per row, page by page: the model's `fromStored`, then each top-level attribute's schema on its own, then the whole
// schema. A check that answers asynchronously counts as `checkThrew` with the class of the error Zod throws; a
// rejection it leaves is counted on the console, never printed. It exits 1 when it read no model or fewer models
// than the module has, and on a table it cannot read to its end.
import {type AttributeValue, DynamoDBClient, ScanCommand} from '@aws-sdk/client-dynamodb';
import {mkdirSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {def, unwrap} from '../../src/zod/walk.js';
import {difference} from '../comparator.js';
import {checkAccount} from './account.js';
import {isLibModel} from './bridge.js';

type StoredItem = Record<string, AttributeValue>;
// The codebase's own Zod schemas: read through their defs only.
type Schema = any;

function fail(message: string): never {
  console.error(`equivalence:audit: ${message}`);
  process.exit(1);
}
// An error's class name only: its message can quote a stored value.
function classOf(e: unknown): string {
  if (!(e instanceof Error)) return 'Error';
  const name = e.name === 'Error' ? e.constructor.name : e.name;
  return /^[A-Za-z_$][\w$]*$/.test(name) ? name : 'Error';
}

// Node would print the message of an error no code awaits.
let lateRejections = 0;
process.on('unhandledRejection', () => lateRejections++);
process.on('uncaughtException', (e) => fail(`stopped (${classOf(e)})`));

const required = (name: string) => process.env[name] ?? fail(`set ${name}`);
const STAGE = required('EQUIVALENCE_STAGE');
if (!/^[a-z0-9-]+$/i.test(STAGE)) fail('EQUIVALENCE_STAGE must be letters, digits and dashes');
Object.assign(process.env, {PROJECT: required('EQUIVALENCE_PROJECT'), STAGE});
const MODELS = resolve(required('EQUIVALENCE_LIB_MODELS'));
const OUT = resolve(dirname(fileURLToPath(import.meta.url)), '../../.equivalence-local');

const READ_CAUSES = new Set(['unreadableNumber', 'unsupportedType', 'protoKey']);
const UNDECLARED = '<undeclared>';

interface Counts {
  model: string;
  table: string;
  rows: number;
  failingRows: number;
  issues: Array<{path: string; code: string; expected?: string; received?: string; rows: number}>;
  dottedNames: {names: number; rows: number};
  present: Record<string, number>;
  unions: Record<string, Record<string, number>>;
  changed: Record<string, number>;
  errors: Array<{class: string; cause: string; attribute: string; rows: number}>;
  error?: string;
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

const segmentOf = (seg: unknown): PropertyKey =>
  typeof seg === 'object' && seg !== null ? (seg as {key: PropertyKey}).key : (seg as PropertyKey);

function valueAt(root: unknown, path: readonly unknown[]): unknown {
  let v = root;
  for (const seg of path) v = (v as Record<PropertyKey, unknown> | undefined)?.[segmentOf(seg)];
  return v;
}

/** An issue path as schema names only: cut at a record, `any`, `custom` or an undeclared key, list indexes as `[]`. */
function cutPath(root: Schema, path: readonly unknown[]): string {
  let node = root;
  let out = '';
  const named = (seg: PropertyKey, d: Schema) =>
    typeof seg === 'string' && d.type === 'object' && Object.hasOwn(d.shape, seg);
  for (const raw of path) {
    const seg = segmentOf(raw);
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

/** Dot paths through plain objects, and the union fields among them. */
function declaredPaths(schema: Schema, prefix = '', out: Array<[string, Schema]> = []) {
  const d = def(unwrap(schema));
  if (d.type !== 'object') return out;
  for (const [k, field] of Object.entries<Schema>(d.shape)) {
    out.push([prefix + k, field]);
    declaredPaths(field, `${prefix}${k}.`, out);
  }
  return out;
}

function present(item: StoredItem, path: string): boolean {
  let value: AttributeValue | undefined = {M: item};
  for (const seg of path.split('.')) value = value?.M?.[seg];
  return value !== undefined;
}

const parse = (
  s: Schema,
  v: unknown
): {success: boolean; data?: unknown; error?: {issues: any[]}} =>
  typeof s.safeParse === 'function'
    ? s.safeParse(v)
    : (() => {
        const r = s['~standard'].validate(v);
        if (r instanceof Promise) {
          r.catch(() => {});
          throw new TypeError('the schema answers asynchronously');
        }
        return r.issues
          ? {success: false, error: {issues: r.issues}}
          : {success: true, data: r.value};
      })();

/** Counts each page of rows as it comes, so no table is held whole; `finish` writes the lists into `counts`. */
function auditorOf(M: any, counts: Counts) {
  const schema: Schema = M.schema;
  const shape: Record<string, Schema> = def(unwrap(schema)).shape;
  const paths = declaredPaths(schema);
  const unions = paths.filter(([, f]) => def(unwrap(f)).type === 'union');
  const issues = new Map<string, Counts['issues'][number]>();
  const errors = new Map<string, Counts['errors'][number]>();
  const dotted = new Set<string>();
  const audit = (raw: StoredItem) => {
    counts.rows++;
    const rowIssues = new Set<string>();
    const rowErrors = new Set<string>();
    const error = (e: unknown, cause: string, attribute: string) => {
      const key = JSON.stringify([classOf(e), cause, attribute]);
      rowErrors.add(key);
      if (!errors.has(key)) errors.set(key, {class: classOf(e), cause, attribute, rows: 0});
    };
    const issue = (input: unknown, x: any, prefix: PropertyKey[]) => {
      const full = [...prefix, ...(x.path ?? [])];
      const found: Counts['issues'][number] = {
        path: cutPath(schema, full),
        code: typeof x.code === 'string' && /^[a-z_]+$/.test(x.code) ? x.code : 'unknown',
        rows: 0
      };
      if (found.code === 'invalid_type') {
        if (typeof x.expected === 'string' && /^[a-z_]+$/.test(x.expected))
          found.expected = x.expected;
        found.received = typeName(valueAt(input, full));
      }
      const key = JSON.stringify([found.path, found.code, found.expected, found.received]);
      rowIssues.add(key);
      if (!issues.has(key)) issues.set(key, found);
    };

    const names = Object.keys(raw).filter((k) => k.includes('.'));
    for (const n of names) dotted.add(n);
    if (names.length > 0) counts.dottedNames.rows++;
    for (const [path] of paths)
      if (present(raw, path)) counts.present[path] = (counts.present[path] ?? 0) + 1;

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
      const parsed: Record<string, unknown> = {};
      for (const [k, field] of Object.entries(shape)) {
        try {
          const r = parse(field, item[k]);
          if (r.success) parsed[k] = r.data;
          else for (const x of r.error!.issues) issue(item, x, [k]);
        } catch (e) {
          error(e, 'checkThrew', k);
        }
      }
      try {
        const r = parse(schema, item);
        if (!r.success) for (const x of r.error!.issues) issue(item, x, []);
      } catch (e) {
        // The attribute check that threw is already counted.
        if (rowErrors.size === 0) error(e, 'checkThrew', UNDECLARED);
      }
      for (const [path] of paths) {
        const [top] = path.split('.');
        if (!Object.hasOwn(parsed, top!)) continue;
        const segments = path.split('.');
        if (difference(valueAt(item, segments), valueAt(parsed, segments)))
          counts.changed[path] = (counts.changed[path] ?? 0) + 1;
      }
      for (const [path, field] of unions) {
        const value = valueAt(item, path.split('.'));
        if (value === undefined) continue;
        let branch = 'none';
        try {
          const options: Schema[] = def(unwrap(field)).options;
          const i = options.findIndex((o) => parse(o, value).success);
          if (i >= 0) branch = String(i);
        } catch {
          branch = 'threw';
        }
        const byBranch = (counts.unions[path] ??= {});
        byBranch[branch] = (byBranch[branch] ?? 0) + 1;
      }
    }
    for (const key of rowIssues) issues.get(key)!.rows++;
    for (const key of rowErrors) errors.get(key)!.rows++;
    if (rowIssues.size > 0 || rowErrors.size > 0) counts.failingRows++;
  };
  // Sorted by their keys, so the output does not follow the scan order.
  const sorted = <T>(m: Map<string, T>) =>
    [...m].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, v]) => v);
  return {
    add: (rows: readonly StoredItem[]) => rows.forEach(audit),
    finish() {
      counts.issues = sorted(issues);
      counts.errors = sorted(errors);
      counts.dottedNames.names = dotted.size;
    }
  };
}

try {
  await checkAccount(fail);
  // A module namespace lists its exports by name.
  const models = [...new Set(Object.values(await import(MODELS)).filter(isLibModel))] as any[];
  const client = new DynamoDBClient({});
  const results: Counts[] = [];
  for (const M of models) {
    const counts: Counts = {
      model: M.name,
      table: M.tableName,
      rows: 0,
      failingRows: 0,
      issues: [],
      dottedNames: {names: 0, rows: 0},
      present: {},
      unions: {},
      changed: {},
      errors: []
    };
    results.push(counts);
    try {
      if (def(unwrap(M.schema))?.type !== 'object') throw new TypeError('not a Zod object schema');
      const auditor = auditorOf(M, counts);
      let ExclusiveStartKey: StoredItem | undefined;
      do {
        const page = await client.send(
          new ScanCommand({TableName: M.tableName, ExclusiveStartKey})
        );
        auditor.add(page.Items ?? []);
        ExclusiveStartKey = page.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      auditor.finish();
    } catch (e) {
      counts.error = classOf(e);
    }
    console.log(
      `${counts.model}: ${counts.rows} rows, ${counts.failingRows} failing${counts.error ? `, not read (${counts.error})` : ''}`
    );
  }
  client.destroy();
  mkdirSync(OUT, {recursive: true});
  writeFileSync(join(OUT, `audit-${STAGE}.json`), JSON.stringify(results, null, 2));
  // A late rejection settles after its row's turn.
  await new Promise((r) => setTimeout(r, 10));
  if (lateRejections > 0) console.log(`late rejections of async checks: ${lateRejections}`);
  const read = results.filter((r) => !r.error).length;
  if (read === 0 || read < models.length) fail(`read ${read} of ${models.length} models`);
} catch (e) {
  fail(`stopped (${classOf(e)})`);
}
