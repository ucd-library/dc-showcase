const client = require('./es-client.js');
const EsDataModel = require('./es-model.js');
const { logger } = require('./logger.js');
const config = require('../config.js');

/**
 * @description determine whether an error from the ES client is the
 * "resource_already_exists_exception" thrown when another process wins a
 * race to create the same index.
 *
 * @param {Error} e error thrown by the elasticsearch client
 *
 * @returns {Boolean}
 */
function isResourceAlreadyExists(e) {
  return e?.meta?.body?.error?.type === 'resource_already_exists_exception'
      || e?.body?.error?.type === 'resource_already_exists_exception';
}

/**
 * @description find every model in the given registry that is ES-backed
 * (extends EsDataModel), so callers don't need to hardcode model names.
 *
 * @param {Object} modelsRegistry models/index.js registry, keyed by model name
 *
 * @returns {Array} EsDataModel instances
 */
function getEsModels(modelsRegistry) {
  return Object.values(modelsRegistry)
    .filter(entry => entry && entry.model instanceof EsDataModel)
    .map(entry => entry.model);
}

/**
 * @description Parse a plain x.y.z schema version.
 *
 * @param {String} version e.g. 2.0.0
 *
 * @returns {Array<Number>|null} [major, minor, patch], or null if not x.y.z
 */
function parseVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version || '');
  return match ? match.slice(1).map(Number) : null;
}

/**
 * @description Compare two x.y.z schema versions numerically.
 *
 * @param {String} a
 * @param {String} b
 *
 * @returns {Number} negative if a < b, 0 if equal, positive if a > b
 */
function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  for( let i = 0; i < 3; i++ ) {
    if( pa[i] !== pb[i] ) return pa[i] - pb[i];
  }
  return 0;
}

/**
 * @description Schema version of a model's index, from its <model>-<version> name.
 *
 * @param {EsDataModel} model
 * @param {String} index index name
 *
 * @returns {String|null} null for legacy unversioned indexes
 */
function indexVersion(model, index) {
  const prefix = model.modelName+'-';
  if( !index.startsWith(prefix) ) return null;
  const version = index.slice(prefix.length);
  return parseVersion(version) ? version : null;
}

/**
 * @description Indexes an alias points at.
 *
 * @param {String} alias
 *
 * @returns {Promise<Array<String>>} empty if the alias doesn't exist
 */
async function getAliasTargets(alias) {
  if( !await client.indices.existsAlias({ name: alias }) ) return [];
  return Object.keys(await client.indices.getAlias({ name: alias }));
}

/**
 * @description Create the current schema's index and write alias when a model has none.
 * An existing write alias is left alone; argonath's es_schema jobs move it.
 * The index is <model>-<models/version.txt version>.
 *
 * @param {EsDataModel} model
 *
 * @returns {Promise}
 */
async function ensureModelIndices(model) {
  const modelName = model.modelName;
  const writeAlias = model.writeIndexAlias;

  if( await client.indices.existsAlias({ name: writeAlias }) ) {
    logger.info(`[es-index-init] ${modelName}: write alias already exists, skipping`);
    return;
  }

  if( !model.schema ) {
    throw new Error(`[es-index-init] model '${modelName}' has no schema; cannot create default index`);
  }

  const index = model.getIndexName(config.elasticsearch.currentSchemaVersion);
  try {
    await client.indices.create({ index, body: model.getIndexBody() });
  } catch(e) {
    if( !isResourceAlreadyExists(e) ) throw e;
    logger.warn(`[es-index-init] ${modelName}: index '${index}' already existed on create, continuing`);
  }

  await client.indices.putAlias({ index, name: writeAlias });
  logger.info(`[es-index-init] ${modelName}: created index '${index}', pointed '${writeAlias}' at it`);
}

/**
 * @description Check a model's indexes without changing anything; throws if the app shouldn't start.
 * The read index (ES_SCHEMA_VERSION) and this code's schema index (models/version.txt) must exist,
 * the write alias must point at one index no older than the read index, and a major's docs must be rebuilt.
 *
 * @param {EsDataModel} model
 *
 * @returns {Promise}
 */
async function verifyModelIndices(model) {
  const modelName = model.modelName;
  const writeAlias = model.writeIndexAlias;
  const { schemaVersion, currentSchemaVersion } = config.elasticsearch;
  const currentIndex = model.getIndexName(currentSchemaVersion);
  const runCreate = v => `run argonath's es_migrate_2_create_write_index dagster job with schema_version ${v}`;

  if( !await client.indices.exists({ index: model.readIndex }) ) {
    throw new Error(`[es-index-init] ${modelName}: read index '${model.readIndex}' (ES_SCHEMA_VERSION) doesn't exist; ${runCreate(schemaVersion)}, or fix ES_SCHEMA_VERSION`);
  }

  if( currentIndex !== model.readIndex && !await client.indices.exists({ index: currentIndex }) ) {
    throw new Error(`[es-index-init] ${modelName}: no index for this code's schema ${currentSchemaVersion} (models/version.txt), so its schema change hasn't been applied; ${runCreate(currentSchemaVersion)}`);
  }

  const targets = await getAliasTargets(writeAlias);
  if( !targets.length ) {
    throw new Error(`[es-index-init] ${modelName}: missing alias ${writeAlias}; run the dc-showcase init job (dcs-prod-init / bin/init-es.js)`);
  }
  if( targets.length !== 1 ) {
    throw new Error(`[es-index-init] ${modelName}: write alias '${writeAlias}' points at ${targets.length} indices (${targets.join(', ')}); ES rejects writes through it, remove the extra index/alias`);
  }

  const writeVersion = indexVersion(model, targets[0]);
  if( !writeVersion || compareVersions(writeVersion, schemaVersion) < 0 ) {
    throw new Error(`[es-index-init] ${modelName}: '${writeAlias}' -> '${targets[0]}' is behind the read index '${model.readIndex}', so new writes wouldn't be read; point it at ${schemaVersion} or later with argonath's es_migrate_4_update_write_index dagster job`);
  }

  await checkStaleDocs(model);

  if( schemaVersion !== currentSchemaVersion ) {
    logger.warn(`[es-index-init] ${modelName}: reading '${model.readIndex}' but this code's schema is ${currentSchemaVersion}; set ES_SCHEMA_VERSION=${currentSchemaVersion} once '${currentIndex}' is ready`);
  }
  logger.info(`[es-index-init] ${modelName}: reading '${model.readIndex}', writing '${writeAlias}' -> '${targets[0]}'`);
}

/**
 * @description Fail if the read index holds too many docs the ETL hasn't rebuilt for its major.
 * argonath stamps each doc it writes with schemaMajor; _reindex copies keep the old stamp.
 * Skipped for major 1 (docs from before stamping) and models whose schema doesn't map schemaMajor.
 *
 * @param {EsDataModel} model
 *
 * @returns {Promise<Number|null>} stale doc count, or null when skipped
 */
async function checkStaleDocs(model) {
  const major = parseVersion(config.elasticsearch.schemaVersion)[0];
  if( major < 2 || !model.schema?.properties?.schemaMajor ) return null;

  const { count } = await client.count({
    index: model.readIndex,
    query: { bool: { must_not: [{ term: { schemaMajor: major } }] } }
  });
  if( !count ) return 0;

  const max = config.elasticsearch.maxStaleDocs;
  const msg = `[es-index-init] ${model.modelName}: ${count} doc(s) in '${model.readIndex}' weren't rebuilt by the ETL for schema major ${major}`;
  const fix = `run argonath's gold_dcs_reindex_collection for every collection (es_migrate_3_check_migrated_docs shows progress)`;
  if( count > max ) {
    throw new Error(`${msg}; ${fix}, or raise ES_MAX_STALE_DOCS (${max})`);
  }
  logger.warn(`${msg}, within ES_MAX_STALE_DOCS (${max}); ${fix}`);
  return count;
}

/**
 * @description Check the configured schema versions are x.y.z.
 *
 * @returns {void}
 */
function checkVersionConfig() {
  const { schemaVersion, currentSchemaVersion } = config.elasticsearch;
  if( !parseVersion(schemaVersion) ) {
    throw new Error(`[es-index-init] ES_SCHEMA_VERSION '${schemaVersion}' must be x.y.z, e.g. 1.0.0`);
  }
  if( !parseVersion(currentSchemaVersion) ) {
    throw new Error(`[es-index-init] models/version.txt version '${currentSchemaVersion}' must be x.y.z, e.g. 1.0.0`);
  }
}

/**
 * @description Create the current schema's index and write alias for every ES-backed model without one.
 * Runs at dev startup and in the init Job; startup then runs verifyEsIndices().
 *
 * @param {Object} modelsRegistry defaults to the app's real models/index.js registry
 *
 * @returns {Promise}
 */
async function ensureEsIndices(modelsRegistry = require('../models/index.js')) {
  checkVersionConfig();
  const esModels = getEsModels(modelsRegistry);
  logger.info(`[es-index-init] checking write aliases for ${esModels.length} model(s): ${esModels.map(m => m.modelName).join(', ')}`);

  for( const model of esModels ) {
    await ensureModelIndices(model);
  }

  logger.info('[es-index-init] ES index/alias bootstrap complete');
}

/**
 * @description Check every ES-backed model's indexes without changing anything.
 * Runs at every app startup, so a missing index, an unapplied schema change
 * or a lagging write alias stops the app from starting.
 *
 * @param {Object} modelsRegistry defaults to the app's real models/index.js registry
 *
 * @returns {Promise}
 */
async function verifyEsIndices(modelsRegistry = require('../models/index.js')) {
  checkVersionConfig();
  const esModels = getEsModels(modelsRegistry);
  const { schemaVersion, currentSchemaVersion } = config.elasticsearch;
  logger.info(`[es-index-init] verifying ${esModels.length} model(s) (ES_SCHEMA_VERSION ${schemaVersion}, code schema ${currentSchemaVersion}): ${esModels.map(m => m.modelName).join(', ')}`);

  for( const model of esModels ) {
    await verifyModelIndices(model);
  }
}

module.exports = ensureEsIndices;
module.exports.ensureEsIndices = ensureEsIndices;
module.exports.verifyEsIndices = verifyEsIndices;
module.exports.ensureModelIndices = ensureModelIndices;
module.exports.verifyModelIndices = verifyModelIndices;
module.exports.compareVersions = compareVersions;
module.exports.checkStaleDocs = checkStaleDocs;
