const assert = require('assert');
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

  it('creates the initial index on the configured initial version', () => {
    let config = model.getDefaultIndexConfig();
    assert.equal(config.index, 'item-1.0.0');
    assert.deepEqual(config.body.mappings, model.schema);
  });

  it('builds a template for every <model>-* index from the index config', () => {
    let template = model.getIndexTemplate();
    let config = model.getDefaultIndexConfig();

    assert.equal(template.name, 'item');
    assert.deepEqual(template.index_patterns, ['item-*']);
    assert.deepEqual(template.template, {settings: config.body.settings, mappings: config.body.mappings});
    assert.equal(template.template.mappings._meta, undefined);
  });

  it('includes subclass analysis settings', () => {
    let items = require('../../models/item/model.js');
    let template = items.getIndexTemplate();
    assert.ok(template.template.settings.analysis.normalizer.lowercase_remove_punctuation_normalizer);
  });
});
