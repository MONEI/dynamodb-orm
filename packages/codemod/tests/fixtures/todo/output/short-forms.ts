import dynamoose, {model as dynamooseModel2, logger, Schema} from '@acme/dynamoose';
import {model} from '@monei-js/dynamodb-orm';
import {z} from 'zod';
import {createOrderModel} from '#models';

// The only uses of an import that stays.
// TODO(dynamodb-orm): unknown dynamoose use: dynamoose.logger
export const tools = {logger};
// The first model() converts and the second does not: the dynamoose import that stays takes a
// name that is nowhere in the file.
export const PlainModel = model('plain', z.object({
  id: z.string()
}), {hashKey: 'id'});
// TODO(dynamodb-orm): model(): 'at' has a set modifier, which has no dynamodb-orm equivalent
export const SetModel = dynamooseModel2('set', new Schema({id: String, at: {type: String, set: (v) => v}}));
// TODO(dynamodb-orm): dynamoose.model: define the model with model(name, schema, options)
export const factories = (dynamooseModel: unknown) => ({dynamooseModel, model: dynamooseModel2});

export const ShortModel = createOrderModel().extend({
  // TODO(dynamodb-orm): unknown dynamoose use: dynamoose.logger
  logger,
  // TODO(dynamodb-orm): dynamoose.model: define the model with model(name, schema, options)
  make: dynamooseModel2
});

export const EarlyModel = createOrderModel();
export const early = {EarlyModel};
// TODO(dynamodb-orm): methods.set: EarlyModel is read at module load before this call, so the methods cannot move to its declaration
EarlyModel.methods.set('one', () => 1);

// TODO(dynamodb-orm): new Schema(): sharedSchema is used other than as model()'s schema: sharedSchema
const sharedSchema = new dynamoose.Schema({id: String});
// TODO(dynamodb-orm): model(): its schema does not convert
export const SharedModel = dynamoose.model('shared', sharedSchema);
export const schemas = {sharedSchema};
