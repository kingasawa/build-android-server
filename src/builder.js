const fs   = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const firebase = require('./firebase');
const { setupKeystore } = require('./keystoreManager');
const config = require('./config');
const BuildLogger = require('./logger').BuildLogger;

// ── Concurrency queue ────────────────────────────────────────────────────────
const MAX_PARALLEL_BUILDS = parseInt(process.env.MAX_PARALLEL_BUILDS || '2', 10);
let runningBuilds = 0;
const buildQueue = []; // [{jobId, buildData, resolve, reject}]

function drainQueue() {
  while (buildQueue.length > 0 && runningBuilds < MAX_PARALLEL_BUILDS) {
    const { jobId, buildData, resolve, reject } = buildQueue.shift();
    runningBuilds++;
    console.log(`[Queue] Starting job ${jobId} (running: ${runningBuilds}/${MAX_PARALLEL_BUILDS}, queued: ${buildQueue.length})`);
    _processBuild(jobId, buildData).then(resolve).catch(reject).finally(() => {
      activeBuilds.delete(jobId);
      runningBuilds--;
      console.log(`[Queue] Job ${jobId} finished (running: ${runningBuilds}/${MAX_PARALLEL_BUILDS})`);
      drainQueue();
    });
  }
}

const activeBuilds = new Set();

/**
 * Run a command via Windows cmd.exe, streaming stdout/stderr to console and logger.
 * safeCommand — optional version logged in place of command (to redact secrets).
 */
function run(command, { cwd, env } = {}, logger = null, safeCommand = null) {
  return new Promise((resolve, reject) => {
    const logLine = `[RUN] ${safeCommand || command}${cwd ? `  (cwd: ${cwd})` : ''}`;
    console.log(`\n${logLine}`);
    if (logger) logger.writeLine(logLine);

    const child = spawn('cmd', ['/c', command], {
      cwd,
      env: env || process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stderr = '';

    child.stdout.on('data', d => {
      process.stdout.write(d);
      if (logger) logger.write(d);
    });
    child.stderr.on('data', d => {
      stderr += d.toString();
      process.stderr.write(d);
      if (logger) logger.write(d);
    });

    child.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`Exit ${code}: ${safeCommand || command}\n${stderr.slice(-800)}`));
    });
    child.on('error', reject);
  });
}

/**
 * Capitalize first letter — used to build Gradle task names from flavor.
 */
function cap(str) {
  return str ? str.charAt(0).toUpperCase() + str.slice(1) : '';
}

/**
 * Resolve the android/ directory after extraction.
 *
 * Case A — full project (React Native): extracts to projectDir\ with android\ subdirectory.
 * Case B — android-only: content is extracted directly into projectDir\ (has gradlew.bat at root).
 *
 * In case B we reorganise projectDir → android\ and recreate projectDir.
 */
function resolveAndroidDir(projectDir, workspaceDir) {
  const androidDir = path.join(projectDir, 'android');

  if (fs.existsSync(androidDir) && fs.existsSync(path.join(androidDir, 'gradlew.bat'))) {
    return androidDir; // Case A
  }

  if (fs.existsSync(path.join(projectDir, 'gradlew.bat'))) {
    // Case B — move projectDir → android\
    const tmp = workspaceDir + '__android_tmp';
    fs.renameSync(projectDir, tmp);
    fs.mkdirSync(projectDir, { recursive: true });
    fs.renameSync(tmp, androidDir);
    console.log('[Builder] Detected android-only tar.gz; reorganised into android\\ subdirectory');
    return androidDir;
  }

  throw new Error('Cannot locate android directory (no gradlew.bat found)');
}

/**
 * Inject signing config into android/gradle.properties.
 *
 * AGP reads android.injected.signing.* from gradle.properties the same way
 * it reads them from -P flags — this avoids cmd.exe quoting issues entirely
 * and keeps passwords out of the command line / log output.
 */
function injectSigningProps(androidDir, keystoreInfo) {
  const gradlePropsPath = path.join(androidDir, 'gradle.properties');

  // Gradle needs forward slashes even on Windows
  const keystorePathFwd = keystoreInfo.keystorePath.replace(/\\/g, '/');

  const block = [
    '',
    '# --- injected by build-android-server ---',
    `android.injected.signing.store.file=${keystorePathFwd}`,
    `android.injected.signing.store.password=${keystoreInfo.keystorePassword}`,
    `android.injected.signing.key.alias=${keystoreInfo.keyAlias}`,
    `android.injected.signing.key.password=${keystoreInfo.keyPassword}`,
  ].join('\r\n');

  fs.appendFileSync(gradlePropsPath, block, 'utf8');
  console.log('[Builder] Signing props injected into gradle.properties');
}

/**
 * Find the built APK or AAB after Gradle finishes.
 * Returns the local path or null if not found.
 */
function findArtifact(androidDir, buildType, flavor) {
  if (buildType === 'aab') {
    const candidates = flavor ? [
      path.join(androidDir, `app\\build\\outputs\\bundle\\${flavor}Release\\app-${flavor}-release.aab`),
      path.join(androidDir, `app\\build\\outputs\\bundle\\${flavor}Release\\app-release.aab`),
    ] : [
      path.join(androidDir, 'app\\build\\outputs\\bundle\\release\\app-release.aab'),
    ];
    return candidates.find(p => fs.existsSync(p)) || null;
  }

  // APK
  const candidates = flavor ? [
    path.join(androidDir, `app\\build\\outputs\\apk\\${flavor}\\release\\app-${flavor}-release.apk`),
    path.join(androidDir, `app\\build\\outputs\\apk\\${flavor}\\release\\app-release.apk`),
  ] : [
    path.join(androidDir, 'app\\build\\outputs\\apk\\release\\app-release.apk'),
    path.join(androidDir, 'app\\build\\outputs\\apk\\release\\app-release-unsigned.apk'),
  ];
  return candidates.find(p => fs.existsSync(p)) || null;
}

/**
 * Upload build.log to Firebase Storage.
 */
async function uploadBuildLog(jobId, logFilePath) {
  console.log(`[Builder] build.log path: ${logFilePath} | exists: ${fs.existsSync(logFilePath)}`);
  if (!fs.existsSync(logFilePath)) {
    console.error(`[Builder] build.log not found at: ${logFilePath}`);
    return {};
  }
  try {
    const buildLogUrl = await firebase.uploadFile(
      logFilePath,
      `builds/${jobId}/build.log`,
      'text/plain'
    );
    console.log(`[Builder] Uploaded build.log for job ${jobId} → ${buildLogUrl}`);
    return { buildLogUrl };
  } catch (e) {
    console.error(`[Builder] Could not upload build.log: ${e.message}`);
    return {};
  }
}

/**
 * Main build pipeline for a single Android job.
 */
async function _processBuild(jobId, buildData) {
  const workspaceDir = path.join(config.workspacePath, jobId);
  const projectDir   = path.join(workspaceDir, 'project');
  const logFilePath  = path.join(workspaceDir, 'build.log');

  const header = `${'='.repeat(60)}\n[Builder] Starting job ${jobId}\n${'='.repeat(60)}`;
  console.log(`\n${header}\n`);
  console.log('[Builder] buildData:', JSON.stringify(buildData, null, 2));

  fs.mkdirSync(projectDir, { recursive: true });

  const logger = new BuildLogger(jobId, logFilePath, firebase);

  const log    = (msg) => { console.log(msg);   logger.writeLine(msg); };
  const logErr = (msg) => { console.error(msg); logger.writeLine(`[ERROR] ${msg}`); };

  // ── Per-build heartbeat ──────────────────────────────────────────────────
  const HEARTBEAT_INTERVAL_MS = 20_000;
  const heartbeatTimer = setInterval(() => {
    firebase.updateBuildHeartbeat(jobId).catch(e =>
      console.warn(`[Builder] Heartbeat update failed for ${jobId}: ${e.message}`)
    );
  }, HEARTBEAT_INTERVAL_MS);

  const stopHeartbeat = () => clearInterval(heartbeatTimer);

  let keystoreInfo;

  try {
    // ── Initialising ────────────────────────────────────────────
    logger.startStep('initialising');
    const tarGzPath       = buildData.tarGzPath       || `builds/${jobId}/android.tar.gz`;
    const credentialsPath = buildData.credentialsPath || `builds/${jobId}/credentials.json`;
    log(`[Builder] tarGzPath:       ${tarGzPath}`);
    log(`[Builder] credentialsPath: ${credentialsPath}`);
    await firebase.updateBuild(jobId, { status: 'in_progress', step: 'initialising', startedAt: new Date().toISOString() });
    logger.endStep('success');

    // ── Download ─────────────────────────────────────────────────
    logger.startStep('downloading');
    await firebase.updateBuild(jobId, { step: 'downloading' });
    const tarGzLocal = path.join(workspaceDir, 'android.tar.gz');
    await firebase.downloadFile(tarGzPath, tarGzLocal);
    const certJson = await firebase.downloadJson(credentialsPath);
    log('[Builder] Download complete');
    logger.endStep('success');

    // ── Extract ──────────────────────────────────────────────────
    logger.startStep('extracting');
    await firebase.updateBuild(jobId, { step: 'extracting' });
    // Windows 10+ tar.exe supports -xzf natively
    await run(`tar -xzf "${tarGzLocal}" -C "${projectDir}"`, {}, logger);
    const androidDir = resolveAndroidDir(projectDir, workspaceDir);
    log(`[Builder] android directory: ${androidDir}`);
    logger.endStep('success');

    // ── npm install (React Native only) ──────────────────────────
    const hasPackageJson = fs.existsSync(path.join(projectDir, 'package.json'));
    if (hasPackageJson) {
      logger.startStep('npm_install');
      await firebase.updateBuild(jobId, { step: 'npm_install' });
      await run('npm install --legacy-peer-deps', { cwd: projectDir }, logger);
      logger.endStep('success');
    } else {
      log('[Builder] No package.json found — skipping npm install');
    }

    // ── Setup keystore ───────────────────────────────────────────
    logger.startStep('setup_keystore');
    await firebase.updateBuild(jobId, { step: 'setup_keystore' });
    keystoreInfo = setupKeystore(certJson, workspaceDir);
    // Inject signing props into gradle.properties — passwords stay off the command line
    injectSigningProps(androidDir, keystoreInfo);
    log(`[Builder] Keystore ready — buildType: ${keystoreInfo.buildType}, flavor: ${keystoreInfo.flavor || 'none'}`);
    logger.endStep('success');

    // ── Gradle build ─────────────────────────────────────────────
    logger.startStep('gradle_build');
    await firebase.updateBuild(jobId, { step: 'gradle_build' });

    const gradleTask = keystoreInfo.buildType === 'aab'
      ? (keystoreInfo.flavor ? `bundle${cap(keystoreInfo.flavor)}Release` : 'bundleRelease')
      : (keystoreInfo.flavor ? `assemble${cap(keystoreInfo.flavor)}Release` : 'assembleRelease');

    log(`[Builder] Gradle task: ${gradleTask}`);

    await run(
      `gradlew.bat ${gradleTask} --no-daemon --stacktrace`,
      { cwd: androidDir },
      logger
    );
    logger.endStep('success');

    // ── Upload artifact ──────────────────────────────────────────
    logger.startStep('uploading_artifact');
    await firebase.updateBuild(jobId, { step: 'uploading_artifact' });

    const artifactLocal = findArtifact(androidDir, keystoreInfo.buildType, keystoreInfo.flavor);
    if (!artifactLocal) {
      throw new Error(`Built artifact not found. buildType=${keystoreInfo.buildType}, flavor=${keystoreInfo.flavor || 'none'}`);
    }

    const artifactName = path.basename(artifactLocal);
    const storagePath  = `builds/${jobId}/${artifactName}`;
    const artifactUrl  = await firebase.uploadFile(artifactLocal, storagePath);
    log(`[Builder] Artifact URL: ${artifactUrl}`);
    logger.endStep('success');

    // ── Done ─────────────────────────────────────────────────────
    log(`[Builder] Job ${jobId} completed successfully`);
    stopHeartbeat();
    await logger.close();

    const logUrls = await uploadBuildLog(jobId, logFilePath);

    await firebase.updateBuild(jobId, {
      status:       'success',
      step:         'done',
      artifactPath: storagePath,
      artifactUrl,
      buildType:    keystoreInfo.buildType,
      ...logUrls,
      finishedAt:   new Date().toISOString(),
      error:        null,
    });

    await firebase.deleteLogsSubcollection(jobId).catch(e =>
      console.warn(`[Builder] Could not delete log subcollection: ${e.message}`)
    );
    await firebase.deleteUploadFiles(jobId).catch(e =>
      console.warn(`[Builder] Could not delete upload files: ${e.message}`)
    );

    console.log(`\n[Builder] Job ${jobId} completed — artifact: ${artifactUrl}\n`);

  } catch (err) {
    logger.endStep('failed', err.message);
    logErr(`[Builder] Job ${jobId} FAILED: ${err.message}`);
    stopHeartbeat();
    await logger.close().catch(() => {});

    const logUrls = await uploadBuildLog(jobId, logFilePath).catch(() => ({}));

    await firebase.updateBuild(jobId, {
      status:     'failed',
      step:       'error',
      error:      err.message,
      ...logUrls,
      finishedAt: new Date().toISOString(),
    }).catch(() => {});

    await firebase.deleteLogsSubcollection(jobId).catch(e =>
      console.warn(`[Builder] Could not delete log subcollection: ${e.message}`)
    );
    await firebase.deleteUploadFiles(jobId).catch(e =>
      console.warn(`[Builder] Could not delete upload files: ${e.message}`)
    );
  } finally {
    try {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
      console.log(`[Builder] Cleaned up workspace: ${workspaceDir}`);
    } catch (e) {
      console.warn(`[Builder] Failed to clean workspace: ${e.message}`);
    }
  }
}

/**
 * Public entry point — enqueues a build job respecting MAX_PARALLEL_BUILDS.
 */
function processBuild(jobId, buildData) {
  if (activeBuilds.has(jobId)) {
    console.log(`[Queue] Job ${jobId} already active, skipping`);
    return Promise.resolve();
  }
  activeBuilds.add(jobId);

  return new Promise((resolve, reject) => {
    if (runningBuilds < MAX_PARALLEL_BUILDS) {
      runningBuilds++;
      console.log(`[Queue] Starting job ${jobId} immediately (running: ${runningBuilds}/${MAX_PARALLEL_BUILDS})`);
      _processBuild(jobId, buildData).then(resolve).catch(reject).finally(() => {
        activeBuilds.delete(jobId);
        runningBuilds--;
        console.log(`[Queue] Job ${jobId} finished (running: ${runningBuilds}/${MAX_PARALLEL_BUILDS})`);
        drainQueue();
      });
    } else {
      console.log(`[Queue] Job ${jobId} queued (running: ${runningBuilds}/${MAX_PARALLEL_BUILDS}, queued: ${buildQueue.length + 1})`);
      firebase.updateBuild(jobId, { status: 'queued', step: 'waiting_in_queue' }).catch(() => {});
      buildQueue.push({ jobId, buildData, resolve, reject });
    }
  });
}

module.exports = { processBuild, activeBuilds };
