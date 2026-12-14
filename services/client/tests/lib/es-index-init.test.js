const assert = require('assert');
const client = require('../../lib/es-client.js');
const config = require('../../config.js');
const EsDataModel = require('../../lib/es-model.js');
const esIndexInit = require('../../lib/es-index-init.js');

/**
 * @description Fake the ES indexes and aliases on the shared client.
 *
 * @param {Object} state {indexes: [names], aliases: {alias: [indexes]}}
 *
 * @returns {Object} record of create/putAlias calls
 */
function fakeEs(state) {
  let calls = {create: [], putAlias: []};
  let aliases = state.aliases || {};
  client.indices.exists = async ({index}) => (state.indexes || []).includes(index);
  client.indices.existsAlias = async ({name}) => !!aliases[name];
  client.indices.getAlias = async ({name}) => {
    let info = {};
    for( let index of aliases[name] || [] ) info[index] = {aliases: {[name]: {}}};
    return info;
  };
  client.indices.create = async (req) => calls.create.push(req);
  client.indices.putAlias = async (req) => calls.putAlias.push(req);
  return calls;
}

describe('lib/es-index-init.js', () => {
  let original, originalVersions, registry, model;

  beforeEach(() => {
    original = {...client.indices};
    originalVersions = {
      schemaVersion: config.elasticsearch.schemaVersion,
      currentSchemaVersion: config.elasticsearch.currentSchemaVersion
    };
    config.elasticsearch.schemaVersion = '1.0.0';
    config.elasticsearch.currentSchemaVersion = '1.0.0';
    model = new EsDataModel('collection');
    model.schema = {properties: {name: {type: 'keyword'}}};
    registry = {collection: {model}};
  });

  afterEach(() => {
    Object.assign(client.indices, original);
    Object.assign(config.elasticsearch, originalVersions);
  });

  describe('ensureEsIndices', () => {
    it('creates the current version index and write alias', async () => {
      config.elasticsearch.currentSchemaVersion = '1.2.0';
      let calls = fakeEs({});

      await esIndexInit.ensureEsIndices(registry);

      assert.equal(calls.create[0].index, 'collection-1.2.0');
      assert.equal(calls.create[0].body.mappings._meta.version, '1.2.0');
      assert.ok(calls.create[0].body.settings.analysis);
      assert.deepEqual(calls.putAlias, [{index: 'collection-1.2.0', name: 'collection-write'}]);
    });

    it('leaves an existing write alias alone', async () => {
      let calls = fakeEs({indexes: ['collection-1.0.0'], aliases: {'collection-write': ['collection-1.0.0']}});
      await esIndexInit.ensureEsIndices(registry);
      assert.equal(calls.create.length, 0);
      assert.equal(calls.putAlias.length, 0);
    });

    it('rejects a bad ES_SCHEMA_VERSION', async () => {
      config.elasticsearch.schemaVersion = 'latest';
      fakeEs({});
      await assert.rejects(esIndexInit.ensureEsIndices(registry), /must be x.y.z/);
    });
  });
});
