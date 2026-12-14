const client = require('../lib/es-client.js');
const { ensureEsIndices } = require('../lib/es-index-init.js');
const { logger } = require('../lib/logger.js');

/**
 * @description Create <model>-<version> and its <model>-write alias for every ES model without one, then verify.
 * Runs from the init Job (bin/prod-init.sh), not app startup, so replicas can't race.
 * Existing write aliases are left alone, so this is safe to rerun.
 *
 * @param {Object} opts
 * @param {Object} [opts.modelsRegistry] models registry, defaults to models/index.js
 *
 * @returns {Promise}
 */
async function initEs(opts={}) {
  return ensureEsIndices(opts.modelsRegistry);
}

if( require.main === module ) {
  initEs()
    .then(() => logger.info('ES indices initialized'))
    .catch(e => {
      logger.error('Error initializing ES indices', e);
      process.exitCode = 1;
    })
    .finally(() => client.close());
}

module.exports = initEs;
