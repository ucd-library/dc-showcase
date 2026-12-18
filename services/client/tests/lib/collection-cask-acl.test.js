const assert = require('assert');
const client = require('../../lib/es-client.js');
const cask = require('../../lib/cask.js');
const config = require('../../config.js');
const collectionCaskAcl = require('../../lib/collection-cask-acl.js');

const COLLECTION = 'https://digital.ucdavis.edu/collection/ark:/87293/d33t9dd5t';
const BASE = config.cask.goldBasePath;
const GOLD = BASE + '/collections/foo';
const EDITS = BASE + '/edits/collections/foo';

describe('lib/collection-cask-acl.js', () => {
  let original, searches, publics, grants, hits, existing, originalUser;

  beforeEach(() => {
    original = {
      search: client.search,
      setDirectoryPublic: cask.setDirectoryPublic,
      setDirectoryPermission: cask.setDirectoryPermission,
      directoryExists: cask.directoryExists
    };
    originalUser = config.cask.user;
    config.cask.user = 'dc-test-service';
    searches = [];
    publics = [];
    grants = [];
    existing = new Set([GOLD, EDITS]);
    hits = [{_source: {'@id': COLLECTION, '@graph': [{'@id': COLLECTION, goldPath: GOLD}]}}];
    client.search = async (req) => {
      searches.push(req);
      return {hits: {hits}};
    };
    cask.directoryExists = async (path) => existing.has(path);
    cask.setDirectoryPublic = async (path, opts) => publics.push({path, opts});
    cask.setDirectoryPermission = async (path, opts) => grants.push({path, opts});
  });

  afterEach(() => {
    Object.assign(client, {search: original.search});
    Object.assign(cask, {
      setDirectoryPublic: original.setDirectoryPublic,
      setDirectoryPermission: original.setDirectoryPermission,
      directoryExists: original.directoryExists
    });
    config.cask.user = originalUser;
  });

  it('dirs() derives the edits folder from goldPath', async () => {
    let dirs = await collectionCaskAcl.dirs('/collection/ark:/87293/d33t9dd5t');
    assert.deepEqual(searches[0].query, {term: {'@id': COLLECTION}});
    assert.deepEqual(dirs, {collection: GOLD, edits: EDITS});
  });

  it('marks both folders public and grants write on edits', async () => {
    let result = await collectionCaskAcl.set(COLLECTION, 'public');

    assert.deepEqual(publics, [
      {path: GOLD, opts: {isPublic: true}},
      {path: EDITS, opts: {isPublic: true}}
    ]);
    assert.deepEqual(grants, [
      {path: EDITS, opts: {principal: 'dc-test-service', principalType: 'user', permission: 'write'}}
    ]);
    assert.deepEqual(result, {public: true, paths: [GOLD, EDITS]});
  });

  it('grants write on edits before setting public', async () => {
    let calls = [];
    cask.setDirectoryPublic = async (path) => calls.push('public:'+path);
    cask.setDirectoryPermission = async (path) => calls.push('grant:'+path);
    await collectionCaskAcl.set(COLLECTION, 'public');

    // cask resets public when granting
    assert.deepEqual(calls, ['public:'+GOLD, 'grant:'+EDITS, 'public:'+EDITS]);
  });

  it('clears the public flag for private', async () => {
    await collectionCaskAcl.set(COLLECTION, 'private');
    assert.deepEqual(publics.map(p => p.opts.isPublic), [false, false]);
  });

  it('skips a missing edits folder', async () => {
    existing.delete(EDITS);
    let result = await collectionCaskAcl.set(COLLECTION, 'public');

    assert.deepEqual(publics.map(p => p.path), [GOLD]);
    assert.equal(grants.length, 0);
    assert.deepEqual(result.paths, [GOLD]);
  });

  it('skips collections that are not indexed', async () => {
    hits = [];
    let result = await collectionCaskAcl.set(COLLECTION, 'public');

    assert.equal(publics.length, 0);
    assert.deepEqual(result, {public: true, paths: []});
  });
});
