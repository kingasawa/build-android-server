const fs   = require('fs');
const path = require('path');

/**
 * Writes the keystore file into workspaceDir from the credentials.json data.
 *
 * Expected credentials.json shape:
 * {
 *   keystoreBase64:   string  — base64-encoded .jks / .keystore file
 *   keystorePassword: string  — password for the keystore
 *   keyAlias:         string  — alias of the signing key inside the keystore
 *   keyPassword:      string  — password for the key (often same as keystorePassword)
 *   buildType?:       string  — "apk" (default) or "aab"
 *   flavor?:          string  — Gradle product flavor, e.g. "production" (optional)
 * }
 *
 * Returns the keystore path and signing config.
 */
function setupKeystore(certJson, workspaceDir) {
  const required = ['keystoreBase64', 'keystorePassword', 'keyAlias', 'keyPassword'];
  for (const key of required) {
    if (!certJson[key]) throw new Error(`credentials.json is missing required field: ${key}`);
  }

  fs.mkdirSync(workspaceDir, { recursive: true });

  const keystorePath = path.join(workspaceDir, 'release.keystore');
  fs.writeFileSync(keystorePath, Buffer.from(certJson.keystoreBase64, 'base64'));

  console.log('[KeystoreManager] Keystore written to', keystorePath);

  return {
    keystorePath,
    keystorePassword: certJson.keystorePassword,
    keyAlias:         certJson.keyAlias,
    keyPassword:      certJson.keyPassword,
    buildType:        certJson.buildType || 'apk',
    flavor:           certJson.flavor    || null,
  };
}

module.exports = { setupKeystore };
