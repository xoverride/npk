'use strict';

// DynamoDB-backed cache: a single item with pk = "catalog". The aws-sdk is
// required lazily so unit tests that inject a fake store never load it.

const PK = 'catalog';

let db;
function client() {
  if (!db) {
    const aws = require('aws-sdk');
    db = new aws.DynamoDB({ apiVersion: '2012-08-10' });
  }
  return db;
}

async function getCatalog() {
  const res = await client().getItem({
    TableName: process.env.catalogTable,
    Key: { pk: { S: PK } },
  }).promise();
  if (!res.Item || !res.Item.value) return null;
  return JSON.parse(res.Item.value.S);
}

async function putCatalog(catalog) {
  const value = Object.assign({}, catalog, { lastRefreshed: Math.floor(Date.now() / 1000) });
  await client().putItem({
    TableName: process.env.catalogTable,
    Item: { pk: { S: PK }, value: { S: JSON.stringify(value) } },
  }).promise();
}

module.exports = { getCatalog, putCatalog };
