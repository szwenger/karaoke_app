const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createLogger, format } = require('../src/log');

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
