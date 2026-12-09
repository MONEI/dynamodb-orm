import dynamoose from '@acme/dynamoose';

// A schema declared in a for initializer has no variable statement to hold its options.
for (const schema = new dynamoose.Schema({id: {type: String, hashKey: true}}); ; ) {
  void schema;
  break;
}
