// Local mode only. Runs the steps of one model pair on DynamoDB Local. Each side is a ready model of the codebase,
// built by its own model factory, with its extra methods: a dynamoose model (the old side) or a model of this lib.
// Both models of a pair name the same table, so the sides take turns on it: each step seeds the table again on
// each side, runs its write there, and scans the table.
import {
  type AttributeValue,
  CreateTableCommand,
  type CreateTableCommandInput,
  DeleteItemCommand,
  DeleteTableCommand,
  type DynamoDBClient,
  PutItemCommand
} from '@aws-sdk/client-dynamodb';
import {randomUUID} from 'node:crypto';
import {isPlainObject, unmarshallItem} from '../../src/marshall.js';
import {difference} from '../comparator.js';
import {clone, scan} from '../harness.js';
import {isLibModel} from './shared.js';

type StoredItem = Record<string, AttributeValue>;
type Item = Record<string, unknown>;
type Which = 'old' | 'new';
// The models come from the codebase's own installs, typed by neither this lib nor dynamoose 4.2.0.
type ReadyModel = any;

export type Operation = () => Promise<unknown>;
/**
 * A consumer step: the operations to run on one side, from that side's model and the sampled item as the old side
 * reads it. It is called once per side; the operations of the two lists are compared in order.
 */
export type ConsumerStep = (model: ReadyModel, item: Item) => Operation[];

export interface Side {
  model: ReadyModel;
  name: string;
  table: string;
  get(key: Item): Promise<Item | undefined>;
  /** Reads the stored item and writes it back whole: dynamoose's `item.save()`, this lib's `create` with `overwrite` and `keepCreatedAt`. */
  writeBack(key: Item): Promise<unknown>;
  /** `condition`: the attribute and the value it must equal. */
  update(key: Item, changes: Item, condition?: readonly [string, unknown]): Promise<unknown>;
}

export const isDynamooseModel = (v: any): boolean =>
  typeof v === 'function' && Boolean(v.Model) && typeof v.table === 'function';

const plain = (item: unknown) => (item === undefined ? undefined : ({...(item as object)} as Item));

/** The response fields a query, scan or batch-get result carries on its array, in both libraries. */
const RESULT_META = ['lastKey', 'unprocessedKeys'] as const;

/**
 * A write's return value as plain data, so equal attributes compare equal: a dynamoose item's prototype is
 * dropped at any depth. An array keeps its response fields; an empty `unprocessedKeys` counts as absent.
 */
function resultOf(v: unknown): unknown {
  if (Array.isArray(v)) {
    const items = v.map(resultOf);
    const meta = RESULT_META.flatMap((k) => {
      const x = (v as unknown as Record<string, unknown>)[k];
      return x === undefined || (Array.isArray(x) && x.length === 0) ? [] : [[k, resultOf(x)]];
    });
    return meta.length > 0 ? {items, ...Object.fromEntries(meta)} : items;
  }
  if (v === null || typeof v !== 'object') return v;
  if (v instanceof Date || v instanceof Set || v instanceof Uint8Array) return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resultOf(x)]));
}

function storedItemOf(item: unknown): Item {
  if (item === undefined) throw new Error('no stored item to write back');
  return item as Item;
}

/** One side of a pair. `conditionOf` builds a dynamoose `Condition` of the codebase's instance. */
export function sideOf(m: ReadyModel, conditionOf: () => any): Side {
  if (isDynamooseModel(m)) {
    return {
      model: m,
      name: m.Model.name,
      table: m.table().name,
      get: async (key) => plain(await m.get(key)),
      writeBack: async (key) => (storedItemOf(await m.get(key)) as any).save(),
      update: (key, changes, condition) =>
        m.update(
          key,
          changes,
          condition ? {condition: conditionOf().where(condition[0]).eq(condition[1])} : {}
        )
    };
  }
  if (!isLibModel(m)) throw new Error('not a dynamoose model or a model of this lib');
  return {
    model: m,
    name: m.name,
    table: m.tableName,
    get: (key) => m.get(key, {rawKey: true}),
    writeBack: async (key) =>
      m.create(storedItemOf(await m.get(key, {rawKey: true})), {
        overwrite: true,
        keepCreatedAt: true
      }),
    update: (key, changes, condition) =>
      m.update(key, changes, {
        rawKey: true,
        ...(condition && {condition: m.condition().where(condition[0]).eq(condition[1])})
      })
  };
}

type Outcome = {outcome: 'resolve'; value?: unknown} | {outcome: 'reject'; error: unknown};

async function settle(run: () => unknown): Promise<Outcome> {
  try {
    return {outcome: 'resolve', value: await run()};
  } catch (error) {
    return {outcome: 'reject', error};
  }
}

const errorName = (o: Outcome) =>
  o.outcome === 'reject' ? (o.error instanceof Error ? o.error.name : typeof o.error) : '';

export interface Refusal {
  step: string;
  path: string;
  /** The error class names of the two sides: `<old>/<new>`. */
  kind: string;
  count: number;
}

export interface Problem {
  /** The item, the step and the path. */
  label: string;
  /** The step and what differs. Names no attribute. */
  kind: string;
  detail: string;
}

export interface PairResult {
  builtInSteps: number;
  /** Per consumer step: the operations run, the writes both sides accepted and compared, and those equal. */
  consumer: Record<string, {ran: number; compared: number; matched: number}>;
  problems: Problem[];
  /** Writes (and reads) both sides refused, by step, path and error kinds. */
  refused: Refusal[];
}

interface Write {
  step: string;
  path: string;
  seed: Record<Which, StoredItem>;
  run: (side: Side, which: Which) => Promise<unknown>;
  /** A false condition: both sides must refuse it with ConditionalCheckFailedException and store nothing. */
  mustFail?: boolean;
}

// A string input the field's schema changes (case, spaces), so its transform runs; none when the schema changes none.
function transformedInput(field: any, value: string): string | undefined {
  const validate = field?.['~standard']?.validate;
  if (typeof validate !== 'function') return undefined;
  for (const input of [` ${value} `, value.toUpperCase(), value.toLowerCase()]) {
    if (input === value) continue;
    let result: any;
    try {
      result = validate(input);
    } catch {
      continue;
    }
    if (result instanceof Promise) {
      result.catch(() => {});
      continue;
    }
    if (!result.issues && result.value !== input) return input;
  }
  return undefined;
}

// A name a dot path can hold.
const isSegment = (k: string) => /^[^.[\]]+$/.test(k);

function falseValue(v: unknown): unknown {
  if (typeof v === 'string') return `${v}-not`;
  if (typeof v === 'number') return v + 1;
  return !v;
}

function setElement(set: Set<unknown>): unknown {
  const [first] = set;
  if (typeof first === 'number' || typeof first === 'bigint') return 1;
  return first instanceof Uint8Array ? Buffer.from('equivalence-added') : 'equivalence-added';
}

/** The built-in writes of one sampled item, all seeded from it, but the cross write-back (built after the write-back). */
function builtInWrites(seed: StoredItem, read: Item, keyNames: string[], newSchema: any): Write[] {
  const both = {old: seed, new: seed};
  const key = unmarshallItem(Object.fromEntries(keyNames.map((k) => [k, seed[k]!])));
  const writes: Write[] = [];
  const update = (changes: Item, condition?: readonly [string, unknown]) => (side: Side) =>
    side.update(clone(key), clone(changes), condition);
  const shape = newSchema?._zod?.def?.shape as Record<string, unknown> | undefined;
  const attributes = Object.keys(read)
    .filter((a) => !keyNames.includes(a) && isSegment(a))
    .sort();
  for (const a of attributes) {
    const v = read[a];
    writes.push({step: 'update', path: a, seed: both, run: update({[a]: v})});
    const transformed = typeof v === 'string' && shape ? transformedInput(shape[a], v) : undefined;
    if (transformed !== undefined)
      writes.push({
        step: 'updateTransformed',
        path: a,
        seed: both,
        run: update({[a]: transformed})
      });
    writes.push({step: 'remove', path: a, seed: both, run: update({$REMOVE: [a]})});
    if (typeof v === 'number' || typeof v === 'bigint')
      writes.push({
        step: 'add',
        path: a,
        seed: both,
        run: update({$ADD: {[a]: typeof v === 'bigint' ? 1n : 1}})
      });
    if (v instanceof Set && v.size > 0)
      writes.push({
        step: 'add',
        path: a,
        seed: both,
        run: update({$ADD: {[a]: new Set([setElement(v)])}})
      });
    if (typeof v === 'object' && v !== null && isPlainObject(v)) {
      const [k] = Object.keys(v).filter(isSegment).sort();
      if (k !== undefined) {
        const path = `${a}.${k}`;
        writes.push({step: 'nestedUpdate', path, seed: both, run: update({[path]: v[k]})});
        writes.push({step: 'nestedRemove', path, seed: both, run: update({$REMOVE: [path]})});
        writes.push({step: 'nestedNull', path, seed: both, run: update({[path]: null})});
      }
    }
  }
  const scalar = attributes.find((a) => ['string', 'number', 'boolean'].includes(typeof read[a]));
  if (scalar !== undefined) {
    const v = read[scalar];
    writes.push({
      step: 'conditionTrue',
      path: scalar,
      seed: both,
      run: update({[scalar]: v}, [scalar, v])
    });
    writes.push({
      step: 'conditionFalse',
      path: scalar,
      seed: both,
      run: update({[scalar]: v}, [scalar, falseValue(v)]),
      mustFail: true
    });
  }
  return writes;
}

const BUILT_IN_ERRORS = new Set([
  'TypeError',
  'ReferenceError',
  'RangeError',
  'SyntaxError',
  'EvalError',
  'URIError'
]);

export interface PairOptions {
  /** Drops a table of the pair's name that DynamoDB Local already holds, instead of failing the pair. */
  dropExisting?: boolean;
}

/** Creates the pair's table on DynamoDB Local, runs every step on each sampled item, and deletes the table. */
export async function runPair(
  client: DynamoDBClient,
  sides: Record<Which, Side>,
  samples: readonly StoredItem[],
  consumerSteps: Readonly<Record<string, ConsumerStep>>,
  {dropExisting = false}: PairOptions = {}
): Promise<PairResult> {
  const result: PairResult = {
    builtInSteps: 0,
    consumer: Object.fromEntries(
      Object.keys(consumerSteps).map((n) => [n, {ran: 0, compared: 0, matched: 0}])
    ),
    problems: [],
    refused: []
  };
  const request: CreateTableCommandInput = sides.new.model.createTableInput();
  const table = request.TableName!;
  const keyNames = (request.KeySchema ?? []).map((k) => k.AttributeName!);
  const keyOf = (item: StoredItem) =>
    Object.fromEntries(keyNames.map((k) => [k, item[k]!])) as StoredItem;
  try {
    await client.send(new CreateTableCommand(request));
  } catch (error) {
    if ((error as Error).name !== 'ResourceInUseException') throw error;
    // A stopped run leaves its tables, but the table can also hold data that is not this run's.
    if (!dropExisting)
      throw new Error(
        `DynamoDB Local already holds the table '${table}': set EQUIVALENCE_DROP_LOCAL_TABLES=1 to drop it`
      );
    await client.send(new DeleteTableCommand({TableName: table}));
    await client.send(new CreateTableCommand(request));
  }
  let rows: StoredItem[] = [];
  const reset = async (seed: StoredItem) => {
    for (const row of rows)
      await client.send(new DeleteItemCommand({TableName: table, Key: keyOf(row)}));
    await client.send(new PutItemCommand({TableName: table, Item: clone(seed)}));
    rows = [seed];
  };
  const refuse = (step: string, path: string, outcomes: Record<Which, Outcome>) => {
    const kind = `${errorName(outcomes.old)}/${errorName(outcomes.new)}`;
    const found = result.refused.find((r) => r.step === step && r.path === path && r.kind === kind);
    if (found) found.count++;
    else result.refused.push({step, path, kind, count: 1});
  };
  const reportProblem = (label: string, step: string, what: string, detail: string) =>
    result.problems.push({label, kind: `${step}: ${what}`, detail});
  // A built-in JS error is a bug of that side, never a refusal.
  const sidesWithBuiltInError = (outcomes: Record<Which, Outcome>) =>
    (['old', 'new'] as const).filter((which) => BUILT_IN_ERRORS.has(errorName(outcomes[which])));
  const reportBuiltInErrors = (label: string, step: string, outcomes: Record<Which, Outcome>) => {
    for (const which of sidesWithBuiltInError(outcomes))
      reportProblem(
        label,
        step,
        'a built-in JS error',
        `the ${which} side rejects with a ${errorName(outcomes[which])}`
      );
  };
  const reportMismatch = (label: string, step: string, {old: o, new: n}: Record<Which, Outcome>) =>
    reportProblem(
      label,
      step,
      o.outcome === 'resolve'
        ? 'the old side resolves, this lib rejects'
        : 'the old side rejects, this lib resolves',
      errorName(o.outcome === 'reject' ? o : n)
    );

  try {
    // Each side must read a row only DynamoDB Local holds: a side bound to another endpoint, region or key reads nothing.
    const types = new Map(
      (request.AttributeDefinitions ?? []).map((d) => [d.AttributeName!, d.AttributeType!])
    );
    const marker: StoredItem = Object.fromEntries(
      keyNames.map((k): [string, AttributeValue] => {
        const t = types.get(k);
        return [
          k,
          t === 'N'
            ? {N: String(Math.floor(Math.random() * 1e15))}
            : t === 'B'
              ? {B: Buffer.from(randomUUID())}
              : // Digits only: a key transform (trim, upper or lower case) leaves it as it is.
                {S: String(Math.floor(Math.random() * 1e15))}
        ];
      })
    );
    await reset(marker);
    for (const which of ['old', 'new'] as const) {
      const read = await settle(() => sides[which].get(unmarshallItem(marker)));
      if (read.outcome !== 'resolve' || read.value === undefined)
        throw new Error(`the ${which} side does not read DynamoDB Local`);
    }

    const runWrite = async (label: string, w: Write, consumer?: string) => {
      const outcomes = {} as Record<Which, Outcome>;
      const stored = {} as Record<Which, StoredItem[]>;
      for (const which of ['old', 'new'] as const) {
        await reset(w.seed[which]);
        outcomes[which] = await settle(() => w.run(sides[which], which));
        stored[which] = rows = await scan(client, table, keyNames);
      }
      if (consumer) result.consumer[consumer]!.ran++;
      else result.builtInSteps++;
      if (sidesWithBuiltInError(outcomes).length > 0) {
        reportBuiltInErrors(label, w.step, outcomes);
        return stored;
      }
      if (w.mustFail) {
        for (const which of ['old', 'new'] as const) {
          const name = errorName(outcomes[which]);
          if (name !== 'ConditionalCheckFailedException')
            reportProblem(
              label,
              w.step,
              'a false condition',
              `the ${which} side ${name ? `rejects with ${name}` : 'accepts'} it`
            );
          const d = difference([w.seed[which]], stored[which], '$', 'stored');
          if (d)
            reportProblem(label, w.step, 'a false condition changes the item', `${which}: ${d}`);
        }
        return stored;
      }
      if (outcomes.old.outcome !== outcomes.new.outcome) {
        reportMismatch(label, w.step, outcomes);
        return stored;
      }
      const d = difference(stored.old, stored.new, '$', 'stored');
      if (outcomes.old.outcome === 'reject') {
        refuse(w.step, w.path, outcomes);
        if (d) reportProblem(label, w.step, 'stored items differ after both sides reject', d);
        return stored;
      }
      // Services read what a write returns, so both sides must return equal values too.
      const [o, n] = [outcomes.old, outcomes.new].map((x) =>
        x.outcome === 'resolve' ? resultOf(x.value) : undefined
      );
      const r = difference(o, n);
      if (consumer) {
        result.consumer[consumer]!.compared++;
        if (!d && !r) result.consumer[consumer]!.matched++;
      }
      if (d) reportProblem(label, w.step, 'stored items differ', d);
      if (r) reportProblem(label, w.step, 'results differ', r);
      return stored;
    };

    for (const [i, seed] of samples.entries()) {
      const key = unmarshallItem(keyOf(seed));
      const reads = {} as Record<Which, Outcome>;
      for (const which of ['old', 'new'] as const) {
        await reset(seed);
        reads[which] = await settle(() => sides[which].get(clone(key)));
      }
      result.builtInSteps++;
      const label = `item ${i} › read *`;
      const [o, n] = [reads.old, reads.new];
      const [x, y] = [o, n].map((r) => (r.outcome === 'resolve' ? r.value : undefined));
      if (sidesWithBuiltInError(reads).length > 0) reportBuiltInErrors(label, 'read', reads);
      else {
        if (o.outcome !== n.outcome) reportMismatch(label, 'read', reads);
        else if (o.outcome === 'reject') refuse('read', '*', reads);
        else if (x === undefined || y === undefined)
          reportProblem(
            label,
            'read',
            'a side does not find the seeded item',
            x === y ? 'both sides' : `the ${x === undefined ? 'old' : 'new'} side`
          );
        else {
          const d = difference(x, y);
          if (d) reportProblem(label, 'read', 'read values differ', d);
        }
      }
      const read = (x ?? y) as Item | undefined;
      if (read === undefined) continue;

      const both = {old: seed, new: seed};
      const written = await runWrite(`item ${i} › writeBack *`, {
        step: 'writeBack',
        path: '*',
        seed: both,
        run: (side) => side.writeBack(clone(key))
      });
      // Each side reads, and writes back, the item the other side wrote back.
      if (written.old.length === 1 && written.new.length === 1)
        await runWrite(`item ${i} › crossWriteBack *`, {
          step: 'crossWriteBack',
          path: '*',
          seed: {old: written.new[0]!, new: written.old[0]!},
          run: (side) => side.writeBack(clone(key))
        });
      for (const w of builtInWrites(seed, read, keyNames, sides.new.model.schema))
        await runWrite(`item ${i} › ${w.step} ${w.path}`, w);

      for (const [name, step] of Object.entries(consumerSteps)) {
        const ops = {} as Record<Which, Operation[]>;
        try {
          for (const which of ['old', 'new'] as const)
            ops[which] = step(sides[which].model, clone(read));
        } catch (error) {
          reportProblem(
            `item ${i} › ${name}`,
            name,
            'the step throws',
            error instanceof Error ? error.name : typeof error
          );
          continue;
        }
        if (ops.old.length !== ops.new.length) {
          reportProblem(
            `item ${i} › ${name}`,
            name,
            'the sides give different operation counts',
            `${ops.old.length} on the old side, ${ops.new.length} on this lib's`
          );
          continue;
        }
        for (let j = 0; j < ops.old.length; j++)
          await runWrite(
            `item ${i} › ${name}[${j}] *`,
            {step: name, path: '*', seed: both, run: (_, which) => ops[which][j]!()},
            name
          );
      }
    }
  } finally {
    await client.send(new DeleteTableCommand({TableName: table}));
  }
  return result;
}
