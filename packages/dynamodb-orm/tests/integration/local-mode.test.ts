import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {afterAll, describe, expect, it} from 'vitest';
import {LOCAL} from './setup.js';

// equivalence/local/run.ts end to end on DynamoDB Local, on the synthetic fixture in tests/fixtures/local-mode: a
// dynamoose 4.2.0 model and two models of this lib on the old side, this lib's models on the other.
const PKG = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURE = join(PKG, 'tests/fixtures/local-mode');
const OUT = join(PKG, '.equivalence-local');
const TMP = mkdtempSync(join(tmpdir(), 'local-mode-'));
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
      kind: {S: 'a'}
    },
    {id: {S: 'd2'}, title: {S: 'Two'}}
  ]
};
const REASONS = {
  empty: 'no row on the stage',
  'notes:owner': 'no row has an owner',
  'docs:remove:title:ValidationError': 'title is required'
};
writeFileSync(join(TMP, 'reasons.json'), JSON.stringify(REASONS));

interface Report {
  name: string;
  problems?: string[];
  refused?: Array<{step: string; path: string; kind: string; count: number; reason?: string}>;
  uncovered: Array<{path: string; reason?: string}>;
  [key: string]: unknown;
}

function run(
  name: string,
  env: Record<string, string> = {}
): {status: number | null; report: Report[]} {
  const file = `fixture-${process.pid}-${name}`;
  writeFileSync(join(TMP, `${file}.json`), JSON.stringify(SAMPLES));
  written.push(...['manifest', 'report'].map((k) => `${k}-${file}.json`), `summary-${file}.md`);
  const result = spawnSync(
    join(PKG, 'node_modules/.bin/tsx'),
    ['equivalence/local/run.ts', join(TMP, `${file}.json`)],
    {
      cwd: PKG,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH!,
        DYNAMODB_LOCAL_ENDPOINT: LOCAL.endpoint,
        EQUIVALENCE_MODELS: join(FIXTURE, 'old-models.ts'),
        EQUIVALENCE_LIB_MODELS: join(FIXTURE, 'lib-models.ts'),
        EQUIVALENCE_STEPS: join(FIXTURE, 'steps.ts'),
        EQUIVALENCE_INSTANCE: join(FIXTURE, 'instance.ts'),
        EQUIVALENCE_ORACLE: dirname(
          createRequire(import.meta.url).resolve('dynamoose/package.json')
        ),
        EQUIVALENCE_PROJECT: `fixture${process.pid}`,
        EQUIVALENCE_REASONS: join(TMP, 'reasons.json'),
        ...env
      }
    }
  );
  if (result.status !== 0 && result.status !== 1) throw new Error(result.stderr);
  return {
    status: result.status,
    report: JSON.parse(readFileSync(join(OUT, `report-${file}.json`), 'utf8'))
  };
}

const problemsOf = (report: Report[]) =>
  Object.fromEntries(report.map((r) => [r.name, r.problems ?? []]));

afterAll(() => {
  for (const f of written) rmSync(join(OUT, f), {force: true});
  rmSync(TMP, {recursive: true, force: true});
});

describe('equivalence/local/run.ts', {timeout: 60_000}, () => {
  it('passes when every gap has a reason, and reports the steps run per model and per consumer step', () => {
    const {status, report} = run('reasons');
    expect(status).toBe(0);
    expect(report).toStrictEqual([
      {
        name: 'docs',
        table: `fixture${process.pid}-dev-docs`,
        items: 2,
        uncovered: [],
        builtInSteps: 23,
        consumerSteps: 2,
        consumer: {rename: {ran: 2, compared: 2}},
        problems: [],
        refused: [
          {
            step: 'remove',
            path: 'title',
            kind: 'ValidationError',
            count: 2,
            reason: 'title is required'
          }
        ]
      },
      {
        name: 'empty',
        table: `fixture${process.pid}-dev-empty`,
        items: 0,
        uncovered: [],
        noSampleReason: 'no row on the stage'
      },
      {
        name: 'notes',
        table: `fixture${process.pid}-dev-notes`,
        items: 2,
        uncovered: [{path: 'owner', reason: 'no row has an owner'}],
        builtInSteps: 20,
        consumerSteps: 0,
        consumer: {rename: {ran: 0, compared: 0}},
        problems: [],
        refused: []
      }
    ]);
  });

  it('fails on a model with no sample, an uncovered path and a write both sides refuse, each without a reason', () => {
    writeFileSync(join(TMP, 'none.json'), '{}');
    const {status, report} = run('no-reasons', {EQUIVALENCE_REASONS: join(TMP, 'none.json')});
    expect(status).toBe(1);
    const byName = Object.fromEntries(report.map((r) => [r.name, r]));
    expect([
      byName.empty!.noSampleReason,
      byName.notes!.uncovered,
      byName.docs!.refused
    ]).toStrictEqual([
      undefined,
      [{path: 'owner'}],
      [{step: 'remove', path: 'title', kind: 'ValidationError', count: 2}]
    ]);
  });

  it('fails on a stored-byte difference in a nested update', () => {
    const {status, report} = run('nested', {FIXTURE_INJECT: 'nested'});
    expect(status).toBe(1);
    expect(problemsOf(report)).toStrictEqual({
      docs: ['item 0 › nestedUpdate meta.color › stored: $[0].meta.M.color.S: "red" vs "red-x"'],
      empty: [],
      notes: []
    });
  });

  it('fails when one side refuses to write back what the other side wrote back', () => {
    const {status, report} = run('cross', {FIXTURE_INJECT: 'cross'});
    expect(status).toBe(1);
    expect(problemsOf(report).docs).toStrictEqual([
      'item 0 › writeBack * › stored: $[0].kind.S: "a" vs "b"',
      'item 0 › crossWriteBack *: reject vs resolve (ValidationError)',
      'item 1 › writeBack * › stored: $[0].kind: present on one side only',
      'item 1 › crossWriteBack *: reject vs resolve (ValidationError)'
    ]);
  });

  it("fails on a stored-byte difference in a consumer step, run through the consumer's own method", () => {
    const {status, report} = run('consumer', {FIXTURE_INJECT: 'consumer'});
    expect(status).toBe(1);
    expect(problemsOf(report).docs).toStrictEqual([
      'item 0 › rename[0] * › stored: $[0].title.S: "renamed" vs "renamed-x"',
      'item 1 › rename[0] * › stored: $[0].title.S: "renamed" vs "renamed-x"'
    ]);
  });
});
