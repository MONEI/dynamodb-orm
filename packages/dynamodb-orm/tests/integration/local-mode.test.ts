import {PutItemCommand, ScanCommand} from '@aws-sdk/client-dynamodb';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createServer, request} from 'node:http';
import {createRequire} from 'node:module';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {afterAll, describe, expect, it} from 'vitest';
import {createTable, deleteTable, LOCAL, localClient} from './setup.js';

// equivalence/local/run.ts end to end on DynamoDB Local, on the synthetic fixture in tests/fixtures/local-mode: a
// dynamoose 4.2.0 model and two models of this lib on the old side (EQUIVALENCE_ALLOW_LIB_OLD_SIDE), this lib's
// models on the other. A preload refuses any connection off this machine.
const PKG = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURE = join(PKG, 'tests/fixtures/local-mode');
const OUT = join(PKG, '.equivalence-local');
const TMP = mkdtempSync(join(tmpdir(), 'local-mode-'));
const PROJECT = `fixture${process.pid}`;
const written: string[] = [];

const SAMPLES = {
  notes: [
    {id: {S: 'n1'}, title: {S: 'Hello'}, count: {N: '2'}, tags: {SS: ['a', 'b']}},
    {id: {S: 'n2'}, title: {S: 'x'}}
  ],
  docs: [
    {
      id: {S: 'd1'},
      title: {S: 'Doc'},
      code: {S: 'abc'},
      meta: {M: {color: {S: 'red'}, size: {N: '3'}}},
      kind: {S: 'a'},
      big: {N: '12345678901234567890'},
      bins: {BS: ['AQI=']},
      // The Set path is in the second list element only.
      lines: {L: [{M: {}}, {M: {codes: {SS: ['c']}}}]}
    },
    {id: {S: 'd2'}, title: {S: 'Two'}}
  ]
};
const REASONS = {
  empty: 'no row on the stage',
  'notes:owner': 'no row has an owner',
  'docs:remove:title:ValidationError/ValidationError': 'title is required',
  'docs:nestedNull:meta.color:ValidationError/ValidationError': 'color is not nullable',
  'notes:rename:uncompared': 'notes has no rename'
};

interface Problem {
  label: string;
  kind: string;
  detail: string;
}
interface Report {
  name: string;
  problems?: Problem[];
  refused?: Array<{step: string; path: string; kind: string; count: number; reason?: string}>;
  uncovered: Array<{path: string; reason?: string}>;
  uncompared?: Array<{step: string; reason?: string}>;
  noSampleReason?: string;
  builtInSteps?: number;
  consumer?: Record<string, {ran: number; compared: number; matched: number}>;
  error?: string;
}
interface Run {
  status: number | null;
  stderr: string;
  stdout: string;
  report: Report[];
  file: string;
}

let runs = 0;
function command(env: Record<string, string>, reasons: Record<string, string>) {
  const file = `fixture-${process.pid}-${runs++}`;
  writeFileSync(join(TMP, `${file}.json`), JSON.stringify(SAMPLES));
  writeFileSync(join(TMP, `${file}-reasons.json`), JSON.stringify(reasons));
  written.push(...['manifest', 'report'].map((k) => `${k}-${file}.json`), `summary-${file}.md`);
  const args = [
    '--import',
    'tsx',
    '--import',
    join(FIXTURE, 'loopback-only.ts'),
    'equivalence/local/run.ts',
    join(TMP, `${file}.json`)
  ];
  const options = {
    cwd: PKG,
    env: {
      PATH: process.env.PATH!,
      DYNAMODB_LOCAL_ENDPOINT: LOCAL.endpoint,
      EQUIVALENCE_MODELS: join(FIXTURE, 'old-models.ts'),
      EQUIVALENCE_LIB_MODELS: join(FIXTURE, 'lib-models.ts'),
      EQUIVALENCE_STEPS: join(FIXTURE, 'steps.ts'),
      EQUIVALENCE_INSTANCE: join(FIXTURE, 'instance.ts'),
      EQUIVALENCE_ORACLE: dirname(createRequire(import.meta.url).resolve('dynamoose/package.json')),
      EQUIVALENCE_PROJECT: PROJECT,
      EQUIVALENCE_REASONS: join(TMP, `${file}-reasons.json`),
      EQUIVALENCE_ALLOW_LIB_OLD_SIDE: '1',
      ...env
    }
  };
  return {args, options, file};
}

function run(
  env: Record<string, string> = {},
  reasons: Record<string, string> = REASONS
): Omit<Run, 'report'> {
  const {args, options, file} = command(env, reasons);
  const result = spawnSync(process.execPath, args, {...options, encoding: 'utf8'});
  return {status: result.status, stderr: result.stderr, stdout: result.stdout, file};
}

/** A run in the background, for a test that serves requests while it runs. */
function spawnAsync(env: Record<string, string>) {
  const {args, options} = command(env, REASONS);
  const child = spawn(process.execPath, args, options);
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  child.stdout.resume();
  return {process: child, stderr: () => stderr};
}

/** A run that reaches the report. */
function report(env: Record<string, string> = {}, reasons?: Record<string, string>): Run {
  const r = run(env, reasons);
  if (r.status !== 0 && r.status !== 1) throw new Error(r.stderr);
  return {...r, report: JSON.parse(readFileSync(join(OUT, `report-${r.file}.json`), 'utf8'))};
}

const byName = (rows: Report[]) => Object.fromEntries(rows.map((r) => [r.name, r]));
const problemsOf = (rows: Report[]) =>
  Object.fromEntries(rows.map((r) => [r.name, r.problems ?? []]));
const DOCS = `${PROJECT}-dev-docs`;
const NOTES = `${PROJECT}-dev-notes`;

afterAll(() => {
  for (const f of written) rmSync(join(OUT, f), {force: true});
  rmSync(TMP, {recursive: true, force: true});
});

describe('equivalence/local/run.ts', {timeout: 60_000}, () => {
  it('passes when every gap has a reason, and reports the steps run per model and per consumer step', () => {
    const {status, report: rows, file} = report();
    expect(status).toBe(0);
    expect(rows).toStrictEqual([
      {
        name: 'docs',
        table: DOCS,
        items: 2,
        // `lines[].codes` is in the second list element of item 0 only.
        uncovered: [],
        // Per item: a read, a write-back, a cross write-back, the built-in updates of each attribute and two
        // condition steps. Item 0: 3 + big 3 + bins 3 + code 3 + kind 2 + lines 2 + meta 5 + title 2 + 2 = 25.
        // Item 1: 3 + title 2 + 2 = 7.
        builtInSteps: 32,
        consumer: {rename: {ran: 2, compared: 2, matched: 2}},
        problems: [],
        refused: [
          {
            step: 'nestedNull',
            path: 'meta.color',
            kind: 'ValidationError/ValidationError',
            count: 1,
            reason: 'color is not nullable'
          },
          {
            step: 'remove',
            path: 'title',
            kind: 'ValidationError/ValidationError',
            count: 2,
            reason: 'title is required'
          }
        ],
        uncompared: []
      },
      {
        name: 'empty',
        table: `${PROJECT}-dev-empty`,
        items: 0,
        uncovered: [],
        noSampleReason: 'no row on the stage'
      },
      {
        name: 'notes',
        table: NOTES,
        items: 2,
        uncovered: [{path: 'owner', reason: 'no row has an owner'}],
        builtInSteps: 20,
        consumer: {rename: {ran: 0, compared: 0, matched: 0}},
        problems: [],
        refused: [],
        uncompared: [{step: 'rename', reason: 'notes has no rename'}]
      }
    ]);
    expect(JSON.parse(readFileSync(join(OUT, `manifest-${file}.json`), 'utf8'))).toStrictEqual({
      stage: 'dev',
      models: [
        {name: 'docs', table: DOCS, paths: ['bins', 'lines[].codes']},
        {name: 'empty', table: `${PROJECT}-dev-empty`, paths: ['at']},
        {name: 'notes', table: NOTES, paths: ['owner', 'tags']}
      ]
    });
  });

  it.each([
    ['no sample', 'empty', (r: Report) => r.noSampleReason, undefined],
    ['an uncovered path', 'notes:owner', (r: Report) => r.uncovered, [{path: 'owner'}]],
    [
      'a write both sides refuse',
      'docs:remove:title:ValidationError/ValidationError',
      (r: Report) => r.refused?.find((x) => x.step === 'remove'),
      {step: 'remove', path: 'title', kind: 'ValidationError/ValidationError', count: 2}
    ],
    [
      'a consumer step that compares no write',
      'notes:rename:uncompared',
      (r: Report) => r.uncompared,
      [{step: 'rename'}]
    ]
  ])('fails on %s without its reason', (_, key, pick, gap) => {
    const reasons: Record<string, string> = {...REASONS};
    delete reasons[key];
    const {status, report: rows} = report({}, reasons);
    expect(status).toBe(1);
    expect(pick(byName(rows)[key.split(':')[0]!]!)).toStrictEqual(gap);
  });

  it.each(['', 'keySet'])(
    'runs dynamoose models on the old side without the test flag (%s)',
    (inject) => {
      const {
        status,
        stdout,
        report: rows
      } = report({
        EQUIVALENCE_MODELS: join(FIXTURE, 'old-dynamoose.ts'),
        EQUIVALENCE_LIB_MODELS: join(FIXTURE, 'lib-notes.ts'),
        EQUIVALENCE_ALLOW_LIB_OLD_SIDE: '',
        // A key set modifier must not hide the marker row from the old side.
        FIXTURE_INJECT: inject
      });
      expect(status).toBe(0);
      expect(rows.map((r) => [r.name, r.builtInSteps, r.problems, r.refused])).toStrictEqual([
        ['notes', 20, [], []]
      ]);
      expect(stdout).toContain(
        '- models: 1; on the old side: 1 dynamoose models, 0 models of this lib\n'
      );
    }
  );

  it('fails on a stored-byte difference in a nested update', () => {
    const {status, report: rows} = report({FIXTURE_INJECT: 'nested'});
    expect(status).toBe(1);
    expect(problemsOf(rows)).toStrictEqual({
      docs: [
        {
          label: 'item 0 › nestedUpdate meta.color',
          kind: 'nestedUpdate: stored items differ',
          detail: '$[0].meta.M.color.S: "red" vs "red-x"'
        },
        // The value a write returns is compared too.
        {
          label: 'item 0 › nestedUpdate meta.color',
          kind: 'nestedUpdate: results differ',
          detail: '$.meta.color: "red" vs "red-x"'
        }
      ],
      empty: [],
      notes: []
    });
  });

  it('fails when one side refuses to write back what the other side wrote back', () => {
    const {status, report: rows} = report({FIXTURE_INJECT: 'cross'});
    expect(status).toBe(1);
    expect(problemsOf(rows).docs).toStrictEqual([
      {
        label: 'item 0 › writeBack *',
        kind: 'writeBack: stored items differ',
        detail: '$[0].kind.S: "a" vs "b"'
      },
      {
        label: 'item 0 › writeBack *',
        kind: 'writeBack: results differ',
        detail: '$.kind: "a" vs "b"'
      },
      {
        label: 'item 0 › crossWriteBack *',
        kind: 'crossWriteBack: the old side rejects, this lib resolves',
        detail: 'ValidationError'
      },
      {
        label: 'item 1 › writeBack *',
        kind: 'writeBack: stored items differ',
        detail: '$[0].kind: present on one side only'
      },
      {
        label: 'item 1 › writeBack *',
        kind: 'writeBack: results differ',
        detail: '$.kind: present on one side only'
      },
      {
        label: 'item 1 › crossWriteBack *',
        kind: 'crossWriteBack: the old side rejects, this lib resolves',
        detail: 'ValidationError'
      }
    ]);
  });

  it('fails when this lib ignores a false condition', () => {
    const {status, report: rows} = report({FIXTURE_INJECT: 'condition'});
    expect(status).toBe(1);
    expect(problemsOf(rows).docs).toStrictEqual([
      {
        label: 'item 0 › conditionFalse code',
        kind: 'conditionFalse: a false condition',
        detail: 'the new side accepts it'
      },
      {
        label: 'item 1 › conditionFalse title',
        kind: 'conditionFalse: a false condition',
        detail: 'the new side accepts it'
      }
    ]);
  });

  it('fails on a difference in what a read returns only', () => {
    const {status, report: rows} = report({FIXTURE_INJECT: 'read'});
    expect(status).toBe(1);
    expect(problemsOf(rows).docs).toStrictEqual(
      [0, 1].map((i) => ({
        label: `item ${i} › read *`,
        kind: 'read: read values differ',
        detail: '$.injected: present on one side only'
      }))
    );
  });

  it('fails when both sides refuse a write but store different items', () => {
    const {status, report: rows} = report({FIXTURE_INJECT: 'bothReject'});
    expect(status).toBe(1);
    const docs = byName(rows).docs!;
    expect([docs.problems, docs.refused?.find((r) => r.step === 'remove')]).toStrictEqual([
      [
        {
          label: 'item 0 › remove title',
          kind: 'remove: stored items differ after both sides reject',
          detail: '$[0].code.S: "abc" vs "written"'
        },
        {
          label: 'item 1 › remove title',
          kind: 'remove: stored items differ after both sides reject',
          detail: '$[0].code: present on one side only'
        }
      ],
      {
        step: 'remove',
        path: 'title',
        kind: 'ValidationError/ValidationError',
        count: 2,
        reason: 'title is required'
      }
    ]);
  });

  it.each([
    ['typeError', 'the new side rejects with a TypeError'],
    ['oldTypeError', 'the old side rejects with a TypeError']
  ])('reports a built-in JS error as a problem, not a refusal (%s)', (inject, detail) => {
    const {status, report: rows} = report({FIXTURE_INJECT: inject});
    expect(status).toBe(1);
    const docs = byName(rows).docs!;
    expect([docs.problems, docs.refused?.map((r) => r.step)]).toStrictEqual([
      [{label: 'item 0 › remove code', kind: 'remove: a built-in JS error', detail}],
      ['nestedNull', 'remove']
    ]);
  });

  it("fails on a stored-byte difference in a consumer step, run through the consumer's own method", () => {
    const {status, report: rows} = report({FIXTURE_INJECT: 'consumer'});
    expect(status).toBe(1);
    const docs = byName(rows).docs!;
    expect([docs.problems, docs.consumer, docs.uncompared]).toStrictEqual([
      [0, 1].flatMap((i) => [
        {
          label: `item ${i} › rename[0] *`,
          kind: 'rename: stored items differ',
          detail: '$[0].title.S: "renamed" vs "renamed-x"'
        },
        {
          label: `item ${i} › rename[0] *`,
          kind: 'rename: results differ',
          detail: '$.title: "renamed" vs "renamed-x"'
        }
      ]),
      // A write both sides accept is compared, equal or not.
      {rename: {ran: 2, compared: 2, matched: 0}},
      []
    ]);
  });

  it('matches a dynamoose item returned inside an object against the same item of this lib', () => {
    const {status, report: rows} = report({
      EQUIVALENCE_MODELS: join(FIXTURE, 'old-dynamoose.ts'),
      EQUIVALENCE_LIB_MODELS: join(FIXTURE, 'lib-notes.ts'),
      EQUIVALENCE_ALLOW_LIB_OLD_SIDE: '',
      FIXTURE_INJECT: 'envelope'
    });
    expect(status).toBe(0);
    expect(byName(rows).notes!.consumer!.fetch).toStrictEqual({ran: 2, compared: 2, matched: 2});
  });

  it('fails on a scan page whose lastKey only one side returns', () => {
    const {status, report: rows} = report({FIXTURE_INJECT: 'pageMeta'});
    expect(status).toBe(1);
    const docs = byName(rows).docs!;
    expect(docs.problems).toStrictEqual(
      [0, 1].map((i) => ({
        label: `item ${i} › page[0] *`,
        kind: 'page: results differ',
        detail: '$: Object vs Array'
      }))
    );
    expect(docs.consumer!.page).toStrictEqual({ran: 2, compared: 2, matched: 0});
  });

  it('fails on a consumer step whose return value differs while the stored items are equal', () => {
    const {status, report: rows} = report({FIXTURE_INJECT: 'consumerResult'});
    expect(status).toBe(1);
    const docs = byName(rows).docs!;
    expect([docs.problems, docs.consumer]).toStrictEqual([
      [0, 1].map((i) => ({
        label: `item ${i} › rename[0] *`,
        kind: 'rename: results differ',
        detail: '$: Object vs undefined'
      })),
      {rename: {ran: 2, compared: 2, matched: 0}}
    ]);
  });

  it.each([
    ['stepThrows', 'rename: the step throws', 'RangeError'],
    [
      'stepCounts',
      'rename: the sides give different operation counts',
      "1 on the old side, 0 on this lib's"
    ]
  ])('fails on a consumer step that cannot run on both sides (%s)', (inject, kind, detail) => {
    const {status, report: rows} = report({FIXTURE_INJECT: inject});
    expect(status).toBe(1);
    const docs = byName(rows).docs!;
    expect([docs.problems, docs.consumer, docs.uncompared]).toStrictEqual([
      [0, 1].map((i) => ({label: `item ${i} › rename`, kind, detail})),
      {rename: {ran: 0, compared: 0, matched: 0}},
      [{step: 'rename'}]
    ]);
  });

  it('fails a model with no pair: no old-side model, no lib-side model, two models of one side', () => {
    const {status, report: rows} = report({
      FIXTURE_INJECT: 'pairing',
      EQUIVALENCE_LIB_MODELS: join(FIXTURE, 'lib-pairing.ts')
    });
    expect(status).toBe(1);
    expect(rows.map((r) => [r.name, r.error])).toStrictEqual([
      ['docs', 'two models of the old side name this table'],
      ['empty', undefined],
      ['libonly', 'no model on the old side names this table'],
      ['notes', undefined],
      ['oldonly', "no model on this lib's side names this table"]
    ]);
  });

  it('fails a side that does not read DynamoDB Local', () => {
    const {status, report: rows} = report({FIXTURE_INJECT: 'foreign'});
    expect(status).toBe(1);
    expect(byName(rows).docs!.error).toBe('the new side does not read DynamoDB Local');
  });

  it('fails a pair whose table DynamoDB Local already holds, and keeps it; the drop flag drops it', async () => {
    const client = localClient();
    await createTable(client, {
      TableName: DOCS,
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{AttributeName: 'id', KeyType: 'HASH'}],
      AttributeDefinitions: [{AttributeName: 'id', AttributeType: 'S'}]
    });
    try {
      await client.send(new PutItemCommand({TableName: DOCS, Item: {id: {S: 'kept'}}}));
      const kept = report();
      expect([kept.status, byName(kept.report).docs!.error]).toStrictEqual([
        1,
        `DynamoDB Local already holds the table '${DOCS}': set EQUIVALENCE_DROP_LOCAL_TABLES=1 to drop it`
      ]);
      const {Items} = await client.send(new ScanCommand({TableName: DOCS}));
      expect(Items).toStrictEqual([{id: {S: 'kept'}}]);

      const dropped = report({EQUIVALENCE_DROP_LOCAL_TABLES: '1'});
      expect([dropped.status, byName(dropped.report).docs!.error]).toStrictEqual([0, undefined]);
    } finally {
      await deleteTable(client, DOCS).catch(() => {});
      client.destroy();
    }
  });

  it('exits 1 when no table has a model on each side', () => {
    const r = run({EQUIVALENCE_MODELS: join(FIXTURE, 'audit-empty.ts')});
    expect([r.status, r.stderr.trim()]).toStrictEqual([
      1,
      'equivalence:local: no model pairs: no table has a model on each side'
    ]);
  });

  it('refuses models of this lib on the old side without the test flag', () => {
    const r = run({EQUIVALENCE_ALLOW_LIB_OLD_SIDE: ''});
    expect([r.status, r.stderr.trim()]).toStrictEqual([
      1,
      'equivalence:local: EQUIVALENCE_MODELS exports 2 models of this lib: the old side takes dynamoose models only'
    ]);
  });

  it("stops when the codebase's instance resolves credentials other than the dummy ones", async () => {
    // A forwarder to DynamoDB Local that signs every request as the dummy key, so the instance reaches the run's
    // database with its own credentials.
    const forwarder = createServer((req, res) => {
      const target = new URL(LOCAL.endpoint);
      const headers = {...req.headers};
      headers.authorization = String(headers.authorization).replace(
        'Credential=real/',
        'Credential=local/'
      );
      req.pipe(
        request(
          {host: target.hostname, port: target.port, path: req.url, method: req.method, headers},
          (upstream) => {
            res.writeHead(upstream.statusCode!, upstream.headers);
            upstream.pipe(res);
          }
        )
      );
    });
    forwarder.listen(0, '127.0.0.1');
    await once(forwarder, 'listening');
    try {
      const child = spawnAsync({
        FIXTURE_INSTANCE_ENDPOINT: `http://127.0.0.1:${(forwarder.address() as AddressInfo).port}`
      });
      const [status] = await once(child.process, 'close');
      expect([status, child.stderr().trim()]).toStrictEqual([
        1,
        'equivalence:local: the codebase resolved real AWS credentials'
      ]);
    } finally {
      forwarder.close();
    }
  });
});
