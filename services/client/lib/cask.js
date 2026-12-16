const config = require('../config.js');
const { logger } = require('./logger.js');

/**
 * @class CaskClient
 * @description Thin HTTP client for the CaskFS service this app's
 * fcrepo-middleware shim resolves against (see docs/PORT-PLAN.md Phase 2).
 * CaskFS's ACL is username-keyed (config.cask.user), not Keycloak-role-keyed
 * - see docs/PORT-PLAN.md Phase 1 and dams-deployment/cmds/provision-cask-dev-access.sh
 * for the full explanation - so every request presents the same fixed
 * identity (in the `config.cask.authHeader` header) regardless of the calling browser session.
 *
 * Identifier-to-path resolution: CaskFS paths are not derived from an
 * item's identifier (see argonath's docs/cask-conventions.md "Item
 * Identity") - the identifier only exists as RDF data (a file's JSON-LD
 * sidecar `@id` property). This app deliberately treats that identifier as
 * an **opaque string** throughout - confirmed 2026-09-10 with the user that
 * real identifiers won't all be ARKs (a custom library box/folder ID
 * scheme is also in play, minted alongside ARKs in Dagster) - nothing here
 * parses or assumes any particular identifier shape. `resolvePath()` uses
 * CaskFS's `/api/find?subject=` RDF-graph lookup (already implemented
 * server-side, unlike `/api/ld` which still 404s) to go from that
 * identifier to the file that carries it as its RDF subject. This is a
 * working assumption pending confirmation with whoever owns the argonath
 * ingestion pipeline (see docs/PORT-PLAN.md's "Critical discovery"): it
 * assumes ingestion mints an RDF subject equal to the full fcrepo-style
 * path this app is resolving (an item's own identifier, or identifier plus
 * a child-binary path), not just the bare item identifier - see
 * docs/PORT-PLAN.md Phase 2 for why that second part is still an open
 * question, separate from the identifier-shape question this comment
 * covers.
 */
class CaskClient {

  constructor() {
    this.baseUrl = `${config.cask.url}${config.cask.pathPrefix}`;
  }

  /**
   * @method headers
   * @description Build the header CaskFS's header-auth middleware expects
   * (config.cask.authHeader, CASK_AUTH_HEADER env; must match CaskFS's own
   * CASKFS_HEADER_AUTH_HEADER), presenting this server's fixed CaskFS identity.
   *
   * @returns {Object}
   */
  headers() {
    return { [config.cask.authHeader]: JSON.stringify({ username: config.cask.user }) };
  }

  /**
   * @method adminHeaders
   * @description Header for ACL changes, as config.cask.adminUser.
   * Falls back to config.cask.user when no admin user is set.
   *
   * @returns {Object}
   */
  adminHeaders() {
    let username = config.cask.adminUser || config.cask.user;
    return { [config.cask.authHeader]: JSON.stringify({ username }) };
  }

  /**
   * @method find
   * @description Query CaskFS's RDF graph for files matching the given
   * criteria (see CaskFS's `GET /api/find`).
   *
   * @param {Object} opts
   * @param {String} [opts.subject] subject URI to filter by
   * @param {Number} [opts.limit] max results to return
   *
   * @returns {Promise<Object>} `{totalCount, results}`
   */
  async find(opts={}) {
    let query = new URLSearchParams();
    if( opts.subject ) query.set('subject', opts.subject);
    if( opts.limit ) query.set('limit', String(opts.limit));

    let resp = await fetch(`${this.baseUrl}/api/find?${query}`, { headers: this.headers() });
    if( !resp.ok ) {
      throw new Error(`CaskFS find failed (${resp.status}): ${await resp.text()}`);
    }
    return resp.json();
  }

  /**
   * @method resolvePath
   * @description Resolve an RDF subject URI (an opaque identifier - an ARK,
   * a box/folder ID, or that plus a child-binary path segment; see class
   * doc) to the CaskFS file path that carries it.
   *
   * @param {String} subject
   *
   * @returns {Promise<String|null>} the resolved file path, or null if no
   * file carries this subject
   */
  async resolvePath(subject) {
    let { results } = await this.find({ subject, limit: 1 });
    return results?.[0]?.filepath || null;
  }

  /**
   * @method getMetadata
   * @description Fetch CaskFS file metadata (`GET /api/fs/{path}?metadata=true`),
   * including `hash_value`, the CAS hash the IIIF direct-mount proxy target
   * needs (see `casRelativePath()`).
   *
   * @param {String} filePath CaskFS file path (as returned by `resolvePath()`)
   *
   * @returns {Promise<Object>}
   */
  async getMetadata(filePath) {
    let resp = await fetch(`${this.baseUrl}/api/fs${filePath}?metadata=true`, { headers: this.headers() });
    if( !resp.ok ) {
      throw new Error(`CaskFS metadata fetch failed (${resp.status}): ${await resp.text()}`);
    }
    return resp.json();
  }

  /**
   * @method exists
   * @description Check whether a CaskFS file exists, via its metadata.
   *
   * @param {String} filePath CaskFS-absolute path
   *
   * @returns {Promise<Boolean>}
   */
  async exists(filePath) {
    let resp = await fetch(`${this.baseUrl}/api/fs${filePath}?metadata=true`, { headers: this.headers() });
    if( resp.status === 404 ) return false;
    if( !resp.ok ) {
      throw new Error(`CaskFS exists check failed (${resp.status}): ${await resp.text()}`);
    }
    return true;
  }

  /**
   * @method casRelativePath
   * @description Build the path a binary's content-addressed hash resolves
   * to, relative to CaskFS's own CAS root - mirroring CaskFS's own
   * `cas.js#_getHashFilePath()` sharding convention (`<hash[0:3]>/<hash[3:6]>/<hash>`)
   * exactly. Deliberately computed from `hash_value` rather than read off
   * `getMetadata()`'s `fullPath`: `fullPath` is CaskFS's own absolute view
   * of its own CAS root (`CASKFS_ROOT_DIR` on the CaskFS server), which is
   * mounted at a different path in the IIIF service's own container (its
   * `lighttpd.conf` hardcodes `/etc/gcs-fuse` - see docs/PORT-PLAN.md
   * Phase 2), so `fullPath` isn't usable across that boundary - this
   * relative path is what the IIIF service's own direct mount of CaskFS's
   * CAS root needs instead, whichever way that mount is backed (there is no
   * GCS anywhere in this architecture - see docs/PORT-PLAN.md's "No GCS
   * anywhere in the new architecture" note - this is a plain shared-volume
   * mount, not a cloud-storage-mode concern).
   *
   * @param {String} hash CAS hash value (`metadata.hash_value`)
   *
   * @returns {String}
   */
  casRelativePath(hash) {
    return `/cas/${hash.slice(0, 3)}/${hash.slice(3, 6)}/${hash}`;
  }

  /**
   * @method fileUrl
   * @description Build the CaskFS URL for streaming a file's content
   * (`GET /api/fs/{path}`), for proxying non-IIIF binary/metadata reads.
   *
   * @param {String} filePath CaskFS file path
   *
   * @returns {String}
   */
  fileUrl(filePath) {
    return `${this.baseUrl}/api/fs${filePath}`;
  }

  /**
   * @method setDirectoryPublic
   * @description Set or clear a directory's public-read flag (`PUT /api/acl/directory/{path}/public`).
   * Sent as the admin user, see adminHeaders().
   *
   * @param {String} dirPath CaskFS-absolute directory path
   * @param {Object} opts
   * @param {Boolean} [opts.isPublic] public flag, default true
   *
   * @returns {Promise<Object>} CaskFS's response body
   */
  async setDirectoryPublic(dirPath, opts={}) {
    let isPublic = opts.isPublic !== false;
    let resp = await fetch(`${this.baseUrl}/api/acl/directory${dirPath}/public`, {
      method: 'PUT',
      headers: { ...this.adminHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ public: isPublic })
    });
    if( !resp.ok ) {
      throw new Error(`CaskFS set public failed for ${dirPath} (${resp.status}): ${await resp.text()}`);
    }
    return resp.json();
  }

  /**
   * @method setDirectoryPermission
   * @description Grant a principal a permission on a directory (`POST /api/acl/directory/{path}/permissions`).
   * Sent as the admin user, see adminHeaders().
   *
   * @param {String} dirPath CaskFS-absolute directory path
   * @param {Object} opts
   * @param {String} opts.principal role or user name
   * @param {String} [opts.principalType] 'role' or 'user', default 'role'
   * @param {String} opts.permission 'read', 'write' or 'admin'
   *
   * @returns {Promise<Object>} CaskFS's response body
   */
  async setDirectoryPermission(dirPath, opts={}) {
    let body = {
      principal: opts.principal,
      principalType: opts.principalType || 'role',
      permission: opts.permission
    };
    let resp = await fetch(`${this.baseUrl}/api/acl/directory${dirPath}/permissions`, {
      method: 'POST',
      headers: { ...this.adminHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if( !resp.ok ) {
      throw new Error(`CaskFS set permission failed for ${dirPath} (${resp.status}): ${await resp.text()}`);
    }
    return resp.json();
  }

  /**
   * @method directoryExists
   * @description Check whether a CaskFS directory exists (`GET /api/dir/{path}`).
   * Sent as the admin user, so ACLs don't hide it.
   *
   * @param {String} dirPath CaskFS-absolute directory path
   *
   * @returns {Promise<Boolean>}
   */
  async directoryExists(dirPath) {
    let resp = await fetch(`${this.baseUrl}/api/dir${dirPath}?limit=1`, { headers: this.adminHeaders() });
    if( resp.status === 404 ) return false;
    if( !resp.ok ) {
      throw new Error(`CaskFS directory check failed for ${dirPath} (${resp.status}): ${await resp.text()}`);
    }
    return true;
  }

  /**
   * @method read
   * @description Read a CaskFS file's content as text (`GET /api/fs/{path}`).
   *
   * @param {String} filePath CaskFS-absolute path
   * @param {Object} opts currently unused
   *
   * @returns {Promise<String|null>} file content, or null if it doesn't exist
   */
  async read(filePath, opts={}) {
    let resp = await fetch(this.fileUrl(filePath), { headers: this.headers() });
    if( resp.status === 404 ) return null;
    if( !resp.ok ) {
      throw new Error(`CaskFS read failed (${resp.status}): ${await resp.text()}`);
    }
    return resp.text();
  }

  /**
   * @method write
   * @description Create or replace a CaskFS file (`PUT /api/fs/{path}`).
   * The body can be a stream, such as an incoming request.
   *
   * @param {String} filePath CaskFS-absolute path
   * @param {ReadableStream|Buffer|String} body file content
   * @param {Object} opts {mimeType: String}
   *
   * @returns {Promise<Object>} CaskFS's response body
   */
  async write(filePath, body, opts={}) {
    let resp = await fetch(this.fileUrl(filePath), {
      method: 'PUT',
      headers: {
        ...this.headers(),
        'Content-Type': opts.mimeType || 'application/octet-stream'
      },
      body,
      duplex: 'half'
    });
    if( !resp.ok ) {
      throw new Error(`CaskFS write failed (${resp.status}): ${await resp.text()}`);
    }
    let text = await resp.text();
    return text ? JSON.parse(text) : {};
  }

}

module.exports = new CaskClient();
