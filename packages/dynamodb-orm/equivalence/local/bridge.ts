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
import {unmarshallItem} from '../../src/marshall.js';
import {difference} from '../comparator.js';
import {clone, scan} from '../harness.js';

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
export const isLibModel = (v: any): boolean =>
  typeof v === 'function' && typeof v.tableName === 'string' && typeof v.fromStored === 'function';

const plain = (item: unknown) => (item === undefined ? undefined : ({...(item as object)} as Item));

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
  /** The error class name this lib's side threw. */
  kind: string;
  count: number;
}

export interface PairResult {
  builtInSteps: number;
  consumerSteps: number;
  /** Per consumer step: the operations run, and the writes both sides accepted and compared. */
  consumer: Record<string, {ran: number; compared: number}>;
  problems: string[];
  /** Writes (and reads) both sides refused, by step, path and error kind. */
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

const isPlainObject = (v: unknown): v is Item =>
  typeof v === 'object' && v !== null && Object.getPrototypeOf(v) === Object.prototype;
// A name a dot path can hold.
const isSegment = (k: string) => /^[^.[\]]+$/.test(k);

function falseValue(v: unknown): unknown {
  if (typeof v === 'string') return `${v}-not`;
  if (typeof v === 'number') return v + 1;
  return !v;
}

function setElement(set: Set<unknown>): unknown {
  const [first] = set;
  return typeof first === 'number' || typeof first === 'bigint' ? 1 : 'equivalence-added';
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
    if (typeof v === 'number')
      writes.push({step: 'add', path: a, seed: both, run: update({$ADD: {[a]: 1}})});
    if (v instanceof Set && v.size > 0)
      writes.push({
        step: 'add',
        path: a,
        seed: both,
        run: update({$ADD: {[a]: new Set([setElement(v)])}})
      });
    if (isPlainObject(v)) {
      const [k] = Object.keys(v).filter(isSegment).sort();
      if (k !== undefined) {
        const path = `${a}.${k}`;
        writes.push({step: 'nestedUpdate', path, seed: both, run: update({[path]: v[k]})});
        writes.push({step: 'nestedRemove', path, seed: both, run: update({$REMOVE: [path]})});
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

const BUILT_IN_ERRORS = new Set(['TypeError', 'ReferenceError', 'RangeError', 'SyntaxError']);

/** Creates the pair's table on DynamoDB Local, runs every step on each sampled item, and deletes the table. */
export async function runPair(
  client: DynamoDBClient,
  sides: Record<Which, Side>,
  samples: readonly StoredItem[],
  consumerSteps: Readonly<Record<string, ConsumerStep>>
): Promise<PairResult> {
  const result: PairResult = {
    builtInSteps: 0,
    consumerSteps: 0,
    consumer: Object.fromEntries(Object.keys(consumerSteps).map((n) => [n, {ran: 0, compared: 0}])),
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
    // A table a stopped run left behind.
    if ((error as Error).name !== 'ResourceInUseException') throw error;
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
  const refuse = (step: string, path: string, kind: string) => {
    const found = result.refused.find((r) => r.step === step && r.path === path && r.kind === kind);
    if (found) found.count++;
    else result.refused.push({step, path, kind, count: 1});
  };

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
              : {S: `equivalence-marker-${randomUUID()}`}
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
      const [o, n] = [outcomes.old, outcomes.new];
      if (n.outcome === 'reject' && BUILT_IN_ERRORS.has(errorName(n)))
        result.problems.push(
          `${label}: this lib rejects with a ${errorName(n)}, a bug rather than a refusal`
        );
      if (w.mustFail) {
        for (const which of ['old', 'new'] as const) {
          const name = errorName(outcomes[which]);
          if (name !== 'ConditionalCheckFailedException')
            result.problems.push(
              `${label}: the ${which} side ${name ? `rejects with ${name}` : 'accepts'} a false condition`
            );
          const d = difference([w.seed[which]], stored[which], '$', 'stored');
          if (d) result.problems.push(`${label}: the ${which} side changed the item: ${d}`);
        }
        return stored;
      }
      if (o.outcome !== n.outcome) {
        const rejected = o.outcome === 'reject' ? o : n;
        result.problems.push(`${label}: ${o.outcome} vs ${n.outcome} (${errorName(rejected)})`);
      } else if (o.outcome === 'reject') refuse(w.step, w.path, errorName(n));
      else {
        const d = difference(stored.old, stored.new, '$', 'stored');
        if (d) result.problems.push(`${label} › stored: ${d}`);
        else if (consumer) result.consumer[consumer]!.compared++;
      }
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
      const [o, n] = [reads.old, reads.new];
      if (o.outcome !== n.outcome)
        result.problems.push(`item ${i} › read *: ${o.outcome} vs ${n.outcome}`);
      else if (o.outcome === 'reject') refuse('read', '*', errorName(n));
      else if (o.value === undefined || (n as {value?: unknown}).value === undefined)
        result.problems.push(`item ${i} › read *: a side does not find the seeded item`);
      else {
        const d = difference(o.value, (n as {value?: unknown}).value);
        if (d) result.problems.push(`item ${i} › read *: ${d}`);
      }
      const read = (
        o.outcome === 'resolve' ? o.value : n.outcome === 'resolve' ? n.value : undefined
      ) as Item | undefined;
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
          result.problems.push(`item ${i} › ${name}: the step throws (${(error as Error).name})`);
          continue;
        }
        if (ops.old.length !== ops.new.length) {
          result.problems.push(
            `item ${i} › ${name}: ${ops.old.length} operations on the old side, ${ops.new.length} on this lib's`
          );
          continue;
        }
        for (let j = 0; j < ops.old.length; j++) {
          result.consumerSteps++;
          await runWrite(
            `item ${i} › ${name}[${j}] *`,
            {step: name, path: '*', seed: both, run: (_, which) => ops[which][j]!()},
            name
          );
        }
      }
    }
  } finally {
    await client.send(new DeleteTableCommand({TableName: table}));
  }
  return result;
}
