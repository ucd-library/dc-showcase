const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual } = require('util');
const config = require('../config.js');
const cask = require('../lib/cask.js');
const EsDataModel = require('../lib/es-model.js');
const { logger } = require('../lib/logger.js');

const INIT_DIR = path.join(__dirname, '..', 'init', 'caskfs');

// gold dirs public by default
const PUBLIC_DIRS = ['static-assets', 'elasticsearch'];

const MIME_TYPES = {
  '.json': 'application/json',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png'
};

/**
 * @description List every non-dot file under a directory, recursively.
 *
 * @param {String} dir directory to walk
 *
 * @returns {Array} file paths relative to dir, sorted
 */
function listFiles(dir) {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && !entry.name.startsWith('.'))
    .map(entry => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .sort();
}

/**
 * @description Copy this app's seed files (hero banner, browse by) into its
 * CaskFS gold project. Files already in CaskFS are skipped, so later edits
 * are kept and this is safe to rerun.
 *
 * @param {Object} opts
 * @param {String} [opts.initDir] seed file directory, defaults to init/caskfs
 * @param {String} [opts.goldBasePath] gold project path, defaults to config.cask.goldBasePath
 *
 * @returns {Promise<Object>} {added: [cask paths], skipped: [cask paths]}
 */
async function initCask(opts={}) {
  let initDir = opts.initDir || INIT_DIR;
  let goldBasePath = opts.goldBasePath || config.cask.goldBasePath;
  let files = listFiles(initDir);
  if( !files.length ) throw new Error(`No files in ${initDir}`);

  let result = { added: [], skipped: [] };
  for( let file of files ) {
    let dest = `${goldBasePath}/${file.split(path.sep).join('/')}`;
    if( await cask.exists(dest) ) {
      result.skipped.push(dest);
      continue;
    }

    let mimeType = MIME_TYPES[path.extname(file).toLowerCase()];
    await cask.write(dest, fs.readFileSync(path.join(initDir, file)), { mimeType });
    result.added.push(dest);
  }
  return result;
}

/**
 * @description Copy each ES model's index config (settings + mappings) to elasticsearch/<version>/<model>.json.
 * The version is models/version.txt; argonath's es_migrate_2_create_write_index creates indexes from these.
 * Identical files are skipped; a different file means the schema changed without a version bump, so it throws.
 *
 * @param {Object} opts
 * @param {String} [opts.goldBasePath] gold project path, defaults to config.cask.goldBasePath
 * @param {Object} [opts.modelsRegistry] models registry, defaults to models/index.js
 *
 * @returns {Promise<Object>} {version, added: [cask paths], skipped: [cask paths]}
 */
async function initEsSchemas(opts={}) {
  let goldBasePath = opts.goldBasePath || config.cask.goldBasePath;
  let registry = opts.modelsRegistry || require('../models/index.js');
  let version = config.elasticsearch.currentSchemaVersion;
  let models = Object.values(registry)
    .map(entry => entry?.model)
    .filter(model => model instanceof EsDataModel && model.schema);

  let files = models.map(model => ({
    dest: `${goldBasePath}/elasticsearch/${version}/${model.modelName}.json`,
    body: model.getIndexBody()
  }));

  // check everything first, so nothing is half-written
  let toWrite = [];
  let result = { version, added: [], skipped: [] };
  for( let file of files ) {
    let existing = await cask.read(file.dest);
    if( existing === null ) {
      toWrite.push(file);
    } else if( isDeepStrictEqual(JSON.parse(existing), file.body) ) {
      result.skipped.push(file.dest);
    } else {
      throw new Error(`${file.dest} differs from this code's schema; bump models/version.txt for schema changes`);
    }
  }

  for( let file of toWrite ) {
    await cask.write(file.dest, JSON.stringify(file.body, null, 2), { mimeType: 'application/json' });
    result.added.push(file.dest);
  }
  return result;
}

/**
 * @description Mark this app's default public gold directories public.
 * Every other gold directory stays private until its visibility is set.
 *
 * @param {Object} opts
 * @param {String} [opts.goldBasePath] gold project path, defaults to config.cask.goldBasePath
 *
 * @returns {Promise<Array>} directories marked public
 */
async function initPublicDirs(opts={}) {
  let goldBasePath = opts.goldBasePath || config.cask.goldBasePath;
  let dirs = PUBLIC_DIRS.map(dir => `${goldBasePath}/${dir}`);
  for( let dir of dirs ) {
    await cask.setDirectoryPublic(dir);
  }
  return dirs;
}

if( require.main === module ) {
  initCask()
    .then(r => logger.info(`Added ${r.added.length} file(s), skipped ${r.skipped.length} existing`))
    .then(() => initEsSchemas())
    .then(r => logger.info(`ES schema ${r.version}: added ${r.added.length} file(s), skipped ${r.skipped.length} unchanged`))
    .then(() => initPublicDirs())
    .then(dirs => logger.info(`Public cask dirs: ${dirs.join(', ')}`))
    .catch(e => {
      logger.error('Error seeding CaskFS gold files', e);
      process.exitCode = 1;
    });
}

module.exports = initCask;
module.exports.initEsSchemas = initEsSchemas;
module.exports.initPublicDirs = initPublicDirs;
