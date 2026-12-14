const express = require('express');
const bodyParser = require('body-parser');
const cookieParser = require('cookie-parser');
const compression = require('compression');
const { logger, logReqMiddleware } = require('./lib/logger');
const keycloak = require('./lib/keycloak');
const config = require('./config');

// create express instance
const app = express();

// parse cookies and add compression
app.use(cookieParser());
app.use(compression());

// http request logging
app.use(logReqMiddleware(logger));

// parse application/x-www-form-urlencoded req body
app.use(bodyParser.urlencoded({ extended: false }))

// parse application/json req body
app.use(bodyParser.json());

app.use(keycloak.setUser);

app.get('/health', (req, res) => res.status(200).send('ok'));

async function main() {
  /**
   * check every ES-backed model's indexes before any route that queries
   * them is mounted: the ES_SCHEMA_VERSION read index, this code's schema
   * index (models/version.txt) and the <model>-write alias. In prod the
   * init Job creates them (bin/init-es.js) and we only verify, so multiple
   * replicas can't race to create duplicate indices.
   */
  const esIndexInit = require('./lib/es-index-init.js');
  if( config.elasticsearch.initOnStartup ) {
    await esIndexInit.ensureEsIndices();
  }
  await esIndexInit.verifyEsIndices();

  /**
   * keep collection itemCount in sync with the item index
   */
  require('./lib/item-count-cron.js').start();

  /**
   * mount data model APIs at /api/<name> (single process - see
   * docs/PORT-PLAN.md Phase 0)
   */
  await require('./controllers/api').mount(app);

  /**
   * setup ark/doi proxy
   */
  require('./controllers/identifier')(app);

  /**
   * setup sitemap
   */
  require('./controllers/sitemap').middleware(app);

  /**
   * fcrepo-middleware shim: resolves legacy /fcrepo/rest/... URLs against
   * CaskFS - see docs/PORT-PLAN.md Phase 2
   */
  // app.use(require('./lib/fcrepo-middeware.js'));

  /**
   * setup static routes
   */
  await require('./controllers/static')(app);

  app.listen(8000, () => {
    logger.info('server ready on port 8000, using: '+config.client.assets);
  });
}

main().catch(e => {
  logger.fatal('Failed to start server', e);
  process.exit(1);
});
