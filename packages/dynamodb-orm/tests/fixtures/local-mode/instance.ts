// The old side's dynamoose instance of the local-mode fixture: dynamoose 4.2.0, its tables prefixed as run.ts sets
// PROJECT and STAGE, never created by dynamoose.
import {createRequire} from 'node:module';

export const dynamoose: typeof import('dynamoose') = createRequire(import.meta.url)('dynamoose');
dynamoose.Table.defaults.set({
  prefix: `${process.env.PROJECT}-${process.env.STAGE}-`,
  create: false,
  waitForActive: false
});
