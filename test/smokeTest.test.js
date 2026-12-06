const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

// Runs smoke-test.sh against a fake install folder, with every system tool and
// the bundled Node stubbed, so nothing is installed and no server starts.
const SCRIPT = path.join(__dirname, '..', 'scripts', 'packaging', 'smoke-test.sh');
const options = { skip: process.platform !== 'linux' };

// `strayWrite` is a server that writes next to its code wherever permissions
// allow it: not as the ordinary user, silently succeeding as root.
async function runSmoke(t, { strayWrite }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'karaoke smoke '));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const app = path.join(root, 'app');
  const bin = path.join(root, 'bin');
  await fs.mkdir(path.join(app, 'runtime', 'bin'), { recursive: true });
  await fs.mkdir(bin);
  await fs.mkdir(path.join(root, 'home')); // useradd --create-home makes it for real
  const node = `#!/bin/sh
settings="$HOME/.local/share/karaoke-app/settings.json"
if [ "$1" = -e ]; then while [ ! -s "$settings" ]; do sleep 0.05; done; exit 0; fi
${strayWrite ? '[ -n "$AS_USER" ] || : >"$KARAOKE_APP_DIR/stray"' : ''}
mkdir -p "$KARAOKE_DATA_DIR"
echo '{}' >"$settings"
exec sleep 30
`;
  await fs.writeFile(path.join(app, 'runtime', 'bin', 'node'), node, { mode: 0o755 });
  const stubs = { dnf: 'exit 0', 'karaoke-queue': 'exit 0', python3: 'exit 0', id: 'exit 0', runuser: 'shift 3; AS_USER=1 exec "$@"' };
  for (const [name, body] of Object.entries(stubs)) {
    await fs.writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  const pkg = path.join(root, 'x.rpm');
  await fs.writeFile(pkg, '');
  const env = { ...process.env, CI: 'true', PATH: `${bin}${path.delimiter}${process.env.PATH}`, KARAOKE_APP_DIR: app, KARAOKE_SMOKE_HOME: path.join(root, 'home') };
  return new Promise((resolve) => {
    execFile('bash', [SCRIPT, pkg], { env, timeout: 20_000 }, (err, stdout, stderr) => resolve({ code: err ? err.code ?? 'killed' : 0, stdout, stderr }));
  });
}

test('smoke-test.sh passes for a server that keeps out of its install folder', options, async (t) => {
  const result = await runSmoke(t, { strayWrite: false });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Smoke test passed/);
});

test('smoke-test.sh fails for a server that writes next to its code', options, async (t) => {
  const result = await runSmoke(t, { strayWrite: true });
  assert.notEqual(result.code, 0, result.stdout);
  assert.match(result.stderr, /install folder .* changed/);
});
