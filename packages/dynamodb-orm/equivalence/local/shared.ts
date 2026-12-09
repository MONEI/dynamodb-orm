// Local mode: the helpers of every local-mode script. A leaf: it imports nothing at run time, so audit.ts loads no
// DynamoDB Local harness.
import type {AttributeValue} from '@aws-sdk/client-dynamodb';

// Kept from load time: audit.ts mutes the console and both streams while the codebase runs.
const writeOut = process.stdout.write.bind(process.stdout);
const writeErr = process.stderr.write.bind(process.stderr);
// The pnpm script that runs this file: `equivalence:local` runs run.ts.
const file = /([\w-]+)\.[cm]?[jt]s$/.exec(process.argv[1] ?? '')?.[1];
const SCRIPT = `equivalence:${file === 'run' ? 'local' : file}`;

export function print(line: string): void {
  writeOut(`${line}\n`);
}

export function fail(message: string): never {
  writeErr(`${SCRIPT}: ${message}\n`);
  process.exit(1);
}

export const required = (name: string): string => process.env[name] ?? fail(`set ${name}`);

export const isLibModel = (v: any): boolean =>
  typeof v === 'function' && typeof v.tableName === 'string' && typeof v.fromStored === 'function';

/** Whether a stored item holds the dot path `path`. */
export function isPresent(item: Record<string, AttributeValue>, path: string): boolean {
  let value: AttributeValue | undefined = {M: item};
  for (const seg of path.split('.')) value = value?.M?.[seg];
  return value !== undefined;
}
