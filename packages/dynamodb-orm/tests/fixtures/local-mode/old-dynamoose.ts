// The dynamoose 4.2.0 model of the local-mode fixture's notes table.
import {dynamoose} from './instance.js';

export const Notes = dynamoose.model(
  'notes',
  new dynamoose.Schema({
    id: {type: String, hashKey: true},
    title: String,
    count: Number,
    tags: {type: Set, schema: [String]},
    owner: {type: String, index: {name: 'byOwner'}}
  })
);
