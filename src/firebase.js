const admin = require('firebase-admin');
const path  = require('path');
const fs    = require('fs');
const config = require('./config');

let db;
let storageBucket;

function init() {
  const credPath = path.resolve(config.firebaseCredentialsPath);
  if (!fs.existsSync(credPath)) {
    throw new Error(`Firebase credentials not found at: ${credPath}`);
  }
  const credentials = require(credPath);
  admin.initializeApp({
    credential:    admin.credential.cert(credentials),
    storageBucket: config.storageBucket,
  });
  db            = admin.firestore();
  storageBucket = admin.storage().bucket();
  console.log('[Firebase] Initialized');
}

/**
 * Listen for build jobs with status "pending".
 * Calls onBuild(jobId, data) for each new pending job.
 */
function listenForPendingBuilds(onBuild) {
  return db
    .collection(config.buildsCollection)
    .where('status', '==', 'pending')
    .where('platform', '==', config.platform)
    .onSnapshot(snapshot => {
      snapshot.docChanges().forEach(change => {
        if (change.type === 'added') {
          onBuild(change.doc.id, change.doc.data());
        }
      });
    }, err => {
      console.error('[Firebase] Firestore listener error:', err);
    });
}

async function getBuild(jobId) {
  const doc = await db.collection(config.buildsCollection).doc(jobId).get();
  if (!doc.exists) return null;
  return { id: doc.id, ...doc.data() };
}

async function createBuild(data) {
  const ref = await db.collection(config.buildsCollection).add({
    ...data,
    platform:  config.platform,
    status:    'pending',
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  return ref.id;
}

async function updateBuild(jobId, updates) {
  await db.collection(config.buildsCollection).doc(jobId).update({
    ...updates,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
}

async function downloadFile(storagePath, localPath) {
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  await storageBucket.file(storagePath).download({ destination: localPath });
  console.log(`[Firebase] Downloaded gs://${storageBucket.name}/${storagePath} → ${localPath}`);
}

async function downloadJson(storagePath) {
  const [content] = await storageBucket.file(storagePath).download();
  return JSON.parse(content.toString('utf8'));
}

/**
 * Upload a local file to Firebase Storage.
 * Returns a signed download URL valid for 7 days.
 */
async function uploadFile(localPath, storagePath, contentType = 'application/octet-stream') {
  await storageBucket.upload(localPath, {
    destination: storagePath,
    metadata:    { contentType },
  });
  const file = storageBucket.file(storagePath);
  const [url] = await file.getSignedUrl({
    action:  'read',
    expires: Date.now() + 7 * 24 * 60 * 60 * 1000, // 7 days
  });
  console.log(`[Firebase] Uploaded ${localPath} → gs://${storageBucket.name}/${storagePath}`);
  return url;
}

/**
 * Append a chunk of log lines to the builds/{jobId}/logs subcollection.
 */
async function appendBuildLog(jobId, seq, step, lines) {
  await db
    .collection(config.buildsCollection)
    .doc(jobId)
    .collection('logs')
    .add({
      seq,
      step,
      lines,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
}

/**
 * Delete all documents in the builds/{jobId}/logs subcollection.
 * Called after build completes — logs are already in Firebase Storage.
 */
async function deleteLogsSubcollection(jobId) {
  const logsRef = db
    .collection(config.buildsCollection)
    .doc(jobId)
    .collection('logs');

  let totalDeleted = 0;
  let snap;

  do {
    snap = await logsRef.limit(400).get();
    if (snap.empty) break;
    const batch = db.batch();
    snap.docs.forEach(doc => batch.delete(doc.ref));
    await batch.commit();
    totalDeleted += snap.size;
  } while (snap.size === 400);

  console.log(`[Firebase] Deleted ${totalDeleted} log docs for job ${jobId}`);
}

/**
 * Delete the raw upload files (android.tar.gz + credentials.json) after build finishes.
 */
async function deleteUploadFiles(jobId) {
  const paths = [
    `builds/${jobId}/android.tar.gz`,
    `builds/${jobId}/credentials.json`,
  ];
  await Promise.all(paths.map(p =>
    storageBucket.file(p).delete({ ignoreNotFound: true })
      .then(() => console.log(`[Firebase] Deleted ${p}`))
      .catch(e => console.warn(`[Firebase] Could not delete ${p}: ${e.message}`))
  ));
}

/**
 * Find and reset any builds stuck "in_progress" from a previous server run.
 */
async function resetStaleBuilds() {
  const snap = await db
    .collection(config.buildsCollection)
    .where('status', '==', 'in_progress')
    .get();

  if (snap.empty) return 0;

  const batch = db.batch();
  snap.docs.forEach(doc => {
    batch.update(doc.ref, {
      status:    'failed',
      error:     'Server restarted while build was in progress',
      step:      'stale',
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  });
  await batch.commit();
  return snap.size;
}

async function updateBuildHeartbeat(jobId) {
  await db.collection(config.buildsCollection).doc(jobId).update({
    lastHeartbeat: admin.firestore.FieldValue.serverTimestamp(),
  });
}

async function updateServerHeartbeat(extraFields = {}) {
  await db.collection('server_status').doc('android_builder').set({
    alive:         true,
    lastHeartbeat: admin.firestore.FieldValue.serverTimestamp(),
    activeBuilds:  extraFields.activeBuilds ?? 0,
    ...extraFields,
  }, { merge: true });
}

async function markServerOffline() {
  await db.collection('server_status').doc('android_builder').set({
    alive:         false,
    lastHeartbeat: admin.firestore.FieldValue.serverTimestamp(),
  }, { merge: true });
}

module.exports = {
  init,
  listenForPendingBuilds,
  getBuild,
  createBuild,
  updateBuild,
  downloadFile,
  downloadJson,
  uploadFile,
  appendBuildLog,
  deleteLogsSubcollection,
  deleteUploadFiles,
  resetStaleBuilds,
  updateBuildHeartbeat,
  updateServerHeartbeat,
  markServerOffline,
};
