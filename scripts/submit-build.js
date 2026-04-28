#!/usr/bin/env node
/**
 * submit-build.js — Tạo một Android build job mới trên build-android-server
 *
 * Usage:
 *   node scripts/submit-build.js --tar <path\to\android.tar.gz> --cert <path\to\credentials.json>
 *
 * credentials.json shape:
 * {
 *   "keystoreBase64":   "<base64 of .jks file>",
 *   "keystorePassword": "password",
 *   "keyAlias":         "my-alias",
 *   "keyPassword":      "key-password",
 *   "buildType":        "apk",        // or "aab" — default: "apk"
 *   "flavor":           "production"  // optional Gradle flavor
 * }
 *
 * Script này sẽ:
 *   1. Upload android.tar.gz lên Firebase Storage
 *   2. Upload credentials.json lên Firebase Storage
 *   3. Tạo Firestore document với status "pending"
 *   4. In ra jobId để theo dõi
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const admin = require('firebase-admin');
const fs    = require('fs');
const path  = require('path');

// ── Parse arguments ────────────────────────────────────────────────────────
const args = process.argv.slice(2);
function getArg(flag) {
  const idx = args.indexOf(flag);
  return idx !== -1 ? args[idx + 1] : null;
}
const tarGzPath = getArg('--tar');
const certPath  = getArg('--cert');

if (!tarGzPath || !certPath) {
  console.error('Usage: node scripts/submit-build.js --tar <android.tar.gz> --cert <credentials.json>');
  process.exit(1);
}
if (!fs.existsSync(tarGzPath)) { console.error('File not found:', tarGzPath); process.exit(1); }
if (!fs.existsSync(certPath))  { console.error('File not found:', certPath);  process.exit(1); }

// ── Init Firebase ──────────────────────────────────────────────────────────
const credPath    = path.resolve(process.env.FIREBASE_CREDENTIALS_PATH || './firebase-credentials.json');
const credentials = require(credPath);

admin.initializeApp({
  credential:    admin.credential.cert(credentials),
  storageBucket: process.env.FIREBASE_STORAGE_BUCKET,
});

const db     = admin.firestore();
const bucket = admin.storage().bucket();
const col    = process.env.BUILDS_COLLECTION || 'android_builds';

// ── Upload helper ──────────────────────────────────────────────────────────
async function upload(localPath, destPath) {
  console.log(`Uploading ${path.basename(localPath)} → gs://${bucket.name}/${destPath} ...`);
  await bucket.upload(localPath, { destination: destPath });
  console.log('  ✓ Done');
  return destPath;
}

// ── Main ───────────────────────────────────────────────────────────────────
(async () => {
  try {
    const jobId = Date.now().toString();

    const tarDest  = `builds/${jobId}/android.tar.gz`;
    const certDest = `builds/${jobId}/credentials.json`;

    await upload(tarGzPath, tarDest);
    await upload(certPath,  certDest);

    console.log('\nCreating Firestore job document...');
    await db.collection(col).doc(jobId).set({
      platform:        'android',
      status:          'pending',
      tarGzPath:       tarDest,
      credentialsPath: certDest,
      createdAt:       admin.firestore.FieldValue.serverTimestamp(),
      updatedAt:       admin.firestore.FieldValue.serverTimestamp(),
    });

    console.log(`\n✅ Android build job created!`);
    console.log(`   Job ID : ${jobId}`);
    console.log(`   Collection: ${col}`);
    process.exit(0);
  } catch (err) {
    console.error('Error:', err.message);
    process.exit(1);
  }
})();
