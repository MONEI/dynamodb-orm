import {type AttributeValue, PutItemCommand, ScanCommand} from '@aws-sdk/client-dynamodb';
import {type ChildProcess, spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer, type Server} from 'node:http';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest';
import {createTable, deleteTable, LOCAL, localClient} from './setup.js';

// equivalence/local/audit.ts end to end: DynamoDB Local for the tables, a stub on 127.0.0.1 for the STS account
// check, and a preload that refuses any connection off this machine.
const PKG = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURE = join(PKG, 'tests/fixtures/local-mode');
const PROJECT = `audit${process.pid}`;
const STAGE = `t${process.pid}`;
const OUT = join(PKG, '.equivalence-local');
const OUTPUT = join(OUT, `audit-${STAGE}.json`);
const TMP = mkdtempSync(join(tmpdir(), 'audit-'));
const ACCOUNT = '000000000000';
const TABLES = ['records', 'big', 'extra', 'resume'].map((t) => `${PROJECT}-${STAGE}-${t}`);
// Created by a test, after a run that finds it missing.
const ABSENT = `${PROJECT}-${STAGE}-absent`;
// Created by the resume-order test, after a run that finds them missing.
const LATE = ['late', 'slow'].map((t) => `${PROJECT}-${STAGE}-${t}`);
const client = localClient();
let sts: Server;
let stsCalls = 0;
let stsAccount = ACCOUNT;

const RECORDS: Array<Record<string, AttributeValue>> = [
  // Valid, with an untrimmed name the schema would trim on a write-back.
  {
    id: {S: 'SECRET-r1'},
    status: {S: 'SECRET-OPEN'},
    name: {S: ' SECRET-NAME '},
    choice: {S: 'SECRET-CHOICE'},
    info: {M: {city: {S: 'SECRET-CITY'}}}
  },
  // An invalid value under a record key.
  {
    id: {S: 'SECRET-r2'},
    status: {S: 'SECRET-OPEN'},
    meta: {M: {'secret-record-key': {M: {n: {S: 'SECRET-VALUE'}}}}}
  },
  // A stored number fromStored cannot read, under a declared attribute and under an undeclared name.
  {id: {S: 'SECRET-r3'}, status: {S: 'SECRET-OPEN'}, amount: {N: '12345678901234567890.5'}},
  {
    id: {S: 'SECRET-r4'},
    status: {S: 'SECRET-OPEN'},
    secretUndeclared: {N: '12345678901234567890.5'}
  },
  // A value out of the range of a check that throws.
  {id: {S: 'SECRET-r5'}, status: {S: 'SECRET-OPEN'}, ts: {N: '99999999999'}},
  // A dotted name.
  {
    id: {S: 'SECRET-r6'},
    status: {S: 'SECRET-CLOSED'},
    choice: {N: '7'},
    'secret.dotted': {S: 'SECRET-DOTTED'}
  },
  // A value whose check answers asynchronously and rejects.
  {id: {S: 'SECRET-r7'}, status: {S: 'SECRET-OPEN'}, code: {S: 'SECRET-CODE'}},
  // A bad list element.
  {
    id: {S: 'SECRET-r8'},
    status: {S: 'SECRET-OPEN'},
    list: {L: [{M: {n: {N: '1'}}}, {M: {n: {S: 'SECRET-LIST'}}}]}
  },
  // An invalid value inside an object option of a union: no option matches.
  {
    id: {S: 'SECRET-r9'},
    status: {S: 'SECRET-OPEN'},
    shape: {M: {kind: {S: 'a'}, n: {S: 'SECRET-SHAPE'}}}
  },
  // A union whose option check throws.
  {id: {S: 'SECRET-r10'}, status: {S: 'SECRET-OPEN'}, choice: {S: 'SECRET-THROW'}}
];
const EXTRAS: Array<Record<string, AttributeValue>> = [
  // The whole schema's transform rewrites a declared field; `total` is a default fill on every read row.
  {id: {S: 'SECRET-e1'}, label: {S: 'secret-label'}},
  // A transform that prints the row value.
  {id: {S: 'SECRET-e2'}, note: {S: 'SECRET-NOTE'}},
  // A check that throws an error named after the row value.
  {id: {S: 'SECRET-e3'}, tag: {S: 'SECRET-NAMED'}},
  // Only the whole schema's check throws.
  {id: {S: 'SECRET-e4'}, flag: {S: 'SECRET-BOOM'}},
  // fromStored throws an error of no MarshallError cause.
  {id: {S: 'SECRET-e5'}, secretExplode: {S: 'SECRET-X'}}
];

const RESUMED = {
  rows: 40,
  failingRows: 20,
  issues: [{path: 'n', code: 'too_big', rows: 20}],
  dottedNames: {names: 0, rows: 0},
  present: {id: 40, n: 40},
  unions: {},
  changed: {},
  filled: {},
  errors: []
};

function start(file: string, args: string[], env: Record<string, string | undefined>) {
  const all: Record<string, string | undefined> = {
    PATH: process.env.PATH!,
    AWS_ACCESS_KEY_ID: 'local',
    AWS_SECRET_ACCESS_KEY: 'local',
    // DynamoDB Local keeps a database per key and region: the test's own.
    AWS_REGION: 'local',
    AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
    AWS_CONFIG_FILE: '/dev/null',
    AWS_ENDPOINT_URL_DYNAMODB: LOCAL.endpoint,
    AWS_ENDPOINT_URL_STS: `http://127.0.0.1:${(sts.address() as AddressInfo).port}`,
    EQUIVALENCE_ACCOUNT: ACCOUNT,
    EQUIVALENCE_PROJECT: PROJECT,
    EQUIVALENCE_STAGE: STAGE,
    ...env
  };
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', '--import', join(FIXTURE, 'loopback-only.ts'), file, ...args],
    {
      cwd: PKG,
      env: Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined))
    }
  );
  const run = {child, output: ''};
  child.stdout.on('data', (d) => (run.output += d));
  child.stderr.on('data', (d) => (run.output += d));
  return run;
}

async function finished(run: {child: ChildProcess; output: string}) {
  const [status] = await once(run.child, 'close');
  return {status: status as number | null, output: run.output};
}

const audit = (models: string, env: Record<string, string | undefined> = {}) =>
  finished(
    start('equivalence/local/audit.ts', [], {
      EQUIVALENCE_LIB_MODELS: join(FIXTURE, models),
      ...env
    })
  );

const readOutput = () => JSON.parse(readFileSync(OUTPUT, 'utf8'));

function expectNoRowData(...texts: string[]) {
  for (const text of texts) {
    expect(text).not.toMatch(/secret/i);
    expect(text).not.toContain('12345678901234567890');
    expect(text).not.toContain('99999999999');
  }
}

async function put(table: string, items: Array<Record<string, AttributeValue>>) {
  for (const Item of items)
    await client.send(new PutItemCommand({TableName: `${PROJECT}-${STAGE}-${table}`, Item}));
}

beforeAll(async () => {
  sts = createServer((req, res) => {
    stsCalls++;
    req.resume();
    res.setHeader('content-type', 'text/xml');
    res.end(
      `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>arn:aws:iam::${stsAccount}:user/audit</Arn><UserId>AUDIT</UserId><Account>${stsAccount}</Account></GetCallerIdentityResult><ResponseMetadata><RequestId>1</RequestId></ResponseMetadata></GetCallerIdentityResponse>`
    );
  });
  sts.listen(0, '127.0.0.1');
  await once(sts, 'listening');
  for (const TableName of TABLES)
    await createTable(client, {
      TableName,
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{AttributeName: 'id', KeyType: 'HASH'}],
      AttributeDefinitions: [
        {AttributeName: 'id', AttributeType: TableName.endsWith('-big') ? 'N' : 'S'}
      ]
    });
  await put('records', RECORDS);
  await put('extra', EXTRAS);
  // A Scan page stops past 1 MB: three items of 390 KB fill it, the fourth is on page two.
  await put(
    'big',
    ['1', '2', '3', '4'].map((id) => ({id: {N: id}, blob: {S: `SECRET-${'b'.repeat(390_000)}`}}))
  );
  // n 20 to 39 are above the schema's maximum of 19.
  await put(
    'resume',
    Array.from({length: 40}, (_, n) => ({
      id: {S: `SECRET-k${String(n).padStart(2, '0')}`},
      n: {N: String(n)}
    }))
  );
});

beforeEach(() => rmSync(OUTPUT, {force: true}));

afterAll(async () => {
  rmSync(OUTPUT, {force: true});
  rmSync(TMP, {recursive: true, force: true});
  for (const t of TABLES) await deleteTable(client, t);
  await deleteTable(client, ABSENT).catch(() => {});
  for (const t of LATE) await deleteTable(client, t).catch(() => {});
  client.destroy();
  sts.close();
});

describe('equivalence/local/audit.ts', {timeout: 60_000}, () => {
  it('counts rows, issues, errors and shapes per model, with no value, record key, dotted name or message', async () => {
    // The audit pages the big table: its first page stops before the table's end.
    const first = await client.send(
      new ScanCommand({TableName: `${PROJECT}-${STAGE}-big`, Limit: 100})
    );
    expect(first.LastEvaluatedKey).toBeDefined();

    const {status, output} = await audit('audit-models.ts');
    expect(`${status} ${output}`).toBe(`0 ${output}`);
    expect(stsCalls).toBeGreaterThan(0);
    const json = readFileSync(OUTPUT, 'utf8');
    const report = JSON.parse(json);
    expect(report.complete).toBe(true);
    expect(report.models).toStrictEqual([
      {
        model: 'big',
        table: `${PROJECT}-${STAGE}-big`,
        segments: {done: 1, total: 1},
        rows: 4,
        failingRows: 0,
        issues: [],
        dottedNames: {names: 0, rows: 0},
        present: {id: 4, blob: 4},
        unions: {},
        changed: {},
        filled: {},
        errors: []
      },
      {
        model: 'extra',
        table: `${PROJECT}-${STAGE}-extra`,
        segments: {done: 1, total: 1},
        rows: 5,
        failingRows: 3,
        issues: [],
        dottedNames: {names: 0, rows: 0},
        present: {id: 5, label: 1, note: 1, tag: 1, flag: 1},
        unions: {},
        changed: {label: 1},
        filled: {total: 4},
        errors: [
          {class: 'Error', cause: 'checkThrew', attribute: 'tag', rows: 1},
          {class: 'SyntaxError', cause: 'checkThrew', attribute: '<undeclared>', rows: 1},
          {class: 'TypeError', cause: 'readThrew', attribute: '<undeclared>', rows: 1}
        ]
      },
      {
        model: 'records',
        table: `${PROJECT}-${STAGE}-records`,
        segments: {done: 1, total: 1},
        rows: 10,
        failingRows: 8,
        issues: [
          {path: 'list[].n', code: 'invalid_type', expected: 'number', received: 'string', rows: 1},
          {path: 'meta', code: 'invalid_type', expected: 'number', received: 'string', rows: 1},
          {path: 'shape', code: 'invalid_union', rows: 1},
          {path: 'shape.kind', code: 'invalid_value', branch: 1, rows: 1},
          {
            path: 'shape.n',
            code: 'invalid_type',
            expected: 'number',
            received: 'string',
            branch: 0,
            rows: 1
          },
          {
            path: 'shape.s',
            code: 'invalid_type',
            expected: 'string',
            received: 'undefined',
            branch: 1,
            rows: 1
          }
        ],
        dottedNames: {names: 1, rows: 1},
        present: {
          id: 10,
          status: 10,
          meta: 1,
          amount: 1,
          ts: 1,
          name: 1,
          choice: 3,
          info: 1,
          'info.city': 1,
          code: 1,
          list: 1,
          'list[]': 1,
          'list[].n': 1,
          shape: 1,
          'shape.kind': 1,
          'shape.n': 1
        },
        unions: {choice: {'0': 1, '1': 1, threw: 1}, shape: {none: 1}},
        changed: {name: 1},
        filled: {},
        errors: [
          {class: '$ZodAsyncError', cause: 'checkThrew', attribute: 'code', rows: 1},
          {class: 'MarshallError', cause: 'unreadableNumber', attribute: '<undeclared>', rows: 1},
          {class: 'MarshallError', cause: 'unreadableNumber', attribute: 'amount', rows: 1},
          {class: 'RangeError', cause: 'checkThrew', attribute: 'choice', rows: 1},
          {class: 'RangeError', cause: 'checkThrew', attribute: 'ts', rows: 1}
        ]
      }
    ]);
    expect(output).toContain('records: about 10 items');
    expect(output).toContain('late rejections of async checks: 2');
    // Two writes at load, and two in each of the two parses of the printing transform's row.
    expect(output).toContain('writes of the codebase, swallowed: 7');
    expectNoRowData(json, output);
  });

  it('fails on a model whose table is missing next to a readable one, naming only the error class', async () => {
    const {status, output} = await audit('audit-missing.ts');
    expect(status).toBe(1);
    const report = readOutput();
    expect(report.complete).toBe(false);
    expect(
      report.models.map((m: any) => [m.model, m.rows, m.segments, m.error ?? null])
    ).toStrictEqual([
      ['absent', 0, {done: 0, total: 0}, 'ResourceNotFoundException'],
      ['big', 4, {done: 1, total: 1}, null]
    ]);
    expect(output).toContain('read 1 of 2 models');
  });

  it('reads on a rerun the table that a failed DescribeTable left unread', async () => {
    expect((await audit('audit-missing.ts')).status).toBe(1);
    await createTable(client, {
      TableName: ABSENT,
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{AttributeName: 'id', KeyType: 'HASH'}],
      AttributeDefinitions: [{AttributeName: 'id', AttributeType: 'S'}]
    });
    await put('absent', [{id: {S: 'SECRET-a1'}}]);
    const {status, output} = await audit('audit-missing.ts');
    expect(`${status} ${output}`).toBe(`0 ${output}`);
    expect(output).toContain('resuming the unfinished audit');
    // The big table's segment is kept from the first run.
    expect(output.match(/segment \d+ of \d+ done/g)).toStrictEqual(['segment 1 of 1 done']);
    expect(readOutput().models.map((m: any) => [m.model, m.rows, m.segments])).toStrictEqual([
      ['absent', 1, {done: 1, total: 1}],
      ['big', 4, {done: 1, total: 1}]
    ]);
  });

  it('keeps the saved segments of a later model when a resumed audit stops before it', async () => {
    expect((await audit('audit-order.ts')).status).toBe(1);
    for (const TableName of LATE)
      await createTable(client, {
        TableName,
        BillingMode: 'PAY_PER_REQUEST',
        KeySchema: [{AttributeName: 'id', KeyType: 'HASH'}],
        AttributeDefinitions: [{AttributeName: 'id', AttributeType: 'S'}]
      });
    await put('late', [{id: {S: 'SECRET-l1'}}]);
    await put(
      'slow',
      Array.from({length: 40}, (_, n) => ({id: {S: `SECRET-s${n}`}, n: {N: String(n)}}))
    );
    const env = {EQUIVALENCE_AUDIT_SEGMENT_BYTES: '64'};
    // One read unit per second keeps the run on the slow table, before it reaches big.
    const stopped = start('equivalence/local/audit.ts', [], {
      ...env,
      EQUIVALENCE_LIB_MODELS: join(FIXTURE, 'audit-order.ts'),
      EQUIVALENCE_AUDIT_RCU: '1'
    });
    stopped.child.stdout!.on('data', () => {
      if (/late: segment \d+ of \d+ done/.test(stopped.output)) stopped.child.kill('SIGKILL');
    });
    await finished(stopped);
    expect(stopped.output).not.toMatch(/^big: /m);
    const killed = readOutput();
    expect(killed.progress.map((p: any) => p.model)).toContain('big');

    const resumed = await audit('audit-order.ts', env);
    expect(`${resumed.status} ${resumed.output}`).toBe(`0 ${resumed.output}`);
    expect(resumed.output).not.toMatch(/big: segment/);
    expect(readOutput().models.map((m: any) => [m.model, m.rows])).toStrictEqual([
      ['late', 1],
      ['slow', 40],
      ['big', 4]
    ]);
  });

  it('fails on a models module with no model', async () => {
    const {status, output} = await audit('audit-empty.ts');
    expect(status).toBe(1);
    expect(output).toContain('read 0 of 0 models');
  });

  it('refuses a stage that is not letters, digits and dashes, and writes no file', async () => {
    const {status, output} = await audit('audit-models.ts', {EQUIVALENCE_STAGE: '../x'});
    expect([status, output]).toStrictEqual([
      1,
      'equivalence:audit: EQUIVALENCE_STAGE must be letters, digits and dashes\n'
    ]);
    expect(existsSync(join(OUT, 'x.json'))).toBe(false);
    expect(existsSync(join(OUT, 'audit-..'))).toBe(false);
  });

  it('resumes a stopped multi-segment audit to the totals of a full one', async () => {
    const env = {EQUIVALENCE_AUDIT_SEGMENT_BYTES: '64'};
    // One read unit per second holds back the segments after the first parallel ones.
    const stopped = start('equivalence/local/audit.ts', [], {
      ...env,
      EQUIVALENCE_LIB_MODELS: join(FIXTURE, 'audit-resume.ts'),
      EQUIVALENCE_AUDIT_RCU: '1'
    });
    stopped.child.stdout!.on('data', () => {
      if (/segment \d+ of \d+ done/.test(stopped.output)) stopped.child.kill('SIGKILL');
    });
    await finished(stopped);
    const killedJson = readFileSync(OUTPUT, 'utf8');
    const killed = JSON.parse(killedJson);
    const {done, total} = killed.models[0].segments;
    expect(killed.complete).toBe(false);
    expect(done).toBeGreaterThan(0);
    expect(total).toBeGreaterThan(done);

    const resumed = await audit('audit-resume.ts', env);
    expect(`${resumed.status} ${resumed.output}`).toBe(`0 ${resumed.output}`);
    expect(resumed.output).toContain('resuming the unfinished audit');
    expect(resumed.output.match(/segment \d+ of \d+ done/g)).toHaveLength(total - done);
    const resumedJson = readFileSync(OUTPUT, 'utf8');
    const table = `${PROJECT}-${STAGE}-resume`;
    expect(JSON.parse(resumedJson).models).toStrictEqual([
      {model: 'resume', table, segments: {done: total, total}, ...RESUMED}
    ]);

    // A finished audit starts again from the first segment.
    const full = await audit('audit-resume.ts', env);
    expect(`${full.status} ${full.output}`).toBe(`0 ${full.output}`);
    expect(full.output).not.toContain('resuming');
    expect(full.output.match(/segment \d+ of \d+ done/g)).toHaveLength(total);
    const fullJson = readFileSync(OUTPUT, 'utf8');
    expect(JSON.parse(fullJson).models).toStrictEqual([
      {model: 'resume', table, segments: {done: total, total}, ...RESUMED}
    ]);
    expectNoRowData(killedJson, stopped.output, resumedJson, resumed.output, fullJson, full.output);
  });

  // A capped production audit: a table past the cap must never read as fully audited.
  it('scans only the first segments under a cap, marks the table sampled, and passes', async () => {
    const env = {EQUIVALENCE_AUDIT_SEGMENT_BYTES: '64', EQUIVALENCE_AUDIT_MAX_SEGMENTS: '1'};
    const {status, output} = await audit('audit-resume.ts', env);
    expect(`${status} ${output}`).toBe(`0 ${output}`);
    expect(output.match(/segment \d+ of \d+ done/g)).toHaveLength(1);
    expect(output).toMatch(/resume: \d+ rows, \d+ failing, 1 of \d+ segments, sampled\n/);
    const saved = JSON.parse(readFileSync(OUTPUT, 'utf8'));
    expect(saved).toMatchObject({complete: true, maxSegments: 1, segmentBytes: 64});
    const {segments, sampled, rows} = saved.models[0];
    expect(segments.done).toBe(1);
    expect(segments.total).toBeGreaterThan(1);
    expect(sampled).toBe(true);
    expect(rows).toBeGreaterThan(0);
    expect(rows).toBeLessThan(RESUMED.rows);
    // The read meter counts the same rows the audit checked, and DynamoDB Local reports the units it read.
    expect(saved.run).toStrictEqual({rcu: 100, parallel: 4});
    const [read] = saved.throughput;
    expect(read).toMatchObject({
      model: 'resume',
      billing: 'PAY_PER_REQUEST',
      budget: 100,
      rows,
      throttles: 0
    });
    expect(read.pages).toBeGreaterThan(0);
    expect(read.units).toBeGreaterThan(0);
    expect(output).toMatch(/resume: read [\d.]+ units in [\d.]+ s .*, 0 throttles\n/);
  });
});

describe('the account check of the scripts that read real tables', {timeout: 60_000}, () => {
  const manifest = join(TMP, 'manifest-account.json');
  writeFileSync(manifest, JSON.stringify({stage: 'dev', models: []}));
  const scripts = [
    ['audit', 'equivalence/local/audit.ts', []],
    ['sample', 'equivalence/local/sample.ts', [manifest]]
  ] as const;

  it.each(scripts)('%s.ts stops when EQUIVALENCE_ACCOUNT is unset', async (name, file, args) => {
    const {status, output} = await finished(
      start(file, [...args], {
        EQUIVALENCE_ACCOUNT: undefined,
        EQUIVALENCE_LIB_MODELS: join(FIXTURE, 'audit-models.ts')
      })
    );
    expect([status, output]).toStrictEqual([
      1,
      `equivalence:${name}: set EQUIVALENCE_ACCOUNT to the account the credentials must belong to\n`
    ]);
  });

  it.each(scripts)(
    '%s.ts stops when the credentials belong to another account',
    async (name, file, args) => {
      stsAccount = '111111111111';
      try {
        const {status, output} = await finished(
          start(file, [...args], {EQUIVALENCE_LIB_MODELS: join(FIXTURE, 'audit-models.ts')})
        );
        expect([status, output]).toStrictEqual([
          1,
          `equivalence:${name}: the credentials belong to account 111111111111, not ${ACCOUNT}\n`
        ]);
      } finally {
        stsAccount = ACCOUNT;
      }
    }
  );
});
