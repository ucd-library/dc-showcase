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
 * Runs at dev startup and in the init Job.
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

module.exports = ensureEsIndices;
module.exports.ensureEsIndices = ensureEsIndices;
module.exports.ensureModelIndices = ensureModelIndices;
