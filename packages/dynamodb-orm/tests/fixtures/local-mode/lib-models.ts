// This lib's side of the local-mode fixture. FIXTURE_INJECT makes it differ in one place: see `injections`.
import {DynamoDBClient} from '@aws-sdk/client-dynamodb';
import {model} from '../../../src/index.js';
import {docsModel, emptyModel, inject, notesOptions, notesSchema, replace} from './schemas.js';

export const Notes = model('notes', notesSchema, notesOptions);
export const Docs = docsModel(
  inject === 'cross' ? ['a', 'b'] : ['a'],
  inject === 'consumer' ? 'renamed-x' : 'renamed',
  // DynamoDB Local keeps a database per key and region: this side reads another one.
  inject === 'foreign'
    ? new DynamoDBClient({
        endpoint: process.env.DYNAMODB_LOCAL_ENDPOINT,
        region: 'foreign',
        credentials: {accessKeyId: 'local', secretAccessKey: 'local'}
      })
    : undefined
);
export const Empty = emptyModel();

const injections: Record<string, () => void> = {
  // A nested update stores another value.
  nested: () =>
    replace(
      Docs,
      'update',
      (update) => (key, changes: Record<string, unknown>, options) =>
        update(
          key,
          Object.fromEntries(
            Object.entries(changes).map(([k, v]) => [
              k,
              k.includes('.') && typeof v === 'string' ? `${v}-x` : v
            ])
          ),
          options
        )
    ),
  // The write-back stores another kind, which the old side refuses to write back.
  cross: () =>
    replace(Docs, 'create', (create) => (item, options) => create({...item, kind: 'b'}, options)),
  // An update ignores its condition.
  condition: () =>
    replace(
      Docs,
      'update',
      (update) => (key, changes, options) =>
        update(key, changes, {...options, condition: undefined})
    ),
  // A read returns one more attribute; it is never stored.
  read: () =>
    replace(Docs, 'get', (get) => async (...args) => {
      const item = await get(...args);
      return item && {...item, injected: 1};
    }),
  // The removal of `title` writes `code`, then rejects as the old side does.
  bothReject: () =>
    replace(Docs, 'update', (update) => async (key, changes, options) => {
      if (changes.$REMOVE?.includes('title')) await update(key, {code: 'written'}, options);
      return update(key, changes, options);
    }),
  // The removal of `code` throws a built-in JS error.
  typeError: () =>
    replace(Docs, 'update', (update) => (key, changes, options) => {
      if (changes.$REMOVE?.includes('code')) throw new TypeError('injected');
      return update(key, changes, options);
    })
};
if (inject) injections[inject]?.();
