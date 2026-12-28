'use strict';

const { tokensEqual } = require('./local-token.js');

// The CDP transport is for native local clients (including the wrapper), not
// for JavaScript in any browser page. UI lives at the wrapper's own origin.
// Only loopback names are accepted: even when EMPIR3_BRIDGE_HOST widens the
// bind, a request must still name the local service (DNS-rebinding defence),
// and off-box peers additionally need the token (cdpTokenRefusal).
function cdpHttpRefusal(headers, {port,method='GET',pathname='/'} = {}) {
  const supplied=headers.host;
  if(typeof supplied!=='string')return 'A valid Bridge host is required.';
  let address;
  try{address=new URL('http://'+supplied);}catch{return 'Invalid Bridge host.';}
  const hosts=new Set(['localhost','127.0.0.1','[::1]']);
  if(address.username||address.password||address.pathname!=='/'||address.search||address.hash||!hosts.has(address.hostname)||Number(address.port||80)!==Number(port))return 'This request does not name the local Bridge service.';
  // A normal navigation may follow the legacy setup link to the canonical UI.
  if(method==='GET'&&pathname==='/welcome')return null;
  // Node's native fetch adds only sec-fetch-mode:cors. Browser fetches also
  // carry Origin or site/destination metadata; retain native fetch clients.
  if(headers.origin!==undefined||headers['sec-fetch-site']!==undefined||headers['sec-fetch-dest']!==undefined||(headers['sec-fetch-mode']!==undefined&&headers['sec-fetch-mode']!=='cors'))return 'Browser pages cannot call the internal Bridge transport. Use the local Bridge console or a native MCP client.';
  return null;
}

function presentedCdpToken(headers) {
  const header=headers['x-empir3-nonce'];
  const nonce=Array.isArray(header)?header[0]:header;
  if(nonce)return String(nonce);
  const auth=String(headers.authorization||'');
  return auth.startsWith('Bearer ')?auth.slice(7):'';
}

/**
 * Every CDP-bridge route needs the per-user token (X-Empir3-Nonce, or the
 * legacy `Authorization: Bearer`) except liveness (GET /health), the identity
 * proof (GET /identity, which reveals only an HMAC bound to this listener) and
 * the legacy /welcome redirect, and those only for loopback peers. With no
 * token configured the transport fails closed.
 */
function cdpTokenRefusal(headers, {token,method='GET',pathname='/',loopbackPeer=true} = {}) {
  const verb=String(method||'GET').toUpperCase();
  if(loopbackPeer&&verb==='GET'&&(pathname==='/health'||pathname==='/identity'||pathname==='/welcome'))return null;
  if(!token)return 'The Bridge token is not configured; refusing the request.';
  return tokensEqual(presentedCdpToken(headers),token)?null:'Bridge credential required';
}

module.exports={cdpHttpRefusal,cdpTokenRefusal};
