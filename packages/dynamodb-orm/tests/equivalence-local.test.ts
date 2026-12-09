import {spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {afterAll, describe, expect, it} from 'vitest';

// The stage guards of the local-mode scripts, each in its own process with every network connection blocked.
const PKG = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TMP = mkdtempSync(join(tmpdir(), 'local-guards-'));

function script(file: string, args: string[], env: Record<string, string>) {
  return spawnSync(
    process.execPath,
    ['--import', 'tsx', '--import', join(PKG, 'tests/setup/block-network.ts'), file, ...args],
    {cwd: PKG, encoding: 'utf8', env: {PATH: process.env.PATH!, ...env}}
  );
}

afterAll(() => rmSync(TMP, {recursive: true, force: true}));

describe('local-mode stage guards', {timeout: 30_000}, () => {
  it('run.ts refuses the prod stage', () => {
    const r = script('equivalence/local/run.ts', [], {EQUIVALENCE_STAGE: 'prod'});
    expect([r.status, r.stderr.trim()]).toStrictEqual([
      1,
      'equivalence:local: EQUIVALENCE_STAGE=prod is refused: sample a non-production stage'
    ]);
  });

  it.each([
    ['of stage prod', {stage: 'prod', models: []}, 'the manifest is of stage prod'],
    [
      'naming a prod table',
      {stage: 'dev', models: [{name: 'a', table: 'app-prod-items', paths: []}]},
      'the manifest names a prod table (app-prod-items)'
    ]
  ])('sample.ts stops on a manifest %s before any AWS call', (_, manifest, message) => {
    const file = join(TMP, 'manifest-guard.json');
    writeFileSync(file, JSON.stringify(manifest));
    const r = script('equivalence/local/sample.ts', [file], {EQUIVALENCE_ACCOUNT: '000000000000'});
    expect([r.status, r.stderr.trim()]).toStrictEqual([1, `equivalence:sample: ${message}`]);
  });
});
