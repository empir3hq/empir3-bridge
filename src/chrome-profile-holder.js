'use strict';
/**
 * Is another Chrome already open on the Bridge's own profile?
 *
 * Chrome runs once per profile. When a shortcut that was made inside the
 * Bridge's Chrome (an installed Empir3 app, for example) starts it, that Chrome
 * has no control connection, and every later "Open browser" is handed to it and
 * lost. The Bridge used to wait half a minute and say only "not running"
 * (Work Board eb83f5f3, proven on a customer's PC on 2026-11-13 and 11-14).
 */
const { psSnapshot } = require('./proc-util.js');

const normal = path => String(path || '').replace(/["']/g, '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/** The browser process holding `profileDir` without a control connection, or null. */
function findProfileHolder(profileDir, processes = psSnapshot()) {
  const wanted = normal(profileDir);
  if (!wanted) return null;
  for (const { pid, cmd } of processes) {
    // Helper processes repeat the profile path; only the browser itself has no --type.
    if (!cmd || /\s--type=/.test(cmd) || /--remote-debugging-(port|pipe)\b/.test(cmd)) continue;
    const at = cmd.indexOf('--user-data-dir=');
    if (at < 0) continue;
    const rest = normal(cmd.slice(at + '--user-data-dir='.length));
    if (rest !== wanted && !rest.startsWith(`${wanted} `)) continue;
    return { pid, app: /--app(-id)?=/.test(cmd) };
  }
  return null;
}

function profileHolderMessage(holder) {
  return `The Bridge's own Chrome is already open, but it was started ${holder.app ? 'from an app shortcut (such as the Empir3 desktop shortcut)' : 'outside the Bridge'}, so the Bridge cannot control it. `
    + 'Close every window of that Chrome, then choose Open browser in the Bridge. '
    + 'To stop it happening again, open Empir3 in your everyday Chrome and delete that shortcut. Retrying without closing it will not help.';
}

module.exports = { findProfileHolder, profileHolderMessage };
