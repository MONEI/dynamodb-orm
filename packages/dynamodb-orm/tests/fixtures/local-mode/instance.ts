// The old side's dynamoose instance of the local-mode fixture: dynamoose 4.2.0, its tables prefixed as run.ts sets
// PROJECT and STAGE, never created by dynamoose. FIXTURE_INSTANCE_ENDPOINT gives it a client with other credentials
// on that endpoint.
import {createRequire} from 'node:module';

export const dynamoose: typeof import('dynamoose') = createRequire(import.meta.url)('dynamoose');
dynamoose.Table.defaults.set({
  prefix: `${process.env.PROJECT}-${process.env.STAGE}-`,
  create: false,
  waitForActive: false
});
if (process.env.FIXTURE_INSTANCE_ENDPOINT)
  dynamoose.aws.ddb.set(
    new dynamoose.aws.ddb.DynamoDB({
      endpoint: process.env.FIXTURE_INSTANCE_ENDPOINT,
      region: 'local',
      credentials: {accessKeyId: 'real', secretAccessKey: 'real'}
    })
  );
