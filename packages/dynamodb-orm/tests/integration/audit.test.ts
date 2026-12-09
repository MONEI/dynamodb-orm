import {type AttributeValue, PutItemCommand} from '@aws-sdk/client-dynamodb';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer, type Server} from 'node:http';
import {readFileSync, rmSync} from 'node:fs';
import type {AddressInfo} from 'node:net';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {createTable, deleteTable, LOCAL, localClient} from './setup.js';

// equivalence/local/audit.ts end to end: DynamoDB Local for the tables, a stub on 127.0.0.1 for the STS account
// check, and a preload that refuses any connection off this machine.
const PKG = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURE = join(PKG, 'tests/fixtures/local-mode');
const PROJECT = `audit${process.pid}`;
const STAGE = `t${process.pid}`;
const OUTPUT = join(PKG, '.equivalence-local', `audit-${STAGE}.json`);
const ACCOUNT = '000000000000';
const client = localClient();
let sts: Server;
let stsCalls = 0;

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
  {id: {S: 'SECRET-r7'}, status: {S: 'SECRET-OPEN'}, code: {S: 'SECRET-CODE'}}
];

async function audit(models: string): Promise<{status: number | null; output: string}> {
  rmSync(OUTPUT, {force: true});
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--import',
      join(FIXTURE, 'loopback-only.ts'),
      'equivalence/local/audit.ts'
    ],
    {
      cwd: PKG,
      env: {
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
        EQUIVALENCE_LIB_MODELS: join(FIXTURE, models)
      }
    }
  );
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  const [status] = await once(child, 'close');
  return {status, output};
}

beforeAll(async () => {
  sts = createServer((req, res) => {
    stsCalls++;
    req.resume();
    res.setHeader('content-type', 'text/xml');
    res.end(
      `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>arn:aws:iam::${ACCOUNT}:user/audit</Arn><UserId>AUDIT</UserId><Account>${ACCOUNT}</Account></GetCallerIdentityResult><ResponseMetadata><RequestId>1</RequestId></ResponseMetadata></GetCallerIdentityResponse>`
    );
  });
  sts.listen(0, '127.0.0.1');
  await once(sts, 'listening');
  await createTable(client, {
    TableName: `${PROJECT}-${STAGE}-records`,
    BillingMode: 'PAY_PER_REQUEST',
    KeySchema: [{AttributeName: 'id', KeyType: 'HASH'}],
    AttributeDefinitions: [{AttributeName: 'id', AttributeType: 'S'}]
  });
  await createTable(client, {
    TableName: `${PROJECT}-${STAGE}-big`,
    BillingMode: 'PAY_PER_REQUEST',
    KeySchema: [{AttributeName: 'id', KeyType: 'HASH'}],
    AttributeDefinitions: [{AttributeName: 'id', AttributeType: 'N'}]
  });
  for (const Item of RECORDS)
    await client.send(new PutItemCommand({TableName: `${PROJECT}-${STAGE}-records`, Item}));
  // A Scan page stops past 1 MB: three items of 390 KB fill it, the fourth is on page two.
  for (const id of ['1', '2', '3', '4'])
    await client.send(
      new PutItemCommand({
        TableName: `${PROJECT}-${STAGE}-big`,
        Item: {id: {N: id}, blob: {S: `SECRET-${'b'.repeat(390_000)}`}}
      })
    );
});

afterAll(async () => {
  rmSync(OUTPUT, {force: true});
  await deleteTable(client, `${PROJECT}-${STAGE}-records`);
  await deleteTable(client, `${PROJECT}-${STAGE}-big`);
  client.destroy();
  sts.close();
});

describe('equivalence/local/audit.ts', {timeout: 60_000}, () => {
  it('counts rows, issues, errors and shapes per model, with no value, record key, dotted name or message', async () => {
    const {status, output} = await audit('audit-models.ts');
    expect(`${status} ${output}`).toBe(`0 ${output}`);
    expect(stsCalls).toBeGreaterThan(0);
    const json = readFileSync(OUTPUT, 'utf8');
    expect(JSON.parse(json)).toStrictEqual([
      {
        model: 'big',
        table: `${PROJECT}-${STAGE}-big`,
        rows: 4,
        failingRows: 0,
        issues: [],
        dottedNames: {names: 0, rows: 0},
        present: {id: 4, blob: 4},
        unions: {},
        changed: {},
        errors: []
      },
      {
        model: 'records',
        table: `${PROJECT}-${STAGE}-records`,
        rows: 7,
        failingRows: 5,
        issues: [
          {path: 'meta', code: 'invalid_type', expected: 'number', received: 'string', rows: 1}
        ],
        dottedNames: {names: 1, rows: 1},
        present: {
          id: 7,
          status: 7,
          meta: 1,
          amount: 1,
          ts: 1,
          name: 1,
          choice: 2,
          info: 1,
          'info.city': 1,
          code: 1
        },
        unions: {choice: {'0': 1, '1': 1}},
        changed: {name: 1},
        errors: [
          {class: '$ZodAsyncError', cause: 'checkThrew', attribute: 'code', rows: 1},
          {class: 'MarshallError', cause: 'unreadableNumber', attribute: '<undeclared>', rows: 1},
          {class: 'MarshallError', cause: 'unreadableNumber', attribute: 'amount', rows: 1},
          {class: 'RangeError', cause: 'checkThrew', attribute: 'ts', rows: 1}
        ]
      }
    ]);
    expect(output).toContain('late rejections of async checks: 2');
    for (const text of [json, output]) {
      expect(text).not.toMatch(/secret/i);
      expect(text).not.toContain('12345678901234567890');
      expect(text).not.toContain('99999999999');
    }
  });

  it('fails on a model whose table is missing, naming only the error class', async () => {
    const {status, output} = await audit('audit-missing.ts');
    expect(status).toBe(1);
    expect(JSON.parse(readFileSync(OUTPUT, 'utf8'))[0].error).toBe('ResourceNotFoundException');
    expect(output).toContain('read 0 of 1 models');
  });

  it('fails on a models module with no model', async () => {
    const {status, output} = await audit('audit-empty.ts');
    expect(status).toBe(1);
    expect(output).toContain('read 0 of 0 models');
  });
});
