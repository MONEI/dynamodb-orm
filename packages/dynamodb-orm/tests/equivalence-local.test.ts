import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {afterAll, describe, expect, it} from 'vitest';

// The guards of the local-mode scripts that stop before any network call, each in its own process with every network
// connection blocked.
const PKG = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = join(PKG, 'tests/fixtures/local-mode');
const TMP = mkdtempSync(join(tmpdir(), 'local-guards-'));

function script(file: string, args: string[], env: Record<string, string>) {
  const r = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--import', join(PKG, 'tests/setup/block-network.ts'), file, ...args],
    {cwd: PKG, encoding: 'utf8', env: {PATH: process.env.PATH!, ...env}}
  );
  return [r.status, r.stderr.trim()];
}

function sample(manifest: unknown, env: Record<string, string> = {}) {
  const file = join(TMP, 'manifest-guard.json');
  writeFileSync(file, JSON.stringify(manifest));
  return script('equivalence/local/sample.ts', [file], {
    EQUIVALENCE_ACCOUNT: '000000000000',
    ...env
  });
}

afterAll(() => rmSync(TMP, {recursive: true, force: true}));

describe('local-mode guards', {timeout: 30_000}, () => {
  it.each(['prod', 'PROD'])('run.ts refuses the stage %s', (stage) => {
    expect(script('equivalence/local/run.ts', [], {EQUIVALENCE_STAGE: stage})).toStrictEqual([
      1,
      'equivalence:local: EQUIVALENCE_STAGE=prod is refused: sample a non-production stage'
    ]);
  });

  it.each(['http://localhost.example:1', 'http://127.0.0.1@host'])(
    'run.ts refuses the endpoint %s',
    (endpoint) => {
      expect(
        script('equivalence/local/run.ts', [], {DYNAMODB_LOCAL_ENDPOINT: endpoint})
      ).toStrictEqual([1, `equivalence:local: ${endpoint} is not a local endpoint`]);
    }
  );

  it("run.ts refuses an EQUIVALENCE_ORACLE that is not the instance's dynamoose package", () => {
    const other = join(TMP, 'other-dynamoose');
    mkdirSync(other, {recursive: true});
    writeFileSync(join(other, 'package.json'), '{"name": "other", "main": "index.js"}');
    writeFileSync(join(other, 'index.js'), 'exports.Schema = function Schema() {};');
    expect(
      script('equivalence/local/run.ts', [], {
        EQUIVALENCE_PROJECT: 'guard',
        EQUIVALENCE_INSTANCE: join(FIXTURE, 'instance.ts'),
        EQUIVALENCE_ORACLE: other
      })
    ).toStrictEqual([
      1,
      "equivalence:local: EQUIVALENCE_ORACLE is not the dynamoose package the codebase's instance comes from"
    ]);
    // The real package passes this guard, so the test above fails on the guard alone.
    const [, stderr] = script('equivalence/local/run.ts', [], {
      EQUIVALENCE_PROJECT: 'guard',
      EQUIVALENCE_INSTANCE: join(FIXTURE, 'instance.ts'),
      EQUIVALENCE_ORACLE: dirname(createRequire(import.meta.url).resolve('dynamoose/package.json'))
    });
    expect(stderr).not.toContain('EQUIVALENCE_ORACLE');
  });

  it.each([
    ['of stage prod', {stage: 'prod', models: []}, 'the manifest is of stage prod'],
    ['of stage PROD', {stage: 'PROD', models: []}, 'the manifest is of stage prod'],
    [
      'naming a prod table',
      {stage: 'dev', models: [{name: 'a', table: 'app-prod-items', paths: []}]},
      'the manifest names a prod table (app-prod-items)'
    ],
    [
      'naming a PROD table',
      {stage: 'dev', models: [{name: 'a', table: 'app-PROD-items', paths: []}]},
      'the manifest names a prod table (app-PROD-items)'
    ],
    ['with no stage', {models: []}, 'the manifest has no stage or no models: run run.ts again']
  ])('sample.ts stops on a manifest %s before any AWS call', (_, manifest, message) => {
    expect(sample(manifest)).toStrictEqual([1, `equivalence:sample: ${message}`]);
  });

  it('sample.ts takes a table name that holds `prod` inside a word', () => {
    // The next guard, the account check, stops it before any AWS call.
    expect(
      sample(
        {stage: 'dev', models: [{name: 'a', table: 'app-products', paths: []}]},
        {EQUIVALENCE_ACCOUNT: ''}
      )
    ).toStrictEqual([
      1,
      'equivalence:sample: set EQUIVALENCE_ACCOUNT to the account the credentials must belong to'
    ]);
  });

  it.each(['0', '2.5'])('sample.ts refuses SAMPLE_SIZE=%s', (size) => {
    expect(sample({stage: 'dev', models: []}, {SAMPLE_SIZE: size})).toStrictEqual([
      1,
      'equivalence:sample: SAMPLE_SIZE must be a positive integer'
    ]);
  });
});
