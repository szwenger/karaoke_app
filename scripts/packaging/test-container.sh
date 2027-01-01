#!/usr/bin/env bash
# Starts the container image given as $1 the way docker-compose.yml does and checks the basics.
set -euo pipefail
image=$1
name="karaoke-test-$$"
trap 'docker rm -fv "$name" > /dev/null' EXIT

if docker run --rm -e KARAOKE_ADMIN_PIN= "$image" > /dev/null 2>&1; then
  echo 'It must not start with an empty PIN.' >&2
  exit 1
fi

docker run -d --name "$name" --user 568:568 --read-only --tmpfs /tmp --tmpfs /data:uid=568,gid=568 \
  --tmpfs /songs:ro -e KARAOKE_ADMIN_PIN=0042 "$image" > /dev/null
docker exec -i "$name" node - <<'JS' || { docker logs "$name"; exit 1; }
const WebSocket = require('/app/node_modules/ws');
const base = 'http://127.0.0.1:3000';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const expect = (what, got, wanted) => { if (got !== wanted) throw new Error(`${what}: ${got} instead of ${wanted}`); };
(async () => {
  for (let i = 0; i < 60 && !(await fetch(`${base}/tv/info`).catch(() => null))?.ok; i += 1) await sleep(500);
  expect('settings without the PIN', (await post('/api/settings', { catalogueEnabled: true })).status, 401);
  expect('login with the PIN', (await post('/api/admin/login', { pin: '0042' })).status, 200);
  const ws = new WebSocket(`${base.replace('http', 'ws')}/tv`);
  const urls = {};
  ws.on('message', (data) => { const m = JSON.parse(data); if (m.url) urls[m.type] = m.url; });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  ws.send(JSON.stringify({ type: 'hello', id: 'test' }));
  for (let i = 0; i < 60 && !(urls.load && urls.screen); i += 1) await sleep(250);
  for (const type of ['load', 'screen']) expect(`${type} ${urls[type]}`, (await fetch(base + urls[type])).status, 200);
  console.log('Container test passed.');
  process.exit();
})().catch((err) => { console.error(err.message); process.exit(1); });
JS
docker exec "$name" sh -c 'yt-dlp --version && ffmpeg -version | head -1'
