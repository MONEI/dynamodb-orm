// Local mode, step 2: samples raw items from the tables `run.ts` listed in the manifest, in its own
// process with the caller's read-only credentials of a non-production account. It sends Scan only, and loads no
// codebase. It refuses a manifest of stage prod, or one that names a prod table, before any AWS call.
//
//   EQUIVALENCE_ACCOUNT=<the AWS account id the credentials must belong to>  [SAMPLE_SIZE=20]
//   pnpm equivalence:sample [manifest file]
//
// With a manifest file (a `manifest-<file>.json` that run.ts wrote), it writes `samples-<file>.json`. A table it cannot
// read exits 1, after it writes the samples of the others.
import {
  type AttributeValue,
  DynamoDBClient,
  ScanCommand,
  type ScanCommandInput
} from '@aws-sdk/client-dynamodb';
import {readFileSync, writeFileSync} from 'node:fs';
import {basename, dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {checkAccount} from './account.js';
import {fail, isPresent, segmentsOf} from './shared.js';

type StoredItem = Record<string, AttributeValue>;
const OUT = resolve(dirname(fileURLToPath(import.meta.url)), '../../.equivalence-local');
const SIZE = Number(process.env.SAMPLE_SIZE ?? 20);
if (!Number.isSafeInteger(SIZE) || SIZE < 1) fail('SAMPLE_SIZE must be a positive integer');
// Pages read per path that the first sample does not show; each page holds up to 100 items.
const PAGES = 5;
const MANIFEST_ARG = process.argv[2];
const MANIFEST = MANIFEST_ARG ? resolve(MANIFEST_ARG) : join(OUT, 'manifest.json');
const RUN = MANIFEST_ARG
  ? basename(MANIFEST_ARG)
      .replace(/^manifest/, '')
      .replace(/\.json$/, '')
  : '';

const manifest: {stage?: string; models?: Array<{name: string; table: string; paths: string[]}>} =
  JSON.parse(readFileSync(MANIFEST, 'utf8'));
if (typeof manifest.stage !== 'string' || !Array.isArray(manifest.models))
  fail('the manifest has no stage or no models: run run.ts again');
if (manifest.stage.toLowerCase() === 'prod') fail('the manifest is of stage prod');
// `prod` as a whole word of a table name: the prefix of a prod stage.
const prodTable = manifest.models.find((m) => /(^|[^a-z0-9])prod([^a-z0-9]|$)/i.test(m.table));
if (prodTable) fail(`the manifest names a prod table (${prodTable.table})`);

await checkAccount(fail);
const client = new DynamoDBClient({});

async function scan(
  input: ScanCommandInput,
  pages: number,
  want: number,
  keep: (item: StoredItem) => boolean = () => true
): Promise<StoredItem[]> {
  const items: StoredItem[] = [];
  let ExclusiveStartKey: StoredItem | undefined;
  for (let page = 0; page < pages && items.length < want; page++) {
    const out = await client.send(
      new ScanCommand({...input, ...(ExclusiveStartKey && {ExclusiveStartKey})})
    );
    items.push(...(out.Items ?? []).filter(keep));
    if (!(ExclusiveStartKey = out.LastEvaluatedKey)) break;
  }
  return items.slice(0, want);
}

const samples: Record<string, StoredItem[]> = {};
let notSampled = 0;
for (const {name, table, paths} of manifest.models) {
  try {
    // Pages until SAMPLE_SIZE items or the table's end.
    const items = await scan({TableName: table, Limit: SIZE}, Infinity, SIZE);
    for (const path of paths.filter((p) => !items.some((i) => isPresent(i, p)))) {
      // A filter cannot test every list element: it tests the path up to the first `[]`, and the scan keeps the
      // items that hold the whole path.
      const segments = segmentsOf(path);
      const list = segments.indexOf('[]');
      const names = Object.fromEntries(
        (list === -1 ? segments : segments.slice(0, list)).map((s, i) => [`#p${i}`, s])
      );
      const found = await scan(
        {
          TableName: table,
          Limit: 100,
          FilterExpression: `attribute_exists(${Object.keys(names).join('.')})`,
          ExpressionAttributeNames: names
        },
        PAGES,
        2,
        (item) => isPresent(item, path)
      );
      items.push(
        ...found.filter((f) => !items.some((i) => JSON.stringify(i) === JSON.stringify(f)))
      );
    }
    samples[name] = items;
    console.log(`${table}: ${items.length} rows`);
  } catch (error) {
    notSampled++;
    console.log(`${table}: not sampled (${error instanceof Error ? error.name : String(error)})`);
  }
}
client.destroy();
// B and BS as base64, as DynamoDB JSON writes them.
writeFileSync(
  join(OUT, `samples${RUN}.json`),
  JSON.stringify(samples, (_, v) =>
    v instanceof Uint8Array ? Buffer.from(v).toString('base64') : v
  )
);
if (notSampled > 0) fail(`${notSampled} tables not sampled`);
