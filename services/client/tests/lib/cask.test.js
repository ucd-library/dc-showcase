const assert = require('assert');
const config = require('../../config.js');
const cask = require('../../lib/cask.js');

describe('lib/cask.js', () => {
  let originalFetch;

  beforeEach(() => {
    originalFetch = global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('presents the configured CaskFS identity in the configured auth header', () => {
    assert.deepEqual(cask.headers(), { [config.cask.authHeader]: JSON.stringify({ username: config.cask.user }) });
  });

  it('setDirectoryPublic() sends the admin identity', async () => {
    let original = config.cask.adminUser;
    config.cask.adminUser = 'cask-admin';
    let req;
    global.fetch = async (url, opts) => {
      req = { url, opts };
      return { ok: true, json: async () => ({}) };
    };

    try {
      await cask.setDirectoryPublic('/gold/x', { isPublic: false });
    } finally {
      config.cask.adminUser = original;
    }

    assert.equal(req.url, `${config.cask.url}${config.cask.pathPrefix}/api/acl/directory/gold/x/public`);
    assert.equal(req.opts.method, 'PUT');
    assert.equal(req.opts.headers[config.cask.authHeader], JSON.stringify({ username: 'cask-admin' }));
    assert.deepEqual(JSON.parse(req.opts.body), { public: false });
  });

  it('setDirectoryPermission() posts the grant as the admin', async () => {
    let req;
    global.fetch = async (url, opts) => {
      req = { url, opts };
      return { ok: true, json: async () => ({}) };
    };

    await cask.setDirectoryPermission('/gold/x', { principal: 'svc', principalType: 'user', permission: 'write' });

    assert.equal(req.url, `${config.cask.url}${config.cask.pathPrefix}/api/acl/directory/gold/x/permissions`);
    assert.equal(req.opts.method, 'POST');
    assert.deepEqual(req.opts.headers[config.cask.authHeader], cask.adminHeaders()[config.cask.authHeader]);
    assert.deepEqual(JSON.parse(req.opts.body), { principal: 'svc', principalType: 'user', permission: 'write' });
  });

  it('directoryExists() is true on 200, false on 404', async () => {
    let calledUrl;
    global.fetch = async (url) => {
      calledUrl = url;
      return { ok: true, status: 200 };
    };
    assert.equal(await cask.directoryExists('/gold/x'), true);
    assert.equal(calledUrl, `${config.cask.url}${config.cask.pathPrefix}/api/dir/gold/x?limit=1`);

    global.fetch = async () => ({ ok: false, status: 404 });
    assert.equal(await cask.directoryExists('/gold/x'), false);

    global.fetch = async () => ({ ok: false, status: 500, text: async () => 'boom' });
    await assert.rejects(() => cask.directoryExists('/gold/x'));
  });

  it('adminHeaders() falls back to the regular user', () => {
    let original = config.cask.adminUser;
    config.cask.adminUser = '';
    try {
      assert.deepEqual(cask.adminHeaders(), cask.headers());
    } finally {
      config.cask.adminUser = original;
    }
  });

  it('find() calls /api/find with the given subject/limit', async () => {
    let calledUrl;
    global.fetch = async (url) => {
      calledUrl = url;
      return { ok: true, json: async () => ({ totalCount: 0, results: [] }) };
    };

    await cask.find({ subject: 'ark:/87287/d73035', limit: 1 });

    assert.ok(calledUrl.startsWith(`${config.cask.url}${config.cask.pathPrefix}/api/find?`));
    let query = new URL(calledUrl).searchParams;
    assert.equal(query.get('subject'), 'ark:/87287/d73035');
    assert.equal(query.get('limit'), '1');
  });

  it('find() throws on a non-ok response', async () => {
    global.fetch = async () => ({ ok: false, status: 500, text: async () => 'boom' });
    await assert.rejects(() => cask.find({ subject: 'x' }));
  });

  it('resolvePath() returns the first result\'s filepath', async () => {
    global.fetch = async () => ({
      ok: true,
      json: async () => ({ totalCount: 1, results: [{ filepath: '/gold/digital-dev/collections/c/item-a/item.jsonld.json' }] })
    });

    let resolved = await cask.resolvePath('ark:/87287/d73035');
    assert.equal(resolved, '/gold/digital-dev/collections/c/item-a/item.jsonld.json');
  });

  it('resolvePath() returns null when nothing matches', async () => {
    global.fetch = async () => ({ ok: true, json: async () => ({ totalCount: 0, results: [] }) });
    assert.equal(await cask.resolvePath('ark:/87287/dNOPE'), null);
  });

  it('getMetadata() requests the metadata representation of a file', async () => {
    let calledUrl;
    global.fetch = async (url) => {
      calledUrl = url;
      return { ok: true, json: async () => ({ fullPath: '/cas/ab/cd/abcd1234' }) };
    };

    let metadata = await cask.getMetadata('/gold/digital-dev/collections/c/item-a/photo.tif');
    assert.equal(calledUrl, `${config.cask.url}${config.cask.pathPrefix}/api/fs/gold/digital-dev/collections/c/item-a/photo.tif?metadata=true`);
    assert.equal(metadata.fullPath, '/cas/ab/cd/abcd1234');
  });

  it('casRelativePath() mirrors CaskFS\'s own hash-sharding convention', () => {
    assert.equal(cask.casRelativePath('abcdef0123456789'), '/cas/abc/def/abcdef0123456789');
  });

  it('read() returns a file\'s text', async () => {
    let calledUrl;
    global.fetch = async (url) => {
      calledUrl = url;
      return new Response('[1]');
    };

    assert.equal(await cask.read('/gold/digital-dev/edits/featured-collections.json'), '[1]');
    assert.equal(calledUrl, cask.fileUrl('/gold/digital-dev/edits/featured-collections.json'));
  });

  it('read() returns null for a missing file and throws on other errors', async () => {
    global.fetch = async () => new Response('nope', { status: 404 });
    assert.equal(await cask.read('/x.json'), null);

    global.fetch = async () => new Response('boom', { status: 500 });
    await assert.rejects(() => cask.read('/x.json'));
  });

  it('exists() checks file metadata, false on 404', async () => {
    let calledUrl;
    global.fetch = async (url) => {
      calledUrl = url;
      return new Response('{}');
    };
    assert.equal(await cask.exists('/gold/digital-dev/static-assets/hero-banner.json'), true);
    assert.equal(calledUrl, `${config.cask.url}${config.cask.pathPrefix}/api/fs/gold/digital-dev/static-assets/hero-banner.json?metadata=true`);

    global.fetch = async () => new Response('nope', { status: 404 });
    assert.equal(await cask.exists('/x.json'), false);

    global.fetch = async () => new Response('boom', { status: 500 });
    await assert.rejects(() => cask.exists('/x.json'));
  });

  it('fileUrl() builds the content-stream URL for a file path', () => {
    assert.equal(
      cask.fileUrl('/gold/digital-dev/collections/c/item-a/item.jsonld.json'),
      `${config.cask.url}${config.cask.pathPrefix}/api/fs/gold/digital-dev/collections/c/item-a/item.jsonld.json`
    );
  });
});
