import {type AttributeValue, PutItemCommand, ScanCommand} from '@aws-sdk/client-dynamodb';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {createTable, deleteTable, LOCAL, localClient} from './setup.js';

// equivalence/local/sample.ts end to end: DynamoDB Local for the tables, a stub on 127.0.0.1 for the STS account
// check, and a preload that refuses any connection off this machine.
const PKG = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURE = join(PKG, 'tests/fixtures/local-mode');
const OUT = join(PKG, '.equivalence-local');
const TMP = mkdtempSync(join(tmpdir(), 'sample-'));
const ACCOUNT = '000000000000';
const PREFIX = `sample${process.pid}-dev-`;
const [MANY, PATHS, ABSENT] = ['many', 'paths', 'absent'].map((t) => `${PREFIX}${t}`) as [
  string,
  string,
  string
];
const SIZE = 4;
const client = localClient();
let sts: Server;
const written: string[] = [];

type StoredItem = Record<string, AttributeValue>;
const PATH_ROWS: StoredItem[] = [
  ...Array.from({length: 20}, (_, n) => ({id: {S: `p${String(n).padStart(2, '0')}`}})),
  {id: {S: 'z-flat'}, tags: {SS: ['a']}},
  // The Set path in the second list element only.
  {id: {S: 'hit-list'}, lines: {L: [{M: {}}, {M: {codes: {SS: ['c']}}}]}},
  // The list without the Set path: a filter on the list alone finds it.
  {id: {S: 'decoy'}, lines: {L: [{M: {other: {S: 'x'}}}]}}
];

async function sample(name: string, models: Array<{name: string; table: string; paths: string[]}>) {
  const manifest = join(TMP, `manifest-${name}-${process.pid}.json`);
  writeFileSync(manifest, JSON.stringify({stage: 'dev', models}));
  written.push(`samples-${name}-${process.pid}.json`);
  const env: Record<string, string> = {
    PATH: process.env.PATH!,
    AWS_ACCESS_KEY_ID: 'local',
    AWS_SECRET_ACCESS_KEY: 'local',
    AWS_REGION: 'local',
    AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
    AWS_CONFIG_FILE: '/dev/null',
    AWS_ENDPOINT_URL_DYNAMODB: LOCAL.endpoint,
    AWS_ENDPOINT_URL_STS: `http://127.0.0.1:${(sts.address() as AddressInfo).port}`,
    EQUIVALENCE_ACCOUNT: ACCOUNT,
    SAMPLE_SIZE: String(SIZE)
  };
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--import',
      join(FIXTURE, 'loopback-only.ts'),
      'equivalence/local/sample.ts',
      manifest
    ],
    {cwd: PKG, env}
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => (stdout += d));
  child.stderr.on('data', (d) => (stderr += d));
  const [status] = await once(child, 'close');
  return {status, stdout, stderr};
}

const samplesOf = (name: string): Record<string, StoredItem[]> =>
  JSON.parse(readFileSync(join(OUT, `samples-${name}-${process.pid}.json`), 'utf8'));
const ids = (items: StoredItem[]) => items.map((i) => i.id!.S ?? i.id!.N);

beforeAll(async () => {
  sts = createServer((req, res) => {
    req.resume();
    res.setHeader('content-type', 'text/xml');
    res.end(
      `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>arn:aws:iam::${ACCOUNT}:user/sample</Arn><UserId>SAMPLE</UserId><Account>${ACCOUNT}</Account></GetCallerIdentityResult><ResponseMetadata><RequestId>1</RequestId></ResponseMetadata></GetCallerIdentityResponse>`
    );
  });
  sts.listen(0, '127.0.0.1');
  await once(sts, 'listening');
  for (const [TableName, type] of [
    [MANY, 'N'],
    [PATHS, 'S']
  ] as const)
    await createTable(client, {
      TableName,
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [{AttributeName: 'id', KeyType: 'HASH'}],
      AttributeDefinitions: [{AttributeName: 'id', AttributeType: type}]
    });
  // A Scan page stops past 1 MB: three items of 390 KB fill it, the fourth is on page two.
  for (const id of ['1', '2', '3', '4'])
    await client.send(
      new PutItemCommand({TableName: MANY, Item: {id: {N: id}, blob: {S: 'b'.repeat(390_000)}}})
    );
  for (const Item of PATH_ROWS) await client.send(new PutItemCommand({TableName: PATHS, Item}));
});

afterAll(async () => {
  for (const f of written) rmSync(join(OUT, f), {force: true});
  rmSync(TMP, {recursive: true, force: true});
  for (const t of [MANY, PATHS]) await deleteTable(client, t);
  client.destroy();
  sts.close();
});

describe('equivalence/local/sample.ts', {timeout: 60_000}, () => {
  it('pages to SAMPLE_SIZE, and adds the rows that only the path follow-up finds', async () => {
    // Preconditions: the first page of MANY stops before SAMPLE_SIZE items, and the first SAMPLE_SIZE items of PATHS
    // hold no row with a path.
    const many = await client.send(new ScanCommand({TableName: MANY, Limit: SIZE}));
    expect([many.Items?.length, many.LastEvaluatedKey !== undefined]).toStrictEqual([3, true]);
    const first = await client.send(new ScanCommand({TableName: PATHS, Limit: SIZE}));
    expect(ids(first.Items!).filter((id) => !id!.startsWith('p'))).toStrictEqual([]);

    const {status, stdout, stderr} = await sample('ok', [
      {name: 'many', table: MANY, paths: []},
      {name: 'paths', table: PATHS, paths: ['tags', 'lines[].codes']}
    ]);
    expect([status, stderr]).toStrictEqual([0, '']);
    expect(stdout).toBe(`${MANY}: 4 rows\n${PATHS}: 6 rows\n`);
    const samples = samplesOf('ok');
    expect(ids(samples.many!).sort()).toStrictEqual(['1', '2', '3', '4']);
    expect(ids(samples.paths!).slice(SIZE)).toStrictEqual(['z-flat', 'hit-list']);
  });

  it('exits 1 when a table cannot be sampled', async () => {
    const {status, stdout, stderr} = await sample('absent', [
      {name: 'absent', table: ABSENT, paths: []}
    ]);
    expect([status, stdout, stderr]).toStrictEqual([
      1,
      `${ABSENT}: not sampled (ResourceNotFoundException)\n`,
      'equivalence:sample: 1 tables not sampled\n'
    ]);
  });
});
