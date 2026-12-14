const assert = require('assert');
const fs = require('fs');
const path = require('path');
const config = require('../../config.js');
const EsDataModel = require('../../lib/es-model.js');

describe('lib/es-model.js', () => {
  let model;

  beforeEach(() => {
    model = new EsDataModel('item');
    model.schema = {properties: {name: {type: 'text'}}};
  });

  it('names indexes <model>-<version>', () => {
    assert.equal(model.getIndexName('2.0.0'), 'item-2.0.0');
  });

  it('reads the ES_SCHEMA_VERSION index, not an alias', () => {
    assert.equal(model.readIndex, `item-${config.elasticsearch.schemaVersion}`);
    assert.equal(model.writeIndexAlias, 'item-write');
  });

  it('creates the initial index on the models/version.txt version', () => {
    let indexConfig = model.getDefaultIndexConfig();
    let version = fs.readFileSync(path.join(__dirname, '../../models/version.txt'), 'utf8').trim();
    assert.equal(indexConfig.index, `item-${version}`);
    assert.deepEqual(indexConfig.body.mappings, model.schema);
  });

  it('stamps the version into the index body', () => {
    let body = model.getIndexBody();
    assert.equal(body.mappings._meta.version, config.elasticsearch.currentSchemaVersion);
    assert.deepEqual(body.mappings.properties, model.schema.properties);
    assert.ok(body.settings.analysis);
  });

  it('includes subclass analysis settings', () => {
    let items = require('../../models/item/model.js');
    assert.ok(items.getIndexBody().settings.analysis.normalizer.lowercase_remove_punctuation_normalizer);
  });
});
