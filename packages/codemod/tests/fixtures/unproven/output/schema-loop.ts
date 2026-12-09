import dynamoose from '@acme/dynamoose';

// A schema declared in a for initializer has no variable statement to hold its options.
// TODO(dynamodb-orm): new Schema(): a schema declared in a for statement does not convert: declare it in a const statement
for (const schema = new dynamoose.Schema({id: {type: String, hashKey: true}}); ; ) {
  void schema;
  break;
}
