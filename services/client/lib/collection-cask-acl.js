const client = require('./es-client.js');
const cask = require('./cask.js');
const config = require('../config.js');
const uriUtils = require('./uri-utils.js');

// gold folder for per-collection edits
const COLLECTION_EDITS_DIR = 'edits/collections';

/**
 * @class CollectionCaskAcl
 * @description Applies a collection's visibility to the cask public flag on its gold folders:
 * the collection's own folder and its edits folder (featured image). Both come from the indexed
 * collection doc's goldPath.
 */
class CollectionCaskAcl {

  constructor() {
    this.collectionIndexes = 'collection-*';
  }

  /**
   * @method goldPath
   * @description Gold directory of a collection, from its indexed doc.
   *
   * @param {String} id collection path or URI
   *
   * @returns {Promise<String|null>} e.g. /gold/digital-prod/collections/foo
   */
  async goldPath(id) {
    let uri = uriUtils.toUri(id);
    let result = await client.search({
      index: this.collectionIndexes,
      size: 1,
      allow_no_indices: true,
      ignore_unavailable: true,
      query: {term: {'@id': uri}}
    });
    let doc = result.hits.hits[0]?._source;
    if( !doc ) return null;

    let node = (doc['@graph'] || []).find(n => n['@id'] === uri && n.goldPath);
    return node?.goldPath || null;
  }

  /**
   * @method dirs
   * @description A collection's gold folders. The edits folder is named after the goldPath's last segment.
   *
   * @param {String} id collection path or URI
   *
   * @returns {Promise<Object|null>} {collection, edits}, or null when not indexed
   */
  async dirs(id) {
    let collection = await this.goldPath(id);
    if( !collection ) return null;

    let name = collection.replace(/\/+$/, '').split('/').pop();
    let edits = `${config.cask.goldBasePath}/${COLLECTION_EDITS_DIR}/${name}`;
    return {collection, edits};
  }

  /**
   * @method set
   * @description Set or clear the public flag on a collection's gold folders, skipping missing ones.
   * The edits folder also gets a write grant for config.cask.user, since its own ACL
   * replaces the inherited gold grant. The grant goes first, as cask resets the public flag on grants.
   *
   * @param {String} id collection path or URI
   * @param {String} visibility 'public' or 'private'
   *
   * @returns {Promise<Object>} {public, paths}; paths that were updated
   */
  async set(id, visibility) {
    let isPublic = visibility === 'public';
    let paths = [];
    let dirs = await this.dirs(id);
    if( !dirs ) return {public: isPublic, paths};

    for( let path of [dirs.collection, dirs.edits] ) {
      if( !(await cask.directoryExists(path)) ) continue;

      // grant before public, grants reset it
      if( path === dirs.edits && config.cask.user ) {
        await cask.setDirectoryPermission(path, {
          principal: config.cask.user, principalType: 'user', permission: 'write'
        });
      }
      await cask.setDirectoryPublic(path, {isPublic});
      paths.push(path);
    }
    return {public: isPublic, paths};
  }
}

module.exports = new CollectionCaskAcl();
