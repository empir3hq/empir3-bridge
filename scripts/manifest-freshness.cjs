'use strict';

// Installed Bridges (Go stub 2.0.7+, the desktop shell and the headless
// updater) treat a signed manifest's publishedAt as a sequence number: they
// remember the newest one they accepted and refuse anything older, so an old
// signed manifest cannot be replayed. That makes publishedAt a release
// invariant: a fixed-name manifest may never be replaced by one whose
// publishedAt is earlier than the live file's. If it were, every Bridge that
// had seen the live manifest would refuse the new one as stale and stop
// updating, and with no way to replace bytes under a published version the
// only recovery would be another version.
//
// The publisher calls freshnessRefusal() for every fixed manifest it is about
// to write, against the live copy on the download origin.

const NO_LIVE_MANIFEST = '__EMPIR3_NO_LIVE_MANIFEST__';

// Same shape the clients accept: RFC 3339 with an explicit offset.
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function publishedAtMs(value) {
  if (typeof value !== 'string' || !RFC3339.test(value)) return NaN;
  return Date.parse(value);
}

const RESIGN_HINT = 'Re-sign it with a fresh publishedAt (npm run release:promote-desktop for a full release, '
  + 'or rebuild the payload-only candidate) and publish again; the payload bytes do not change.';

/**
 * Returns null when `outgoing` may replace the live manifest, otherwise the
 * reason it may not.
 *
 * @param {{ name: string, outgoing: object, liveText: string | null }} input
 *   liveText is the live file's text, or null when the origin has no such file.
 */
function freshnessRefusal({ name, outgoing, liveText }) {
  const outgoingMs = publishedAtMs(outgoing?.publishedAt);
  if (!Number.isFinite(outgoingMs)) {
    return `${name} has no valid RFC 3339 publishedAt (${JSON.stringify(outgoing?.publishedAt ?? null)}); `
      + `installed Bridges refuse it as stale. ${RESIGN_HINT}`;
  }
  if (liveText === null || liveText === undefined || liveText === '') return null;
  let live;
  try {
    live = JSON.parse(liveText);
  } catch {
    return `the live ${name} on the download origin is not valid JSON, so its publishedAt cannot be compared; `
      + 'inspect the origin before publishing over it';
  }
  const liveMs = publishedAtMs(live?.publishedAt);
  // A live manifest from before publishedAt existed sets no floor.
  if (!Number.isFinite(liveMs)) return null;
  if (outgoingMs < liveMs) {
    return `${name} publishedAt ${outgoing.publishedAt} (v${outgoing.version}) is earlier than the live manifest's `
      + `${live.publishedAt} (v${live.version}). Installed Bridges that saw the live manifest would refuse this one `
      + `as stale and stop updating. ${RESIGN_HINT}`;
  }
  return null;
}

/**
 * A publishedAt for a manifest re-signed now: the current time, never earlier
 * than the manifest it replaces.
 */
function freshPublishedAt(previous, now = Date.now()) {
  const floor = publishedAtMs(previous);
  return new Date(Number.isFinite(floor) ? Math.max(now, floor) : now).toISOString();
}

module.exports = { NO_LIVE_MANIFEST, freshnessRefusal, freshPublishedAt, publishedAtMs };
