const fs = require('node:fs/promises');
const path = require('node:path');

// Deliberately NOT in .cache/ (see .gitignore) — that directory is documented
// as disposable/regenerated, and a party's play history isn't. Append-only
// JSONL: one JSON object per real play, no read-modify-write per write.
const DEFAULT_LOG_PATH = path.join(__dirname, '..', 'data', 'stats-log.jsonl');

// A "session" is a run of plays with no gap longer than this between
// consecutive songs — used for avgSongsPerSession/longestSession (party) and
// biggestNight (personal). Rough proxy for "one night out", not exact.
const SESSION_GAP_MS = 2 * 60 * 60 * 1000;

async function loadStatsLog(logPath = DEFAULT_LOG_PATH) {
  let raw;
  try {
    raw = await fs.readFile(logPath, 'utf8');
  } catch {
    return []; // missing file, first run — start empty, never fatal
  }
  return parseJsonl(raw);
}

function parseJsonl(raw) {
  return raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null; // a corrupt/truncated line (e.g. crash mid-write) — skip it, don't fail the whole load
      }
    })
    .filter(Boolean);
}

// Host-local YYYY-MM-DD. Days used to be toISOString() (UTC) while hours were
// local, so a late-evening play could land on "tomorrow" — and the admin's
// delete-by-date picker works in local days, so everything uses local now.
function localDayKey(timestamp) {
  const d = new Date(timestamp);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function toRecord(entry) {
  return {
    songId: entry.songId,
    title: entry.title ?? null,
    artist: entry.artist ?? null,
    duration: entry.duration ?? null,
    deviceId: entry.deviceId ?? null,
    addedBy: entry.addedBy ?? null,
    startedAt: entry.startedAt ?? Date.now(),
  };
}

const recordKey = (e) => `${e.songId}|${e.startedAt}|${e.deviceId ?? ''}`;

function groupSessions(entriesSortedByTime) {
  const sessions = [];
  let current = [];
  for (const entry of entriesSortedByTime) {
    if (current.length === 0 || entry.startedAt - current[current.length - 1].startedAt <= SESSION_GAP_MS) {
      current.push(entry);
    } else {
      sessions.push(current);
      current = [entry];
    }
  }
  if (current.length) sessions.push(current);
  return sessions;
}

// Returns the [key, count] pair with the highest count, or null for an empty map.
function topEntry(counts) {
  let best = null;
  for (const pair of counts) {
    if (!best || pair[1] > best[1]) best = pair;
  }
  return best;
}

// In-memory array of play records, mirrored to an append-only JSONL file.
// Aggregation (top-N, party/personal breakdowns) is a plain filter+count+sort
// over the array, computed fresh per request — no incremental counters, no
// cache invalidation. Fine at this app's real scale (a home party, hundreds
// to low thousands of plays over months), same complexity tier as
// src/scanCache.js.
class StatsLog {
  #entries;
  #logPath;
  // Every file write (append or full rewrite) runs through this chain, so a
  // play recorded mid-delete can't be appended to the old file right before
  // the rewrite's rename replaces it.
  #writeChain = Promise.resolve();

  constructor(entries = [], logPath = DEFAULT_LOG_PATH) {
    this.#entries = entries;
    this.#logPath = logPath;
  }

  #enqueueWrite(fn) {
    const run = this.#writeChain.then(async () => {
      await fs.mkdir(path.dirname(this.#logPath), { recursive: true });
      await fn();
    });
    this.#writeChain = run.catch(() => {}); // one failed write mustn't wedge every later one
    return run;
  }

  // Content is snapshotted now, not when the write runs — a play pushed after
  // this call gets its own later append instead of being written twice.
  #rewriteFile() {
    const content = this.#entries.map((e) => `${JSON.stringify(e)}\n`).join('');
    return this.#enqueueWrite(async () => {
      const tmpPath = `${this.#logPath}.tmp`;
      await fs.writeFile(tmpPath, content, 'utf8');
      await fs.rename(tmpPath, this.#logPath); // atomic swap — a crash mid-write leaves the old log intact
    });
  }

  #appendRecords(records) {
    const content = records.map((e) => `${JSON.stringify(e)}\n`).join('');
    return this.#enqueueWrite(() => fs.appendFile(this.#logPath, content, 'utf8'));
  }

  // Called the moment a song actually starts playing (see
  // PlaybackOrchestrator#tryAdvance) — starting counts as a play, no
  // completion threshold (matches how most streaming services count one).
  async recordPlay(entry) {
    const record = toRecord(entry);
    this.#entries.push(record);
    await this.#appendRecords([record]);
    return record;
  }

  getEntries() {
    return [...this.#entries];
  }

  countWhere(predicate) {
    return this.#entries.filter(predicate).length;
  }

  // Returns how many plays were removed.
  async deleteWhere(predicate) {
    const kept = this.#entries.filter((e) => !predicate(e));
    const removed = this.#entries.length - kept.length;
    if (removed === 0) return 0;
    this.#entries = kept;
    await this.#rewriteFile();
    return removed;
  }

  // Merges an exported JSONL file into the log. Lines that aren't a play
  // record are counted as invalid; records already present (same song,
  // start time and device) are skipped, so re-importing a file is harmless.
  async importJsonl(raw) {
    const parsed = parseJsonl(raw);
    const lineCount = raw.split(/\r?\n/).filter((l) => l.trim()).length;
    const valid = parsed.filter((e) => e && typeof e.songId === 'string' && e.songId && Number.isFinite(e.startedAt));
    const seen = new Set(this.#entries.map(recordKey));
    const fresh = [];
    for (const entry of valid) {
      const record = toRecord(entry);
      const key = recordKey(record);
      if (seen.has(key)) continue;
      seen.add(key);
      fresh.push(record);
    }
    if (fresh.length) {
      this.#entries.push(...fresh);
      await this.#appendRecords(fresh);
    }
    return { imported: fresh.length, duplicates: valid.length - fresh.length, invalid: lineCount - valid.length };
  }

  // `windowDays: null` means all-time (used for "best of all time").
  getTopSongs({ windowDays = null, limit = 5 } = {}) {
    const cutoff = windowDays ? Date.now() - windowDays * 24 * 60 * 60 * 1000 : null;
    const counts = new Map();
    for (const entry of this.#entries) {
      if (cutoff !== null && entry.startedAt < cutoff) continue;
      const existing = counts.get(entry.songId);
      if (existing) existing.count += 1;
      else counts.set(entry.songId, { songId: entry.songId, title: entry.title, artist: entry.artist, count: 1 });
    }
    return [...counts.values()].sort((a, b) => b.count - a.count).slice(0, limit);
  }

  // Party-wide aggregates, viewable by everyone (settings.showPartyStats).
  getPartyStats() {
    const totalPlaysAllTime = this.#entries.length;
    const uniqueDevices = new Set(this.#entries.map((e) => e.deviceId).filter(Boolean)).size;

    const dayCounts = new Map();
    const hourCounts = new Map();
    for (const entry of this.#entries) {
      const d = new Date(entry.startedAt);
      const dayKey = localDayKey(entry.startedAt);
      dayCounts.set(dayKey, (dayCounts.get(dayKey) || 0) + 1);
      hourCounts.set(d.getHours(), (hourCounts.get(d.getHours()) || 0) + 1);
    }
    const mostActiveDayEntry = topEntry(dayCounts);
    const busiestHourEntry = topEntry(hourCounts);
    // 0-23, play count per hour-of-day summed across all days — powers the
    // Stats view's activity chart (Stats view redesign). Built from the same
    // hourCounts map busiestHour already aggregates, just exposed in full
    // instead of collapsed to the single top entry.
    const hourlyDistribution = Array.from({ length: 24 }, (_, h) => hourCounts.get(h) || 0);

    const sessions = groupSessions([...this.#entries].sort((a, b) => a.startedAt - b.startedAt));
    const longestSession = sessions.reduce((max, s) => Math.max(max, s.length), 0);
    const avgSongsPerSession = sessions.length ? Math.round((totalPlaysAllTime / sessions.length) * 10) / 10 : 0;

    return {
      totalPlaysAllTime,
      uniqueDevices,
      mostActiveDay: mostActiveDayEntry ? { date: mostActiveDayEntry[0], count: mostActiveDayEntry[1] } : null,
      busiestHour: busiestHourEntry ? { hour: busiestHourEntry[0], count: busiestHourEntry[1] } : null,
      hourlyDistribution,
      avgSongsPerSession,
      longestSession,
      topSongsWeek: this.getTopSongs({ windowDays: 7, limit: 5 }),
      topSongsMonth: this.getTopSongs({ windowDays: 30, limit: 5 }),
      topSongsYear: this.getTopSongs({ windowDays: 365, limit: 5 }),
    };
  }

  // Personal, richer breakdown for one device (settings has no gate for this
  // — it's always on, same category as the theme/language prefs it sits next
  // to in the settings sheet's "This device" group).
  getPersonalStats(deviceId) {
    const mine = this.#entries.filter((e) => e.deviceId === deviceId).sort((a, b) => a.startedAt - b.startedAt);
    if (mine.length === 0) {
      return { totalSongs: 0, totalSeconds: 0, topArtists: [], firstSungAt: null, mostSungSong: null, biggestNight: null };
    }

    const totalSeconds = mine.reduce((sum, e) => sum + (e.duration || 0), 0);

    const artistCounts = new Map();
    const songCounts = new Map();
    for (const entry of mine) {
      if (entry.artist) artistCounts.set(entry.artist, (artistCounts.get(entry.artist) || 0) + 1);
      const existing = songCounts.get(entry.songId);
      if (existing) existing.count += 1;
      else songCounts.set(entry.songId, { songId: entry.songId, title: entry.title, artist: entry.artist, count: 1 });
    }
    const topArtists = [...artistCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([artist, count]) => ({ artist, count }));
    const mostSungSong = [...songCounts.values()].sort((a, b) => b.count - a.count)[0] || null;

    const sessions = groupSessions(mine);
    const biggestNight = sessions.reduce((best, s) => {
      if (best && s.length <= best.count) return best;
      return { date: localDayKey(s[0].startedAt), count: s.length };
    }, null);

    return {
      totalSongs: mine.length,
      totalSeconds,
      topArtists,
      firstSungAt: mine[0].startedAt,
      mostSungSong,
      biggestNight,
    };
  }
}

module.exports = { StatsLog, loadStatsLog, DEFAULT_LOG_PATH };
