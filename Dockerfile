# The server for playing on a TV app, without mpv. See docker-compose.yml.
FROM node:22.23.5-trixie-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg python3 ca-certificates \
  && rm -rf /var/lib/apt/lists/*
ADD --chmod=755 --checksum=sha256:72dc239eb5d7706361f166198753981d5353ef2d44672d0a5034a57ce595b26d \
  https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.06/yt-dlp /usr/local/bin/yt-dlp
WORKDIR /app
COPY package.json package-lock.json ./
COPY scripts/copy-vendor.js scripts/
RUN npm ci --omit=dev && npm cache clean --force
COPY LICENSE config.example.json ./
COPY src src
COPY platform platform
COPY public public
COPY assets assets
RUN node scripts/copy-vendor.js && mkdir -p /data/cache && chown -R node:node /data
ENV NODE_ENV=production KARAOKE_PLAYER=tv MEDIA_DIR=/songs KARAOKE_DATA_DIR=/data \
  KARAOKE_CACHE_DIR=/data/cache KARAOKE_LOG_DIR=/data/logs KARAOKE_CONFIG_PATH=/data/config.json
USER node
VOLUME /data
EXPOSE 3000
# Rare after the start: each check starts a Node process, more work than the idle server itself.
HEALTHCHECK --interval=10m --start-period=10m --start-interval=5s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/tv/info').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/server.js"]
