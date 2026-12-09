// The dynamoose 4.2.0 model of the local-mode fixture's notes table.
// FIXTURE_INJECT=keySet gives the hash key a set modifier that drops dashes, as a key normalizer does.
import {dynamoose} from './instance.js';
import {inject} from './schemas.js';

export const Notes = dynamoose.model(
  'notes',
  new dynamoose.Schema({
    id: {
      type: String,
      hashKey: true,
      ...(inject === 'keySet' && {set: (v: unknown) => String(v).replaceAll('-', '')})
    },
    title: String,
    count: Number,
    tags: {type: Set, schema: [String]},
    owner: {type: String, index: {name: 'byOwner'}}
  })
);
