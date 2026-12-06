'use strict';

// DynamoDB-backed cache: a single item with pk = "catalog". The aws-sdk is
// required lazily so unit tests that inject a fake store/client never load it.

const PK = 'catalog';

function createStore(getClient) {
  return {
    async getCatalog() {
      const res = await getClient().getItem({
        TableName: process.env.catalogTable,
        Key: { pk: { S: PK } },
      }).promise();
      if (!res.Item || !res.Item.value) return null;
      return JSON.parse(res.Item.value.S);
    },

    // Returns the stored value, including the lastRefreshed stamp.
    async putCatalog(catalog) {
      const value = Object.assign({}, catalog, { lastRefreshed: Math.floor(Date.now() / 1000) });
      await getClient().putItem({
        TableName: process.env.catalogTable,
        Item: { pk: { S: PK }, value: { S: JSON.stringify(value) } },
      }).promise();
      return value;
    },
  };
}

let db;
function defaultClient() {
  if (!db) {
    const aws = require('aws-sdk');
    db = new aws.DynamoDB({ apiVersion: '2012-08-10' });
  }
  return db;
}

const defaultStore = createStore(defaultClient);

module.exports = {
  getCatalog: defaultStore.getCatalog,
  putCatalog: defaultStore.putCatalog,
  createStore,
};
