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
 * @description ensure a single model's `<name>-read` and `<name>-write`
 * aliases exist and point at a real index, creating or repairing as needed:
 * - both exist: no-op
 * - neither exists: create a new index via model.getDefaultIndexConfig()
 *   and point both aliases at it
 * - only one exists: add the missing alias to whatever index the existing
 *   alias already points at
 *
 * @param {EsDataModel} model
 *
 * @returns {Promise}
 */
async function ensureModelIndices(model) {
  const modelName = model.modelName;
  const readAlias = model.readIndexAlias;
  const writeAlias = model.writeIndexAlias;

  const [readExists, writeExists] = await Promise.all([
    client.indices.existsAlias({ name: readAlias }),
    client.indices.existsAlias({ name: writeAlias })
  ]);

  if( readExists && writeExists ) {
    logger.info(`[es-index-init] ${modelName}: aliases already exist, skipping`);
    return;
  }

  if( !readExists && !writeExists ) {
    if( !model.schema ) {
      throw new Error(`[es-index-init] model '${modelName}' has no schema; cannot create default index`);
    }

    const indexConfig = model.getDefaultIndexConfig();
    const version = config.elasticsearch.initialSchemaVersion;
    // record the version, like argonath's es-schema jobs
    indexConfig.body.mappings = {...indexConfig.body.mappings, _meta: {...indexConfig.body.mappings?._meta, version}};

    try {
      await client.indices.create(indexConfig);
    } catch(e) {
      if( !isResourceAlreadyExists(e) ) throw e;
      logger.warn(`[es-index-init] ${modelName}: index '${indexConfig.index}' already existed on create, continuing`);
    }

    await client.indices.updateAliases({
      body: { actions: [
        { add: { index: indexConfig.index, alias: readAlias } },
        { add: { index: indexConfig.index, alias: writeAlias } }
      ]}
    });

    logger.info(`[es-index-init] ${modelName}: created index '${indexConfig.index}', pointed '${readAlias}' + '${writeAlias}' at it`);
    return;
  }

  // partial state - repair the missing alias onto the existing alias's index
  const existingAliasName = readExists ? readAlias : writeAlias;
  const missingAliasName = readExists ? writeAlias : readAlias;

  const aliasInfo = await client.indices.getAlias({ name: existingAliasName });
  const targetIndices = Object.keys(aliasInfo);

  if( targetIndices.length !== 1 ) {
    throw new Error(`[es-index-init] ${modelName}: alias '${existingAliasName}' points at multiple indices (${targetIndices.join(', ')}); refusing to add '${missingAliasName}' to all of them, fix the aliases by hand`);
  }

  await client.indices.putAlias({ index: targetIndices[0], name: missingAliasName });
  logger.warn(`[es-index-init] ${modelName}: repaired missing alias '${missingAliasName}' -> '${targetIndices[0]}'`);
}

/**
 * @description Put each model's index template for <model>-* indexes.
 * Templates are the schema argonath's es-schema jobs create indexes from.
 * Re-running replaces them; existing indexes are unaffected.
 *
 * @param {Array<EsDataModel>} esModels
 *
 * @returns {Promise}
 */
async function ensureIndexTemplates(esModels) {
  for( const model of esModels ) {
    if( !model.schema ) continue;
    await client.indices.putIndexTemplate(model.getIndexTemplate());
    logger.info(`[es-index-init] ${model.modelName}: index template '${model.modelName}' updated for '${model.modelName}-*'`);
  }
}

/**
 * @description Warn about models whose index template is missing.
 * Never changes anything.
 *
 * @param {Array<EsDataModel>} esModels
 *
 * @returns {Promise<Array<String>>} model names without a template
 */
async function checkIndexTemplates(esModels) {
  const missing = [];
  for( const model of esModels ) {
    if( !model.schema ) continue;
    const exists = await client.indices.existsIndexTemplate({ name: model.modelName });
    if( !exists ) missing.push(model.modelName);
  }
  if( missing.length ) {
    logger.warn(`[es-index-init] missing index template(s) ${missing.join(', ')}; run the dc-showcase init job (dcs-prod-init / bin/init-es.js)`);
  }
  return missing;
}

/**
 * @description check that a single model's `<name>-read` and `<name>-write`
 * aliases exist and that the write alias resolves to exactly one index.
 * Never creates or changes anything; index creation belongs to the init Job
 * (bin/init-es.js), so app replicas can't race each other creating indices.
 *
 * @param {EsDataModel} model
 *
 * @returns {Promise}
 */
async function verifyModelIndices(model) {
  const modelName = model.modelName;
  const readAlias = model.readIndexAlias;
  const writeAlias = model.writeIndexAlias;
  const fix = 'run the dc-showcase init job (dcs-prod-init / bin/init-es.js)';

  const [readExists, writeExists] = await Promise.all([
    client.indices.existsAlias({ name: readAlias }),
    client.indices.existsAlias({ name: writeAlias })
  ]);

  const missing = [];
  if( !readExists ) missing.push(readAlias);
  if( !writeExists ) missing.push(writeAlias);
  if( missing.length ) {
    throw new Error(`[es-index-init] ${modelName}: missing alias(es) ${missing.join(', ')}; ${fix}`);
  }

  const aliasInfo = await client.indices.getAlias({ name: writeAlias });
  const targetIndices = Object.keys(aliasInfo);
  if( targetIndices.length !== 1 ) {
    throw new Error(`[es-index-init] ${modelName}: write alias '${writeAlias}' points at ${targetIndices.length} indices (${targetIndices.join(', ')}); ES rejects writes through it, remove the extra index/alias`);
  }

  logger.info(`[es-index-init] ${modelName}: aliases ok -> '${targetIndices[0]}'`);
}

/**
 * @description ensure every ES-backed model in the given registry has
 * an index template and working read/write aliases, creating or repairing as needed.
 * Intended to run once at app startup, before any route that queries ES
 * is mounted. Errors propagate to the caller - this app should fail to
 * start rather than serve traffic against a broken ES index/alias state.
 *
 * @param {Object} modelsRegistry defaults to the app's real models/index.js registry
 *
 * @returns {Promise}
 */
async function ensureEsIndices(modelsRegistry = require('../models/index.js')) {
  const esModels = getEsModels(modelsRegistry);
  logger.info(`[es-index-init] checking aliases for ${esModels.length} model(s): ${esModels.map(m => m.modelName).join(', ')}`);

  await ensureIndexTemplates(esModels);
  for( const model of esModels ) {
    await ensureModelIndices(model);
  }

  logger.info('[es-index-init] ES index/alias bootstrap complete');
}

/**
 * @description check, without changing anything, that every ES-backed model
 * in the given registry has a read alias and a write alias that resolves to
 * exactly one index. Used at app startup when elasticsearch.initOnStartup is
 * off (prod), so a missing or split alias fails the deploy instead of
 * surfacing later as write errors.
 *
 * @param {Object} modelsRegistry defaults to the app's real models/index.js registry
 *
 * @returns {Promise}
 */
async function verifyEsIndices(modelsRegistry = require('../models/index.js')) {
  const esModels = getEsModels(modelsRegistry);
  logger.info(`[es-index-init] verifying aliases for ${esModels.length} model(s): ${esModels.map(m => m.modelName).join(', ')}`);

  for( const model of esModels ) {
    await verifyModelIndices(model);
  }
  await checkIndexTemplates(esModels);
}

module.exports = ensureEsIndices;
module.exports.ensureEsIndices = ensureEsIndices;
module.exports.verifyEsIndices = verifyEsIndices;
module.exports.ensureModelIndices = ensureModelIndices;
module.exports.verifyModelIndices = verifyModelIndices;
module.exports.ensureIndexTemplates = ensureIndexTemplates;
module.exports.checkIndexTemplates = checkIndexTemplates;
