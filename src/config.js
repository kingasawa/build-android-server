require('dotenv').config();
const path = require('path');

module.exports = {
  port:                    parseInt(process.env.PORT || '3001', 10),
  firebaseCredentialsPath: process.env.FIREBASE_CREDENTIALS_PATH || './firebase-credentials.json',
  storageBucket:           process.env.FIREBASE_STORAGE_BUCKET,
  buildsCollection:        process.env.BUILDS_COLLECTION || 'builds',
  platform:                'android',
  workspacePath:           process.env.WORKSPACE_PATH   || '/tmp/build-android/workspaces',
};
