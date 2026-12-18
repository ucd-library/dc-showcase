import fetch from 'node-fetch';
import config from './config.js';

/**
 * @class CaskClient
 * @description Thin wrapper around the caskfs HTTP API the gateway needs.
 * Requests carry the logged-in user's identity, or none, so cask's ACL decides access.
 */
class CaskClient {

  /**
   * @method userHeaders
   * @description Build cask's identity header for the request's logged-in user.
   * Anonymous requests, or users missing the username claim, get no header.
   *
   * @param {Object} req express request
   *
   * @returns {Object} headers to send to cask
   */
  userHeaders(req) {
    if( !req.oidc?.isAuthenticated() ) return {};
    let username = req.oidc.user?.[config.auth.oidc.usernameClaim];
    if( !username ) return {};
    return { [config.caskfs.authHeader]: JSON.stringify({ username }) };
  }

  /**
   * @method getFileMetadata
   * @description Gets the metadata for a caskfs file (GET /api/fs/{path}?metadata=true).
   * A failed request throws an error carrying cask's HTTP status.
   *
   * @param {String} filePath caskfs-absolute path to the file
   * @param {Object} opts
   * @param {Object} [opts.headers] headers to send, e.g. userHeaders()
   *
   * @returns {Promise<Object>} the file's metadata (includes hash_value)
   */
  async getFileMetadata(filePath, opts={}) {
    let resp = await fetch(`${config.caskfs.url}/api/fs${filePath}?metadata=true`, { headers: opts.headers || {} });
    if( !resp.ok ) {
      let err = new Error(`caskfs /api/fs failed for filePath=${filePath}: ${resp.status} ${resp.statusText}`);
      err.status = resp.status;
      throw err;
    }

    return await resp.json();
  }

  /**
   * @method casRelativePath
   * @description Build the CAS-relative path for a file's content hash (hash[0:3]/hash[3:6]/hash).
   * The IIIF service's mount of caskfs's CAS root resolves against this.
   *
   * @param {String} hash CAS hash value (metadata.hash_value)
   *
   * @returns {String}
   */
  casRelativePath(hash) {
    return `/cas/${hash.slice(0, 3)}/${hash.slice(3, 6)}/${hash}`;
  }

}

const inst = new CaskClient();
export default inst;
