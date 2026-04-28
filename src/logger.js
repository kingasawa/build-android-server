/**
 * BuildLogger — ghi log ra file local (có sections) và đẩy lên Firestore theo từng chunk.
 *
 * ── Log file format ──────────────────────────────────────────────────────────
 *
 *  Dòng log thường:
 *    [ISO_TIMESTAMP] <message>
 *
 *  Section start marker:
 *    ##[STEP_START] {"id":"gradle_build","label":"Building with Gradle","startedAt":"..."}
 *
 *  Section end marker:
 *    ##[STEP_END]   {"id":"gradle_build","status":"success","finishedAt":"...","durationMs":1234}
 *    ##[STEP_END]   {"id":"gradle_build","status":"failed","finishedAt":"...","durationMs":1234,"error":"..."}
 *
 * ── Firestore subcollection ──────────────────────────────────────────────────
 *  builds/{jobId}/logs/{autoId}:
 *    { seq, step, lines: string[], createdAt }
 */

const fs   = require('fs');
const path = require('path');

const STEP_LABELS = {
  initialising:        'Initialising',
  downloading:         'Downloading source files',
  extracting:          'Extracting archive',
  npm_install:         'npm install',
  setup_keystore:      'Setting up keystore',
  gradle_build:        'Building with Gradle',
  uploading_artifact:  'Uploading APK/AAB',
  done:                'Done',
  error:               'Build failed',
};

class BuildLogger {
  constructor(jobId, logFilePath, firebaseModule, opts = {}) {
    this.jobId         = jobId;
    this.firebase      = firebaseModule;
    this.flushInterval = opts.flushIntervalMs    ?? 5000;
    this.flushThresh   = opts.flushLineThreshold ?? 80;

    this._buffer      = [];
    this._seq         = 0;
    this._closed      = false;
    this._currentStep = 'initialising';
    this._stepStart   = null;

    fs.mkdirSync(path.dirname(logFilePath), { recursive: true });
    this._fileStream = fs.createWriteStream(logFilePath, { flags: 'a', encoding: 'utf8' });
    this._timer = setInterval(() => this._flush(), this.flushInterval);
  }

  startStep(stepId, label) {
    this._currentStep = stepId;
    this._stepStart   = new Date();
    const marker = `##[STEP_START] ${JSON.stringify({
      id:        stepId,
      label:     label || STEP_LABELS[stepId] || stepId,
      startedAt: this._stepStart.toISOString(),
    })}`;
    this._writeDirect(marker);
  }

  endStep(status = 'success', error) {
    const now = new Date();
    const marker = `##[STEP_END]   ${JSON.stringify({
      id:         this._currentStep,
      status,
      finishedAt: now.toISOString(),
      durationMs: this._stepStart ? now - this._stepStart : 0,
      ...(error && { error }),
    })}`;
    this._writeDirect(marker);
  }

  writeLine(line) {
    if (this._closed) return;
    this._writeDirect(`[${new Date().toISOString()}] ${line}`);
  }

  write(text) {
    for (const line of text.toString().split('\n')) {
      if (line.trim()) this.writeLine(line);
    }
  }

  _writeDirect(line) {
    if (this._closed) return;
    this._fileStream.write(line + '\n');
    this._buffer.push({ step: this._currentStep, line });
    if (this._buffer.length >= this.flushThresh) this._flush();
  }

  async _flush() {
    if (this._buffer.length === 0) return;
    const items = this._buffer.splice(0);
    const seq   = this._seq++;
    const step  = items[items.length - 1].step;
    const lines = items.map(i => i.line);
    try {
      await this.firebase.appendBuildLog(this.jobId, seq, step, lines);
    } catch (err) {
      process.stderr.write(`[Logger] Failed to flush log chunk seq=${seq}: ${err.message}\n`);
    }
  }

  async close() {
    if (this._closed) return;
    this._closed = true;
    clearInterval(this._timer);
    await this._flush();
    await new Promise(res => this._fileStream.end(res));
  }
}

module.exports = { BuildLogger, STEP_LABELS };
