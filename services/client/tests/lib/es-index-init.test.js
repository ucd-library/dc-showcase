const assert = require('assert');
const client = require('../../lib/es-client.js');
const EsDataModel = require('../../lib/es-model.js');
const esIndexInit = require('../../lib/es-index-init.js');

/**
 * @description build a fake ES alias state on the shared client: which
 * aliases exist and which indices each one resolves to.
 *
 * @param {Object} aliases alias name -> array of index names
 *
 * @returns {Object} record of putAlias calls made against the fake
 */
function fakeAliases(aliases) {
  let calls = {putAlias: []};
  client.indices.existsAlias = async ({name}) => !!aliases[name];
  client.indices.getAlias = async ({name}) => {
    let info = {};
    for( let index of aliases[name] || [] ) info[index] = {aliases: {[name]: {}}};
    return info;
  };
  client.indices.putAlias = async (req) => calls.putAlias.push(req);
  return calls;
}

describe('lib/es-index-init.js', () => {
  let original, registry;

  beforeEach(() => {
    original = {
      existsAlias: client.indices.existsAlias,
      getAlias: client.indices.getAlias,
      putAlias: client.indices.putAlias
    };
    registry = {collection: {model: new EsDataModel('collection')}};
  });

  afterEach(() => {
    client.indices.existsAlias = original.existsAlias;
    client.indices.getAlias = original.getAlias;
    client.indices.putAlias = original.putAlias;
  });

  describe('verifyEsIndices', () => {
    it('passes when both aliases resolve to one index', async () => {
      fakeAliases({'collection-read': ['collection-1'], 'collection-write': ['collection-1']});
      await esIndexInit.verifyEsIndices(registry);
    });

    it('throws when an alias is missing', async () => {
      fakeAliases({'collection-read': ['collection-1']});
      await assert.rejects(esIndexInit.verifyEsIndices(registry), /missing alias\(es\) collection-write.*init job/);
    });

    it('throws when the write alias resolves to more than one index', async () => {
      fakeAliases({
        'collection-read': ['collection-1', 'collection-2'],
        'collection-write': ['collection-1', 'collection-2']
      });
      await assert.rejects(esIndexInit.verifyEsIndices(registry), /points at 2 indices/);
    });
  });

  describe('ensureModelIndices (partial state)', () => {
    it('adds the missing alias to the single existing index', async () => {
      let calls = fakeAliases({'collection-read': ['collection-1']});
      await esIndexInit.ensureModelIndices(registry.collection.model);
      assert.deepEqual(calls.putAlias, [{index: 'collection-1', name: 'collection-write'}]);
    });

    it('refuses to add the missing alias to multiple indices', async () => {
      let calls = fakeAliases({'collection-read': ['collection-1', 'collection-2']});
      await assert.rejects(esIndexInit.ensureModelIndices(registry.collection.model), /multiple indices/);
      assert.equal(calls.putAlias.length, 0);
    });
  });

  describe('index templates', () => {
    let saved;

    beforeEach(() => {
      saved = {
        putIndexTemplate: client.indices.putIndexTemplate,
        existsIndexTemplate: client.indices.existsIndexTemplate,
        create: client.indices.create,
        updateAliases: client.indices.updateAliases
      };
      registry.collection.model.schema = {properties: {name: {type: 'keyword'}}};
    });

    afterEach(() => Object.assign(client.indices, saved));

    it('puts a <model>-* template before creating the initial index', async () => {
      let calls = [];
      fakeAliases({});
      client.indices.putIndexTemplate = async (req) => calls.push(['template', req]);
      client.indices.create = async (req) => calls.push(['create', req]);
      client.indices.updateAliases = async (req) => calls.push(['aliases', req]);

      await esIndexInit.ensureEsIndices(registry);

      assert.deepEqual(calls.map(c => c[0]), ['template', 'create', 'aliases']);
      let template = calls[0][1];
      assert.equal(template.name, 'collection');
      assert.deepEqual(template.index_patterns, ['collection-*']);
      assert.deepEqual(template.template.mappings, registry.collection.model.schema);
      assert.ok(template.template.settings.analysis);

      let create = calls[1][1];
      assert.equal(create.index, 'collection-1.0.0');
      assert.equal(create.body.mappings._meta.version, '1.0.0');
      assert.deepEqual(calls[2][1].body.actions.map(a => a.add.alias), ['collection-read', 'collection-write']);
    });

    it('updates templates even when aliases already exist', async () => {
      let templates = [];
      fakeAliases({'collection-read': ['collection-1.0.0'], 'collection-write': ['collection-1.0.0']});
      client.indices.putIndexTemplate = async (req) => templates.push(req.name);
      client.indices.create = async () => assert.fail('should not create');

      await esIndexInit.ensureEsIndices(registry);

      assert.deepEqual(templates, ['collection']);
    });

    it('verify warns about a missing template without changing anything', async () => {
      fakeAliases({'collection-read': ['collection-1.0.0'], 'collection-write': ['collection-1.0.0']});
      client.indices.existsIndexTemplate = async () => false;
      client.indices.putIndexTemplate = async () => assert.fail('should not put');

      assert.deepEqual(await esIndexInit.checkIndexTemplates([registry.collection.model]), ['collection']);
      await esIndexInit.verifyEsIndices(registry);
    });
  });
});
