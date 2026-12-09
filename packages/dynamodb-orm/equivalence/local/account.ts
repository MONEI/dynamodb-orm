// Local mode only: the account check of the scripts that read real tables (sample.ts, audit.ts).
import {GetCallerIdentityCommand, STSClient} from '@aws-sdk/client-sts';

/** Stops unless the caller's credentials belong to `EQUIVALENCE_ACCOUNT`. */
export async function checkAccount(fail: (message: string) => never): Promise<void> {
  const account = process.env.EQUIVALENCE_ACCOUNT;
  if (!account) fail('set EQUIVALENCE_ACCOUNT to the account the credentials must belong to');
  const sts = new STSClient({});
  try {
    const {Account} = await sts.send(new GetCallerIdentityCommand({}));
    if (Account !== account) fail(`the credentials belong to account ${Account}, not ${account}`);
  } finally {
    sts.destroy();
  }
}
