// The same module after the migration: it re-exports dynamodb-orm.
export * from '@monei-js/dynamodb-orm';
export const nowUnix = (): number => Math.floor(Date.now() / 1000);
export type WithDelete<M> = M;
export type Saved<T> = T;
export type Projected<T> = T;
