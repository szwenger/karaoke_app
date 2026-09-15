const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createLogger, format, sessionLogPath, pruneOldSessionLogs } = require('../src/log');

test('format() includes a timestamp, level, and joined message', () => {
  const line = format('WARN', ['mpv died', 42]);
  assert.match(line, /^\[\d{4}-\d\d-\d\dT.+Z\] \[WARN\] mpv died 42\n$/);
});

test('warn/error append timestamped lines to the given file', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-log-'));
  try {
    const logPath = path.join(dir, 'nested', 'server.log');
    const logger = createLogger(logPath);
    logger.warn('MEDIA_DIR not set');
    logger.error('mpv exited', 'code=1');
    const contents = await fs.readFile(logPath, 'utf8');
    const lines = contents.trim().split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0], /\[WARN\] MEDIA_DIR not set$/);
    assert.match(lines[1], /\[ERROR\] mpv exited code=1$/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('rotates the existing file to .old once it exceeds the size cap', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-log-rotate-'));
  try {
    const logPath = path.join(dir, 'server.log');
    await fs.writeFile(logPath, 'x'.repeat(6 * 1024 * 1024));
    const logger = createLogger(logPath);
    logger.warn('after rotation');
    const oldContents = await fs.readFile(`${logPath}.old`, 'utf8');
    assert.equal(oldContents.length, 6 * 1024 * 1024);
    const freshContents = await fs.readFile(logPath, 'utf8');
    assert.match(freshContents.trim(), /after rotation$/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('never throws even when the directory cannot be created', () => {
  // A file path where a path SEGMENT is itself an existing file (not a
  // directory) makes mkdirSync fail with ENOTDIR — logging must degrade to
  // console-only, not throw and take the caller down with it.
  const logger = createLogger(path.join(__filename, 'not-a-real-dir', 'server.log'));
  assert.doesNotThrow(() => logger.warn('should not throw'));
});

test('info() appends without throwing and the line eventually lands on disk', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-log-'));
  try {
    const logPath = path.join(dir, 'server.log');
    const logger = createLogger(logPath);
    assert.doesNotThrow(() => logger.info('thumbnail extracted'));
    // info() writes via async fs.appendFile (must never block the event loop) — give it a
    // moment to actually land rather than asserting on it synchronously.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const contents = await fs.readFile(logPath, 'utf8');
    assert.match(contents, /\[INFO\] thumbnail extracted$/m);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('sessionLogPath() names a file after its timestamp, safe for a real filesystem', () => {
  const p = sessionLogPath('/logs', new Date('2026-01-02T03:04:05.678Z'));
  assert.equal(path.basename(p), 'server-2026-01-02T03-04-05-678Z.log');
});

test('pruneOldSessionLogs() keeps only the N most recent server-*.log files and leaves anything else alone', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke-log-prune-'));
  try {
    const entries = [
      ['server-a.log', 1_000_000],
      ['server-b.log', 2_000_000],
      ['server-c.log', 3_000_000],
      ['unrelated.log', 9_000_000],
    ];
    for (const [name, mtimeMs] of entries) {
      const p = path.join(dir, name);
      await fs.writeFile(p, 'x');
      await fs.utimes(p, mtimeMs / 1000, mtimeMs / 1000);
    }
    pruneOldSessionLogs(dir, 2);
    const remaining = (await fs.readdir(dir)).sort();
    assert.deepEqual(remaining, ['server-b.log', 'server-c.log', 'unrelated.log']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
