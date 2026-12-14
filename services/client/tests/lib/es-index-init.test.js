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
  calls.count = [];
  client.count = async (req) => calls.count.push(req) && {count: state.stale || 0};
  return calls;
}

describe('lib/es-index-init.js', () => {
  let original, originalVersions, registry, model;

  let originalCount;

  beforeEach(() => {
    original = {...client.indices};
    originalCount = client.count;
    originalVersions = {
      schemaVersion: config.elasticsearch.schemaVersion,
      currentSchemaVersion: config.elasticsearch.currentSchemaVersion,
      maxStaleDocs: config.elasticsearch.maxStaleDocs
    };
    config.elasticsearch.schemaVersion = '1.0.0';
    config.elasticsearch.currentSchemaVersion = '1.0.0';
    model = new EsDataModel('collection');
    model.schema = {properties: {name: {type: 'keyword'}}};
    registry = {collection: {model}};
  });

  afterEach(() => {
    Object.assign(client.indices, original);
    client.count = originalCount;
    Object.assign(config.elasticsearch, originalVersions);
  });

  describe('verifyEsIndices', () => {
    it('passes when the read index exists and write points at it', async () => {
      fakeEs({indexes: ['collection-1.0.0'], aliases: {'collection-write': ['collection-1.0.0']}});
      await esIndexInit.verifyEsIndices(registry);
    });

    it('passes mid-migration: reading the old version, writing the new one', async () => {
      config.elasticsearch.currentSchemaVersion = '2.0.0';
      fakeEs({indexes: ['collection-1.0.0', 'collection-2.0.0'], aliases: {'collection-write': ['collection-2.0.0']}});
      await esIndexInit.verifyEsIndices(registry);
    });

    it('throws when the ES_SCHEMA_VERSION index is missing', async () => {
      config.elasticsearch.schemaVersion = '2.0.0';
      config.elasticsearch.currentSchemaVersion = '2.0.0';
      fakeEs({indexes: ['collection-1.0.0'], aliases: {'collection-write': ['collection-1.0.0']}});
      await assert.rejects(esIndexInit.verifyEsIndices(registry), /read index 'collection-2.0.0'.*schema_version 2.0.0/);
    });

    it('throws when the code schema version has no index (missed transform)', async () => {
      config.elasticsearch.currentSchemaVersion = '2.0.0';
      fakeEs({indexes: ['collection-1.0.0'], aliases: {'collection-write': ['collection-1.0.0']}});
      await assert.rejects(esIndexInit.verifyEsIndices(registry), /schema 2.0.0 .*hasn't been applied/);
    });

    it('throws when the write alias is missing', async () => {
      fakeEs({indexes: ['collection-1.0.0']});
      await assert.rejects(esIndexInit.verifyEsIndices(registry), /missing alias collection-write.*init job/);
    });

    it('throws when the write alias resolves to more than one index', async () => {
      fakeEs({
        indexes: ['collection-1.0.0', 'collection-2.0.0'],
        aliases: {'collection-write': ['collection-1.0.0', 'collection-2.0.0']}
      });
      await assert.rejects(esIndexInit.verifyEsIndices(registry), /points at 2 indices/);
    });

    it('throws when the write alias is behind the read index', async () => {
      config.elasticsearch.schemaVersion = '2.0.0';
      config.elasticsearch.currentSchemaVersion = '2.0.0';
      fakeEs({indexes: ['collection-1.0.0', 'collection-2.0.0'], aliases: {'collection-write': ['collection-1.0.0']}});
      await assert.rejects(esIndexInit.verifyEsIndices(registry), /is behind the read index/);
    });

    it('throws when the write alias points at a legacy index', async () => {
      fakeEs({indexes: ['collection-1.0.0'], aliases: {'collection-write': ['collection-1796318256761']}});
      await assert.rejects(esIndexInit.verifyEsIndices(registry), /is behind the read index/);
    });

    it('rejects a bad ES_SCHEMA_VERSION', async () => {
      config.elasticsearch.schemaVersion = 'latest';
      fakeEs({});
      await assert.rejects(esIndexInit.verifyEsIndices(registry), /must be x.y.z/);
    });
  });

  describe('stale docs', () => {
    let state;

    beforeEach(() => {
      config.elasticsearch.schemaVersion = '2.0.0';
      config.elasticsearch.currentSchemaVersion = '2.0.0';
      model.schema = {properties: {name: {type: 'keyword'}, schemaMajor: {type: 'integer'}}};
      state = {indexes: ['collection-2.0.0'], aliases: {'collection-write': ['collection-2.0.0']}};
    });

    it('passes when every doc is stamped with the read major', async () => {
      let calls = fakeEs(state);
      await esIndexInit.verifyEsIndices(registry);
      assert.deepEqual(calls.count[0], {
        index: 'collection-2.0.0',
        query: {bool: {must_not: [{term: {schemaMajor: 2}}]}}
      });
    });

    it('throws when copied docs were not rebuilt for a major', async () => {
      fakeEs({...state, stale: 5});
      await assert.rejects(esIndexInit.verifyEsIndices(registry), /5 doc\(s\) in 'collection-2.0.0'.*gold_dcs_reindex_collection/);
    });

    it('allows up to ES_MAX_STALE_DOCS', async () => {
      config.elasticsearch.maxStaleDocs = 5;
      fakeEs({...state, stale: 5});
      await esIndexInit.verifyEsIndices(registry);
    });

    it('skips major 1 and models without a schemaMajor mapping', async () => {
      let calls = fakeEs({...state, stale: 5});
      delete model.schema.properties.schemaMajor;
      await esIndexInit.verifyEsIndices(registry);

      model.schema.properties.schemaMajor = {type: 'integer'};
      config.elasticsearch.schemaVersion = '1.0.0';
      config.elasticsearch.currentSchemaVersion = '1.0.0';
      let calls1 = fakeEs({indexes: ['collection-1.0.0'], aliases: {'collection-write': ['collection-1.0.0']}, stale: 5});
      await esIndexInit.verifyEsIndices(registry);
      assert.equal(calls.count.length + calls1.count.length, 0);
    });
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
  });

  describe('compareVersions', () => {
    it('compares numerically, not as strings', () => {
      assert.ok(esIndexInit.compareVersions('1.10.0', '1.9.0') > 0);
      assert.equal(esIndexInit.compareVersions('2.0.0', '2.0.0'), 0);
    });
  });
});
