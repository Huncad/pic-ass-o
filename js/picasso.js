import { badNameReason, normalize, squash, editDistance, guessVerdict, isPlainObject, cleanText, cleanName, nameKey, SAFE_COLOR_RE, MAX_STROKES, STROKE_TYPES, MAX_POINTS_PER_STROKE, MAX_TOTAL_POINTS, clampNum, cleanPeerId, sanitizeStrokes, makeSpamGuard } from './rules.js';
import { Account } from './account.js';
import { initProfile, openProfile, openTrophyBoard, levelOf, levelTitle, achievementsOf, TIERS } from './profile.js';
// v4.30: the game's version (the release notes in js/changelog.js must start with it)
const APP_VERSION = '4.69';
// Pinned to an exact version on purpose: Trystero picks its signalling relays
// from a list that changes between releases, so an unpinned import can leave
// two devices (e.g. a phone with a cached older copy and a PC) using different
// relays that never find each other.
// v4.11: the libraries are served from THIS site (/vendor, built from the same
// pinned 0.25.4 packages), not from a third-party CDN: no outside code runs in
// the page, and loading no longer depends on esm.run being reachable.
const VENDOR_V = '0.25.4';
// v4.33: no third-party CDN fallback any more — code from a CDN cannot be
// integrity-checked when imported dynamically. If the local copy can't be
// loaded, the start-up watchdog shows its "reload" message instead.
async function vendorImport(local, _cdn, ms){
  return await Promise.race([import(local), new Promise((_, rej)=>setTimeout(()=>rej(new Error('timeout')), ms))]);
}
// the three are fetched AT THE SAME TIME (they used to be one after the other: up to 18 s)
const _trysteroP = vendorImport('../vendor/trystero.js', '', 12000);
const _torrentP = vendorImport('../vendor/trystero-torrent.js', '', 8000).catch(()=>null);
const _mqttP = vendorImport('../vendor/trystero-mqtt.js', '', 10000).catch(()=>null);
const Trystero = await _trysteroP;
const {joinRoom, selfId} = Trystero;
// v2.50: the Nostr relays stopped carrying the connection set-up messages
// reliably (Sept 2026): phones — which only used Nostr — saw no rooms and
// couldn't join any, while PCs still worked through their second,
// BitTorrent-tracker network. So BitTorrent is now the MAIN network for the
// game rooms on every device, and the only room-list network on phones.
// Both packages share one @trystero-p2p/core instance (same pinned URL), so
// selfId is identical — checked anyway; if not, we stay on Nostr.
let TrysteroTorrent = null;
try{
  TrysteroTorrent = await _torrentP;
  if(!TrysteroTorrent || TrysteroTorrent.selfId !== selfId || typeof TrysteroTorrent.joinRoom !== 'function') TrysteroTorrent = null;
}catch(e){ TrysteroTorrent = null; }
// v2.65: MQTT — a third, different kind of signalling network for the room
// list. Its public brokers (HiveMQ, EMQX, Mosquitto…) are run by companies
// and have been far steadier than the volunteer Nostr relays and WebTorrent
// trackers. Same shared core, so the same selfId — checked like above.
let TrysteroMqtt = null;
try{
  TrysteroMqtt = await _mqttP;
  if(!TrysteroMqtt || TrysteroMqtt.selfId !== selfId || typeof TrysteroMqtt.joinRoom !== 'function') TrysteroMqtt = null;
}catch(e){ TrysteroMqtt = null; }
// v2.51: the game rooms themselves go back to Nostr — they worked there on
// PCs, while joining over BitTorrent in v2.50 got stuck at "Csatlakozás…".
// BitTorrent stays only for the room LIST (where phones had nothing).
// v2.79: the game rooms move to MQTT too (when it loaded). The volunteer
// Nostr relays often never delivered the host to a phone on mobile data —
// the guest waited 45 s with zero errors and zero peers, i.e. the two never
// even met. MQTT is the network that reliably works for the room list, and
// on a phone the room now shares that ONE connection pool instead of opening
// a second one (two pools are exactly what iOS Safari struggles with).
// Every device must run v2.79+: an older one would still look on Nostr.
const ROOM_NET = TrysteroMqtt ? 'mqtt' : 'nostr';
// v4.12: "booted" only once ALL network modules are settled (loaded or given up),
// so the start-up watchdog still shows its message if one of them hangs
window.__picassoBooted = true;
const roomJoin = TrysteroMqtt ? TrysteroMqtt.joinRoom : joinRoom;

// v4.35: the web-app manifest and the icons are static files now
// (manifest.webmanifest, icons/) so the browser can offer installing the game.

// A completely unique app identifier so this game's traffic doesn't mix with
// other Trystero apps using the same free public relay network.
const APP_ID = 'rajzold-ki-huncraft-party-jatek-v1';
// (Redundancy 8 = the setting that was known to work. A higher number was
// tried and removed: every extra relay means more traffic and more WebRTC
// set-up work, which is too much for an iPhone's browser.)
// Only two STUN servers instead of the library's four: every WebRTC
// connection attempt asks each of them, and Trystero creates many attempts.
const STUN_SERVERS = [
  { urls:'stun:stun.l.google.com:19302' },
  { urls:'stun:stun.cloudflare.com:3478' }
];
// OPTIONAL relay (TURN) servers — empty on purpose. A TURN server passes the
// game traffic through itself when two devices can't reach each other
// directly (strict mobile networks, routers that block it). It is the only
// fix that works on EVERY network, but it needs an account with a TURN
// provider. Example of the shape (fill in the values the provider gives you):
//   { urls:'turn:TURN-HOST:443?transport=tcp', username:'…', credential:'…' }
// Note: whatever is written here is visible to anyone who opens the page
// source, so only use credentials meant for public web pages (rate-limited).
// TURN is only used for the game room itself, not for the room list: the
// list keeps a pool of 20 connections per network, and relaying all of them
// would be heavy for phones and would burn the provider's quota.
const TURN_SERVERS = [];
// The relay (TURN) credentials come from our own Netlify function; the provider's key is kept
// on the server only (environment variables), never in this page.
const TURN_PROXY_URL = '/.netlify/functions/turn';   // v3.19: key kept server-side
const TURN_CREDENTIALS_URL = '';   // v3.86: no key in the page any more
// One shared ICE config object for the room list, the game room, and the
// desktop-only secondary discovery network. All three read the SAME object,
// so as soon as the relay list below finishes loading, EVERY new connection
// — room list included — offers it from its very first attempt. (An
// earlier version tried direct-only first and only switched a failing room
// list over to a separate relay-config afterwards; that extra step added
// state that could get out of sync and produced confusing, flip-flopping
// status text without fixing anything.)
const RTC_CONFIG = { iceServers: STUN_SERVERS.concat(TURN_SERVERS) };
const TRYSTERO_CFG = { appId: APP_ID, rtcConfig: RTC_CONFIG, relayConfig: { redundancy: 8 } };
const DIR_CFG      = { appId: APP_ID, rtcConfig: RTC_CONFIG, relayConfig: { redundancy: 8 } };
const TORRENT_CFG  = { appId: APP_ID, rtcConfig: RTC_CONFIG, relayConfig: { redundancy: 8 } };
const HANDSHAKE_TIMEOUT_MS = 30000;   // v2.66
const MQTT_CFG     = { appId: APP_ID, rtcConfig: RTC_CONFIG, relayConfig: { redundancy: 5 } };
// Phones: skip the second (BitTorrent) discovery network. Each Trystero
// network keeps a pool of 20 pre-built WebRTC connections, so running two of
// them means 40 at once — enough to make iOS Safari crash the page
// ("A problem repeatedly occurred on this webpage").
// =====================================================================
// v3.03: connection log. Every event that matters for "why did we lose
// each other" is written here with a short code, kept across reloads
// (localStorage), and can be copied from the in-game menu to send on.
//   K01 connected to a player        K02 connection to a player dropped
//   K03 player went silent (no "alive" for 20 s)
//   K04 grace period started          K05 grace extended (still in the room per MQTT)
//   K06 player removed (treated as gone)   K07 player left on purpose
//   K08 rebuilding the room connection     K09 connection error (from the network library)
//   K10 player came back within the grace period
//   M01/M02 direct MQTT broker up/down     N01/N02 browser offline/online
//   V01/V02 page to background/foreground  J01 room join/create  J02 round start  J03 game end
//   K11 unfinished round handed on (drawer left, or came back with a reloaded page)
//   K12 a player came back with a reloaded page (new network id, same name)
//   K13 a player's page said it is closing / reloading
//   P01/P02 pen/mouse input timing on the drawing paper (P02 = something was slow)
//   D00 asked the other side for diagnostics · D01 diagnostics arrived · D02 verdict
//   K14 one link is broken but the others work — the room is NOT rebuilt for it
//   T01/T02 relay (TURN) data test passed / failed
//   C01 the browser wiped a drawing canvas's memory (iOS black canvas) — repainted
// =====================================================================
const CONNLOG_KEY = 'picasso-connlog';
const CONNLOG_MAX = 400;
let connLog = [];
// v3.18: the log is kept for 24 hours only (it names players), then dropped.
const CONNLOG_AT_KEY = 'picasso-connlog-at', CONNLOG_TTL_MS = 24*3600*1000;
try{
  const at = Number(localStorage.getItem(CONNLOG_AT_KEY)) || 0;
  if(Date.now() - at > CONNLOG_TTL_MS){ localStorage.removeItem(CONNLOG_KEY); localStorage.setItem(CONNLOG_AT_KEY, String(Date.now())); }
  else{ const old = JSON.parse(localStorage.getItem(CONNLOG_KEY) || '[]'); if(Array.isArray(old)) connLog = old.slice(-CONNLOG_MAX); }
}catch(e){}
let connLogSaveTimer = 0;
function clog(code, text){
  const d = new Date();
  const ts = d.toLocaleDateString('hu-HU', { month:'2-digit', day:'2-digit' }).replace(/\s/g,'') + ' ' + d.toLocaleTimeString('hu-HU');
  connLog.push(`${ts} ${code} ${String(text || '').slice(0, 200)}`);
  if(connLog.length > CONNLOG_MAX) connLog.splice(0, connLog.length - CONNLOG_MAX);
  if(!connLogSaveTimer) connLogSaveTimer = setTimeout(()=>{
    connLogSaveTimer = 0;
    try{ localStorage.setItem(CONNLOG_KEY, JSON.stringify(connLog)); }catch(e){}
  }, 1000);
}
function clogNow(){ try{ localStorage.setItem(CONNLOG_KEY, JSON.stringify(connLog)); }catch(e){} }
// v4.33: errors nobody caught are no longer lost silently — they go into the
// connection log (the ⓘ report shows it), at most 20 per page load
let uncaughtLogged = 0;
function logUncaught(kind, msg, where){
  if(uncaughtLogged >= 20) return;
  uncaughtLogged++;
  try{ clog('E00', `${kind}: ${String(msg || '?').slice(0, 160)}${where ? ' @ ' + String(where).slice(0, 80) : ''}`); }catch(e){}
}
window.addEventListener('error', (e)=>{ if(e && e.message) logUncaught('hiba', e.message, (e.filename || '').split('/').pop() + ':' + (e.lineno || '?')); });
window.addEventListener('unhandledrejection', (e)=>{ const r = e && e.reason; logUncaught('elutasított ígéret', r && (r.message || r)); });
clog('----', 'oldal betöltve');
window.addEventListener('online', ()=>clog('N02', 'a böngésző szerint VAN internet'));
window.addEventListener('offline', ()=>clog('N01', 'a böngésző szerint NINCS internet'));
document.addEventListener('visibilitychange', ()=>clog(document.visibilityState === 'hidden' ? 'V01' : 'V02', document.visibilityState === 'hidden' ? 'háttérbe került' : 'újra előtérben'));
window.addEventListener('pagehide', ()=>{ clog('V01', 'oldal elhagyva / bezárva'); clogNow(); });
const IS_MOBILE = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) ||
  (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
// Apple's browser engine (every browser on iPhone/iPad, and Safari on Mac)
// hides the device's local network address from WebRTC until the page has
// been granted microphone or camera access (WebKit's "ICE candidate
// restrictions"). Two devices on the SAME wifi then have to find each other
// through the router's public address, which many home routers refuse to
// loop back — so Android/PC can connect to each other, but not to the
// iPhone. See unlockAppleLocalNetwork() below for the fix.
// v2.75: running as an installed (home-screen) web app
const IS_STANDALONE = navigator.standalone === true ||
  !!(window.matchMedia && matchMedia('(display-mode: standalone)').matches);
const IS_APPLE_WEBKIT = /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
  (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1) ||
  (/Safari\//.test(navigator.userAgent) && !/Chrome|Chromium|Edg|OPR|Firefox/.test(navigator.userAgent));
// In-app browsers (Messenger, Facebook, Instagram) often refuse microphone
// access altogether, so the fix above can't work inside them.
const IS_IN_APP_BROWSER = /FBAN|FBAV|FB_IAB|FBIOS|Messenger|Instagram/i.test(navigator.userAgent);
// Crash-loop guard: a flag is set on load and cleared when the page is left
// normally. If it is still set on the next load, the previous load died
// (crashed / was killed) — then the automatic room list stays OFF until the
// player switches it on, so the page can't crash over and over again.
let PREV_LOAD_CRASHED = false;
try{
  PREV_LOAD_CRASHED = sessionStorage.getItem('picasso-running') === '1';
  sessionStorage.setItem('picasso-running', '1');
  window.addEventListener('pagehide', (ev)=>{
    try{ sessionStorage.removeItem('picasso-running'); }catch(e){}
    // release the microphone and take the room off the public list
    try{ window.__picassoCleanup && window.__picassoCleanup(ev); }catch(e){}
  });
}catch(e){}
// A fixed, always-joined room used purely as a live "room directory" so the
// home screen can list currently open rooms in real time.
const DIRECTORY_ROOM_ID = 'picasso-room-directory-v1';
// A GitHub Gist ID that stores the live word lists (szavak.json), so admin
// edits go live for everyone instantly, with no manual file re-upload.
// Fill this in (via the hidden admin panel's "Tárhely létrehozása" button)
// once, then redeploy this one file. Leave empty to fall back to the local
// szavak-konnyu.txt / szavak-kozepes.txt files shipped alongside this page.
const WORDS_GIST_ID = 'fe34dbe63eefd11f324555359ec4cf53';
const GIST_PROXY_URL = '/.netlify/functions/gist';   // v4.30: cached copy of the gist (see netlify/functions/gist.mjs)

// =====================================================================
// v4.00: SAJÁT JÁTÉKSZERVER (otthoni mini PC). Ha be van állítva és elérhető,
// a játékszobák és a szobalista ezen az egy WebSocket-kapcsolaton mennek:
// nincs WebRTC, nincs TURN, nincs iPhone-os mikrofon-trükk, és egy lezárt
// telefon ugyanazzal az azonosítóval tér vissza (a szerver 60 mp-ig tartja
// a helyét és félreteszi neki az üzeneteket). Ha a szerver nem érhető el,
// minden a régi (P2P) úton megy, változatlanul.
//   S01 kapcsolódva a szerverhez   S02 a szerverkapcsolat megszakadt
//   S03 visszatérés a szobába (a szerver megtartotta a helyet)
// Kipróbáláshoz felülírható: localStorage 'picasso-server-url'.
// =====================================================================
const PICASSO_SERVER_URL = 'https://picasso.taile8c93.ts.net';   // pl. 'https://picasso.valami.ts.net' — üresen: nincs szerver
const SRV = (function(){
  let base = PICASSO_SERVER_URL;
  try{ const o = localStorage.getItem('picasso-server-url'); if(o) base = o; }catch(e){}
  base = String(base || '').trim().replace(/\/+$/, '');
  const api = { enabled: /^https?:\/\//.test(base), base, up:false, everUp:false, onDir:null, onUp:null };
  if(!api.enabled) { api.ready = ()=>Promise.resolve(false); api.send = ()=>false; api.attach = ()=>{}; api.detach = ()=>{}; api.setAuth = ()=>{}; api.tokenHash = async ()=>''; return api; }
  const rnd = new Uint8Array(24); crypto.getRandomValues(rnd);
  const token = Array.from(rnd, b=>b.toString(16).padStart(2,'0')).join('');
  let ws = null, backoff = 800, retryTimer = 0, cur = null, gone = false;
  const waiters = [];
  const pending = [];   // join/leave while the socket is down (short gaps)
  // v4.01: room messages are numbered both ways. The server keeps what it sent until we confirm it
  // (r = last number we got), we keep what we sent until it confirms (s). After a reconnect the
  // missing ones come again and the numbers drop the duplicates. A half-dead socket (open, but
  // nothing gets through) is noticed within ~11 s by the missing pong, instead of minutes.
  let recvQ = 0, outSeq = 0, srvV2 = false, lastRx = 0;
  const unacked = [];
  const DEAD_MS = 11000;
  function ackOut(n){ if(typeof n !== 'number') return; while(unacked.length && unacked[0].s <= n) unacked.shift(); }
  function wsUrl(){ return base.replace(/^http/, 'ws') + '/ws'; }
  function devId(){ try{ return localStorage.getItem('picasso-device') || undefined; }catch(e){ return undefined; } }
  function setUp(v){
    api.up = v;
    if(v){ api.everUp = true; waiters.splice(0).forEach(f=>f(true)); try{ api.onUp && api.onUp(); }catch(e){} try{ window.dispatchEvent(new Event('picasso-srv-up')); }catch(e){} }
  }
  function raw(obj){
    if(ws && ws.readyState === 1){ try{ ws.send(JSON.stringify(obj)); return true; }catch(e){} }
    return false;
  }
  function open(){
    if(gone || ws) return;
    clearTimeout(retryTimer);
    let me;
    try{ me = ws = new WebSocket(wsUrl()); }catch(e){ ws = null; schedule(); return; }
    me.onopen = ()=>{ lastRx = Date.now(); try{ me.send(JSON.stringify({ t:'hello', v:2, r: recvQ, id:selfId, token, dir:true, room: cur && cur.rid, dev: (()=>{ try{ return localStorage.getItem('picasso-device') || undefined; }catch(e){ return undefined; } })() })); }catch(e){} };
    me.onmessage = (ev)=>{
      if(me !== ws) return;
      lastRx = Date.now();
      let m; try{ m = JSON.parse(ev.data); }catch(e){ return; }
      if(!m || typeof m !== 'object') return;
      if(typeof m.q === 'number'){ if(m.q <= recvQ) return; recvQ = m.q; }   // already got this one
      switch(m.t){
        case 'pong': ackOut(m.s); return;
        case 'welcome':
          backoff = 800;
          srvV2 = m.v === 2;
          if(m.fresh){
            // the server did not know us any more: start the numbering over; what was never sent still goes
            recvQ = 0;
            const keep = unacked.filter(x=>!x._sent); unacked.length = 0; outSeq = 0;
            keep.forEach(x=>{ x.s = ++outSeq; unacked.push(x); });
          } else if(srvV2){
            ackOut(m.s);
            if(!m.resumed) unacked.length = 0;   // back in a different room: the old messages are stale
          }
          api.online = Number(m.online) || api.online || 1;
          if(authTicket) raw({ t:'auth', k: authTicket });   // v4.40: névigazoló jegy, még a szobába lépés előtt
          setUp(true);
          clog('S01', `kapcsolódva a játékszerverhez${m.resumed ? ' — a szobabeli hely megmaradt' : ''}`);
          if(cur && cur.rid){
            if(m.resumed){ clog('S03', `visszatérés a szobába, ${(m.peers||[]).length} társ`); cur._sync(m.peers || []); }
            else raw({ t:'join', room: cur.rid, dev: devId() });
          }
          pending.splice(0).forEach(raw);
          unacked.forEach(x=>{ if((srvV2 || !x._sent) && raw(x)) x._sent = true; });
          if(!srvV2){ const left = unacked.filter(x=>!x._sent); unacked.length = 0; unacked.push(...left); }   // an older server does not confirm
          return;
        case 'joined':  if(cur && m.room === cur.rid){ cur.owner = typeof m.owner === 'string' ? m.owner : null; cur._sync(m.peers || []); } return;
        case 'owner':   if(cur) cur.owner = typeof m.id === 'string' ? m.id : null; return;
        case 'pjoin':   if(cur) cur._join(m.id); return;
        case 'pleave':  if(cur) cur._leave(m.id); return;
        case 'msg':     if(cur) cur._msg(m.a, m.d, m.f); return;
        case 'dir':     try{ api.onDir && api.onDir(m.d); }catch(e){} return;
        case 'online':  api.online = Number(m.n) || 0; return;
        case 'error':   try{ api.onError && api.onError(m); }catch(e){} return;
      }
    };
    me.onclose = (ev)=>{
      if(me !== ws) return;
      ws = null;
      if(api.up) clog('S02', `a szerverkapcsolat megszakadt (${ev && ev.code})`);
      if(ev && ev.code === 4030){ gone = true; api.up = false; try{ api.onError && api.onError({ e:'banned' }); }catch(e){} return; }   // v4.44: végleg kitiltva
      api.up = false;
      schedule();
    };
    me.onerror = ()=>{};
  }
  function schedule(){
    if(gone) return;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(open, backoff);
    backoff = Math.min(15000, Math.round(backoff * 1.7));
  }
  function kick(){ if(!ws && !gone){ backoff = 800; open(); } }
  api.stop = ()=>{ gone = true; clearTimeout(retryTimer); try{ ws && ws.close(); }catch(e){} };
  document.addEventListener('visibilitychange', ()=>{ if(document.visibilityState === 'visible') kick(); });
  window.addEventListener('online', kick);
  window.addEventListener('pageshow', (ev)=>{ if(ev.persisted){ gone = false; kick(); } });
  window.addEventListener('pagehide', (ev)=>{
    if(ev.persisted) return;          // back/forward cache: the page may come back
    gone = true; raw({ t:'bye' });
  });
  setInterval(()=>{
    if(!ws || ws.readyState !== 1) return;
    if(lastRx && Date.now() - lastRx > DEAD_MS){
      // open but silent: drop it and connect again right away (the server keeps our place for 60 s)
      clog('S04', `a szerverkapcsolat ${Math.round((Date.now() - lastRx)/1000)} mp óta néma — újracsatlakozás`);
      const w = ws; ws = null; api.up = false;
      try{ w.close(); }catch(e){}
      backoff = 800; open();
      return;
    }
    raw({ t:'ping', r: recvQ });
  }, 4000);
  api.ready = (ms)=> api.up ? Promise.resolve(true) : new Promise(res=>{
    waiters.push(res);
    setTimeout(()=>{ const i = waiters.indexOf(res); if(i >= 0){ waiters.splice(i,1); res(false); } }, ms || 3000);
  });
  api.send = (obj)=>{
    if(obj && obj.t === 'send'){
      const x = Object.assign({}, obj, { s: ++outSeq });
      unacked.push(x);
      if(unacked.length > 400) unacked.splice(0, unacked.length - 400);
      if(raw(x)){ x._sent = true; if(!srvV2) unacked.pop(); return true; }
      return false;
    }
    if(raw(obj)) return true;
    if(obj && (obj.t === 'join' || obj.t === 'leave')){
      pending.push(obj);
      if(pending.length > 50) pending.splice(0, pending.length - 50);
    }
    return false;
  };
  // tesztelés / hibakeresés: kapcsolat bontása, újracsatlakozás csak ms múlva
  api._drop = (ms)=>{ const w = ws; ws = null; api.up = false; try{ w && w.close(); }catch(e){} clearTimeout(retryTimer); retryTimer = setTimeout(open, ms || 0); };
  try{ window.__picassoSrv = api; }catch(e){}
  // v4.40: a fiók névigazoló jegye — a szerver ezzel tudja, hogy a regisztrált név tényleg a miénk
  let authTicket = '';
  api.setAuth = (k)=>{ authTicket = String(k || ''); if(authTicket && api.up) raw({ t:'auth', k: authTicket }); };
  // a jegyet a Netlify ennek a kapcsolatnak a titkos kulcsához köti (csak a lenyomatát kapja meg)
  api.tokenHash = async ()=>{ const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)); return Array.from(new Uint8Array(d), b=>b.toString(16).padStart(2,'0')).join(''); };
  api.attach = (r)=>{ cur = r; };
  api.detach = (r)=>{ if(cur === r) cur = null; };
  open();
  return api;
})();

// v4.33: back into the same room after an accidental reload. The tab
// remembers (sessionStorage — this tab only) which room it was in; a reload
// within 3 minutes offers that room as if an invite link had been opened.
// The owner's device recognises the returning name and hands back the seat.
const REJOIN_KEY = 'picasso-last-room';
let REJOIN_OFFERED = false;
try{
  const last = JSON.parse(sessionStorage.getItem(REJOIN_KEY) || 'null');
  const params = new URLSearchParams(location.search);
  if(last && /^[A-Z0-9]{4,8}$/.test(last.code || '') && Date.now() - (last.at || 0) < 180000){
    const inUrl = (params.get('join') || '').toUpperCase();
    if(!inUrl){
      params.set('join', last.code);
      history.replaceState(null, '', location.pathname + '?' + params.toString() + location.hash);
      REJOIN_OFFERED = true;
    } else if(inUrl === last.code) REJOIN_OFFERED = true;   // came with this very invite link
  }
}catch(e){}

(function(){
  "use strict";

  // v4.11: the right-click menu is only blocked on the drawing surfaces
  // (where it got in the way of drawing with a touchpad / mouse) and on the
  // game's buttons (a long press on a phone). Everywhere else — links, text,
  // input fields — the browser's own menu works again.
  document.addEventListener('contextmenu', (e)=>{
    const t = e.target;
    if(t && t.closest && t.closest('canvas, #fd-canvas-wrap, button, .swatch')) e.preventDefault();   // long-press on a button must not pop a menu
  });

  // v3.85: kitiltások (szerver: netlify/functions/ban.mjs). Az IP-t csak a szerver látja.
  const BAN_URL = '/.netlify/functions/ban';
  let myDeviceId = '';
  function deviceId(){
    if(myDeviceId) return myDeviceId;
    try{ myDeviceId = localStorage.getItem('picasso-device') || ''; }catch(e){}
    if(!/^[A-Za-z0-9]{16,40}$/.test(myDeviceId)){
      const a = new Uint8Array(15); crypto.getRandomValues(a);
      myDeviceId = Array.from(a, x=>x.toString(36).padStart(2,'0')).join('').slice(0,24);
      try{ localStorage.setItem('picasso-device', myDeviceId); }catch(e){}
    }
    return myDeviceId;
  }
  // ---- v4.44: végleges kitiltás az egész játékból ----
  // Az eszközazonosító és a kitiltás jele három helyen is megvan (localStorage, IndexedDB, süti), így egyetlen
  // tároló törlése nem elég a visszatéréshez; a szerver ráadásul az IP-címet és a fiókot is tiltja.
  const LOCK_KEY = 'picasso-lk';
  const idb = (()=>{
    let dbP = null;
    const open = ()=> dbP || (dbP = new Promise((res, rej)=>{ try{ const r = indexedDB.open('picasso', 1); r.onupgradeneeded = ()=>r.result.createObjectStore('kv'); r.onsuccess = ()=>res(r.result); r.onerror = ()=>rej(r.error); }catch(e){ rej(e); } }));
    return {
      get: k=>open().then(db=>new Promise(res=>{ const q = db.transaction('kv').objectStore('kv').get(k); q.onsuccess = ()=>res(q.result); q.onerror = ()=>res(undefined); })).catch(()=>undefined),
      set: (k, v)=>open().then(db=>new Promise(res=>{ const t = db.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = ()=>res(); t.onerror = ()=>res(); })).catch(()=>{})
    };
  })();
  const cookieGet = n=>{ const m = document.cookie.match(new RegExp('(?:^|; )' + n + '=([^;]*)')); return m ? decodeURIComponent(m[1]) : ''; };
  const cookieSet = (n, v)=>{ try{ document.cookie = `${n}=${encodeURIComponent(v)}; Path=/; Max-Age=${5 * 365 * 86400}; SameSite=Lax; Secure`; }catch(e){} };
  function showLockout(){
    try{ localStorage.setItem(LOCK_KEY, '1'); }catch(e){}
    cookieSet('picasso_lk', '1'); idb.set('lk', 1);
    try{ SRV.stop && SRV.stop(); }catch(e){}
    document.title = 'PIC-ASS-O';
    document.body.className = '';
    document.body.innerHTML = '<div style="min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:#121314;color:#E9E9E6;font:16px/1.5 system-ui,sans-serif;text-align:center"><div style="max-width:420px"><div style="font-size:3rem">🚫</div><h1 style="font-size:1.4rem;margin:8px 0">Ki vagy tiltva a játékból</h1><p style="color:#9A9DA0">Erről az eszközről és hálózatról többé nem lehet játszani, mert több szobából is ismételten kirúgtak. Ha szerinted ez tévedés, írj a picasso.ertesito@gmail.com címre.</p></div></div>';
  }
  (async function lockoutCheck(){
    let marked = false;
    try{ marked = localStorage.getItem(LOCK_KEY) === '1'; }catch(e){}
    if(marked || cookieGet('picasso_lk') === '1' || await idb.get('lk')){ showLockout(); return; }
    // the device id survives clearing one storage: restore it from the others
    let dev = ''; try{ dev = localStorage.getItem('picasso-device') || ''; }catch(e){}
    const alt = cookieGet('picasso_d') || (await idb.get('dev')) || '';
    if(!/^[A-Za-z0-9]{16,40}$/.test(dev) && /^[A-Za-z0-9]{16,40}$/.test(alt)){ try{ localStorage.setItem('picasso-device', alt); }catch(e){} myDeviceId = alt; }
    const d = deviceId();
    cookieSet('picasso_d', d); idb.set('dev', d);
    const r = await banCall({ action:'check', dev: d }, 8000);
    if(r && r.banned === 'perm') showLockout();
  })();
  // null = the server could not be reached (then nobody is blocked: better a missed ban than a stuck game)
  async function banCall(body, ms){
    try{
      const ctrl = new AbortController(); const t = setTimeout(()=>ctrl.abort(), ms || 6000);
      const r = await fetch(BAN_URL, { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(body), signal: ctrl.signal });
      clearTimeout(t);
      if(r.status >= 429) return null;
      return await r.json();
    }catch(e){ return null; }
  }
  function banText(res){
    if(res && res.scope === 'global'){
      const d = res.until ? new Date(res.until).toLocaleString('hu-HU', { month:'long', day:'numeric', hour:'2-digit', minute:'2-digit' }) : '';
      return `Egy napon belül több szobából is kirúgtak, ezért ez az eszköz és hálózat egy hétre ki van tiltva a játékból${d ? ' (eddig: ' + d + ')' : ''}.`;
    }
    return 'Ebből a szobából kirúgtak, ezért nem léphetsz vissza ebbe a szobába.';
  }
  let banToken = '', banHostKey = '';
  const peerDev = {};                       // host: peerId -> device id the guest sent
  const verifiedPeers = new Set(), pendingVerify = new Set(), noTokenSince = new Map();
  // audit: akit a szobanyitó kirúgott / kiszavaztak / ki van tiltva, annak a további üzeneteit nem fogadjuk,
  // és ha a szoba a saját szerveren fut, a szerver is kiteszi (a "kick" üzenet önmagában csak kérés)
  const kickedPeers = new Set();
  function enforceKick(peerId){
    kickedPeers.add(peerId);
    try{ if(room && typeof room.serverKick === 'function') room.serverKick(peerId); }catch(e){}
  }
  // guest: no pass yet (the check failed while joining) — fetch one now and say hello again with it
  let banRetryBusy = false;
  function ensureBanToken(){
    if(banToken || banRetryBusy || isHost || !roomCode) return;
    banRetryBusy = true;
    const code = roomCode;
    banCall({ action:'enter', room: code, dev: deviceId() }).then(ent=>{
      banRetryBusy = false;
      if(roomCode !== code || isHost || !helloAction) return;
      if(ent && ent.banned){ leaveRoomAndGoHome(); document.getElementById('home-warning').textContent = banText(ent); return; }
      if(ent && ent.token){
        banToken = ent.token;
        try{ helloAction.send({ name: myName, isHost:false, avatar: myAvatarColor, spectator: amSpectator || undefined, dev: deviceId(), tok: banToken, tk: Account.ticket || undefined }); }catch(e){}
      }
    });
  }
  // v4.33: the owner also remembers the kicked devices locally — if the ban
  // server can't be reached (then it lets everybody in), a kicked player
  // still can't come straight back into THIS room
  const localKickedDevs = new Set();
  function reportKick(peerId, how){
    const td = peerDev[peerId];
    if(td) localKickedDevs.add(td);
    if(!isHost || !banHostKey || !td || !roomCode) return;
    // v4.44: the admin's kick log gets who / by whom / how — the names are only for reading, the device decides
    banCall({ action:'kick', room: roomCode, hostKey: banHostKey, targetDev: td, how: how === 'vote' ? 'vote' : 'host',
      targetName: roomNameOf(peerId), hostName: myName, roomName: currentRoomName || '', targetUid: accountUids.get(peerId) || '',
      reports: (kickRequests.get(peerId) || new Set()).size });
  }
  // v4.44: the room owner kicks at once (lobby and game alike), after a confirmation
  async function hostKickPlayer(peerId){
    if(!isHost || !peerId || peerId === selfId) return;
    const name = roomNameOf(peerId);
    const reqs = (kickRequests.get(peerId) || new Set()).size;
    if(!(await askConfirm(`Biztosan kirúgod és kitiltod ${name} játékost ebből a szobából?\n\n24 óráig nem jöhet vissza — más névvel, újratöltve, másik böngészőből sem.${reqs ? `\n\n(${reqs} játékos jelezte, hogy ki kéne rúgni.)` : ''}`, { ok:'Kirúgom' }))) return;
    sndClick();
    try{ kickAction.send({ reason:'kicked' }, { target:peerId }); }catch(e){}
    enforceKick(peerId);
    reportKick(peerId, 'host');
    kickRequests.delete(peerId);
    if(!meta){ delete lobbyPlayers[peerId]; renderLobbyPlayers(); announceMyRoom(); }
    else { try{ handlePeerLeftGame(peerId); }catch(e){} }
    addSystemChatMessage(`🚫 ${name} kirúgva és kitiltva a szobából.`);
  }
  // v4.44: a guest asks the room owner to kick someone. Only the owner sees it; a guest can ask once per player,
  // the owner decides — so one troll can't remove anyone, and nobody can flood the owner either.
  const kickRequests = new Map();   // host: target -> Set(reporter)
  const kickReqAt = new Map();      // host: reporter -> last request time (flood guard)
  let kickReqAction = null;
  const accountUids = new Map();    // peerId -> fiók uid (igazolt jegyből)
  async function askHostToKick(target){
    if(!kickReqAction || isHost || !target || target === selfId || target === roomHostId()) return;
    if(!currentRoomPlayerIds().includes(selfId)) return;
    const k = 'kr|' + target;
    if(sentKickReqs.has(k)){ askInfo(`Már jelezted a szobanyitónak, hogy ${roomNameOf(target)} játékost ki kéne rúgni.`); return; }
    sentKickReqs.add(k);
    try{ kickReqAction.send({ target }, { target: roomHostId() }); }catch(e){}
    addSystemChatMessage(`🚩 Jelezted a szobanyitónak, hogy ${roomNameOf(target)} játékost ki kéne rúgni. Ő dönt.`);
  }
  const sentKickReqs = new Set();
  function onKickRequest(data, peerId){
    if(!isHost || !isPlainObject(data)) return;
    const target = cleanPeerId(data.target);
    const players = currentRoomPlayerIds();
    if(!target || target === peerId || target === selfId || !players.includes(peerId) || !players.includes(target)) return;
    { const now = Date.now(); if(now - (kickReqAt.get(peerId) || 0) < 4000) return; kickReqAt.set(peerId, now); }
    const set = kickRequests.get(target) || new Set();
    if(set.has(peerId) || set.size >= 40) return;
    set.add(peerId); kickRequests.set(target, set);
    showKickRequestToast(target, peerId, set.size);
  }
  function showKickRequestToast(target, reporter, n){
    document.querySelectorAll('.kickreq-toast').forEach(el=>{ if(el.dataset.target === target) el.remove(); });
    const box = document.createElement('div');
    box.className = 'kickreq-toast'; box.dataset.target = target; box.setAttribute('role', 'alert');
    const t = document.createElement('p');
    t.textContent = n > 1 ? `🚩 ${n} játékos szerint ${roomNameOf(target)} játékost ki kéne rúgni (legutóbb: ${roomNameOf(reporter)}).` : `🚩 ${roomNameOf(reporter)} szerint ${roomNameOf(target)} játékost ki kéne rúgni.`;
    const row = document.createElement('div'); row.className = 'kickreq-row';
    const no = document.createElement('button'); no.type = 'button'; no.className = 'secondary small'; no.textContent = 'Nem';
    const yes = document.createElement('button'); yes.type = 'button'; yes.className = 'small'; yes.textContent = 'Kirúgom…';
    no.addEventListener('click', ()=>box.remove());
    yes.addEventListener('click', ()=>{ box.remove(); hostKickPlayer(target); });
    row.append(no, yes); box.append(t, row); document.body.appendChild(box);
    try{ sndChatPing(); }catch(e){}
    setTimeout(()=>{ try{ box.remove(); }catch(e){} }, 30000);
  }
  // v4.44: what a click on another player offers
  async function playerActionMenu(target){
    if(!target || target === selfId) return;
    if(isHost){ hostKickPlayer(target); return; }
    if(target === roomHostId()) return;
    const name = roomNameOf(target);
    const players = currentRoomPlayerIds();
    const canVote = players.filter(id=>id !== target).length >= 2;
    const r = await askConfirm(`Mit szeretnél ${name} játékossal?\n\n🚩 Jelzés: csak a szobanyitó látja, ő dönt a kirúgásról.${canVote ? '\n🗳️ Szavazás: ha a többség is így szavaz, kikerül a szobából.' : ''}`,
      canVote ? { ok:'🗳️ Szavazás', alt:'🚩 Jelzés', cancel:'Mégse' } : { ok:'🚩 Jelzés', cancel:'Mégse' });
    if(!r) return;
    if(r === 'alt' || !canVote) askHostToKick(target);
    else castVoteKick(target, true);
  }
  // v4.40: fiókok — kinek igazolta a jegye a nevét (peerId -> név), és kinek a nevét hagyta már jóvá a szobanyitó
  const accountNames = new Map();
  const nameApproved = new Map();
  const namePending = new Set();
  function noteAccountTicket(data, peerId){
    const tk = isPlainObject(data) && typeof data.tk === 'string' ? data.tk : '';
    if(!tk){ return; }
    ticketPending.add(peerId);
    Account.verifyTicket(tk, peerId).then(c=>{
      ticketPending.delete(peerId);
      if(!c){ try{ renderRosters(); }catch(e){} return; }
      const had = accountNames.get(peerId);
      accountNames.set(peerId, c.name);
      if(c.uid) accountUids.set(peerId, c.uid);
      if(had !== c.name){ try{ if(!document.getElementById('screen-lobby').classList.contains('hidden')) renderLobbyPlayers(); }catch(e){} try{ renderRosters(); }catch(e){} }
    });
  }
  /** Igazolt-e, hogy ez a játékos a megjelenített (regisztrált) név gazdája. */
  function accountVerified(peerId){
    if(peerId === selfId) return !!(Account.user && Account.ticket && nameKey(Account.user.name) === nameKey(myName));
    const n = accountNames.get(peerId);
    return !!n && nameKey(n) === nameKey(roomNameOf(peerId));
  }
  // v4.42: a guest is marked too, so registered and guest players can be told apart at a glance
  const ticketPending = new Set();
  function acctState(peerId){
    if(accountVerified(peerId)) return 'reg';
    if(peerId !== selfId && ticketPending.has(peerId)) return '';       // still checking: no mark yet (no flicker)
    if(Account.accountsOff) return '';
    return 'guest';
  }
  const acctBadgeHtml = (peerId)=>{
    const st = acctState(peerId);
    if(st === 'reg') return `<span class="acct-badge clickable" data-pname="${escapeHtml(peerId === selfId ? myName : roomNameOf(peerId))}" role="button" tabindex="0" title="Regisztrált játékos — koppints a profiljáért" aria-label="regisztrált játékos, profil megnyitása">✔</span>`;
    if(st === 'guest') return '<span class="guest-badge" title="Vendég — nem regisztrált játékos, a neve nem védett" aria-label="vendég">vendég</span>';
    return '';
  };
  function approveHelloName(data, peerId){
    const name = cleanName(isPlainObject(data) ? data.name : ''), k = nameKey(name), pk = peerId + '|' + k;
    if(namePending.has(pk)) return;
    // v4.51: megtévesztő / vulgáris nevet a szobanyitó sem enged be (a regisztrált név már a fióknál átment a szűrőn)
    if(badNameReason(name)){
      clog('K13', `tiltott név: „${name}” — a belépőt visszaküldtük`);
      try{ kickAction.send({ reason:'badname' }, { target: peerId }); }catch(e){}
      return;
    }
    namePending.add(pk);
    const thisRoom = room;
    const tkx = isPlainObject(data) && typeof data.tk === 'string' ? data.tk : '';
    (roomRegOnly ? Account.verifyTicket(tkx, peerId).then(c=>!!c) : Promise.resolve(true)).then(reg=>{ if(reg) return null;
      namePending.delete(pk);
      clog('K13', `csak regisztráltak: „${name}” fiók nélkül próbált belépni`);
      try{ kickAction.send({ reason:'regonly' }, { target: peerId }); }catch(e){}
      return 'stop';
    }).then(stop=>{ if(stop) return;
    Account.mayUse(name, tkx, peerId).then(ok=>{
      namePending.delete(pk);
      if(!isHost || room !== thisRoom || !kickAction || !helloAction) return;
      if(!ok){
        clog('K13', `regisztrált név jegy nélkül: „${name}” — a belépőt visszaküldtük`);
        try{ kickAction.send({ reason:'nametaken' }, { target: peerId }); }catch(e){}
        return;
      }
      nameApproved.set(peerId, k);
      helloAction.onMessage(data, { peerId });
    });
    });
  }
  let dirFromServer = false;   // v4.40: csak a saját szerverről érkező szobahirdetés jelölhet igazolt szobanyitót
  function gateHello(data, peerId){
    if(pendingVerify.has(peerId)) return;
    const d = String((isPlainObject(data) && data.dev) || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
    if(d && localKickedDevs.has(d)){
      try{ kickAction.send({ reason:'banned' }, { target: peerId }); }catch(e){}
      clog('K19', `kirúgott eszköz próbált visszalépni: ${String(peerId).slice(0,5)}`);
      return;
    }
    pendingVerify.add(peerId);
    const thisRoom = room;
    const tok = String((isPlainObject(data) && data.tok) || '').slice(0, 400);
    banCall({ action:'verify', room: roomCode, dev: d, token: tok }, 7000).then(res=>{
      pendingVerify.delete(peerId);
      if(!isHost || room !== thisRoom || !kickAction || !helloAction) return;
      if(res && res.ok === false && res.reason === 'notoken'){
        // the guest's own check may just have failed (network blip): give it 20 s to send a valid pass
        const first = noTokenSince.get(peerId);
        if(!first || Date.now() - first < 20000){ if(!first){ noTokenSince.set(peerId, Date.now()); laterInRoom(()=>{ if(!verifiedPeers.has(peerId)) gateHello(data, peerId); }, 21000); } return; }
      }
      if(res && res.ok === false){
        try{ kickAction.send({ reason: res.reason === 'banned' ? 'banned' : 'update' }, { target: peerId }); }catch(e){}
        if(res.reason === 'banned') enforceKick(peerId);
        clog('K19', `belépés megtagadva (${res.reason}): ${String(peerId).slice(0,5)}`);
        return;
      }
      peerDev[peerId] = d; verifiedPeers.add(peerId);
      helloAction.onMessage(data, { peerId });
    });
  }

  function genRoomCode(){
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let s = '';
    // v3.18: crypto-strength randomness (the code is also the key of the encrypted MQTT fallback)
    const a = new Uint32Array(5);
    try{ crypto.getRandomValues(a); }catch(e){ for(let i=0;i<5;i++) a[i] = Math.floor(Math.random()*4294967296); }
    for(let i=0;i<5;i++) s += chars[a[i] % chars.length];
    return s;
  }

  // =====================================================================
  // Safety helpers — EVERYTHING that arrives from another device goes
  // through these first. A peer is just another browser: its messages can
  // be missing, malformed, oversized or deliberately forged, so no field
  // is ever used before it has been checked and clamped.
  // v4.30: the basic checkers (isPlainObject, cleanText, clampNum,
  // sanitizeStrokes…) and the guess rules live in js/rules.js.
  // =====================================================================
  // =====================================================================
  // v4.32: flood limits and the log of suspicious behaviour
  // ---------------------------------------------------------------------
  // Every limit is checked twice: on my own device when I send (so an honest
  // player is slowed down in time, with a friendly note), and on the devices
  // that RECEIVE the message — that is the real protection, because a browser
  // changed with the developer tools can skip its own checks. The receiving
  // limits are a little more lenient, so an honest player never reaches them:
  // whoever does, sent from a modified page — that goes into the log.
  // =====================================================================
  const myChatGuard = makeSpamGuard({ max:5, windowMs:10000, dupMs:30000 });
  const peerChatGuard = makeSpamGuard({ max:7, windowMs:10000, dupMs:20000 });
  const myVoiceMsgGuard = makeSpamGuard({ max:3, windowMs:60000 });
  const peerVoiceMsgGuard = makeSpamGuard({ max:4, windowMs:60000 });
  const myGuessGuard = makeSpamGuard({ max:6, windowMs:8000, dupMs:15*60000 });
  const mySpokenGuessGuard = makeSpamGuard({ max:10, windowMs:8000, dupMs:15*60000 });
  const peerGuessGuard = makeSpamGuard({ max:14, windowMs:8000, dupMs:15*60000 });
  const myChatReactGuard = makeSpamGuard({ max:8, windowMs:10000 });
  const peerChatReactGuard = makeSpamGuard({ max:12, windowMs:10000 });
  const dupDrops = new Map();          // peerId|kind -> [times] of dropped repeats (old versions may repeat once or twice)
  function noteDupDrop(peerId, kind, detail){
    const k = peerId + '|' + kind, now = Date.now();
    const arr = (dupDrops.get(k) || []).filter(t=>now - t < 60000); arr.push(now); dupDrops.set(k, arr);
    if(arr.length >= 3) suspect(peerId, kind, detail);
  }
  // a peer that was the drawer a moment ago may still have messages on the
  // way (a late stroke, the last hint) — those are not forgeries
  const drawerSeenAt = new Map();      // peerId -> last time a message was accepted from them as drawer
  function wasDrawerJustNow(peerId){ return Date.now() - (drawerSeenAt.get(peerId) || 0) < 20000; }
  const SUSPECT_URL = '/.netlify/functions/report';
  // v4.52: „keepalive” kérés (az oldal bezárásakor is kimegy) — de a böngésző ezeknek kis keretet ad, és ha
  // az épp tele van, a kérés csendben elvész. Ilyenkor sima kéréssel újra próbáljuk.
  function sendBeaconish(url, body){
    const opts = { method:'POST', headers:{ 'content-type':'application/json' }, body: JSON.stringify(body) };
    let p;
    try{ p = fetch(url, Object.assign({ keepalive:true }, opts)); }catch(e){ p = Promise.reject(e); }
    return p.catch(()=>fetch(url, opts)).catch(()=>{});
  }
  const SUSPECT_LABELS = {
    'chat-flood':'túl sok chatüzenet egyszerre', 'chat-dup':'ugyanaz az üzenet újra és újra',
    'voice-flood':'túl sok hangüzenet', 'guess-flood':'túl sok tipp egyszerre',
    'react-flood':'túl sok gyorsreakció', 'chatreact-flood':'túl sok reakció a chatüzenetekre',
    'forged':'más nevében vagy szabálytalanul küldött üzenet', 'fast-guess':'gyanúsan gyors helyes tipp',
    'spoiler':'a megfejtést írta a chatbe', 'bad-data':'hibás / túl nagy adat'
  };
  const suspectSeen = new Map();       // peerId|kind -> { at, n }
  const suspectNoticeAt = new Map();
  function suspectName(peerId){
    return cleanText((meta && meta.playerNames[peerId]) || lobbyPlayers[peerId] || (typeof spectators !== 'undefined' && spectators[peerId]) || 'ismeretlen', 16);
  }
  function suspect(peerId, kind, detail){
    if(!peerId || peerId === selfId || !SUSPECT_LABELS[kind]) return;
    const now = Date.now(), k = peerId + '|' + kind;
    const s = suspectSeen.get(k);
    if(s && now - s.at < 60000){ s.n++; return; }   // one entry per minute and kind is plenty
    suspectSeen.set(k, { at: now, n: 1 });
    const name = suspectName(peerId);
    const d = cleanText(detail || '', 120);
    try{ clog('X01', `gyanús: ${name} — ${SUSPECT_LABELS[kind]}${d ? ' (' + d + ')' : ''}`); }catch(e){}
    // the room owner sees it at once (only on their own screen, nobody is shamed in public)
    if(isHost && now - (suspectNoticeAt.get(k) || 0) > 5 * 60000){
      suspectNoticeAt.set(k, now);
      try{ addSystemChatMessage(`⚠️ ${name}: ${SUSPECT_LABELS[kind]} — ezt csak te látod (szobanyitó).`); }catch(e){}
    }
    // and it goes to the admin's log on the server
    try{
      sendBeaconish(SUSPECT_URL, { action:'report', room: roomCode || '', roomName: currentRoomName || '', subject: name,
          subjectDev: (typeof peerDev !== 'undefined' && peerDev[peerId]) || '', kind, detail: d, reporter: myName || '', v: APP_VERSION });
    }catch(e){}
  }
  // v4.33: the game's own yes/no window instead of the browser's confirm() —
  // same look as the rest of the game, works in in-app browsers (some block
  // confirm()), keyboard: Enter = yes, Esc = no, focus returns afterwards.
  function askConfirm(text, opts){
    const o = Object.assign({ ok:'Igen', cancel:'Mégse' }, opts || {});
    return new Promise(resolve=>{
      const back = document.activeElement;
      const ov = document.createElement('div');
      ov.className = 'pc-confirm'; ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-modal', 'true');
      const box = document.createElement('div'); box.className = 'pc-confirm-box';
      const p = document.createElement('p'); p.className = 'pc-confirm-text'; p.id = 'pc-confirm-text-' + Date.now();
      p.textContent = text; ov.setAttribute('aria-labelledby', p.id);
      const row = document.createElement('div'); row.className = 'pc-confirm-row';
      const okB = document.createElement('button'); okB.type = 'button'; okB.textContent = o.ok;
      let cancelB = null;
      if(o.cancel){ cancelB = document.createElement('button'); cancelB.type = 'button'; cancelB.className = 'secondary'; cancelB.textContent = o.cancel; row.appendChild(cancelB); }
      let altB = null;   // v4.44: optional third choice -> resolves 'alt'
      if(o.alt){ altB = document.createElement('button'); altB.type = 'button'; altB.className = 'secondary'; altB.textContent = o.alt; row.appendChild(altB); }
      row.appendChild(okB);
      box.append(p, row); ov.appendChild(box); document.body.appendChild(ov);
      const done = (v)=>{ document.removeEventListener('keydown', onKey, true); ov.remove(); try{ back && back.focus && back.focus(); }catch(e){} resolve(v); };
      const onKey = (e)=>{
        if(e.key === 'Escape'){ e.preventDefault(); e.stopPropagation(); done(false); }
        else if(e.key === 'Tab'){ const f = [cancelB, altB, okB].filter(Boolean); const i = f.indexOf(document.activeElement); e.preventDefault(); f[(i + (e.shiftKey ? -1 : 1) + f.length) % f.length].focus(); }
      };
      document.addEventListener('keydown', onKey, true);
      okB.addEventListener('click', ()=>done(true));
      if(cancelB) cancelB.addEventListener('click', ()=>done(false));
      if(altB) altB.addEventListener('click', ()=>done('alt'));
      ov.addEventListener('click', (e)=>{ if(e.target === ov) done(false); });
      (cancelB || okB).focus();
    });
  }
  const askInfo = (text)=>askConfirm(text, { ok:'Rendben', cancel:null });

  // v4.35: "Telepítés" tile on the home screen — installs the game as a web app.
  // Chrome/Edge/Samsung give a real install prompt (caught early in watchdog.js);
  // elsewhere (iPhone/iPad Safari, Firefox) the button explains the few taps needed.
  (function setupInstallButton(){
    const btn = document.getElementById('btn-install-app');
    if(!btn) return;
    const standalone = ()=> navigator.standalone === true || !!(window.matchMedia && (matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: fullscreen)').matches || matchMedia('(display-mode: minimal-ui)').matches));
    const ua = navigator.userAgent || '';
    const isIOS = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const isAndroid = /Android/i.test(ua);
    const isFirefox = /Firefox|FxiOS/i.test(ua);
    const isMacSafari = !isIOS && /Macintosh/.test(ua) && /Safari/.test(ua) && !/Chrome|Chromium|Edg|OPR/.test(ua);
    let installed = false;
    try{ installed = sessionStorage.getItem('picasso-installed') === '1'; }catch(e){}
    const refresh = ()=>{
      // nothing to offer inside the installed app, or on a desktop browser that cannot install
      const can = !!window.__pcInstallPrompt || isIOS || isAndroid || isMacSafari;
      btn.classList.toggle('hidden', standalone() || installed || !can);
    };
    function manualHelp(){
      if(typeof IS_IN_APP_BROWSER !== 'undefined' && IS_IN_APP_BROWSER)
        return `Ebből a beépített böngészőből nem lehet telepíteni. Nyisd meg a játékot ${isIOS ? 'Safariban' : 'Chrome-ban'}, és ott koppints újra a „Telepítés” gombra.`;
      if(isIOS){
        if(/CriOS|FxiOS|EdgiOS/.test(ua)) return '📲 Telepítés iPhone-on / iPaden:\n\n1. Koppints a Megosztás ikonra (négyzet felfelé mutató nyíllal).\n2. Válaszd: „Főképernyőhöz adás”.\n3. Koppints a „Hozzáadás” gombra.\n\nHa nem találod ezt a menüpontot, nyisd meg a játékot Safariban.';
        return '📲 Telepítés iPhone-on / iPaden:\n\n1. Koppints lent a Megosztás ikonra (négyzet felfelé mutató nyíllal).\n2. Görgess le, és válaszd: „Főképernyőhöz adás”.\n3. Koppints a „Hozzáadás” gombra.\n\nEzután a játék ikonja megjelenik a kezdőképernyőn.';
      }
      if(isMacSafari) return '💻 Telepítés Macen (Safari):\n\nFájl menü → „Hozzáadás a Dockhoz”.';
      if(isAndroid && isFirefox) return '📲 Telepítés Firefoxban:\n\n1. Koppints a ⋮ menüre.\n2. Válaszd: „Hozzáadás a kezdőképernyőhöz”.';
      if(isAndroid) return '📲 Telepítés Androidon:\n\n1. Koppints a böngésző ⋮ menüjére (jobb felső sarok).\n2. Válaszd: „Hozzáadás a kezdőképernyőhöz” vagy „Alkalmazás telepítése”.\n\nHa a játék már telepítve van, az alkalmazások között találod.';
      return '💻 Ebben a böngészőben a címsor jobb szélén lévő telepítés ikonnal, vagy a böngésző menüjéből („Alkalmazás telepítése”) teheted fel a játékot. Chrome-ban és Edge-ben működik.';
    }
    btn.addEventListener('click', async ()=>{
      try{ sndClick(); }catch(e){}
      const ev = window.__pcInstallPrompt;
      if(!ev){ await askInfo(manualHelp()); return; }
      try{
        ev.prompt();
        const choice = await ev.userChoice;
        window.__pcInstallPrompt = null;      // one prompt per event
        if(choice && choice.outcome === 'accepted'){ installed = true; try{ sessionStorage.setItem('picasso-installed', '1'); }catch(e){} }
      }catch(e){ window.__pcInstallPrompt = null; await askInfo(manualHelp()); }
      refresh();
    });
    window.addEventListener('pc-install-ready', refresh);
    window.addEventListener('appinstalled', ()=>{ installed = true; window.__pcInstallPrompt = null; try{ sessionStorage.setItem('picasso-installed', '1'); }catch(e){} refresh(); });
    try{ matchMedia('(display-mode: standalone)').addEventListener('change', refresh); }catch(e){}
    refresh();
  })();

  // the sender's own friendly note when a limit is reached
  let lastSlowNoteAt = 0;
  function slowNote(where, res){
    const secs = Math.max(1, Math.ceil((res.waitMs || 1000) / 1000));
    const msg = res.reason === 'dup' ? (where === 'guess' ? '🔁 Ezt a tippet már elküldted ebben a körben.' : '🔁 Ezt az üzenetet az előbb már elküldted.')
      : `⏳ Lassíts egy kicsit — ${secs} mp múlva küldhetsz újra.`;
    if(Date.now() - lastSlowNoteAt < 1500) return msg;
    lastSlowNoteAt = Date.now();
    if(where === 'guess'){ try{ showFxBanner(msg, ''); }catch(e){} }
    else { try{ addSystemChatMessage(msg); }catch(e){} }
    return msg;
  }

  let renameAction = null, pendingRename = null;
  let roomNoCustom = false;   // v3.63: guest side — the owner switched own words off
  let resyncAction = null, behindBeacons = 0, resyncAskedAt = 0, resyncPending = false;
  const resyncSentAt = new Map();
  const resyncHist = new Map(), weakNoteAt = new Map();
  let unknownBeacons = 0;
  // v3.84: weak-link notice (guest side)
  const resyncAsks = [];
  let weakSince = 0, weakShownAt = 0;
  function hideWeakConn(){ const el = document.getElementById('weak-conn'); if(el) el.classList.add('hidden'); }
  function showWeakConn(){
    const el = document.getElementById('weak-conn'); if(!el) return;
    el.classList.remove('hidden'); weakShownAt = Date.now();
    clog('K18', 'gyenge kapcsolat jelzése a játékosnak');
  }
  function weakLinkCheck(liveIds, hostSilent){
    if(isHost || !meta || gameEnded || !hostPeerId){ weakSince = 0; hideWeakConn(); return; }
    const now = Date.now();
    const hostGone = !!(liveIds && !liveIds.has(hostPeerId));
    const behind = resyncAsks.filter(t=>now - t < 45000).length >= 2;
    const bad = hostGone || hostSilent || behind;
    if(!bad){ if(weakSince){ weakSince = 0; setTimeout(()=>{ if(!weakSince) hideWeakConn(); }, 2500); } return; }
    if(!weakSince) weakSince = now;
    if(now - weakSince >= 8000 && now - weakShownAt > 180000) showWeakConn();
  }
  function requestResync(why){
    if(isHost || !resyncAction || !meta || gameEnded) return;
    // v3.62 (review): a resync replaces the whole state — never while I am
    // drawing (it would throw my drawing away) or choosing my word
    if(currentRound && currentRound.drawerId === selfId && !processedResultRounds.has(roundKey(currentRound))) return;
    if(Date.now() - resyncAskedAt < 8000) return;
    resyncAskedAt = Date.now(); behindBeacons = 0; resyncPending = true;
    resyncAsks.push(Date.now()); if(resyncAsks.length > 12) resyncAsks.shift();
    clog('K15', 'újraszinkron kérése: ' + why);
    try{ resyncAction.send({}, { target: hostPeerId }); }catch(e){}
  }
  const MAX_CHAT_CHARS = 400;
  const MAX_CUSTOM_WORDS = 150, MAX_CUSTOM_WORD_LEN = 40;   // v3.18: own words per room
  const MAX_WORDS_PER_PLAYER = 15;                            // v3.25: every player may add this many
  const MAX_VOICE_CHARS = 800000;      // ~600 kB of audio, far above a 15 s clip
  const MAX_KNOWN_ROOMS = 120;

  // Every room membership gets its own number. Anything asynchronous
  // (setTimeout, a recorder that finishes later, a re-send) remembers the
  // number it was started with and quietly does nothing if the player has
  // left or joined another room in the meantime.
  let roomGeneration = 0;
  function laterInRoom(fn, ms){
    const gen = roomGeneration;
    return setTimeout(()=>{ if(gen === roomGeneration) fn(); }, ms);
  }

  // =====================================================================
  // Word bank — loaded from external, easily editable text files
  // (szavak-konnyu.txt / szavak-kozepes.txt, one word per line) so the
  // word list can grow without touching the game's code. A small built-in
  // fallback list is used only if those files can't be fetched for some
  // reason, so the game still works.
  // =====================================================================
  const FALLBACK_WORDS = [
    {w:"elefánt", tier:"konnyu"}, {w:"gitár", tier:"konnyu"}, {w:"esernyő", tier:"konnyu"},
    {w:"macska", tier:"konnyu"}, {w:"repülőgép", tier:"konnyu"}, {w:"zsiráf", tier:"konnyu"},
    {w:"hóember", tier:"konnyu"}, {w:"bicikli", tier:"konnyu"}, {w:"pillangó", tier:"konnyu"},
    {w:"kastély", tier:"konnyu"}, {w:"rakéta", tier:"konnyu"}, {w:"cipő", tier:"konnyu"},
    {w:"esküvő", tier:"kozepes"}, {w:"torlódás", tier:"kozepes"}, {w:"koncert", tier:"kozepes"},
    {w:"vihar", tier:"kozepes"}, {w:"kirándulás", tier:"kozepes"}, {w:"karnevál", tier:"kozepes"}
  ];
  let WORDS = FALLBACK_WORDS;

  // v2.88: the admin's announcement on the home screen (dismissed per message)
  function showAnnouncement(a, force){
    const box = document.getElementById('announce-banner');
    if(!box) return;
    const text = a && typeof a.text === 'string' ? a.text.trim().slice(0, 200) : '';
    const id = a && typeof a.id === 'string' ? a.id.slice(0, 40) : '';
    const until = a ? Number(a.until) || 0 : 0;
    let dismissed = '';
    try{ dismissed = localStorage.getItem('picasso-announce-dismissed') || ''; }catch(e){}
    const show = !!text && (!until || until > Date.now()) && (force || dismissed !== id);
    box.classList.toggle('hidden', !show);
    if(!show) return;
    document.getElementById('announce-text').textContent = text;
    document.getElementById('announce-close').onclick = ()=>{
      try{ localStorage.setItem('picasso-announce-dismissed', id); }catch(e){}
      box.classList.add('hidden');
    };
  }
  async function loadWordFile(path, tier){
    try{
      const res = await fetch(path, {cache:'no-store'});
      if(!res.ok) return [];
      const text = await res.text();
      return text.split('\n')
        .map(line=>line.trim())
        .filter(line=>line.length>0 && !line.startsWith('#'))
        .map(w=>({w, tier}));
    }catch(e){
      return [];
    }
  }

  // Reads the live word lists from the GitHub Gist, if one has been set up
  // via the admin panel. Returns null (not an empty array) on any failure
  // so the caller knows to fall back to the local .txt files instead of
  // wiping out the word bank.
  // v2.98: admin push-notification settings (declared before the gist is read)
  let notifyCfg = { on:false, topic:'' };
  const NOTIFY_SKIP_OWN_KEY = 'picasso-notify-skip-own';
  async function loadWordsFromGist(){
    if(!WORDS_GIST_ID) return null;
    try{
      // v4.30: first our own cached copy (netlify/functions/gist) — the GitHub API
      // allows only 60 unauthenticated requests per hour per IP address, which a
      // party on one wifi used up quickly. GitHub directly is only the fallback.
      let data = null;
      try{
        const ctrl = new AbortController(); const t = setTimeout(()=>ctrl.abort(), 5000);
        const r1 = await fetch(GIST_PROXY_URL, { cache:'no-store', signal: ctrl.signal });
        clearTimeout(t);
        if(r1.ok){ const j = await r1.json(); if(j && j.id === WORDS_GIST_ID && isPlainObject(j.files)) data = j; }
      }catch(e){}
      if(!data){
        const res = await fetch(`https://api.github.com/gists/${WORDS_GIST_ID}`, { cache:'no-store' });
        if(!res.ok) return null;
        data = await res.json();
      }
      // v2.56: the background-music list lives in the same gist
      try{
        const mf = data.files && data.files['zene.json'];
        if(mf && mf.content) musicPlaylistChanged(JSON.parse(mf.content));
      }catch(e){}
      // v2.98: "someone opened a room" push notifications for the admin
      try{
        const nf = data.files && data.files['ertesites.json'];
        setNotifyCfg(nf && nf.content ? JSON.parse(nf.content) : null);
      }catch(e){}
      // v2.88: home-screen announcement from the admin
      try{
        const af = data.files && data.files['kozlemeny.json'];
        showAnnouncement(af && af.content ? JSON.parse(af.content) : null);
      }catch(e){}
      const file = data.files && data.files['szavak.json'];
      if(!file) return null;
      let content = file.content;
      // v4.29: a large gist file arrives truncated — fetch the full text
      if(file.truncated && file.raw_url){
        try{ const rr = await fetch(file.raw_url, {cache:'no-store'}); if(rr.ok) content = await rr.text(); }catch(e){}
      }
      if(!content) return null;
      const parsed = JSON.parse(content);
      // The word list lives outside this page, so it is treated like any
      // other external input: it must be an object with two arrays of
      // plain, sensibly sized words. Anything else falls back to the .txt
      // files instead of poisoning the word bank.
      if(!isPlainObject(parsed)) return null;
      const combined = [];
      const seen = new Set();
      const take = (arr, tier)=>{
        if(!Array.isArray(arr)) return;
        arr.slice(0, 20000).forEach(raw=>{
          if(typeof raw !== 'string') return;
          const w = raw.trim();
          if(!w || w.length > 40) return;
          const key = tier + ':' + w.toLowerCase();
          if(seen.has(key)) return;
          seen.add(key);
          combined.push({ w, tier });
        });
      };
      take(parsed.konnyu, 'konnyu');
      take(parsed.kozepes, 'kozepes');
      take(parsed.nehez, 'nehez');
      return combined.length ? combined : null;
    }catch(e){
      return null;
    }
  }

  const WORDS_CACHE_KEY = 'picasso-words-cache-v1';
  async function loadWords(){
    const fromGist = await loadWordsFromGist();
    // v3.57: where the words came from goes into the diagnostics (ⓘ) — a
    // failed load leaves only a tiny backup list, which repeats a lot
    const tally = list=>['konnyu','kozepes','nehez'].map(t=>list.filter(x=>x.tier===t).length).join('/');
    if(fromGist){ WORDS = fromGist; try{ localStorage.setItem(WORDS_CACHE_KEY, JSON.stringify(fromGist)); }catch(e){} try{ clog('W10', 'szavak: élő lista, ' + tally(WORDS)); }catch(e){} return; }
    // v4.29: the last successfully loaded live list, saved on this device
    try{
      const cached = JSON.parse(localStorage.getItem(WORDS_CACHE_KEY) || 'null');
      if(Array.isArray(cached) && cached.length > 50 && cached.every(x=>x && typeof x.w==='string' && ['konnyu','kozepes','nehez'].includes(x.tier))){
        WORDS = cached; try{ clog('W12', 'szavak: utoljára mentett élő lista, ' + tally(WORDS)); }catch(e){} return;
      }
    }catch(e){}
    const [easy, medium, hard] = await Promise.all([
      loadWordFile('szavak-konnyu.txt', 'konnyu'),
      loadWordFile('szavak-kozepes.txt', 'kozepes'),
      loadWordFile('szavak-nehez.txt', 'nehez')
    ]);
    const combined = [...easy, ...medium, ...hard];
    if(combined.length > 0) WORDS = combined;
    try{ clog('W11', combined.length ? 'szavak: tartalék .txt fájlok, ' + tally(combined) : 'szavak: CSAK A BEÉPÍTETT MINI LISTA (' + WORDS.length + ' szó) — az élő lista nem töltődött be'); }catch(e){}
    // v4.33: say it on screen too — with the tiny backup list words repeat a lot
    if(!combined.length){
      try{
        const p = document.createElement('p');
        p.className = 'center-note words-warn'; p.setAttribute('role', 'status');
        p.textContent = `⚠️ A szólista most nem töltődött be — csak ${WORDS.length} beépített szó áll rendelkezésre, ezek sokat ismétlődnek. Próbáld újratölteni az oldalt.`;
        const sc = document.getElementById('screen-create');
        if(sc) sc.insertBefore(p, sc.firstChild);
      }catch(e){}
    }
    // else: keep FALLBACK_WORDS so the game still works if everything else is missing
  }

  // =====================================================================
  // Hidden admin panel — add/remove puzzle words, download updated .txt
  // files. Only reachable via a #admin URL hash; not linked anywhere in
  // the normal UI. v4.29: the password is checked by the server
  // (netlify/functions/admin.mjs) against the salted PBKDF2 record in its
  // own server-side store (v4.30: no longer in the public gist). There is no
  // built-in fallback password: if that record can't be read, login is refused.
  // =====================================================================
  let adminLoginFails = 0, adminLockedUntil = 0;
  let adminUnlocked = false;
  // v4.19: server-side admin. The password is checked by the server, which
  // returns a session; every GitHub / Netlify action then goes through the
  // server (netlify/functions/admin), which holds the tokens. No token is
  // ever typed in or kept in the browser.
  const ADMIN_FN_URL = '/.netlify/functions/admin';
  let adminSession = '', adminSrvCaps = { gh:false, nf:false };
  function adminSessionToken(){ return adminSession; }
  async function adminServerLogin(pw){
    let r;
    try{ r = await fetch(ADMIN_FN_URL, { method:'POST', headers:{ 'Content-Type':'application/json' }, body: JSON.stringify({ action:'login', password: pw }) }); }
    catch(e){ return { offline:true }; }
    if(r.status === 404) return { offline:true };
    const j = await r.json().catch(()=>({}));
    if(!r.ok) return { error: j.error || ('HTTP ' + r.status) };
    return j;
  }
  async function adminCall(payload){
    if(!adminSession) throw new Error('Lépj be újra az admin oldalra.');
    const r = await fetch(ADMIN_FN_URL, { method:'POST', headers:{ 'Content-Type':'application/json', 'x-admin-session': adminSession }, body: JSON.stringify(payload) });
    if(r.status === 401){ const j = await r.clone().json().catch(()=>({})); throw new Error(j.error || 'A belépés lejárt — lépj be újra.'); }
    return r;
  }

  function showAdminLogin(){
    document.getElementById('admin-overlay').classList.remove('hidden');
    document.getElementById('admin-login-box').classList.toggle('hidden', adminUnlocked);
    document.getElementById('admin-panel-box').classList.toggle('hidden', !adminUnlocked);
    if(adminUnlocked) renderAdminPanel();
    else{
      document.getElementById('admin-password-input').value = '';
      document.getElementById('admin-login-warning').textContent = '';
      document.getElementById('admin-password-input').focus();
    }
  }
  function closeAdmin(){
    if(adminIsDirty() && !confirm('Vannak mentetlen módosítások a szólistában. Így is bezárod? (A módosítások ezen az eszközön megmaradnak, amíg újra nem töltöd az oldalt.)')) return;
    document.getElementById('admin-overlay').classList.add('hidden');
    try{ adminTokensWipe(); }catch(e){}
    adminSession = ''; adminUnlocked = false;
    if(location.hash === '#admin'){
      history.replaceState(null, '', location.pathname + location.search);
    }
  }
  document.getElementById('admin-close-btn-1').addEventListener('click', closeAdmin);
  document.getElementById('admin-close-btn-2').addEventListener('click', closeAdmin);

  async function tryAdminLogin(){
    const input = document.getElementById('admin-password-input');
    const warn = document.getElementById('admin-login-warning');
    if(Date.now() < adminLockedUntil){
      warn.textContent = `Túl sok próbálkozás — várj ${Math.ceil((adminLockedUntil-Date.now())/1000)} mp-et.`;
      return;
    }
    let ok = false;
    try{ await Promise.race([wordsLoadedPromise, new Promise(r=>setTimeout(r, 4000))]); }catch(e){}
    warn.textContent = 'Ellenőrzés…';
    const srv = await adminServerLogin(input.value);
    if(srv.session){ ok = true; adminSession = srv.session; adminSrvCaps = { gh: !!srv.gh, nf: !!srv.nf }; }
    else if(srv.offline){
      // v4.30: no server (e.g. opened as a local file) — only the server can check the password
      warn.textContent = 'Az admin felület csak a játék weboldalán érhető el (a jelszót a szerver ellenőrzi).';
      input.value = ''; return;
    } else if(srv.error && !/jelszó/i.test(srv.error)){ warn.textContent = srv.error; input.value = ''; return; }
    if(!ok && ++adminLoginFails >= 5){ adminLockedUntil = Date.now() + 60000; adminLoginFails = 0; }
    if(ok){
      adminLoginFails = 0;
      adminUnlocked = true;
      warn.textContent = '';
      wordsLoadedPromise.then(showAdminLogin);
    } else {
      warn.textContent = 'Hibás jelszó.';
      input.value = '';
      input.focus();
    }
  }
  document.getElementById('admin-login-btn').addEventListener('click', tryAdminLogin);
  document.getElementById('admin-newpw-save').addEventListener('click', async ()=>{
    const a = document.getElementById('admin-newpw-1'), b = document.getElementById('admin-newpw-2');
    const st = document.getElementById('admin-newpw-status');
    const btn = document.getElementById('admin-newpw-save');
    if(!adminUnlocked) return;
    if(a.value.length < 10){ st.textContent = '⚠️ Legalább 10 karakter legyen.'; return; }
    if(a.value !== b.value){ st.textContent = '⚠️ A két jelszó nem egyezik.'; return; }
    btn.disabled = true; st.textContent = 'Mentés…';
    try{
      // v4.30: the server hashes and stores it (never in the public gist)
      const r = await adminCall({ action:'setpw', password: a.value });
      const j = await r.json().catch(()=>({}));
      if(!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
      a.value = ''; b.value = '';
      st.textContent = '✅ Kész. Mostantól az új jelszó érvényes.';
    }catch(e){
      st.textContent = '⚠️ Nem sikerült: ' + (e && e.message ? e.message : 'ismeretlen hiba');
    }finally{ btn.disabled = false; }
  });
  document.getElementById('admin-password-input').addEventListener('keydown', (e)=>{
    if(e.key === 'Enter') tryAdminLogin();
  });

  // v4.19: admin tabs
  function setAdminTab(t){
    const tabs = [...document.querySelectorAll('#admin-panel-box .admin-tab')];
    if(!tabs.some(b=>b.dataset.tab === t)) t = 'szavak';
    tabs.forEach(b=>{ const on = b.dataset.tab === t; b.classList.toggle('active', on); b.setAttribute('aria-selected', on ? 'true' : 'false'); });
    document.querySelectorAll('#admin-panel-box .admin-tabpanel').forEach(p=>p.classList.toggle('hidden', p.id !== 'admin-tab-' + t));
    try{ sessionStorage.setItem('picasso-admin-tab', t); }catch(e){}
  }
  document.querySelectorAll('#admin-panel-box .admin-tab').forEach(b=>b.addEventListener('click', ()=>{ sndClick(); setAdminTab(b.dataset.tab); }));
  function renderAdminSrvStatus(){
    const el = document.getElementById('admin-srv-status');
    if(!el) return;
    const line = (ok, okText, badText)=>`<div style="color:${ok ? 'var(--green)' : 'var(--yellow)'};">${ok ? '✅' : '⚠️'} ${ok ? okText : badText}</div>`;
    el.innerHTML = adminSession
      ? line(adminSrvCaps.gh, 'GitHub kapcsolat beállítva (szavak, közlemény, zene, jelszó mentése).', 'Nincs GitHub token a Netlify-on (GITHUB_TOKEN) — mentés nem lehetséges.')
        + line(adminSrvCaps.nf, 'Netlify kapcsolat beállítva (visszajelzések, szóbejelentések).', 'Nincs Netlify token a Netlify-on (NETLIFY_API_TOKEN) — a visszajelzések nem tölthetők be.')
      : line(false, '', 'Nem szerveres belépés (az oldal nem a Netlify-ról fut) — csak nézelődni lehet, menteni nem.');
  }

  function renderAdminPanel(){
    let t = 'szavak'; try{ t = sessionStorage.getItem('picasso-admin-tab') || 'szavak'; }catch(e){}
    setAdminTab(t);
    renderAdminSrvStatus();
    if(adminSavedSnapshot === null) adminSavedSnapshot = currentWordsJson();
    renderAdminList('konnyu');
    renderAdminList('kozepes');
    renderAdminList('nehez');
    try{ adminUsedEverRefresh(); }catch(e){}
    try{ renderAdminDash(); }catch(e){}
    try{ renderAdminMusic(); }catch(e){}
    // show the right cloud-storage section depending on one-time setup state
    document.getElementById('admin-cloud-setup').classList.toggle('hidden', !!WORDS_GIST_ID);
    document.getElementById('admin-cloud-save').classList.toggle('hidden', !WORDS_GIST_ID);
    try{
      const savedToken = adminTokenGet('gh');
      document.getElementById('admin-gh-token').value = savedToken;
      document.getElementById('admin-gh-token-2').value = savedToken;
      document.getElementById('admin-fb-token').value = adminTokenGet('netlify');
    }catch(e){}
  }
  // Accent- and case-insensitive: typing "kez" also finds "kéz", "o" finds "ő".
  function searchKey(str){
    return String(str).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  }
  function renderAdminList(tier, resetScroll){
    const all = WORDS.filter(w=>w && w.tier===tier).map(w=>String(w.w)).sort((a,b)=>a.localeCompare(b,'hu'));
    document.getElementById('admin-count-'+tier).textContent = all.length;
    const query = searchKey(document.getElementById('admin-search-'+tier).value.trim());
    const words = query ? all.filter(w=>searchKey(w).includes(query)) : all;
    // The list below always contains EVERY word of this tier (it just scrolls);
    // this line says so explicitly.
    document.getElementById('admin-search-info-'+tier).textContent = query
      ? `${words.length} találat, összesen ${all.length} szóból`
      : `Az összes szó látható a listában (${all.length}) — görgess, vagy keress.`;
    const listEl = document.getElementById('admin-list-'+tier);
    const keepScroll = resetScroll ? 0 : listEl.scrollTop;
    listEl.innerHTML = words.length ? words.map(w=>`
      <div class="admin-word-row">
        <span>${escapeHtml(w)}</span>
        <button data-word="${escapeHtml(w)}" data-tier="${tier}" class="admin-del-btn" title="Törlés" aria-label="${escapeHtml(w)} törlése">✕</button>
      </div>
    `).join('') : '<div class="admin-empty">Nincs találat.</div>';
    listEl.scrollTop = keepScroll;
    try{ updateAdminDirty(); }catch(e){}
  }
  ['konnyu','kozepes','nehez'].forEach(tier=>{
    // one delegated click handler per list instead of one per row (1000+ rows)
    document.getElementById('admin-list-'+tier).addEventListener('click', (e)=>{
      const btn = e.target.closest('.admin-del-btn');
      if(!btn) return;
      const w = btn.dataset.word, t = btn.dataset.tier;
      WORDS = WORDS.filter(item => !(item.w === w && item.tier === t));
      renderAdminList(t);   // keeps the search text and the scroll position
    });
    document.getElementById('admin-search-'+tier).addEventListener('input', ()=>renderAdminList(tier, true));
  });
  function addAdminWord(tier){
    const input = document.getElementById('admin-add-'+tier);
    const statusEl = document.getElementById('admin-add-status-'+tier);
    const lines = input.value.split('\n').map(l=>l.trim().toLowerCase()).filter(l=>l.length>0);
    input.value = '';

    if(lines.length === 0){ statusEl.innerHTML = ''; return; }

    const added = [];
    const duplicates = [];
    const invalid = [];
    // guard against duplicates *within the pasted list itself* too, not just against the existing WORDS
    const seenThisBatch = new Set();

    lines.forEach(w=>{
      if(/\s/.test(w)){ invalid.push(w); return; }
      if(WORDS.some(item => item.w === w && item.tier === tier) || seenThisBatch.has(w)){
        duplicates.push(w);
        return;
      }
      seenThisBatch.add(w);
      WORDS.push({ w, tier });
      added.push(w);
    });

    document.getElementById('admin-search-'+tier).value = '';
    renderAdminList(tier, true);

    // Short summary only: a big paste with many repeats used to print every
    // skipped word and blow the whole panel up. Show a few examples + the count.
    const sample = (arr)=>{
      const shown = arr.slice(0, 8).map(escapeHtml).join(', ');
      return arr.length > 8 ? `${shown} … és még ${arr.length - 8}` : shown;
    };
    const parts = [];
    if(added.length) parts.push(`<span class="added">✅ ${added.length} szó hozzáadva.</span>`);
    if(duplicates.length) parts.push(`<span class="skipped">⏭️ ${duplicates.length} szó kihagyva, mert már szerepelt (${sample(duplicates)})</span>`);
    if(invalid.length) parts.push(`<span class="skipped">⏭️ ${invalid.length} kihagyva, mert nem egy szó, szóközt tartalmaz (${sample(invalid)})</span>`);
    statusEl.innerHTML = parts.join('<br>');
  }
  document.getElementById('admin-add-konnyu-btn').addEventListener('click', ()=>addAdminWord('konnyu'));
  document.getElementById('admin-add-kozepes-btn').addEventListener('click', ()=>addAdminWord('kozepes'));
  document.getElementById('admin-add-nehez-btn').addEventListener('click', ()=>addAdminWord('nehez'));
  document.getElementById('admin-add-nehez').addEventListener('keydown', (e)=>{ if(e.key==='Enter' && (e.ctrlKey||e.metaKey)) addAdminWord('nehez'); });
  document.getElementById('admin-add-konnyu').addEventListener('keydown', (e)=>{ if(e.key==='Enter' && (e.ctrlKey||e.metaKey)) addAdminWord('konnyu'); });
  document.getElementById('admin-add-kozepes').addEventListener('keydown', (e)=>{ if(e.key==='Enter' && (e.ctrlKey||e.metaKey)) addAdminWord('kozepes'); });

  function downloadAdminList(tier, filename){
    const words = WORDS.filter(w=>w.tier===tier).map(w=>w.w).sort((a,b)=>a.localeCompare(b,'hu'));
    const blob = new Blob([words.join('\n')+'\n'], {type:'text/plain;charset=utf-8'});
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }
  document.getElementById('admin-download-konnyu').addEventListener('click', ()=>downloadAdminList('konnyu','szavak-konnyu.txt'));
  document.getElementById('admin-download-kozepes').addEventListener('click', ()=>downloadAdminList('kozepes','szavak-kozepes.txt'));
  document.getElementById('admin-download-nehez').addEventListener('click', ()=>downloadAdminList('nehez','szavak-nehez.txt'));

  // v2.67: import a .txt word list (one word per line). By default it only
  // ADDS the new words (duplicates skipped, same report as a paste); with
  // "teljes lista cseréje" ticked the tier is replaced by the file's words.
  ['konnyu','kozepes','nehez'].forEach(tier=>{
    const fileInput = document.getElementById('admin-import-'+tier);
    let replaceMode = false;
    document.getElementById('admin-import-'+tier+'-btn').addEventListener('click', ()=>{ replaceMode = false; fileInput.value = ''; fileInput.click(); });
    document.getElementById('admin-import-'+tier+'-replace-btn').addEventListener('click', ()=>{ replaceMode = true; fileInput.value = ''; fileInput.click(); });
    fileInput.addEventListener('change', async ()=>{
      const file = fileInput.files && fileInput.files[0];
      if(!file) return;
      const statusEl = document.getElementById('admin-add-status-'+tier);
      if(file.size > 2*1024*1024){ statusEl.innerHTML = '<span class="skipped">⚠️ A fájl túl nagy (max. 2 MB).</span>'; return; }
      let text = '';
      try{ text = await file.text(); }catch(e){ statusEl.innerHTML = '<span class="skipped">⚠️ A fájl nem olvasható.</span>'; return; }
      text = text.replace(/^\uFEFF/, '').replace(/\r/g, '');
      const count = text.split('\n').filter(l=>l.trim()).length;
      if(!count){ statusEl.innerHTML = '<span class="skipped">⚠️ A fájlban nincs egy szó sem.</span>'; return; }
      const replace = replaceMode;
      if(replace){
        const label = tier === 'konnyu' ? 'könnyű' : 'nehéz';
        if(!confirm(`A teljes ${label} lista lecserélődik a fájl ${count} sorára. Folytatod?`)) return;
        WORDS = WORDS.filter(item => item.tier !== tier);
      }
      document.getElementById('admin-add-'+tier).value = text;
      addAdminWord(tier);
      statusEl.innerHTML = `📄 ${escapeHtml(file.name)}${replace ? ' — a lista lecserélve' : ''}<br>` + statusEl.innerHTML;
    });
  });

  // GitHub / Netlify access tokens are kept in sessionStorage, not
  // localStorage: they then live only as long as this browser tab session
  // instead of staying on the disk forever. This is a smaller blast radius,
  // NOT real protection — a static page has no safe place for a token at
  // all (see the admin panel note). Tokens written by older versions are
  // migrated over and deleted from localStorage on first use.
  // v4.11: the tokens no longer go into ANY browser storage — only into this
  // variable, and closing the admin panel wipes them. Old copies left in
  // localStorage / sessionStorage by earlier versions are deleted on start.
  const ADMIN_TOKEN_KEYS = { gh:'picasso-admin-gh-token', netlify:'picasso-admin-netlify-token' };
  const adminTokens = {};
  Object.values(ADMIN_TOKEN_KEYS).forEach(k=>{
    try{ localStorage.removeItem(k); }catch(e){}
    try{ sessionStorage.removeItem(k); }catch(e){}
  });
  function adminTokenGet(kind){ return adminTokens[kind] || ''; }
  function adminTokenSet(kind, token){ adminTokens[kind] = String(token || ''); }
  function adminTokensWipe(){
    Object.keys(adminTokens).forEach(k=>{ delete adminTokens[k]; });
    document.querySelectorAll('#admin-overlay input[type=password]').forEach(el=>{ if(el.id !== 'admin-password-input') el.value = ''; });
  }

  function currentWordsJson(){
    const konnyu = WORDS.filter(w=>w.tier==='konnyu').map(w=>w.w).sort((a,b)=>a.localeCompare(b,'hu'));
    const kozepes = WORDS.filter(w=>w.tier==='kozepes').map(w=>w.w).sort((a,b)=>a.localeCompare(b,'hu'));
    const nehez = WORDS.filter(w=>w.tier==='nehez').map(w=>w.w).sort((a,b)=>a.localeCompare(b,'hu'));
    return JSON.stringify({ konnyu, kozepes, nehez });
  }
  function saveGithubToken(token){
    adminTokenSet('gh', token);
  }

  document.getElementById('admin-create-gist-btn').addEventListener('click', async ()=>{
    const tokenInput = document.getElementById('admin-gh-token');
    const status = document.getElementById('admin-cloud-status');
    const token = tokenInput.value.trim();
    if(!token){ status.textContent = 'Ehhez a szerveres belépés kell — töltsd be az oldalt a Netlify-ról, és lépj be újra.'; return; }
    saveGithubToken(token);
    status.style.color = 'var(--chalk-dim)';
    status.textContent = 'Tárhely létrehozása…';
    try{
      const res = await fetch('https://api.github.com/gists', {
        method: 'POST',
        headers: {
          'Authorization': 'token ' + token,
          'Content-Type': 'application/json',
          'Accept': 'application/vnd.github+json'
        },
        body: JSON.stringify({
          description: 'PIC-ASS-O szólista (ne töröld)',
          public: true,
          files: { 'szavak.json': { content: currentWordsJson() } }
        })
      });
      if(!res.ok){
        const errText = res.status === 401 ? 'Érvénytelen token.' : `Hiba (${res.status}).`;
        status.style.color = 'var(--red)';
        status.textContent = errText;
        return;
      }
      const data = await res.json();
      status.textContent = '';
      const resultBox = document.getElementById('admin-gist-result');
      const idOutput = document.getElementById('admin-gist-id-output');
      idOutput.value = data.id;
      resultBox.classList.remove('hidden');
    }catch(e){
      status.style.color = 'var(--red)';
      status.textContent = 'Hálózati hiba: ' + e.message;
    }
  });
  document.getElementById('admin-copy-gist-id').addEventListener('click', async ()=>{
    const idOutput = document.getElementById('admin-gist-id-output');
    idOutput.select();
    try{ await navigator.clipboard.writeText(idOutput.value); }catch(e){ document.execCommand('copy'); }
    sndClick();
  });

  // ---- v2.56: background music management --------------------------------
  function adminMusicStatus(text, kind){
    const el = document.getElementById('admin-music-status');
    el.style.color = kind === 'ok' ? 'var(--green)' : kind === 'err' ? 'var(--red)' : 'var(--chalk-dim)';
    el.textContent = text;
  }
  // v4.19: through the server, which holds the GitHub token (the token argument is unused)
  async function ghApi(path, token, opts){
    const o = opts || {};
    return adminCall({ action:'gh', method: o.method || 'GET', path, body: o.body });
  }
  async function adminReadMusicManifest(token){
    const res = await ghApi(`/gists/${WORDS_GIST_ID}`, token);
    if(!res.ok) throw new Error(res.status === 401 ? 'Érvénytelen token.' : `A tárhely nem olvasható (${res.status}).`);
    const data = await res.json();
    const f = data.files && data.files['zene.json'];
    let raw = {};
    if(f){
      let content = f.content;
      if(f.truncated && f.raw_url){ content = await (await fetch(f.raw_url, {cache:'no-store'})).text(); }
      try{ raw = JSON.parse(content || '{}'); }catch(e){ raw = {}; }
    }
    return sanitizeMusicManifest(raw);
  }
  async function adminWriteMusicManifest(token, manifest){
    const res = await ghApi(`/gists/${WORDS_GIST_ID}`, token, {
      method:'PATCH',
      body: JSON.stringify({ files: { 'zene.json': { content: JSON.stringify(manifest, null, 1) } } })
    });
    if(!res.ok) throw new Error(`A zenelista mentése nem sikerült (${res.status}).`);
    musicPlaylistChanged(manifest);
  }
  function adminMusicInputs(){
    const token = adminSession;   // v4.19
    const repo = document.getElementById('admin-music-repo').value.trim().replace(/^https:\/\/github\.com\//,'').replace(/\/+$/,'');
    return { token, repo };
  }
  function fileToBase64(file){
    return new Promise((res, rej)=>{
      const r = new FileReader();
      r.onload = ()=>res(String(r.result).split(',')[1] || '');
      r.onerror = ()=>rej(new Error('A fájl nem olvasható.'));
      r.readAsDataURL(file);
    });
  }
  // v2.56: the mp3s live on their own branch, so they never touch the branch
  // Netlify deploys from (and every commit carries [skip netlify] too).
  const MUSIC_BRANCH = 'zene';
  async function ensureMusicBranch(repo, baseBranch, token){
    const b = await ghApi(`/repos/${repo}/branches/${MUSIC_BRANCH}`, token);
    if(b.ok) return;
    if(b.status !== 404) throw new Error(`A „${MUSIC_BRANCH}” ág nem ellenőrizhető (${b.status}).`);
    const head = await ghApi(`/repos/${repo}/git/ref/heads/${encodeURIComponent(baseBranch)}`, token);
    if(!head.ok) throw new Error(`Az alap ág nem olvasható (${head.status}).`);
    const hj = await head.json();
    const mk = await ghApi(`/repos/${repo}/git/refs`, token, {
      method:'POST', body: JSON.stringify({ ref:`refs/heads/${MUSIC_BRANCH}`, sha: hj.object && hj.object.sha })
    });
    if(!mk.ok && mk.status !== 422) throw new Error((mk.status === 404 || mk.status === 403)
      ? 'A szerveren tárolt GitHub tokennek nincs írási joga a tárolóhoz (gist ÉS public_repo jogosultság kell). Cseréld le a Netlify GITHUB_TOKEN beállításában.'
      : `A „${MUSIC_BRANCH}” ág létrehozása nem sikerült (${mk.status}).`);
  }
  let adminPreviewAudio = null;
  function renderAdminMusic(){
    const noGist = !WORDS_GIST_ID;
    document.getElementById('admin-music-nogist').classList.toggle('hidden', !noGist);
    document.getElementById('admin-music-form').classList.toggle('hidden', noGist);
    const repoEl = document.getElementById('admin-music-repo');
    if(!repoEl.value && MUSIC_REPO) repoEl.value = MUSIC_REPO;
    const tokEl = document.getElementById('admin-music-token');
    if(!tokEl.value) tokEl.value = adminTokenGet('gh');
    document.getElementById('admin-music-count').textContent = MUSIC_TRACKS.length ? `(${MUSIC_TRACKS.length} zene)` : '';
    const list = document.getElementById('admin-music-list');
    if(!MUSIC_TRACKS.length){ list.innerHTML = '<div class="admin-empty">Még nincs feltöltött zene.</div>'; return; }
    list.innerHTML = MUSIC_TRACKS.map((t,i)=>`<div class="admin-track-row">
      <span style="color:var(--chalk-dim);">${i+1}.</span>
      <span class="tname" title="${escapeHtml(t.name)}">${escapeHtml(t.name)}</span>
      <button type="button" class="prev" data-i="${i}" title="Belehallgatás">▶</button>
      <button type="button" class="del" data-i="${i}" title="Törlés">🗑</button>
    </div>`).join('');
    list.querySelectorAll('button.prev').forEach(b=>b.addEventListener('click', ()=>{
      const t = MUSIC_TRACKS[Number(b.dataset.i)];
      if(!t) return;
      if(adminPreviewAudio && !adminPreviewAudio.paused && adminPreviewAudio.dataset.url === t.url){
        adminPreviewAudio.pause(); b.textContent = '▶'; return;
      }
      if(adminPreviewAudio) adminPreviewAudio.pause();
      list.querySelectorAll('button.prev').forEach(x=>x.textContent = '▶');
      musicStopNow();
      adminPreviewAudio = new Audio(t.url);
      adminPreviewAudio.dataset.url = t.url;
      adminPreviewAudio.play().catch(()=>{});
      b.textContent = '⏸';
      adminPreviewAudio.addEventListener('ended', ()=>{ b.textContent = '▶'; });
    }));
    list.querySelectorAll('button.del').forEach(b=>b.addEventListener('click', ()=>adminDeleteMusic(Number(b.dataset.i))));
  }
  async function adminDeleteMusic(i){
    const t = MUSIC_TRACKS[i];
    if(!t) return;
    if(!confirm(`Biztosan törlöd ezt a zenét?\n\n${t.name}`)) return;
    const { token } = adminMusicInputs();
    if(!token){ adminMusicStatus('Ehhez a szerveres belépés kell — töltsd be az oldalt a Netlify-ról, és lépj be újra.', 'err'); return; }
    adminMusicStatus('Törlés…');
    try{
      const manifest = await adminReadMusicManifest(token);
      const repo = manifest.repo || MUSIC_REPO;
      const entry = manifest.tracks.find(x=>x.url === t.url) || t;
      if(repo && entry.path){
        // the current sha is looked up first, so a stale list can't block the delete
        let sha = entry.sha;
        const br = entry.branch || MUSIC_BRANCH;
        const info = await ghApi(`/repos/${repo}/contents/${encodeURI(entry.path)}?ref=${encodeURIComponent(br)}`, token);
        if(info.ok){ const j = await info.json(); if(j && j.sha) sha = j.sha; }
        if(info.status !== 404){
          const del = await ghApi(`/repos/${repo}/contents/${encodeURI(entry.path)}`, token, {
            method:'DELETE', body: JSON.stringify({ message:`Zene törlése: ${entry.name} [skip netlify]`, sha, branch: br })
          });
          if(!del.ok && del.status !== 404) throw new Error(`A fájl törlése nem sikerült (${del.status}).`);
        }
      }
      manifest.tracks = manifest.tracks.filter(x=>x.url !== t.url);
      await adminWriteMusicManifest(token, manifest);
      if(adminPreviewAudio && adminPreviewAudio.dataset.url === t.url) adminPreviewAudio.pause();
      adminMusicStatus('🗑 Törölve.', 'ok');
    }catch(e){
      adminMusicStatus(e.message || 'Hiba történt.', 'err');
    }
    renderAdminMusic();
  }
  document.getElementById('admin-music-upload').addEventListener('click', async ()=>{
    const { token, repo } = adminMusicInputs();
    const files = Array.from(document.getElementById('admin-music-file').files || []);
    if(!WORDS_GIST_ID){ adminMusicStatus('Előbb állítsd be az élő tárhelyet.', 'err'); return; }
    if(!token){ adminMusicStatus('Ehhez a szerveres belépés kell — töltsd be az oldalt a Netlify-ról, és lépj be újra.', 'err'); return; }
    if(!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)){ adminMusicStatus('A tároló formátuma: felhasznalo/tarolo', 'err'); return; }
    if(!files.length){ adminMusicStatus('Válassz ki legalább egy mp3 fájlt.', 'err'); return; }
    const btn = document.getElementById('admin-music-upload');
    btn.disabled = true;
    try{
      const repoRes = await ghApi(`/repos/${repo}`, token);
      if(!repoRes.ok) throw new Error(repoRes.status === 404 ? 'Ez a tároló nem található (vagy a token nem éri el).' : `A tároló nem elérhető (${repoRes.status}).`);
      const repoInfo = await repoRes.json();
      if(repoInfo.private) throw new Error('A tároló privát — a zenét a játékosok csak nyilvános tárolóból tudják lejátszani.');
      // diagnose the token up front: which scopes it really has, and whether it may write here
      const scopes = (repoRes.headers.get('x-oauth-scopes') || '').trim();
      const canPush = !!(repoInfo.permissions && repoInfo.permissions.push);
      if(!canPush){
        const kind = token.startsWith('github_pat_') ? 'fine-grained (github_pat_)' : token.startsWith('ghp_') ? 'klasszikus (ghp_)' : 'ismeretlen típusú';
        throw new Error(`A token nem írhat ebbe a tárolóba. Token típusa: ${kind}. Jogai: ${scopes || '— (nincs megadva)'}. ` +
          `Klasszikus tokennél a „public_repo” kell a listában; fine-grained tokennél ezt a tárolót ki kell választani, Contents: Read and write joggal.`);
      }
      await ensureMusicBranch(repo, repoInfo.default_branch || 'main', token);
      const manifest = await adminReadMusicManifest(token);
      manifest.repo = repo;
      let done = 0;
      for(const f of files){
        const isMp3 = /\.mp3$/i.test(f.name) || f.type === 'audio/mpeg';
        if(!isMp3){ adminMusicStatus(`Kihagyva (nem mp3): ${f.name}`, 'err'); continue; }
        if(f.size > 20*1024*1024){ adminMusicStatus(`Kihagyva (20 MB fölött): ${f.name}`, 'err'); continue; }
        adminMusicStatus(`Feltöltés (${done+1}/${files.length}): ${f.name}…`);
        const base = f.name.replace(/\.mp3$/i,'');
        const safe = base.normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]+/gi,'-').replace(/^-|-$/g,'').toLowerCase().slice(0,60) || 'zene';
        const path = `zene/${Date.now().toString(36)}-${safe}.mp3`;
        const content = await fileToBase64(f);
        const put = await ghApi(`/repos/${repo}/contents/${path}`, token, {
          method:'PUT', body: JSON.stringify({ message:`Zene feltöltése: ${base} [skip netlify]`, content, branch: MUSIC_BRANCH })
        });
        if(!put.ok) throw new Error(put.status === 403 || put.status === 404
          ? 'A tokennek nincs írási joga a tárolóhoz (public_repo kell).' : `A feltöltés nem sikerült (${put.status}).`);
        const pj = await put.json();
        manifest.tracks.push({ name: base.slice(0,80), path, sha: pj.content && pj.content.sha || '', // served via jsDelivr: correct audio type, CORS and a fast CDN
          url: `https://cdn.jsdelivr.net/gh/${repo}@${MUSIC_BRANCH}/${path}`, branch: MUSIC_BRANCH });
        done++;
        await adminWriteMusicManifest(token, manifest);   // after every file, so a later failure loses nothing
      }
      document.getElementById('admin-music-file').value = '';
      if(done) adminMusicStatus(`✅ ${done} zene feltöltve — mindenkinél megjelenik az oldal következő betöltésekor.`, 'ok');
    }catch(e){
      adminMusicStatus(e.message || 'Hiba történt.', 'err');
    }finally{
      btn.disabled = false;
      renderAdminMusic();
    }
  });

  document.getElementById('admin-save-live-btn').addEventListener('click', async ()=>{
    const status = document.getElementById('admin-save-status');
    status.style.color = 'var(--chalk-dim)';
    status.textContent = 'Mentés…';
    try{
      const res = await ghApi(`/gists/${WORDS_GIST_ID}`, '', { method:'PATCH', body: JSON.stringify({ files: { 'szavak.json': { content: currentWordsJson() } } }) });
      if(!res.ok){
        const j = await res.json().catch(()=>({}));
        const errText = j.error || (res.status === 404 ? 'A tárhely nem található (rossz WORDS_GIST_ID?).' : `Hiba (${res.status}).`);
        status.style.color = 'var(--red)';
        status.textContent = errText;
        return;
      }
      status.style.color = 'var(--green)';
      status.textContent = '✅ Elmentve — mindenkinél azonnal frissül!';
    }catch(e){
      status.style.color = 'var(--red)';
      status.textContent = 'Hálózati hiba: ' + e.message;
    }
  });

  // =====================================================================
  // v2.88 admin extras: unsaved-changes guard, live overview, announcement,
  // word-list health check
  // =====================================================================
  let adminSavedSnapshot = null;
  function adminIsDirty(){ return adminSavedSnapshot !== null && adminSavedSnapshot !== currentWordsJson(); }
  function updateAdminDirty(){
    const el = document.getElementById('admin-dirty-note');
    if(el) el.classList.toggle('hidden', !adminIsDirty());
  }
  window.addEventListener('beforeunload', (e)=>{ if(adminIsDirty()){ e.preventDefault(); e.returnValue = ''; } });
  document.getElementById('admin-save-live-btn').addEventListener('click', ()=>{
    const st = document.getElementById('admin-save-status');
    const snap = currentWordsJson();
    const t0 = Date.now();
    const iv = setInterval(()=>{
      if(st.textContent.startsWith('✅')){ adminSavedSnapshot = snap; updateAdminDirty(); clearInterval(iv); }
      else if(Date.now() - t0 > 20000) clearInterval(iv);
    }, 300);
  });
  function adminGhToken(){ return adminSession; }   // v4.19: the server holds the token

  // ---- live overview ----
  function renderAdminDash(){
    const el = document.getElementById('admin-dash');
    if(!el) return;
    let rooms = [];
    try{ rooms = [...knownRooms.values()]; }catch(e){}
    let peers = 0; try{ peers = directoryPeerCount(); }catch(e){}
    const inGame = rooms.filter(r=>r.inGame).length;
    const playersInRooms = rooms.reduce((a,r)=>a + (Number(r.players)||0), 0);
    const konnyu = WORDS.filter(w=>w.tier==='konnyu').length, kozepes = WORDS.filter(w=>w.tier==='kozepes').length, nehez = WORDS.filter(w=>w.tier==='nehez').length;
    let tracks = 0; try{ tracks = MUSIC_TRACKS.length; }catch(e){}
    const tiles = [
      [peers + 1, 'játékos most online'], [rooms.length, 'nyitott szoba'], [inGame, 'játék folyamatban'],
      [playersInRooms, 'játékos szobákban'], [konnyu, 'könnyű szó'], [kozepes, 'közepes szó'], [nehez, 'nehéz szó'], [tracks, 'zeneszám']
    ];
    el.innerHTML = `<div class="dash-grid">${tiles.map(([n,l])=>`<div class="dash-tile"><b>${n}</b><span>${l}</span></div>`).join('')}</div>` +
      (rooms.length
        ? rooms.sort((a,b)=>(b.players||0)-(a.players||0)).map(r=>`<div class="dash-room">${r.isPrivate ? '🔒' : '🌐'} <span>${escapeHtml(r.name || 'Névtelen szoba')}</span>
            <small>${escapeHtml(r.hostName || '?')} · ${Number(r.players)||0}${r.max ? '/' + Number(r.max) : ''} fő${r.inGame ? ' · 🎮 játékban' : ' · váróteremben'}</small></div>`).join('')
        : '<div style="color:var(--chalk-dim);">Most nincs nyitott szoba (vagy ez az eszköz még nem kapcsolódott a szobalistához).</div>') +
      `<div style="margin-top:6px;font-size:.72rem;">Verzió: v${APP_VERSION} · a számok a szobalista-hálózatból jönnek, ezért pár másodperc késéssel frissülnek.</div>`;
  }
  document.getElementById('admin-dash-refresh').addEventListener('click', ()=>{ sndClick(); renderAdminDash(); });

  // ---- announcement ----
  // =====================================================================
  // v2.98: push notification to the admin's phone when anyone opens a room.
  // The game has no server, so the device that opens the room sends it
  // itself, to ntfy.sh (free, no account): the ntfy app on the admin's
  // phone subscribed to the same channel name shows it at once, and ntfy
  // can also forward it as an e-mail. The channel name comes from the
  // live store (ertesites.json), set on the admin page.
  // =====================================================================
  // v4.10: telefonon javasoljuk a nagyobb képernyőt (tableten nem)
  (function(){
    const el = document.getElementById('phone-hint');
    if(!el) return;
    let isPhone = false;
    try{
      const shortSide = Math.min(screen.width, screen.height);
      const touch = matchMedia('(pointer:coarse)').matches;
      isPhone = touch && shortSide < 600 && !/iPad|Tablet/i.test(navigator.userAgent);
    }catch(e){}
    let dismissed = false;
    try{ dismissed = sessionStorage.getItem('picasso-phone-hint') === '0'; }catch(e){}
    if(isPhone && !dismissed) el.classList.remove('hidden');
    document.getElementById('phone-hint-close').addEventListener('click', ()=>{
      el.classList.add('hidden');
      try{ sessionStorage.setItem('picasso-phone-hint', '0'); }catch(e){}
    });
  })();
  // v4.17: home card tabs, colour picker, open-room counter
  (function(){
    // v4.18: avatar picker. Each avatar has its own colour, and only the colour
    // travels over the network (as before) — every device maps it back to the
    // avatar, so no message format changed and older versions just show the colour.
    const box = document.getElementById('home-avatars'), nameEl = document.getElementById('home-name');
    // v4.33: a radio group the keyboard way — ONE tab stop (the chosen avatar),
    // the arrow keys move between them (it used to be 24 separate tab stops)
    function chooseAv(c, focus){
      sndClick(); myAvatarColor = c; playerAvatars[selfId] = c;
      try{ localStorage.setItem('picasso-avatar-color', c); }catch(e){}
      drawAv();
      if(focus){ const cur = box.querySelector('.home-av[aria-checked="true"]'); if(cur) cur.focus(); }
    }
    function drawAv(){
      box.innerHTML = '';
      AVATARS.forEach((av, i)=>{
        const c = av.c;
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'home-av'; b.style.setProperty('--avc', c);
        b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', c === myAvatarColor ? 'true' : 'false');
        b.tabIndex = c === myAvatarColor ? 0 : -1;
        b.setAttribute('aria-label', av.n);
        b.title = av.n;
        { const im = avatarImg(c); if(im) b.innerHTML = im; else b.textContent = av.e; }
        b.addEventListener('click', ()=>chooseAv(c, false));
        b.addEventListener('keydown', (e)=>{
          const cols = Math.max(1, getComputedStyle(box).gridTemplateColumns.split(' ').length);
          const step = { ArrowRight:1, ArrowDown:cols, ArrowLeft:-1, ArrowUp:-cols }[e.key];
          if(e.key === 'Home' || e.key === 'End' || step){
            e.preventDefault();
            const n = AVATARS.length;
            const j = e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : (i + step + n) % n;
            chooseAv(AVATARS[j].c, true);
          }
        });
        box.appendChild(b);
      });
    }
    // AVATAR_COLORS / myAvatarColor are declared further down in this script,
    // so the picker is drawn once the whole script has run
    setTimeout(()=>{ try{ drawAv(); }catch(e){ box.classList.add('hidden'); } }, 0);
  })();
  // v4.10: e-mail feliratkozás új szobákra
  const SUBSCRIBE_URL = '/.netlify/functions/subscribe';
  // v4.36: push notification about new rooms on THIS device (no e-mail needed).
  // The subscription is created by the browser; the server only stores its
  // push address. sw.js shows the notification.
  const PUSH_URL = '/.netlify/functions/push';
  let myPushEndpoint = '';
  (function setupPush(){
    const btn = document.getElementById('btn-push-toggle'), st = document.getElementById('push-status');
    if(!btn || !st) return;
    const ua = navigator.userAgent || '';
    const isIOS = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const supported = ('serviceWorker' in navigator) && ('PushManager' in window) && ('Notification' in window);
    const say = (t)=>{ st.textContent = t; };
    const post = (body)=>fetch(PUSH_URL, { method:'POST', headers:{'Content-Type':'application/json'}, credentials:'same-origin', body: JSON.stringify(body) });
    const keyBytes = (b64)=>{ const pad = '='.repeat((4 - b64.length % 4) % 4); const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(raw, ch=>ch.charCodeAt(0)); };
    async function currentSub(){
      const r = await navigator.serviceWorker.getRegistration();
      return r ? r.pushManager.getSubscription() : null;
    }
    function show(on){
      btn.dataset.on = on ? '1' : '0';
      btn.textContent = on ? '🔕 Értesítés kikapcsolása ezen az eszközön' : '🔔 Értesítés ezen az eszközön';
      btn.classList.toggle('ghost', on); btn.classList.toggle('secondary', !on);
    }
    async function refresh(){
      show(false);
      if(!supported){
        btn.disabled = true;
        say(isIOS ? 'iPhone-on és iPaden előbb telepítsd a játékot (főmenü → Telepítés), és a telepített alkalmazásban kapcsold be.' : 'Ez a böngésző nem tud push értesítést fogadni — az e-mailes értesítő itt is működik.');
        return;
      }
      if(Notification.permission === 'denied'){
        btn.disabled = true;
        say('🔕 Az értesítéseket letiltottad erre az oldalra. A böngésző webhely-beállításainál (a címsor lakat ikonja) engedélyezheted.');
        return;
      }
      btn.disabled = false;
      let sub = null;
      try{ sub = await currentSub(); }catch(e){ sub = null; }
      myPushEndpoint = sub ? sub.endpoint : '';
      show(!!sub);
      say(sub ? (Account.user ? '✅ Ez az eszköz értesítést kap, ha valaki nyilvános szobát nyit.' : '⚠️ Az értesítés mostantól fiókhoz kötött: lépj be ezen az eszközön, különben megszűnik.')
        : (Account.user ? 'Egy koppintás — akkor is szól, ha a játék nincs megnyitva.' : 'Értesítést csak regisztrált játékosok kérhetnek — előbb lépj be.'));
      // keep the server's copy alive (it may have been lost), at most once a week
      if(sub){
        try{
          const last = Number(localStorage.getItem('picasso-push-sync') || 0);
          if(Account.user && (Date.now() - last > 7 * 86400000 || localStorage.getItem('picasso-push-owner') !== nameKey(Account.user.name))){
            const r = await post({ action:'subscribe', sub: sub.toJSON() });
            if(r.ok){ localStorage.setItem('picasso-push-sync', String(Date.now())); localStorage.setItem('picasso-push-owner', nameKey(Account.user.name)); }
          }
        }catch(e){}
      }
    }
    btn.addEventListener('click', async ()=>{
      try{ sndClick(); }catch(e){}
      if(!supported || btn.disabled) return;
      if(btn.dataset.on !== '1' && !Account.user){ Account.open(); return; }   // v4.40: értesítést csak fiókkal lehet kérni
      btn.disabled = true;
      try{
        if(btn.dataset.on === '1'){
          const sub = await currentSub();
          if(sub){ const ep = sub.endpoint; try{ await sub.unsubscribe(); }catch(e){} try{ await post({ action:'unsubscribe', endpoint: ep }); }catch(e){} }
          try{ localStorage.removeItem('picasso-push-sync'); }catch(e){}
        } else {
          const perm = await Notification.requestPermission();
          if(perm === 'granted'){
            const reg = await navigator.serviceWorker.register('sw.js');
            await navigator.serviceWorker.ready;
            const kr = await fetch(PUSH_URL, { cache:'no-store' });
            const key = kr.ok ? (await kr.json()).key : '';
            if(!key) throw new Error('nincs kulcs');
            const sub = await reg.pushManager.subscribe({ userVisibleOnly:true, applicationServerKey: keyBytes(key) });
            const r = await post({ action:'subscribe', sub: sub.toJSON() });
            if(!r.ok){ try{ await sub.unsubscribe(); }catch(e){} throw new Error('HTTP ' + r.status); }
            try{ localStorage.setItem('picasso-push-sync', String(Date.now())); localStorage.setItem('picasso-push-owner', nameKey(Account.user.name)); }catch(e){}
          }
        }
        await refresh();
      }catch(e){
        await refresh();
        say('⚠️ Most nem sikerült bekapcsolni. Próbáld újra kicsit később — az e-mailes értesítő addig is működik.');
      }
    });
    refresh();
    Account.onChange(()=>{ refresh(); });
  })();
  function showSubCount(n){
    const el = document.getElementById('sub-count');
    if(el && typeof n === 'number') el.textContent = `· ${n} fő feliratkozva`;
  }
  (async ()=>{
    try{ const r = await fetch(SUBSCRIBE_URL, { cache:'no-store' }); if(r.ok) showSubCount((await r.json()).count); }
    catch(e){ const b = document.getElementById('subscribe-box'); if(b && location.protocol === 'file:') b.classList.add('hidden'); }
  })();
  (function(){
    const box = document.getElementById('subscribe-box'), tg = document.getElementById('sub-toggle');
    const set = open => { box.classList.toggle('collapsed', !open); tg.setAttribute('aria-expanded', open ? 'true' : 'false'); };
    // nagy képernyőn (fit-frame) a rész legördülőként a többi elem FÖLÉ nyílik, ezért ott mindig csukva indul,
    // és a mellé kattintás vagy az Esc becsukja — különben eltakarná a „Szoba létrehozása” gombot
    const floating = ()=> document.body.classList.contains('fit-frame') || (window.innerWidth >= 1200 && window.innerHeight >= 680);
    let open = false; try{ open = localStorage.getItem('picasso-sub-open') === '1' && !floating(); }catch(e){}
    set(open);
    tg.addEventListener('click', ()=>{ open = !open; set(open); try{ localStorage.setItem('picasso-sub-open', open ? '1' : '0'); }catch(e){} try{ fitMainBoard(); }catch(e){} });
    const shut = ()=>{ if(open && floating()){ open = false; set(false); } };
    // v4.65: a lebegő (fit-frame) állapot a betöltés után derül ki, ezért az első méretezés után még egyszer becsukjuk
    window.__subShutIfFloating = shut;
    shut();
    document.addEventListener('pointerdown', e=>{ if(!box.contains(e.target)) shut(); });
    document.addEventListener('keydown', e=>{ if(e.key === 'Escape' && open && floating()){ shut(); try{ tg.focus(); }catch(err){} } });
  })();
  document.getElementById('sub-privacy-link').addEventListener('click', e=>{ e.preventDefault(); const b = document.getElementById('btn-open-privacy'); if(b) b.click(); });

  function cleanNotifyTopic(t){ const s = String(t || '').trim(); return /^[A-Za-z0-9_-]{8,64}$/.test(s) ? s : ''; }
  // v4.15: the channel name no longer comes from the public gist — it lives
  // only on the server (netlify/functions/roomnotify). The gist is only
  // looked at to warn the admin if an old channel name is still in it.
  let legacyGistTopic = '';
  function setNotifyCfg(raw){
    const c = isPlainObject(raw) ? raw : {};
    legacyGistTopic = cleanNotifyTopic(c.topic);
  }
  const ROOMNOTIFY_URL = '/.netlify/functions/roomnotify';
  async function roomNotifyAdmin(action, extra){
    const token = adminSessionToken();
    if(!token) throw new Error('Lépj be újra az admin oldalra.');
    const r = await fetch(ROOMNOTIFY_URL, { method:'POST', headers:{ 'Content-Type':'application/json', 'x-admin-session': token },
      body: JSON.stringify(Object.assign({ action }, extra || {})) });
    const j = await r.json().catch(()=>({}));
    if(r.status === 401) throw new Error('Érvénytelen Netlify token.');
    if(!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    return j;
  }
  function newNotifyTopic(){
    const a = new Uint8Array(12);
    try{ crypto.getRandomValues(a); }catch(e){ for(let i=0;i<a.length;i++) a[i] = Math.floor(Math.random()*256); }
    return 'picasso-' + Array.from(a).map(b=>b.toString(36).padStart(2,'0')).join('').slice(0, 20);
  }
  function notifyRoomOpened(roomName, hostName, isPublic, code){
    // v4.10: e-mail értesítés a feliratkozóknak (csak nyilvános szobáról)
    // v4.11: the e-mail service checks the room on the game server's public
    // list (and takes the name/host from there), so it only works for rooms on
    // the server, and only after the server has seen the announcement
    if(isPublic && currentRoomMode === 'srv'){
      setTimeout(()=>{
        sendBeaconish(SUBSCRIBE_URL, { action:'notify', code, skipPush: myPushEndpoint || '' });
      }, 4000);
    }
    try{ if(localStorage.getItem(NOTIFY_SKIP_OWN_KEY) === '1') return; }catch(e){}
    // v4.15: the server decides whether notifications are on, and sends them
    // (the code of a closed room is not sent at all)
    sendBeaconish(ROOMNOTIFY_URL, { action:'notify', name: String(roomName).slice(0, 60), host: String(hostName).slice(0, 20),
        public: !!isPublic, code: isPublic ? code : '' });
  }
  function fillAdminNotifyForm(force){
    const on = document.getElementById('admin-notify-on');
    const tp = document.getElementById('admin-notify-topic');
    const sk = document.getElementById('admin-notify-skipown');
    if(!on || !tp) return;
    if(!force && tp.dataset.touched === '1') return;     // don't overwrite what the admin is typing
    on.checked = notifyCfg.on;
    tp.value = notifyCfg.topic || '';
    try{ sk.checked = localStorage.getItem(NOTIFY_SKIP_OWN_KEY) === '1'; }catch(e){}
  }
  (function(){
    const tp = document.getElementById('admin-notify-topic');
    const st = document.getElementById('admin-notify-status');
    const on = document.getElementById('admin-notify-on');
    [tp, on].forEach(el=>el.addEventListener('input', ()=>{ tp.dataset.touched = '1'; }));
    on.addEventListener('change', ()=>{ tp.dataset.touched = '1'; if(on.checked && !cleanNotifyTopic(tp.value)) tp.value = newNotifyTopic(); });
    document.getElementById('admin-notify-newtopic').addEventListener('click', ()=>{
      sndClick(); tp.dataset.touched = '1'; tp.value = newNotifyTopic();
      st.style.color = 'var(--yellow)'; st.textContent = 'Új csatornanév — mentsd el, és iratkozz fel rá az ntfy appban.';
    });
    document.getElementById('admin-notify-copy').addEventListener('click', async ()=>{
      try{ await navigator.clipboard.writeText(tp.value.trim()); st.style.color = 'var(--green)'; st.textContent = '📋 Kimásolva.'; }
      catch(e){ tp.select(); }
    });
    document.getElementById('admin-notify-skipown').addEventListener('change', (e)=>{
      try{ localStorage.setItem(NOTIFY_SKIP_OWN_KEY, e.target.checked ? '1' : '0'); }catch(err){}
    });
    const formCfg = ()=>({ on: on.checked, topic: cleanNotifyTopic(tp.value) });
    document.getElementById('admin-notify-load').addEventListener('click', async ()=>{
      sndClick();
      st.style.color = 'var(--chalk-dim)'; st.textContent = 'Betöltés…';
      try{
        const j = await roomNotifyAdmin('get');
        notifyCfg = { on: j.on === true, topic: cleanNotifyTopic(j.topic) };
        if(!notifyCfg.topic && legacyGistTopic) notifyCfg.topic = legacyGistTopic;   // migration: offer the old name
        fillAdminNotifyForm(true);
        st.style.color = 'var(--green)';
        st.textContent = j.topic ? '✅ Betöltve a szerverről.' : (legacyGistTopic ? 'A szerveren még nincs beállítás — betettem a régi csatornanevet, nyomd meg a Mentés gombot.' : 'A szerveren még nincs beállítás.');
      }catch(e){ st.style.color = 'var(--red)'; st.textContent = e.message; }
    });
    const check = (c)=>{
      if(!c.topic){ st.style.color = 'var(--red)'; st.textContent = 'A csatornanév 8–64 karakter legyen, csak betű, szám, - és _ (vagy nyomd meg: 🎲 Új név).'; return false; }
      return true;
    };
    document.getElementById('admin-notify-save').addEventListener('click', async ()=>{
      sndClick();
      const c = formCfg();
      if(c.on && !check(c)) return;
      st.style.color = 'var(--chalk-dim)'; st.textContent = 'Mentés…';
      try{
        await roomNotifyAdmin('save', c);
        notifyCfg = c; tp.dataset.touched = '';
        let extra = '';
        // v4.15: wipe the old, public copy of the channel name from the gist
        if(legacyGistTopic){
          try{ await adminWriteGistFile('ertesites.json', JSON.stringify({ on:false, moved:'v4.15: a szerveren van' })); legacyGistTopic = ''; extra = ' A régi, nyilvános példányt töröltem a Gistből.'; }
          catch(e){ extra = ' ⚠️ A régi csatornanév még a nyilvános Gistben van — próbáld meg újra a mentést.'; }
        }
        st.style.color = extra.includes('⚠️') ? 'var(--yellow)' : 'var(--green)';
        st.textContent = (c.on ? '✅ Elmentve a szerveren — mostantól minden új szobáról értesítést kapsz.' : '✅ Elmentve — az értesítés ki van kapcsolva.') + extra;
      }catch(e){ st.style.color = 'var(--red)'; st.textContent = e.message; }
    });
    document.getElementById('admin-notify-test').addEventListener('click', async ()=>{
      sndClick();
      const c = formCfg();
      if(!check(c)) return;
      st.style.color = 'var(--chalk-dim)'; st.textContent = 'Küldés…';
      let r;
      try{ r = await roomNotifyAdmin('test'); }catch(e){ r = { ok:false, detail: e.message }; }
      st.style.color = r.ok ? 'var(--green)' : 'var(--red)';
      st.textContent = r.ok ? '✅ Elküldve — néhány másodpercen belül meg kell jelennie a telefonodon (ha már feliratkoztál a csatornára az ntfy appban).'
                            : `Nem sikerült elküldeni: ${r.detail || 'ismeretlen hiba'}. (A próba a SZERVEREN elmentett csatornára megy — előbb mentsd el.)`;
    });
  })();
  async function adminWriteGistFile(name, content){
    if(!WORDS_GIST_ID) throw new Error('Előbb állítsd be az élő tárhelyet.');
    const res = await ghApi(`/gists/${WORDS_GIST_ID}`, '', { method:'PATCH', body: JSON.stringify({ files: { [name]: { content } } }) });
    if(!res.ok){ const j = await res.json().catch(()=>({})); throw new Error(j.error || `Hiba (${res.status}).`); }
  }
  async function adminAnnounce(remove){
    const st = document.getElementById('admin-announce-status');
    const text = document.getElementById('admin-announce-text').value.trim().slice(0, 200);
    if(!remove && !text){ st.style.color = 'var(--red)'; st.textContent = 'Írd be a közlemény szövegét.'; return; }
    const days = Number(document.getElementById('admin-announce-days').value) || 0;
    const obj = remove ? { text:'', id:'', until:0 }
      : { text, id: Date.now().toString(36), until: days ? Date.now() + days*86400000 : 0 };
    st.style.color = 'var(--chalk-dim)'; st.textContent = remove ? 'Levétel…' : 'Közzététel…';
    try{
      await adminWriteGistFile('kozlemeny.json', JSON.stringify(obj));
      st.style.color = 'var(--green)';
      st.textContent = remove ? '✅ Levéve.' : `✅ Közzétéve${days ? ` (${days} napig)` : ''} — a játékosok a következő betöltéskor látják.`;
      if(remove) document.getElementById('admin-announce-text').value = '';
      showAnnouncement(obj, true);
    }catch(e){ st.style.color = 'var(--red)'; st.textContent = e.message; }
  }
  document.getElementById('admin-announce-publish').addEventListener('click', ()=>adminAnnounce(false));
  document.getElementById('admin-announce-remove').addEventListener('click', ()=>{ if(confirm('Leveszed a közleményt?')) adminAnnounce(true); });

  // ---- word-list health check ----
  function renderAdminHealth(){
    const el = document.getElementById('admin-health');
    if(!el) return;
    const byTier = { konnyu:new Set(), kozepes:new Set(), nehez:new Set() };
    WORDS.forEach(w=>{ if(byTier[w.tier]) byTier[w.tier].add(w.w); });
    // v3.39: a word in more than one level (any two of the three)
    const inTiers = w=>['konnyu','kozepes','nehez'].filter(t=>byTier[t].has(w));
    const both = [...new Set(WORDS.map(x=>x.w))].filter(w=>inTiers(w).length > 1).sort((a,b)=>a.localeCompare(b,'hu'));
    const LONG = 16;
    const long = WORDS.filter(w=>w.w.length > LONG);
    const short = WORDS.filter(w=>w.w.length < 3);
    const odd = WORDS.filter(w=>/[^a-záéíóöőúüűäß\- ]/i.test(w.w));
    const lbl = { konnyu:'könnyű', kozepes:'közepes', nehez:'nehéz' };
    const row = (w, tier)=>`<div class="health-row"><span class="hw">${escapeHtml(w)}</span><small>${lbl[tier]}</small>
      <button class="ghost small" data-hdel="${escapeHtml(w)}" data-htier="${tier}">🗑️ törlés</button></div>`;
    const sec = (title, items)=> items ? `<div class="health-sec"><h4>${title}</h4>${items}</div>` : '';
    const html =
      sec(`🔁 Több listában is szerepel (${both.length})`, both.map(w=>`<div class="health-row"><span class="hw">${escapeHtml(w)}</span>${
          inTiers(w).map(t=>`<button class="ghost small" data-hdel="${escapeHtml(w)}" data-htier="${t}">${lbl[t]}ből ki</button>`).join('')}</div>`).join('')) +
      sec(`📏 Túl hosszú, ${LONG} betűnél több (${long.length})`, long.map(w=>row(w.w, w.tier)).join('')) +
      sec(`🔹 Túl rövid, 3 betűnél kevesebb (${short.length})`, short.map(w=>row(w.w, w.tier)).join('')) +
      sec(`❓ Szám vagy furcsa karakter (${odd.length})`, odd.map(w=>row(w.w, w.tier)).join(''));
    el.innerHTML = html || '<div style="color:var(--green);font-weight:800;">✅ Minden rendben — nem találtam problémás szót.</div>';
  }
  document.getElementById('admin-health-run').addEventListener('click', ()=>{ sndClick(); renderAdminHealth(); });
  document.getElementById('admin-health').addEventListener('click', (e)=>{
    const b = e.target.closest('[data-hdel]');
    if(!b) return;
    const w = b.dataset.hdel, t = b.dataset.htier;
    WORDS = WORDS.filter(item => !(item.w === w && item.tier === t));
    renderAdminList(t);
    renderAdminHealth();
  });

  const TIER_INFO = {
    konnyu:  {label:"Könnyű",  color:"var(--green-fill)"},
    kozepes: {label:"Közepes", color:"var(--blue-fill)"},
    nehez:   {label:"Nehéz", color:"var(--red)"},
    sajat:   {label:"Saját szavad · neked 0 pont", color:"var(--purple)"}
  };
  // v3.18: built-in words plus the room's own ones
  function customWordItems(){
    // v3.29: everyone may only draw the words THEY sent in
    return (settings && Array.isArray(settings.customWords) ? settings.customWords : [])
      .filter(e=>isPlainObject(e) && Array.isArray(e.by) && e.by.includes(selfId))
      .map(e=>({ w:String(e.w || ''), tier:'sajat' })).filter(e=>e.w);
  }
  // v3.25: who sent this word in (they get no points for guessing it)
  function wordAuthors(word){
    const k = squash(word), out = new Set();
    if(!k || !settings || !Array.isArray(settings.customWords)) return out;
    settings.customWords.forEach(e=>{ if(isPlainObject(e) && squash(e.w) === k && Array.isArray(e.by)) e.by.forEach(id=>out.add(id)); });
    return out;
  }
  // v3.28: a word comes up at most once per game — compared in normalised
  // form (case, accents, spaces), so "Szög" and "szog " or the same word in
  // both levels count as one. When the room's own words run out, built-in
  // ones take over instead of repeating; only if EVERYTHING is used up may
  // a word come again.
  // v3.36: words that players reported as broken are on hold in every game
  // until the admin reviews them. The list lives in a Netlify function.
  const heldWordKeys = new Set();
  const WORDBLOCK_URL = '/.netlify/functions/wordblock';
  // v3.65: words that were already the puzzle in ANY game, on any device.
  // They are not offered again until a level runs out of other words.
  const usedEverKeys = new Set();
  const WORDUSED_URL = '/.netlify/functions/wordused';
  async function refreshUsedEver(){
    try{
      const r = await fetch(WORDUSED_URL, { cache:'no-cache' });
      if(!r.ok) return;
      const d = await r.json();
      if(d && Array.isArray(d.words)) d.words.forEach(w=>{ const k = squash(w); if(k) usedEverKeys.add(k); });
    }catch(e){}
  }
  refreshUsedEver();
  setInterval(refreshUsedEver, 3*60*1000);
  function markUsedEver(word){
    const k = squash(word); if(!k) return;
    usedEverKeys.add(k);
  }
  // v4.12: every player of the round reports the word to the GAME SERVER; the
  // server passes it on to the shared list only once 2 players of the same
  // room reported it. Rooms that don't run on the server keep it local.
  const postedUsedEver = new Set();
  async function postUsedEver(word){
    const k = squash(word); if(!k || postedUsedEver.has(k)) return;
    postedUsedEver.add(k);
    try{ if(SRV.up && room && room.viaServer) SRV.send({ t:'wordrep', k:'used', w: String(word).slice(0,60) }); }catch(e){}
  }
  async function refreshHeldWords(){
    try{
      const r = await fetch(WORDBLOCK_URL, { cache:'no-cache' });
      if(!r.ok) return;
      const d = await r.json();
      if(d && Array.isArray(d.words)){ heldWordKeys.clear(); d.words.forEach(w=>{ const k = squash(w); if(k) heldWordKeys.add(k); }); }
    }catch(e){}
  }
  refreshHeldWords();
  setInterval(refreshHeldWords, 5*60*1000);
  const RECENT_WORDS_KEY = 'picasso-recent-words';
  function recentWordSet(){
    try{ const v = JSON.parse(localStorage.getItem(RECENT_WORDS_KEY) || '[]'); return new Set(Array.isArray(v) ? v : []); }catch(e){ return new Set(); }
  }
  function rememberRecentWord(w){
    const k = squash(w); if(!k) return;
    try{
      let v = JSON.parse(localStorage.getItem(RECENT_WORDS_KEY) || '[]'); if(!Array.isArray(v)) v = [];
      v = v.filter(x=>x !== k); v.push(k);
      localStorage.setItem(RECENT_WORDS_KEY, JSON.stringify(v.slice(-600)));
    }catch(e){}
  }
  function pickWordAvoidingRepeats(difficulties, usedWords){
    const tiers = Array.isArray(difficulties) && difficulties.length ? difficulties : ['konnyu','kozepes'];
    const used = new Set((usedWords || []).map(squash));
    heldWordKeys.forEach(k=>used.add(k));   // v3.36: reported words are on hold everywhere
    // v3.56: words already drawn in recent games on this device are avoided
    // too (not just in this game) — as long as enough other words are left
    const recent = recentWordSet();
    const freshAny = list => list.filter(w=>w && w.w && !used.has(squash(w.w)) && !offeredKeySet.has(wordFp(w.w)));
    // v3.65: first the words never drawn in any game; only when a level has
    // none left, the ones drawn before (and then also this device's recent ones)
    const fresh = list => {
      const a = freshAny(list);
      const never = a.filter(w=>!usedEverKeys.has(squash(w.w)) && !recent.has(squash(w.w)));
      if(never.length) return never;
      const notRecent = a.filter(w=>!usedEverKeys.has(squash(w.w)));
      if(notRecent.length) return notRecent;
      const b = a.filter(w=>!recent.has(squash(w.w)));
      return b.length ? b : a;
    };
    const custom = customWordItems();
    const levelTiers = tiers.filter(t=>t === 'konnyu' || t === 'kozepes' || t === 'nehez');
    const lv = levelTiers.length ? levelTiers : ((settings && settings.difficulties) || ['konnyu','kozepes']);
    const builtinFiltered = WORDS.filter(w=>lv.includes(w.tier));
    const builtin = builtinFiltered.length ? builtinFiltered : WORDS;
    const onlyCustom = custom.length && (settings.customOnly || (tiers.length === 1 && tiers[0] === 'sajat'));
    let candidates = onlyCustom ? fresh(custom) : fresh(builtin.concat(custom));
    if(!candidates.length) candidates = fresh(builtin);          // own words used up
    if(!candidates.length) candidates = fresh(WORDS);            // this level used up
    if(!candidates.length) candidates = fresh(FALLBACK_WORDS);
    if(!candidates.length) candidates = onlyCustom ? custom : builtin;   // everything used: unavoidable
    // the same word may sit in the list twice — pick among distinct words
    const seen = new Set();
    candidates = candidates.filter(w=>{ const k = squash(w.w); if(seen.has(k)) return false; seen.add(k); return true; });
    return candidates[Math.floor(Math.random()*candidates.length)] || FALLBACK_WORDS[0];
  }

  // v2.55: the drawer picks one of three words. With both levels switched on
  // there is always at least one easy and one hard among them.
  function pickWordChoices(difficulties, usedWords, n){
    const tiers = Array.isArray(difficulties) && difficulties.length ? difficulties : ['konnyu','kozepes'];
    const out = [];
    const taken = ()=> usedWords.concat(out.map(c=>c.w));
    // v3.18: with own words in the room, at least one choice is always one of them
    const firstPicks = customWordItems().length ? (settings.customOnly ? ['sajat'] : tiers.concat('sajat')) : tiers;
    firstPicks.forEach(t=>{ if(out.length < n) out.push(t === 'sajat' ? pickWordAvoidingRepeats(['sajat'], taken()) : pickWordAvoidingRepeats([t], taken())); });
    let guard = 0;
    while(out.length < n && guard++ < 40 + n*10){
      const c = pickWordAvoidingRepeats(tiers, taken());
      if(!out.some(o=>squash(o.w) === squash(c.w))) out.push(c);
    }
    const uniq = out.filter((c,i)=>out.findIndex(o=>squash(o.w) === squash(c.w)) === i);
    for(let i=uniq.length-1; i>0; i--){ const j = Math.floor(Math.random()*(i+1)); [uniq[i],uniq[j]] = [uniq[j],uniq[i]]; }
    return uniq.length ? uniq : [FALLBACK_WORDS[0]];
  }

  // =====================================================================
  // Sound engine (modern synth — purely local per device)
  // =====================================================================
  let actx=null, reverbNode=null, reverbSend=null, sfxBus=null;
  // v2.56: per-device volumes (0..1). The slider is squared on the way out,
  // which feels far more even to the ear than a straight line.
  function loadVolPref(key, dflt){
    try{ const v = localStorage.getItem(key); if(v === null) return dflt; const n = Number(v); return Number.isFinite(n) ? Math.min(100, Math.max(0, n))/100 : dflt; }
    catch(e){ return dflt; }
  }
  let sfxVolume = loadVolPref('picasso-sfx-vol', 1);
  let musicVolume = loadVolPref('picasso-music-vol', 0.6);
  // v2.58: separate mute for effects and music (replaces the old single
  // on/off switch). A mute keeps the slider where it was.
  function loadMutePref(key){
    try{
      const v = localStorage.getItem(key);
      if(v !== null) return v === '1';
      return localStorage.getItem('picasso-master-sound') === '0';   // carried over from the old switch
    }catch(e){ return false; }
  }
  let sfxMuted = loadMutePref('picasso-sfx-muted');
  let musicMuted = loadMutePref('picasso-music-muted');
  function volCurve(v){ return v*v; }
  function makeImpulseResponse(ctx, seconds, decay){
    const len = Math.floor(ctx.sampleRate*seconds);
    const impulse = ctx.createBuffer(2, len, ctx.sampleRate);
    for(let ch=0; ch<2; ch++){
      const data = impulse.getChannelData(ch);
      for(let i=0;i<len;i++) data[i] = (Math.random()*2-1) * Math.pow(1-i/len, decay);
    }
    return impulse;
  }
  // v2.48: iPhone's silent switch mutes Web Audio by default, because Safari
  // files it under the "ambient" audio category. The Audio Session API
  // (Safari/iOS 17+) lets a page declare itself "playback" instead, which
  // plays through the silent switch like a video would — without the old,
  // audibly hissing looping audio file (removed in v2.47). When the game's
  // sound is switched off we hand the session back to the system ("auto").
  function applyAudioSession(){
    try{
      if(navigator.audioSession){
        const want = masterSoundEnabled ? 'playback' : 'auto';
        if(navigator.audioSession.type !== want) navigator.audioSession.type = want;
      }
    }catch(e){}
  }
  // iOS also suspends (or "interrupts") the context after a phone call, a
  // lock screen or switching apps; it may only be resumed from a user gesture.
  function wakeAudio(){
    if(!actx) return;
    if(actx.state !== 'running'){ try{ actx.resume(); }catch(e){} }
  }
  function onAudioGesture(){
    if(!masterSoundEnabled) return;
    applyAudioSession();
    audioCtx();
    wakeAudio();
    // browsers only allow music to start after a tap: this is that tap
    try{ if(musicWanted && musicEl && musicEl.paused) musicSync(); else if(musicWanted && !musicEl) musicSync(); }catch(e){}
  }
  ['pointerdown','touchend','keydown'].forEach(ev=>
    document.addEventListener(ev, onAudioGesture, { capture:true, passive:true }));
  // v2.76: music and sounds stop while the game is in the background (other
  // app, locked screen) and come back when it returns. iOS keeps an <audio>
  // element playing in the background unless it is paused.
  // v3.00: only on phones and tablets. On a computer, switching to another
  // tab or window keeps the music going (closing the page still stops it).
  const MUTE_IN_BACKGROUND = IS_MOBILE;
  function onPageHiddenAudio(){
    try{ musicStopNow(); }catch(e){}
    try{ if(actx && actx.state === 'running') actx.suspend(); }catch(e){}
  }
  document.addEventListener('visibilitychange', ()=>{
    if(document.visibilityState === 'hidden'){ if(MUTE_IN_BACKGROUND) onPageHiddenAudio(); return; }
    if(masterSoundEnabled) wakeAudio();
    try{ if(musicWanted) musicSync(); }catch(e){}
  });
  window.addEventListener('pagehide', onPageHiddenAudio);
  window.addEventListener('blur', ()=>{ if(MUTE_IN_BACKGROUND && document.visibilityState === 'hidden') onPageHiddenAudio(); });
  function audioCtx(){
    if(!actx){
      applyAudioSession();
      actx = new (window.AudioContext || window.webkitAudioContext)();
      reverbNode = actx.createConvolver();
      // v4.33: the reverb's impulse is computed a moment later, not inside the
      // first tap (it made the first interaction ~50–150 ms slower on phones);
      // until then the very first sound just plays without the echo
      const buildReverb = ()=>{ try{ reverbNode.buffer = makeImpulseResponse(actx, 1.4, 2.2); }catch(e){} };
      if(typeof requestIdleCallback === 'function') requestIdleCallback(buildReverb, { timeout: 1500 }); else setTimeout(buildReverb, 200);
      reverbSend = actx.createGain(); reverbSend.gain.value = 0.5;
      // v2.56: every sound effect goes through one volume knob
      sfxBus = actx.createGain(); sfxBus.gain.value = sfxMuted ? 0 : volCurve(sfxVolume);
      sfxBus.connect(actx.destination);
      reverbNode.connect(reverbSend).connect(sfxBus);
    }
    return actx;
  }
  function loadMasterSoundPref(){
    try{
      const v = localStorage.getItem('picasso-master-sound');
      return v === null ? true : v === '1';
    }catch(e){ return true; }
  }
  // true while anything at all may make a sound (both muted = fully silent)
  let masterSoundEnabled = !(sfxMuted && musicMuted);

  // ---- Dark drawing canvas (v2.46) — a per-device preference, independent
  // of the colour theme, toggled from the in-game menu. A stroke's colour
  // is always synced and stored exactly as chosen; only the LOCAL render
  // substitutes near-black for a soft grey so it stays visible against a
  // black canvas — everyone else still sees it however their own device
  // is set.
  function loadDarkModePref(){
    try{ return localStorage.getItem('picasso-dark-mode') === '1'; }catch(e){ return false; }
  }
  let darkMode = loadDarkModePref();
  const PAPER_LIGHT = '#FBF7EC', PAPER_DARK = '#141414';
  function paperColor(){ return darkMode ? PAPER_DARK : PAPER_LIGHT; }
  function isNearBlackColor(hex){
    if(typeof hex !== 'string') return false;
    const h = hex.replace('#','');
    if(h.length !== 6) return false;
    const r=parseInt(h.slice(0,2),16), g=parseInt(h.slice(2,4),16), b=parseInt(h.slice(4,6),16);
    if([r,g,b].some(Number.isNaN)) return false;
    return (r+g+b) < 110;
  }
  const DARK_STROKE_SUBSTITUTE = '#9aa3a0';
  // v3.15: in dark mode every colour is toned down a little (darker and a
  // bit less saturated), so bright colours don't glare on the dark paper;
  // near-black still turns light grey. Only how it LOOKS here changes —
  // the drawing itself, other players and the gallery keep the real colours.
  const darkToneCache = new Map();
  function darkTone(hex){
    if(darkToneCache.has(hex)) return darkToneCache.get(hex);
    let out = hex;
    const h = String(hex).replace('#','');
    if(/^[0-9a-f]{6}$/i.test(h)){
      let r = parseInt(h.slice(0,2),16)/255, g = parseInt(h.slice(2,4),16)/255, b = parseInt(h.slice(4,6),16)/255;
      const max = Math.max(r,g,b), min = Math.min(r,g,b);
      let hh = 0, s = 0, l = (max+min)/2;
      if(max !== min){
        const d = max - min;
        s = l > 0.5 ? d/(2-max-min) : d/(max+min);
        hh = max === r ? (g-b)/d + (g < b ? 6 : 0) : max === g ? (b-r)/d + 2 : (r-g)/d + 4;
        hh /= 6;
      }
      l = l * 0.8; s = s * 0.85;
      const hue2 = (p,q,t)=>{ if(t<0) t+=1; if(t>1) t-=1; if(t<1/6) return p+(q-p)*6*t; if(t<1/2) return q; if(t<2/3) return p+(q-p)*(2/3-t)*6; return p; };
      if(s === 0){ r = g = b = l; }
      else{ const q = l < 0.5 ? l*(1+s) : l+s-l*s, p = 2*l-q; r = hue2(p,q,hh+1/3); g = hue2(p,q,hh); b = hue2(p,q,hh-1/3); }
      out = '#' + [r,g,b].map(v=>Math.round(v*255).toString(16).padStart(2,'0')).join('');
    }
    darkToneCache.set(hex, out);
    return out;
  }
  function renderColorFor(hex){
    if(!darkMode) return hex;
    return isNearBlackColor(hex) ? DARK_STROKE_SUBSTITUTE : darkTone(hex);
  }

  function playTone(opts){
    if(sfxMuted || sfxVolume <= 0) return;
    const ctx = audioCtx();
    if(ctx.state !== 'running') wakeAudio();
    const {freq,start=0,dur=0.2,type='sine',vol=0.18,filterFreq=null,filterType='lowpass',
      detune=0,glideTo=null,reverbAmt=0.15,attack=0.012} = opts;
    const t0 = ctx.currentTime+start;
    const osc = ctx.createOscillator();
    osc.type = type; osc.frequency.setValueAtTime(freq,t0);
    if(glideTo!==null) osc.frequency.exponentialRampToValueAtTime(Math.max(glideTo,1), t0+dur);
    if(detune) osc.detune.value = detune;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0,t0);
    gain.gain.linearRampToValueAtTime(vol, t0+attack);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0+dur);
    let outNode = osc;
    if(filterFreq){ const f=ctx.createBiquadFilter(); f.type=filterType; f.frequency.value=filterFreq; outNode.connect(f); outNode=f; }
    outNode.connect(gain); gain.connect(sfxBus || ctx.destination);
    if(reverbAmt>0 && reverbNode){ const send=ctx.createGain(); send.gain.value=reverbAmt; gain.connect(send); send.connect(reverbNode); }
    osc.start(t0); osc.stop(t0+dur+0.08);
  }
  function playNoise(opts){
    if(sfxMuted || sfxVolume <= 0) return;
    const ctx = audioCtx();
    if(ctx.state !== 'running') wakeAudio();
    const {start=0,dur=0.15,vol=0.18,filterFreq=1500,filterType='bandpass',reverbAmt=0.1} = opts;
    const t0 = ctx.currentTime+start;
    const bufferSize = Math.max(1, Math.floor(ctx.sampleRate*dur));
    const buffer = ctx.createBuffer(1,bufferSize,ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for(let i=0;i<bufferSize;i++) data[i] = Math.random()*2-1;
    const noise = ctx.createBufferSource(); noise.buffer=buffer;
    const filt = ctx.createBiquadFilter(); filt.type=filterType; filt.frequency.value=filterFreq;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(vol,t0); gain.gain.exponentialRampToValueAtTime(0.0001,t0+dur);
    noise.connect(filt).connect(gain).connect(sfxBus || ctx.destination);
    if(reverbAmt>0 && reverbNode){ const send=ctx.createGain(); send.gain.value=reverbAmt; gain.connect(send); send.connect(reverbNode); }
    noise.start(t0); noise.stop(t0+dur+0.05);
  }
  // =====================================================================
  // v2.56 Background music — mp3s uploaded in the admin panel, played one
  // after another on the menu screens and in the lobby. When the game starts
  // they fade out to silence and stop. Routed through Web Audio (a gain
  // node), because iPhones ignore the volume of a plain <audio> element.
  // =====================================================================
  let MUSIC_TRACKS = [];        // [{name, url, path, sha}]
  let MUSIC_REPO = '';
  const MUSIC_FADE_MS = 3500, MUSIC_FADE_IN_MS = 1200;
  let musicEl = null, musicGain = null, musicGraphTried = false;
  let musicIdx = 0, musicWanted = false, musicFadeTimer = null, musicFading = false;
  let musicFailStreak = 0, musicNeedsSrc = true, musicElFadeTimer = null;
  // v2.59: each time the menu music starts afresh (page load, or back from a
  // game) it begins at a random song, then plays the list in order and wraps.
  let musicNewSession = true, musicLastIdx = -1;
  function musicPickStart(){
    const n = MUSIC_TRACKS.length;
    if(n <= 1){ musicIdx = 0; return; }
    let i = Math.floor(Math.random()*n);
    if(i === musicLastIdx) i = (i + 1 + Math.floor(Math.random()*(n-1))) % n;   // not the same song twice in a row
    musicIdx = i;
  }
  function musicTarget(){ return musicMuted ? 0 : volCurve(musicVolume); }
  // v4.61: a feltöltött zenék rendes (angol) címet kapnak. Csak akkor lép életbe, ha a lista még a feltöltéskori
  // (fájlnévből képzett) nevet tartalmazza — egy későbbi kézi átnevezés mindig erősebb. A következő admin
  // mentéskor az új név bekerül a zenelistába is.
  const MUSIC_TITLES = {
    'zene/muea7lmh-pixel-dreams.mp3':              ['Pixel Dreams', 'Pixel Dreams'],
    'zene/museotbu-pixel-dreams-2.mp3':            ['Pixel Dreams (2)', 'Pixel Dreams – Second Round'],
    'zene/museowbs-pixel-dreams-1.mp3':            ['Pixel Dreams (1)', 'Pixel Dreams – Night Sketch'],
    'zene/mueayjaw-exploratory-pulse.mp3':         ['Exploratory Pulse', 'Exploratory Pulse'],
    'zene/muhblf99-neon-horizon-menu-theme.mp3':   ['Neon Horizon Menu Theme', 'Neon Horizon'],
    'zene/muhbu4wv-neon-horizon-menu-theme-1.mp3': ['Neon Horizon Menu Theme (1)', 'Neon Horizon – Dawn'],
    'zene/muhcofw6-ig2.mp3':                       ['IG2', 'Chalk Dust'],
    'zene/muhd0erq-ig22.mp3':                      ['IG22', 'Chalk Dust – Redrawn'],
    'zene/museoz21-quiet-wonder.mp3':              ['Quiet Wonder', 'Quiet Wonder'],
    'zene/musep1zf-quiet-space.mp3':               ['Quiet Space', 'Blank Canvas'],
    'zene/musep4tw-vasto-e-speranzoso.mp3':        ['Vasto e Speranzoso', 'Vast and Hopeful']
  };
  function sanitizeMusicManifest(raw){
    const out = { repo:'', tracks:[] };
    if(!isPlainObject(raw)) return out;
    if(typeof raw.repo === 'string' && /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(raw.repo)) out.repo = raw.repo;
    (Array.isArray(raw.tracks) ? raw.tracks : []).slice(0,50).forEach(t=>{
      if(!isPlainObject(t) || typeof t.url !== 'string') return;
      if(!/^https:\/\/(raw\.githubusercontent\.com|cdn\.jsdelivr\.net)\//.test(t.url)) return;
      const nice = MUSIC_TITLES[t.path];
      out.tracks.push({
        name: (nice && t.name === nice[0]) ? nice[1] : (cleanText(t.name || 'Zene', 80) || 'Zene'),
        url: t.url.slice(0, 500),
        path: cleanText(t.path || '', 300),
        sha: cleanText(t.sha || '', 80),
        branch: /^[A-Za-z0-9_.\/-]{1,80}$/.test(t.branch || '') ? t.branch : ''
      });
    });
    return out;
  }
  function musicPlaylistChanged(manifest){
    const clean = sanitizeMusicManifest(manifest);
    const oldUrl = MUSIC_TRACKS[musicIdx] && MUSIC_TRACKS[musicIdx].url;
    MUSIC_REPO = clean.repo;
    MUSIC_TRACKS = clean.tracks;
    const keep = MUSIC_TRACKS.findIndex(t=>t.url === oldUrl);
    if(keep >= 0) musicIdx = keep;
    else { musicIdx = 0; musicNeedsSrc = true; if(musicEl && !musicEl.paused){ try{ musicEl.pause(); }catch(e){} } }
    musicSync();    renderMusicStepper();
  }
  function ensureMusicEl(){
    if(musicEl) return musicEl;
    musicEl = new Audio();
    musicEl.crossOrigin = 'anonymous';     // needed so Web Audio may process it
    musicEl.preload = 'auto';
    musicEl.addEventListener('ended', ()=>musicNext());
    musicEl.addEventListener('playing', ()=>{ musicFailStreak = 0; });
    musicEl.addEventListener('error', ()=>{
      // a broken or deleted file: skip it, but never spin through a list that is all broken
      musicFailStreak++;
      if(musicFailStreak < MUSIC_TRACKS.length) musicNext();
    });
    return musicEl;
  }
  function ensureMusicGraph(){
    if(musicGraphTried || !musicEl) return;
    const ctx = audioCtx();
    if(!ctx) return;
    musicGraphTried = true;
    try{
      const src = ctx.createMediaElementSource(musicEl);
      musicGain = ctx.createGain();
      musicGain.gain.value = 0;
      src.connect(musicGain).connect(ctx.destination);
    }catch(e){ musicGain = null; }       // fall back to the element's own volume
  }
  function musicSetLevel(level, ms){
    if(musicGain && actx){
      const g = musicGain.gain, t = actx.currentTime;
      g.cancelScheduledValues(t);
      g.setValueAtTime(g.value, t);
      g.linearRampToValueAtTime(level, t + Math.max(0.02, ms/1000));
      return;
    }
    if(!musicEl) return;
    clearInterval(musicElFadeTimer);
    const from = musicEl.volume, start = Date.now();
    musicElFadeTimer = setInterval(()=>{
      const k = Math.min(1, (Date.now()-start) / Math.max(20, ms));
      try{ musicEl.volume = Math.min(1, Math.max(0, from + (level-from)*k)); }catch(e){}
      if(k >= 1) clearInterval(musicElFadeTimer);
    }, 50);
  }
  function musicLoadCurrent(){
    const tr = MUSIC_TRACKS[musicIdx];
    if(!tr) return false;
    musicEl.src = tr.url;
    musicNeedsSrc = false;
    musicLastIdx = musicIdx;
    renderMusicStepper();
    return true;
  }
  function musicStart(){
    if(document.visibilityState === 'hidden') return;   // v2.76: never start in the background
    ensureMusicEl();
    ensureMusicGraph();
    if(musicFadeTimer){ clearTimeout(musicFadeTimer); musicFadeTimer = null; }
    musicFading = false;
    if(musicNewSession && MUSIC_TRACKS.length){
      musicNewSession = false;
      musicPickStart();
      musicNeedsSrc = true;
    }
    if(musicIdx >= MUSIC_TRACKS.length) musicIdx = 0;
    if(musicNeedsSrc && !musicLoadCurrent()) return;
    wakeAudio();
    if(musicEl.paused){
      if(musicGain) musicGain.gain.value = 0; else musicEl.volume = 0;
      const p = musicEl.play();
      if(p && p.catch) p.catch(()=>{});   // blocked until the first tap — onAudioGesture retries
    }
    musicSetLevel(musicTarget(), MUSIC_FADE_IN_MS);
  }
  function musicStopNow(){
    if(musicFadeTimer){ clearTimeout(musicFadeTimer); musicFadeTimer = null; }
    musicFading = false;
    if(musicEl && !musicEl.paused){ try{ musicEl.pause(); }catch(e){} }
  }
  // The game has started: fade to 0, then stop. Next time the menu comes
  // back, the following song starts.
  function musicFadeOutAndStop(){
    if(!musicEl || musicEl.paused || musicFading) return;
    musicFading = true;
    musicSetLevel(0, MUSIC_FADE_MS);
    musicFadeTimer = setTimeout(()=>{
      musicFadeTimer = null;
      musicFading = false;
      if(musicWanted) return;             // back on a menu in the meantime
      try{ musicEl.pause(); }catch(e){}
      musicNewSession = true;            // next time the menu comes back: a new random song
      musicNeedsSrc = true;
    }, MUSIC_FADE_MS + 100);
  }
  // dir = +1 next, -1 previous (wraps around). Works from the stepper buttons
  // and when a song ends / fails to load.
  function musicStep(dir){
    const n = MUSIC_TRACKS.length;
    if(!n) return;
    musicIdx = ((musicIdx + (dir < 0 ? -1 : 1)) % n + n) % n;
    musicNeedsSrc = true;
    if(musicWanted && musicTarget() > 0){
      musicLoadCurrent();
      const p = musicEl.play(); if(p && p.catch) p.catch(()=>{});
      musicSetLevel(musicTarget(), 300);
    }
    renderMusicStepper();
  }
  function musicNext(){ musicStep(1); }
  function renderMusicStepper(){
    const show = musicWanted && MUSIC_TRACKS.length > 0;
    const tr = MUSIC_TRACKS[musicIdx];
    document.querySelectorAll('.music-step').forEach(el=>{
      el.classList.toggle('hidden', !show);
      const t = el.querySelector('.music-title');
      if(t){ t.textContent = tr ? tr.name : ''; t.title = tr ? tr.name : ''; }
      el.querySelectorAll('button').forEach(b=>{ b.disabled = MUSIC_TRACKS.length < 2; });
    });
  }
  function musicSync(){
    if(!musicWanted){ musicFadeOutAndStop(); return; }
    if(!MUSIC_TRACKS.length || musicTarget() <= 0){ musicStopNow(); return; }
    musicStart();
  }
  // Called from showOnly(): music belongs to the menus and the lobby, not
  // to the game itself (and not to the rematch settings screen).
  function musicScreensChanged(ids){
    let rm = false;
    try{ rm = rematchMode; }catch(e){}
    const menu = ['screen-home','screen-join','screen-lobby'].some(id=>ids.includes(id)) ||
      (ids.includes('screen-create') && !rm);
    if(menu === musicWanted) return;
    musicWanted = menu;
    musicSync();
    renderMusicStepper();
  }
  // Volume sliders (the same pair lives in the home footer and in the menu)
  function renderVolumeControls(){
    const silentS = sfxMuted || sfxVolume <= 0, silentM = musicMuted || musicVolume <= 0;
    document.querySelectorAll('.vol-sfx').forEach(el=>{ el.value = Math.round(sfxVolume*100); el.closest('.vol-block').classList.toggle('is-muted', sfxMuted); });
    document.querySelectorAll('.vol-music').forEach(el=>{ el.value = Math.round(musicVolume*100); el.closest('.vol-block').classList.toggle('is-muted', musicMuted); });
    document.querySelectorAll('.vol-sfx-val').forEach(el=>{ el.textContent = silentS ? '🔇 néma' : Math.round(sfxVolume*100) + '%'; });
    document.querySelectorAll('.vol-music-val').forEach(el=>{ el.textContent = silentM ? '🔇 néma' : Math.round(musicVolume*100) + '%'; });
    const VOL_ON = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4z" fill="currentColor"/><path d="M16 8.5a4.5 4.5 0 0 1 0 7M18.5 6a8 8 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>', VOL_OFF = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4z" fill="currentColor"/><path d="M16.5 9.5l5 5M21.5 9.5l-5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';   // v4.29: drawn icons follow the text colour (the emoji was pale on light themes)
    document.querySelectorAll('.vol-sfx-mute').forEach(b=>{ b.innerHTML = silentS ? VOL_OFF : VOL_ON; b.classList.toggle('muted', silentS); b.title = sfxMuted ? 'Játékhangok visszakapcsolása' : 'Játékhangok némítása'; });
    document.querySelectorAll('.vol-music-mute').forEach(b=>{ b.innerHTML = silentM ? VOL_OFF : VOL_ON; b.classList.toggle('muted', silentM); b.title = musicMuted ? 'Zene visszakapcsolása' : 'Zene némítása'; });
    const btn = document.getElementById('volume-toggle-btn');
    if(btn) btn.textContent = (silentS && silentM) ? '🔇' : '🎚️';
  }
  function saveSoundPref(key, val){ try{ localStorage.setItem(key, val); }catch(e){} }
  function soundStateChanged(){
    masterSoundEnabled = !(sfxMuted && musicMuted);
    applyAudioSession();
    if(sfxBus && actx){
      const g = sfxMuted ? 0 : volCurve(sfxVolume);
      try{ sfxBus.gain.setTargetAtTime(g, actx.currentTime, 0.03); }catch(e){ sfxBus.gain.value = g; }
    }
    renderVolumeControls();
  }
  function setSfxVolume(v, save){
    sfxVolume = Math.min(1, Math.max(0, v));
    if(sfxMuted && sfxVolume > 0){ sfxMuted = false; saveSoundPref('picasso-sfx-muted', '0'); }   // moving the slider unmutes
    if(save) saveSoundPref('picasso-sfx-vol', String(Math.round(sfxVolume*100)));
    soundStateChanged();
  }
  function setMusicVolume(v, save){
    musicVolume = Math.min(1, Math.max(0, v));
    if(musicMuted && musicVolume > 0){ musicMuted = false; saveSoundPref('picasso-music-muted', '0'); }
    if(save) saveSoundPref('picasso-music-vol', String(Math.round(musicVolume*100)));
    soundStateChanged();
    if(musicWanted && musicEl && !musicEl.paused && !musicFading && musicTarget() > 0) musicSetLevel(musicTarget(), 80);
    else musicSync();
  }
  function toggleSfxMute(){
    sfxMuted = !sfxMuted;
    if(!sfxMuted && sfxVolume <= 0) sfxVolume = 0.5;   // unmuting a slider at zero would still be silent
    saveSoundPref('picasso-sfx-muted', sfxMuted ? '1' : '0');
    saveSoundPref('picasso-sfx-vol', String(Math.round(sfxVolume*100)));
    soundStateChanged();
    if(!sfxMuted){ onAudioGesture(); sndClick(); }
  }
  function toggleMusicMute(){
    musicMuted = !musicMuted;
    if(!musicMuted && musicVolume <= 0) musicVolume = 0.5;
    saveSoundPref('picasso-music-muted', musicMuted ? '1' : '0');
    saveSoundPref('picasso-music-vol', String(Math.round(musicVolume*100)));
    soundStateChanged();
    musicSync();
  }
  document.querySelectorAll('.vol-sfx-mute').forEach(b=>b.addEventListener('click', toggleSfxMute));
  document.querySelectorAll('.vol-music-mute').forEach(b=>b.addEventListener('click', toggleMusicMute));
  document.querySelectorAll('.music-prev').forEach(b=>b.addEventListener('click', ()=>{ onAudioGesture(); musicFailStreak = 0; musicStep(-1); }));
  document.querySelectorAll('.music-nextbtn').forEach(b=>b.addEventListener('click', ()=>{ onAudioGesture(); musicFailStreak = 0; musicStep(1); }));
  document.querySelectorAll('.vol-sfx').forEach(el=>{
    el.addEventListener('input', ()=>setSfxVolume(Number(el.value)/100, false));
    el.addEventListener('change', ()=>{ setSfxVolume(Number(el.value)/100, true); sndClick(); });
  });
  document.querySelectorAll('.vol-music').forEach(el=>{
    el.addEventListener('input', ()=>setMusicVolume(Number(el.value)/100, false));
    el.addEventListener('change', ()=>setMusicVolume(Number(el.value)/100, true));
  });
  document.getElementById('volume-toggle-btn').addEventListener('click', (e)=>{
    e.stopPropagation();
    document.getElementById('volume-picker').classList.toggle('hidden');
  });
  document.getElementById('volume-picker').addEventListener('click', (e)=>e.stopPropagation());
  document.addEventListener('click', ()=>document.getElementById('volume-picker').classList.add('hidden'));
  renderVolumeControls();

  function sndClick(){ playTone({freq:1180,dur:0.05,type:'sine',vol:0.14,filterFreq:5000,reverbAmt:0}); playNoise({dur:0.025,vol:0.06,filterFreq:7000,filterType:'highpass',reverbAmt:0}); }
  function sndTick(urgent){ playTone({freq:urgent?1180:840,dur:0.09,type:'sine',vol:0.13,filterFreq:3200,reverbAmt:0.05}); }
  function sndWhoosh(){ playNoise({dur:0.32,vol:0.12,filterFreq:1800,filterType:'bandpass',reverbAmt:0.2}); playTone({freq:220,dur:0.32,type:'sine',vol:0.07,glideTo:900,reverbAmt:0.2}); }
  function sndCorrect(){
    [523.25,659.25,784.00,1046.50].forEach((f,i)=>{
      playTone({freq:f, start:i*0.085, dur:0.4, type:'triangle', vol:0.17, filterFreq:6500, reverbAmt:0.35});
      playTone({freq:f*2, start:i*0.085, dur:0.25, type:'sine', vol:0.04, filterFreq:9000, reverbAmt:0.35});
    });
    playTone({freq:2093, start:0.32, dur:0.6, type:'sine', vol:0.06, filterFreq:9000, reverbAmt:0.45});
  }
  function sndWrong(){ playTone({freq:311,dur:0.16,type:'sine',vol:0.14,filterFreq:1200,reverbAmt:0.1}); playTone({freq:277,start:0.06,dur:0.2,type:'sine',vol:0.12,filterFreq:900,reverbAmt:0.1}); }
  function sndTimeout(){ playTone({freq:640,dur:0.55,type:'sawtooth',vol:0.1,glideTo:110,filterFreq:1400,reverbAmt:0.25}); playNoise({start:0.28,dur:0.35,vol:0.16,filterFreq:180,filterType:'lowpass',reverbAmt:0.2}); }
  function sndFanfare(){
    const seq=[{f:523.25,t:0},{f:659.25,t:0},{f:784.00,t:0},{f:659.25,t:0.18},{f:830.61,t:0.18},{f:987.77,t:0.18},
      {f:783.99,t:0.36},{f:987.77,t:0.36},{f:1174.66,t:0.36},{f:1046.50,t:0.60},{f:1318.51,t:0.60},{f:1568.00,t:0.60},{f:2093.00,t:0.78}];
    seq.forEach(n=>playTone({freq:n.f,start:n.t,dur:0.55,type:'triangle',vol:0.13,filterFreq:5500,reverbAmt:0.4}));
  }
  // A friendly little "doorbell" chime — plays whenever a new player joins the room.
  function sndPlayerJoin(){
    playTone({freq:784.00, start:0,   dur:0.22, type:'triangle', vol:0.15, filterFreq:6000, reverbAmt:0.3});
    playTone({freq:1046.5, start:0.1, dur:0.3,  type:'triangle', vol:0.15, filterFreq:6000, reverbAmt:0.3});
  }
  // A short upward flourish confirming a brand new room just went live.
  function sndRoomCreated(){
    playTone({freq:659.25, start:0,    dur:0.18, type:'triangle', vol:0.15, filterFreq:6500, reverbAmt:0.3});
    playTone({freq:830.61, start:0.09, dur:0.18, type:'triangle', vol:0.15, filterFreq:6500, reverbAmt:0.3});
    playTone({freq:1046.5, start:0.18, dur:0.3,  type:'triangle', vol:0.16, filterFreq:6500, reverbAmt:0.35});
  }
  // A short, unobtrusive chat notification ping — muted independently via the chat bell toggle.
  function sndChatPing(){
    playTone({freq:1400, dur:0.07, type:'sine', vol:0.12, filterFreq:5000, reverbAmt:0.1});
    playTone({freq:1050, start:0.06, dur:0.09, type:'sine', vol:0.1, filterFreq:5000, reverbAmt:0.1});
  }

  // =====================================================================
  // Confetti (local per-device visual effect)
  // =====================================================================
  const fxCanvas = document.getElementById('fx-canvas');
  const fxCtx = fxCanvas.getContext && fxCanvas.getContext('2d');
  function resizeFx(){
    fxCanvas.width = Math.max(1, innerWidth);
    fxCanvas.height = Math.max(1, innerHeight);
  }
  resizeFx();
  window.addEventListener('resize', resizeFx);
  // =====================================================================
  // v2.95 effects engine. The old one choked phones (seconds of stutter,
  // worst at the end of a game): up to ~1200 particles at once, a canvas
  // save/restore for EVERY piece on EVERY frame, emoji re-rendered as text
  // each frame (the most expensive thing a canvas can draw), and motion
  // tied to frames, so a slow phone got a longer show and fell further
  // behind. Now: a hard particle budget, direct transforms instead of
  // save/restore, emoji pre-drawn once into small images, time-based
  // motion, automatic thinning when frames get slow, and a stop when the
  // page is hidden.
  // =====================================================================
  const FX_MAX = IS_MOBILE ? 320 : 600;          // live particles at most
  const FX_SCALE = IS_MOBILE ? 0.6 : 0.8;        // fewer pieces per burst than before
  let confetti = [];
  const CONFETTI_COLORS = ['#FF6FA0','#FFD166','#5FB6DE','#7BD389','#C79CF0'];
  const REDUCED_MOTION = !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  const FW_PALETTES = [['#FFD166','#FF6FA0','#fff'],['#5FB6DE','#4FD6E8','#fff'],['#7BD389','#FFD166','#fff'],['#C79CF0','#FF6FA0','#fff'],['#FF6B5B','#F5A623','#FFD166']];
  let fxRunning = false, fxLast = 0, fxSlowFrames = 0;
  function fxRoom(n){ return Math.max(0, Math.min(Math.round(n), FX_MAX - confetti.length)); }
  function burstConfetti(count, originY){
    if(!fxCtx || document.hidden) return;
    const n = fxRoom(count * FX_SCALE);
    for(let i=0;i<n;i++){
      confetti.push({
        kind:'paper',
        x: Math.random()*fxCanvas.width, y: originY!==undefined?originY:-20-Math.random()*200,
        vx:(Math.random()-0.5)*4, vy:2+Math.random()*4, size:6+Math.random()*8,
        color: CONFETTI_COLORS[Math.floor(Math.random()*CONFETTI_COLORS.length)],
        rot:Math.random()*Math.PI*2, vrot:(Math.random()-0.5)*0.3, life:0, max:200+Math.random()*80
      });
    }
    startFx();
  }
  // each emoji is drawn as text ONCE, into a small image; afterwards only the image is used
  const emojiSprites = new Map();
  function emojiSprite(ch){
    let im = emojiSprites.get(ch);
    if(im) return im;
    im = document.createElement('canvas');
    im.width = im.height = 72;
    const x = im.getContext('2d');
    if(x){
      x.font = '58px system-ui, "Apple Color Emoji", "Segoe UI Emoji", sans-serif';
      x.textAlign = 'center'; x.textBaseline = 'middle';
      x.fillText(ch, 36, 40);
    }
    emojiSprites.set(ch, im);
    return im;
  }
  // pre-draw the emoji the game uses while the page is idle, so the first
  // celebration doesn't pay for it
  setTimeout(()=>{
    const warm = ()=>{ try{ ['⭐','🎉','✨','🏅','🏆','👑','🥇'].forEach(emojiSprite); }catch(e){} };
    if(window.requestIdleCallback) requestIdleCallback(warm, { timeout:4000 }); else warm();
  }, 2500);
  function burstFirework(x, y, count){
    if(!fxCtx || REDUCED_MOTION || document.hidden) return;
    const pal = FW_PALETTES[Math.floor(Math.random()*FW_PALETTES.length)];
    const n = fxRoom((count || 70) * (IS_MOBILE ? 0.5 : 0.65));
    for(let i=0;i<n;i++){
      const ang = (i/n)*Math.PI*2 + Math.random()*0.2;
      const sp = 3 + Math.random()*4.5;
      confetti.push({ kind:'spark', x, y, vx:Math.cos(ang)*sp, vy:Math.sin(ang)*sp,
        size:2.5+Math.random()*2.5, color:pal[i%pal.length], life:0, max:50+Math.random()*30 });
    }
    startFx();
  }
  function fireworkShow(times, gap){
    if(REDUCED_MOTION) return;
    const t = Math.min(times, IS_MOBILE ? 4 : 6);
    for(let i=0;i<t;i++){
      setTimeout(()=>burstFirework(
        fxCanvas.width*(0.15+Math.random()*0.7), fxCanvas.height*(0.12+Math.random()*0.4),
        60+Math.floor(Math.random()*40)), i*gap);
    }
  }
  function burstEmoji(list, count, originX, originY){
    if(!fxCtx || REDUCED_MOTION || document.hidden) return;
    const x0 = originX !== undefined ? originX : fxCanvas.width/2;
    const y0 = originY !== undefined ? originY : fxCanvas.height*0.55;
    const n = fxRoom(Math.min(count, IS_MOBILE ? 8 : 12));
    for(let i=0;i<n;i++){
      confetti.push({ kind:'emoji', img: emojiSprite(list[i%list.length]), x:x0, y:y0,
        vx:(Math.random()-0.5)*9, vy:-6-Math.random()*6, rot:(Math.random()-0.5), vrot:(Math.random()-0.5)*0.15,
        size:26+Math.random()*18, life:0, max:100 });
    }
    startFx();
  }
  function animateFx(ts){
    if(document.hidden){                          // nothing to see: drop it all
      confetti = []; fxRunning = false; fxLast = 0;
      fxCtx.setTransform(1,0,0,1,0,0); fxCtx.clearRect(0,0,fxCanvas.width,fxCanvas.height);
      return;
    }
    // motion measured in "60 fps frames", whatever the real frame rate
    const dt = fxLast ? Math.min(3, Math.max(0.25, (ts - fxLast) / 16.667)) : 1;
    fxLast = ts;
    // a slow frame three times in a row: thin the show out by half
    if(dt > 2.2){
      if(++fxSlowFrames >= 3 && confetti.length > 40){ confetti = confetti.filter((_, i)=>i % 2 === 0); fxSlowFrames = 0; }
    } else fxSlowFrames = 0;
    const ctx = fxCtx, W = fxCanvas.width, H = fxCanvas.height;
    ctx.setTransform(1,0,0,1,0,0);
    ctx.globalAlpha = 1;
    ctx.clearRect(0,0,W,H);
    ctx.lineCap = 'round';
    const drag = Math.pow(0.965, dt);
    let keep = 0;
    for(let i=0;i<confetti.length;i++){
      const c = confetti[i];
      c.life += dt;
      if(c.kind === 'spark'){
        c.vx *= drag; c.vy = c.vy*drag + 0.06*dt; c.x += c.vx*dt; c.y += c.vy*dt;
        const a = 1 - c.life/c.max;
        if(a <= 0 || c.y > H + 60) continue;
        ctx.setTransform(1,0,0,1,0,0);
        ctx.globalAlpha = a;
        ctx.strokeStyle = c.color; ctx.lineWidth = c.size*0.8;
        ctx.beginPath(); ctx.moveTo(c.x - c.vx*3, c.y - c.vy*3); ctx.lineTo(c.x, c.y); ctx.stroke();
      } else if(c.kind === 'emoji'){
        c.x += c.vx*dt; c.y += c.vy*dt; c.vy += 0.12*dt; c.rot += c.vrot*dt;
        const a = 1 - c.life/c.max;
        if(a <= 0 || c.y > H + 80) continue;
        const cs = Math.cos(c.rot), sn = Math.sin(c.rot);
        ctx.setTransform(cs, sn, -sn, cs, c.x, c.y);
        ctx.globalAlpha = a;
        ctx.drawImage(c.img, -c.size/2, -c.size/2, c.size, c.size);
      } else {
        c.x += c.vx*dt; c.y += c.vy*dt; c.vy += 0.03*dt; c.rot += c.vrot*dt;
        if(c.y > H + 60 || c.life >= c.max) continue;
        const cs = Math.cos(c.rot), sn = Math.sin(c.rot);
        ctx.setTransform(cs, sn, -sn, cs, c.x, c.y);
        ctx.globalAlpha = Math.min(1, (c.max - c.life) / 40);   // gentle fade at the end
        // a tumbling piece of paper: its width follows the spin
        const w = c.size * Math.abs(Math.cos(c.rot*1.7)) + 1;
        ctx.fillStyle = c.color; ctx.fillRect(-w/2, -c.size/4, w, c.size/2);
      }
      confetti[keep++] = c;
    }
    confetti.length = keep;
    ctx.setTransform(1,0,0,1,0,0);
    ctx.globalAlpha = 1;
    if(keep === 0){ fxRunning = false; fxLast = 0; ctx.clearRect(0,0,W,H); return; }
    requestAnimationFrame(animateFx);
  }
  function startFx(){
    if(fxRunning || !fxCtx) return;
    fxRunning = true;
    fxLast = 0;
    requestAnimationFrame(animateFx);
  }

  function showFxBanner(text, sub, kind){
    const el = document.getElementById('fx-banner');
    if(!el) return;
    el.innerHTML = `<div class="fxb-main">${escapeHtml(text)}</div>${sub ? `<div class="fxb-sub">${escapeHtml(sub)}</div>` : ''}`;
    el.className = 'fx-banner ' + (kind || '');
    void el.offsetWidth;
    el.classList.add('show');
    clearTimeout(showFxBanner.t);
    showFxBanner.t = setTimeout(()=>el.classList.remove('show'), 1900);
  }
  // v3.18: screen-reader announcements (visually hidden live region)
  function srAnnounce(text){
    const el = document.getElementById('sr-announcer');
    if(!el || !text) return;
    el.textContent = '';
    setTimeout(()=>{ el.textContent = String(text).slice(0, 300); }, 60);
  }
  function shakeEl(el){
    if(!el || REDUCED_MOTION) return;
    el.classList.remove('fx-shake'); void el.offsetWidth; el.classList.add('fx-shake');
    setTimeout(()=>el.classList.remove('fx-shake'), 500);
  }
  function flash(kind){
    const el = document.getElementById('flash');
    el.className = 'flash show-'+kind; void el.offsetWidth; el.className = 'flash show-'+kind;
    setTimeout(()=>{ el.className='flash'; }, 650);
  }

  // =====================================================================
  // Networking (Trystero — serverless WebRTC, no backend needed at all)
  // =====================================================================
  let myName = '';
  // v4.10: automatikus szín, rózsaszín nélkül
  // v4.18: avatars — the colour is the avatar's id on the network
  const AVATARS = [
    { c:'#FFD166', e:'🐱', n:'Cica' },   { c:'#5FB6DE', e:'🐧', n:'Pingvin' }, { c:'#7BD389', e:'🐸', n:'Béka' },
    { c:'#C79CF0', e:'🦄', n:'Unikornis' }, { c:'#FF6B5B', e:'🐙', n:'Polip' }, { c:'#4FD6E8', e:'🐳', n:'Bálna' },
    { c:'#F5A623', e:'🦊', n:'Róka' },   { c:'#A8D86E', e:'🐢', n:'Teknős' },  { c:'#E0B48A', e:'🐻', n:'Maci' },
    { c:'#9FB0FF', e:'🐼', n:'Panda' },  { c:'#F4A9A0', e:'🐷', n:'Malac' },   { c:'#D7C49E', e:'🦉', n:'Bagoly' },
    // v4.22: funny ones
    { c:'#FF8FB1', e:'🤡', n:'Bohóc' },  { c:'#8EF0A0', e:'👽', n:'Ufó' },     { c:'#B8C4D6', e:'🤖', n:'Robot' },
    { c:'#E6E6FA', e:'👻', n:'Szellem' }, { c:'#6FCF7F', e:'🦖', n:'Dínó' },    { c:'#E9C46A', e:'🥸', n:'Álruhás' },
    { c:'#D9A066', e:'🤠', n:'Cowboy' }, { c:'#B07A4F', e:'💩', n:'Kaki' },    { c:'#FFE08A', e:'🐔', n:'Csirke' },
    { c:'#7FD8FF', e:'🥶', n:'Fagyos' }, { c:'#FF9966', e:'🤪', n:'Bolondos' }, { c:'#C9A0FF', e:'😎', n:'Laza' }
  ];
  const AVATAR_COLORS = AVATARS.map(a=>a.c);
  const AVATAR_BY_COLOR = new Map(AVATARS.map(a=>[a.c.toUpperCase(), a.e]));
  function avatarEmoji(color){ return typeof color === 'string' ? (AVATAR_BY_COLOR.get(color.toUpperCase()) || '') : ''; }
  // v4.62: rajzolt avatarképek (avatars/<név>.webp) az emoji helyett; ugyanabban a sorrendben, mint az AVATARS
  const AVATAR_SLUGS = ["cica", "pingvin", "beka", "unikornis", "polip", "balna", "roka", "teknos", "maci", "panda", "malac", "bagoly", "bohoc", "ufo", "robot", "szellem", "dino", "alruhas", "cowboy", "kaki", "csirke", "fagyos", "bolondos", "laza"];
  const AVATAR_SLUG_BY_COLOR = new Map(AVATARS.map((a, i)=>[a.c.toUpperCase(), AVATAR_SLUGS[i]]));
  function avatarImg(color){
    const sl = typeof color === 'string' ? AVATAR_SLUG_BY_COLOR.get(color.toUpperCase()) : '';
    return sl ? `<img class="av-img" src="avatars/${sl}.webp" alt="" width="64" height="64" draggable="false">` : '';
  }
  function loadMyAvatarColor(){
    try{
      const saved = localStorage.getItem('picasso-avatar-color');
      if(saved && AVATAR_COLORS.includes(saved)) return saved;
    }catch(e){}
    return AVATAR_COLORS[Math.floor(Math.random()*AVATAR_COLORS.length)];
  }
  let myAvatarColor = loadMyAvatarColor();
  let playerAvatars = {}; // peerId -> hex color, filled in as hellos arrive
  let roomCode = '';
  let currentRoomName = '';
  let isHost = false;
  let settings = { difficulties:['konnyu','kozepes'], totalRounds:2, roundTime:60, maxPlayers:0, hintsEnabled:true, wordChoices:3, wrongPenalty:1, guessMode:'first', teamMode:false, drawMode:'normal', teams:{}, customWords:[], customOnly:false };
  const WORD_CHOICE_OPTIONS = [1,2,3,5,7,10];
  const WRONG_PENALTY_OPTIONS = [0,1,2,3,5,10];   // v4.29: points a wrong guess costs, set per room
  let roomIsPublic = false;
  let roomRegOnly = false;   // v4.49: csak regisztrált játékosok léphetnek be (a szobanyitó és a szerver is betartja)

  let room = null;
  let guessReactAction = null;   // v4.42: emoji reaction to someone's guess
  let helloAction, settingsAction, roundAction, strokeAction, guessAction, feedAction, resultAction, scoreAction, chatAction, typingAction, kickAction, hintAction, reactionAction, byeAction, chatReactAction, lateJoinAction, lateSyncAction, rematchVoteAction, turnSyncAction, closeMarkAction;

  let knownRooms = new Map();          // key -> {key, code (public only), fp (closed only), isPrivate, name, hostName, players, max, lastSeen}
  let pendingPrivateRoom = null;       // {fp, name} while the join screen is asking for a closed room's code
  // (directory state — must be declared before connectDirectory() runs at startup)
  const DIR_HEARTBEAT_MS = 5000;
  const DIR_TTL_MS = 17000;
  // v2.60: which single room-list network a phone uses (remembered, so the
  // last one that worked is tried first next time)
  let mobileDirNet = 'mqtt';
  try{ const v = localStorage.getItem('picasso-mobile-dir-net-v2'); if(v === 'nostr' || v === 'torrent' || v === 'mqtt') mobileDirNet = v; }catch(e){}
  let mobileDirGen = 0;
  function advanceMobileDirNet(nets){
    const names = nets ? nets.map(n=>n.name) : ['mqtt','nostr','torrent'].filter(n=>n!=='mqtt'||TrysteroMqtt).filter(n=>n!=='torrent'||TrysteroTorrent);
    const i = names.indexOf(mobileDirNet);
    mobileDirNet = names[(i + 1) % names.length];
    try{ localStorage.setItem('picasso-mobile-dir-net-v2', mobileDirNet); }catch(e){}
  }
  // v2.94: direct MQTT room list state (declared up here with the other
  // room-list state: the status line is drawn during start-up already)
  const DIRQ_TOPIC = 'picasso/' + APP_ID + '/rooms/v1';
  const DIRQ_BROKERS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt', 'wss://test.mosquitto.org:8081/mqtt'];
  const DIRQ_HERE_MS = 10000, DIRQ_HERE_TTL = 26000, DIRQ_MAX_BYTES = 16000;   // v3.10: room for a diagnostic report
  let dirqClients = [];                 // { url, client }
  let dirqConnectedOnce = false;
  let dirqState = 'loading';            // loading | ok | failed
  let lastJoinKnockAcked = false;       // v2.96: did the host answer my last join attempt?
  let lastJoinKnockKey = '';            // v3.10
  let joinRetriedEver = false;
  const dirqSeen = new Map();           // peerId -> last heard (ms)
  // v2.96: knocking (see dirqOnMessage)
  let myKnockKey = '', myKnockKeyCode = '';   // host: key of the room I'm hosting
  let pendingKnockKey = '';                   // guest: key of the room I'm trying to get into
  let knockAckedAt = 0;
  const knocksHeard = new Map();              // host: peerId -> { name, count, first, last }
  // v3.02: "I'm still in this room" heard over the direct MQTT channel
  const roomAliveOnMqtt = new Map();          // peerId -> last heard (ms)
  let roomPresenceKey = '', roomPresenceCode = '';
  let currentIsSilent = null;                 // the live room's own silence check
  let currentScheduleGrace = null;            // the live room's grace starter
  // v3.50: players who are (probably) not at the game right now: their page
  // is closing, their phone put the game in the background, or their
  // connection is being waited for. Shown greyed out with a "nincs itt" mark.
  const awayPeers = new Map();               // peerId -> { since, why }
  function setAway(peerId, why){
    if(!peerId || peerId === selfId) return;
    if(why){ if(!awayPeers.has(peerId) || awayPeers.get(peerId).why !== why) awayPeers.set(peerId, { since: Date.now(), why }); }
    else if(!awayPeers.delete(peerId)) return;
    refreshAwayUI();
  }
  function refreshAwayUI(){
    try{ renderRosters(); }catch(e){}
    try{ if(!document.getElementById('screen-lobby').classList.contains('hidden')) renderLobbyPlayers(); }catch(e){}
  }
  function awayLabel(id){
    const a = awayPeers.get(id);
    if(!a) return '';
    return a.why === 'closing' ? 'kilépett?' : a.why === 'background' ? 'háttérben' : 'nincs kapcsolat';
  }
  const goneOnMqtt = new Map();               // v3.04: peerId -> when its page said "I'm closing"
  // v3.10 (see diagnose()): the guest's box after a failed join; waits a few
  // seconds for the host's facts if they haven't arrived yet
  // (declared up here only as state; the function lives below)
  // v3.10: diagnostics received from the other devices over MQTT
  const peerDiags = new Map();                // peerId -> { d, at }
  let lastNatCheckAt = 0;
  let dirTransports = [];   // [{ name, action, peers:Set, getSockets }]
  let dirChannel = null;
  let dirStartedAt = Date.now();
  let lastRoomListSig = '';
  // Peers that were found through the relays but could not be reached
  // (a direct connection was blocked by one of the two networks).
  let dirConnErrors = 0;
  let roomConnErrors = 0;
  let dirPaused = PREV_LOAD_CRASHED;   // automatic room list off after a crash
  let dirStarted = false;
  // ---- TURN (relay) servers ------------------------------------------------
  // Loaded once at start-up (and again on demand if that failed). The game
  // room always offers them to WebRTC — it still picks a direct path when
  // one works and only falls back to the relay when it doesn't.
  let turnIceServers = TURN_SERVERS.slice();
  let turnLoadState = TURN_CREDENTIALS_URL ? 'loading' : (TURN_SERVERS.length ? 'ok' : 'off');
  let turnLoadPromise = null;
  let turnRetried = false;
  // v2.93: several retries instead of one, and remember whether the room
  // list had to start before the relay arrived (see probeTurnServers)
  let turnRetryCount = 0;
  const TURN_RETRY_DELAYS = [6000, 15000, 30000, 60000];
  let dirStartedTurnless = false;
  let deadTurnCount = 0;   // v2.60: how many relay entries were dropped as dead
  function applyTurnServers(relays){
    turnIceServers = TURN_SERVERS.concat(relays);
    // ONE shared config: this alone is enough for the room list, the game
    // room, and every future connection to start offering the relay.
    RTC_CONFIG.iceServers = STUN_SERVERS.concat(turnIceServers);
  }
  function loadTurnServers(){
    if(turnLoadPromise) return turnLoadPromise;
    if(!TURN_PROXY_URL && !TURN_CREDENTIALS_URL){ turnLoadPromise = Promise.resolve(turnIceServers); return turnLoadPromise; }
    turnLoadState = 'loading';
    turnLoadPromise = (async ()=>{
      let timer = null;
      try{
        const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        timer = setTimeout(()=>{ try{ ctrl && ctrl.abort(); }catch(e){} }, 7000);
        // v3.19: first ask our own Netlify Function (the API key stays on the
        // server); only if that fails, the old direct address is used.
        let list = null;
        try{
          const ctrl2 = (typeof AbortController !== 'undefined') ? new AbortController() : null;
          const t2 = setTimeout(()=>{ try{ ctrl2 && ctrl2.abort(); }catch(e){} }, 3500);
          const r2 = await fetch(TURN_PROXY_URL, ctrl2 ? { signal: ctrl2.signal, cache:'no-store' } : { cache:'no-store' });
          clearTimeout(t2);
          if(r2.ok){ const j = await r2.json(); if(Array.isArray(j) && j.length) list = j; }
          clog('T10', list ? 'közvetítő-adatok a saját szerverfüggvényből' : `szerverfüggvény nem adott adatot (HTTP ${r2.status}), tartalék út`);
        }catch(e){ clog('T11', 'szerverfüggvény nem érhető el, tartalék út'); }
        if(!list){
          if(!TURN_CREDENTIALS_URL) throw new Error('a szerverfüggvény nem adott közvetítő-adatot');
          const res = await fetch(TURN_CREDENTIALS_URL, ctrl ? { signal: ctrl.signal, cache:'no-store' } : { cache:'no-store' });
          if(!res.ok) throw new Error('HTTP ' + res.status);
          list = await res.json();
        }
        // only well-formed turn:/turns: entries are kept (STUN is already set)
        const relays = (Array.isArray(list) ? list : []).filter(s=>{
          if(!s || typeof s !== 'object') return false;
          const urls = [].concat(s.urls || []).filter(u=>typeof u === 'string');
          return urls.some(u=>/^turns?:/i.test(u));
        }).slice(0, 6).map(s=>({
          urls: [].concat(s.urls).filter(u=>typeof u === 'string' && /^turns?:/i.test(u)),
          username: String(s.username || ''),
          credential: String(s.credential || ''),
          // Not required by the spec (its default IS "password"), but some
          // WebKit/Safari versions have been known to silently ignore a TURN
          // entry's credentials without this set explicitly — cheap enough
          // to always include.
          credentialType: 'password'
        }));
        if(relays.length === 0) throw new Error('üres válasz');
        applyTurnServers(relays);
        turnLoadState = 'ok';
        probeTurnServers();
      }catch(e){
        turnLoadState = 'failed';
        try{ console.warn('[PIC-ASS-O] TURN servers could not be loaded:', e && e.message); }catch(err){}
        turnLoadPromise = null;   // allow a retry
        // One automatic retry after a short pause (a transient network
        // hiccup on first load shouldn't need a page reload to recover).
        if(turnRetryCount < TURN_RETRY_DELAYS.length){
          const wait = TURN_RETRY_DELAYS[turnRetryCount++];
          turnRetried = true;
          setTimeout(()=>{ loadTurnServers(); }, wait);
        }
      }finally{
        clearTimeout(timer);
      }
      return turnIceServers;
    })();
    return turnLoadPromise;
  }
  // v2.49: Metered keeps handing out credentials even when the account's
  // monthly quota is used up (or the credential was deleted) — the relay
  // then silently refuses every connection, and the game used to look
  // "configured" while nobody could connect. So we actually ask the relay
  // for an address once: no relay candidate within 8 s = it isn't working.
  // v2.74: the start-up probe's outcome is kept for the ⓘ report
  let turnProbeInfo = null;   // { relay:boolean, ms:number }
  let lastNatInfo = null;     // { host, mdns, srflx, relay, ms } from the latest check
  function probeTurnServers(){
    if(typeof RTCPeerConnection === 'undefined' || !turnIceServers.length) return;
    let pc, relayFound = false, done = false;
    const t0 = Date.now();
    const finish = ()=>{
      if(done) return; done = true;
      turnProbeInfo = { relay: relayFound, ms: Date.now() - t0 };
      try{ pc.close(); }catch(e){}
      // v2.93: the relay arrived only AFTER the room list had started
      // without it (slow phone network, Messenger's browser…). The list's
      // ready-made connection offers carry no relay address, so a phone
      // that can't connect directly would see nobody for the whole visit.
      // Now that the relay is proven to work, rebuild the list once with it.
      if(relayFound && dirStartedTurnless){
        dirStartedTurnless = false;
        try{ if(dirStarted && !dirPaused) restartDirectoryTransports(); }catch(e){}
      }
      if(!relayFound && turnLoadState === 'ok'){
        turnLoadState = 'dead';
        try{ console.warn('[PIC-ASS-O] TURN relay gave no address — quota used up, credential revoked, or blocked on this network'); }catch(e){}
        // v2.60: a dead relay must not stay in the config. It kept
        // turnIceServers non-empty, which HID the iPhone microphone fix
        // (that button only shows when there's no relay) — so an iPhone on
        // the same wifi had neither a working relay nor the local-address
        // fix, and saw an empty room list. Drop it and rebuild the list.
        deadTurnCount = turnIceServers.length;
        turnIceServers = [];
        RTC_CONFIG.iceServers = STUN_SERVERS.slice();
        try{ if(dirStarted && !dirPaused) restartDirectoryTransports(); }catch(e){}
        try{ updateAppleFixUI(); }catch(e){}
      }
      try{ updateDirectoryStatusUI(); }catch(e){}
    };
    try{
      pc = new RTCPeerConnection({ iceServers: turnIceServers, iceTransportPolicy:'relay' });
      pc.createDataChannel('turnprobe');
      pc.onicecandidate = (e)=>{
        if(!e.candidate){ finish(); return; }
        if(/\styp\srelay/.test(e.candidate.candidate || '')){ relayFound = true; finish(); }
      };
      pc.createOffer().then(o=>pc.setLocalDescription(o)).catch(finish);
      setTimeout(finish, 8000);
    }catch(e){ finish(); }
  }
  // Waits for the relay list, but never longer than a few seconds — joining
  // must not hang because the TURN provider is slow.
  // v2.93: creating or joining a room waits longer (9 s): a room connection
  // started without the relay never gets it later.
  function turnReady(maxMs, forP2P){
    if(SRV.up && !forP2P) return Promise.resolve(turnIceServers);   // v4.00: szerver módban nincs WebRTC, nem kell közvetítő
    return Promise.race([ loadTurnServers(), new Promise(r=>setTimeout(r, maxMs || 4000)) ]);
  }

  // iPhone/Safari local-address fix state. Declared up here, next to the
  // other room-list state, because the room-list status is already drawn
  // during start-up — declaring these further down made iPhones fail with
  // "Cannot access 'appleNetUnlocked' before initialization" (v2.37 bug).
  let appleNetUnlocked = false;
  let appleFixBusy = false;
  // v2.73: once the fix has failed, its result stays on screen — before, the
  // periodic UI refresh put the original explanation back after a moment,
  // so the user kept pressing the button in an endless loop.
  let appleFixFailure = null;       // null | { result, errName }
  let appleFixLastErr = '';
  const APPLE_FIX_EXPLAIN = 'iPhone-on (és Safariban) a böngésző elrejti a készülék helyi hálózati címét, ezért ugyanazon a wifin gyakran nem jön létre a kapcsolat a többiekkel. A javításhoz a böngésző egyszer mikrofon-engedélyt kér — semmit nem veszünk fel, a mikrofon azonnal bezárul, az engedély csak a cím megmutatásához kell.';
  let myHostedRoomAnnouncement = null; // what I broadcast, if I'm currently hosting a joinable room

  let meta = null;                    // {settings, turnOrder, playerNames}
  // Latest round descriptor {idx, drawerId, drawerName, tier, phase, roundStartAt, canvasAspect}.
  // The secret `word` exists ONLY on the drawer's own device (currentRound.word);
  // it is never put on the network until the round is over (see publicRound()).
  let currentRound = null;
  let revealedWords = [];             // words already revealed at the end of earlier rounds (to avoid repeats)
  // v3.83: fingerprints of the words OFFERED in this game, as older versions
  // announced them with the round. v4.30 no longer sends them (they could be
  // matched against the public word list); they are still accepted from older
  // devices so their offered words are skipped too.
  let offeredKeySet = new Set();
  function wordFp(w){ const t = squash(w); let h = 5381; for(let i=0;i<t.length;i++) h = ((h*33) ^ t.charCodeAt(i)) >>> 0; return h.toString(36) + t.length; }
  function noteOfferedKeys(list){
    (Array.isArray(list) ? list : []).slice(0, 12).forEach(k=>{ if(typeof k === 'string' && /^[a-z0-9]{1,14}$/.test(k)) offeredKeySet.add(k); });
  }
  let doneWords = [];                 // v3.61: words of FINISHED drawings in this game (safe to share)
  function noteUsedWords(list){
    (list || []).forEach(raw=>{
      const w = cleanText(raw, 60); if(!w) return;
      if(!revealedWords.some(x=>squash(x) === squash(w))) revealedWords.push(w);
    });
  }
  // What goes over the network for a round: everything except the secret word.
  // v4.30: whitelist instead of deleting a few fields — offeredWords (the
  // offered words, the secret one among them) used to slip through and went
  // to every player in plain text with each round announcement.
  const PUBLIC_ROUND_FIELDS = ['idx','drawerId','drawerName','tier','phase','roundStartAt','canvasAspect'];
  function publicRound(rd){
    const pub = {};
    if(!rd) return pub;
    PUBLIC_ROUND_FIELDS.forEach(k=>{ if(rd[k] !== undefined) pub[k] = rd[k]; });
    pub.word = null;
    return pub;
  }
  let scores = {};                    // peerId -> total
  const scoreFixRound = {};           // v2.72: peerId -> round key of their last accepted self-report
  let processedResultRounds = new Set();
  // A round is uniquely identified by (idx, drawerId) rather than idx alone,
  // because a mid-round handoff reuses the same idx for the replacement
  // round with a *different* drawer — without this, the replacement round
  // could never resolve (timeout/giveup/correct-guess would all silently
  // no-op, thinking that idx was "already handled").
  function roundKey(rd){ return rd.idx + ':' + rd.drawerId; }
  // ---- Browser notifications for the room owner -------------------------
  // Tells the owner (only while this tab isn't the one being looked at)
  // when somebody joins or leaves their room.
  const notifySupported = ('Notification' in window);
  function updateNotifyUI(){
    const box = document.getElementById('lobby-notify');
    if(!box) return;
    if(!notifySupported || !isHost){ box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    const perm = Notification.permission;
    document.getElementById('btn-enable-notify').classList.toggle('hidden', perm !== 'default');
    document.getElementById('lobby-notify-text').textContent =
      perm === 'granted' ? '🔔 Értesítést kapsz, ha valaki belép a szobádba vagy kilép belőle, amíg másik fülön vagy ablakban vagy.'
      : perm === 'denied' ? '🔕 A böngésző le van tiltva az értesítéseket erre az oldalra. A címsor melletti lakat ikonnál engedélyezheted.'
      : '🔔 Kapcsold be az értesítést, hogy másik fülön is észrevedd, ha valaki belép vagy kilép.';
  }
  function askNotifyPermission(){
    // must be called from a click (browsers ignore it otherwise)
    if(!notifySupported || Notification.permission !== 'default'){ updateNotifyUI(); return; }
    try{
      const r = Notification.requestPermission(()=>updateNotifyUI());
      if(r && typeof r.then === 'function') r.then(updateNotifyUI, ()=>{});
    }catch(e){}
  }
  function notifyRoomEvent(body, tag){
    if(!notifySupported || !isHost || Notification.permission !== 'granted') return;
    // if the game tab is in front and focused, the lobby itself already shows it
    if(!document.hidden && document.hasFocus()) return;
    try{
      const n = new Notification('🎨 ' + (currentRoomName || 'Rajzold ki!'), { body, tag });
      n.onclick = ()=>{ try{ window.focus(); }catch(e){} n.close(); };
    }catch(e){ /* e.g. Android Chrome doesn't allow the plain constructor */ }
  }
  document.getElementById('btn-enable-notify').addEventListener('click', ()=>{ sndClick(); askNotifyPermission(); });

  let joinOrderIds = [];              // order peers announced themselves, for turnOrder
  let lobbyPlayers = {};              // peerId -> name (during lobby)
  // v3.38: spectators — in the room, see everything, but never draw, guess or score
  let spectators = {};                // peerId -> name
  let amSpectator = false;            // this device joined as a spectator
  let joinAsSpectator = false;        // the home-screen choice
  const MAX_SPECTATORS = 12;
  let showingRoundEnd = false;
  let localTickTimer = null;
  let lastTickPlayed = null;

  document.getElementById('conn-diag-btn').addEventListener('click', (e)=>{ e.stopPropagation(); showNetDiagnostics(); });
  function setConnStatus(kind, text){
    const el = document.getElementById('conn-status');
    el.classList.remove('hidden','connecting','error');
    if(kind) el.classList.add(kind);
    document.getElementById('conn-status-text').textContent = text;
  }

  function showOnly(ids){
    ['screen-error','screen-home','screen-create','screen-join','screen-lobby','screen-watch','screen-roundend','screen-gameend']
      .forEach(id=>document.getElementById(id).classList.toggle('hidden', !ids.includes(id)));
    // Branding/version/theme footer: home screen only (see the CSS rule).
    document.body.classList.toggle('in-game', !ids.includes('screen-home'));
    // v3.20: per-screen hooks for the chalkboard look
    document.body.classList.toggle('on-create', ids.includes('screen-create'));
    document.body.classList.toggle('show-deco', ['screen-home','screen-create','screen-join','screen-lobby','screen-roundend','screen-gameend','screen-error'].some(id=>ids.includes(id)));
    document.getElementById('main-board').classList.toggle('hidden', ids.includes('screen-fulldraw') || ids.includes('fd-prepare'));
    document.getElementById('main-board').classList.toggle('wide-mode', ids.includes('screen-watch'));
    document.getElementById('screen-fulldraw').classList.toggle('hidden', !ids.includes('screen-fulldraw'));
    document.getElementById('fd-prepare').classList.toggle('hidden', !ids.includes('fd-prepare'));
    document.documentElement.classList.toggle('fd-open', ids.includes('screen-fulldraw') || ids.includes('fd-prepare'));
    document.documentElement.classList.toggle('watch-lock', ids.includes('screen-watch') && window.innerWidth <= 859);
    if(ids.includes('screen-watch')) try{ renderSpectatorBadge(); }catch(e){}
    // v4.31: the phone layout's "buttons in the top bar" mode is decided right
    // away, not by the next 400 ms check — until then the toolbar kept room for
    // floating buttons, wrapped into an extra row, and the canvas was first
    // sized ~45 px too small (then jumped to its real size a moment later)
    try{ placeGameFabs(); }catch(e){}
    if(!ids.includes('screen-roundend')) showingRoundEnd = false;
    // The connection/code banner is only useful while still in the lobby
    // (sharing the code with others); hide it during actual gameplay.
    document.getElementById('conn-status').classList.toggle('hidden', !ids.includes('screen-lobby') && !ids.includes('screen-join'));
    // v2.48: the in-game menu belongs to gameplay — whatever route leads out
    // of the game (own exit, AFK kick, host gone, error), it must not stay
    // open on top of the home/lobby/result screens.
    const inGameplay = ['screen-watch','screen-roundend','screen-fulldraw','fd-prepare'].some(id=>ids.includes(id));
    if(!inGameplay && !settingsOnlyMenu) document.getElementById('ingame-menu-overlay').classList.add('hidden');
    // v2.75: the ⚙️ button — everywhere except the home screen (its footer
    // has the controls) and the two game screens (their ☰ Menü has them)
    const hasOwnControls = ['screen-home','screen-watch','screen-fulldraw'].some(id=>ids.includes(id));
    document.getElementById('settings-fab').classList.toggle('hidden', hasOwnControls);
    try{ musicScreensChanged(ids); }catch(e){}
    setTimeout(fitMainBoard, 30);   // v3.32: grow the board on big screens
  }
  // v3.38: on a phone, a finger dragged anywhere on the guessing view used
  // to scroll the whole page (the drawing itself has touch-action:none).
  // Only the guess list and the player strip may scroll; everything else
  // swallows the drag. The text box keeps working, it just can't pan the page.
  (function(){
    let sy = 0, sx = 0;
    const scrollers = '#watch-guess-feed, .guess-feed, #watch-roster, #chat-panel, .chat-messages';
    document.addEventListener('touchstart', e=>{ const t = e.touches[0]; if(t){ sy = t.clientY; sx = t.clientX; } }, { passive:true });
    document.addEventListener('touchmove', e=>{
      if(!document.documentElement.classList.contains('watch-lock')) return;
      const w = document.getElementById('screen-watch');
      if(!w || !w.contains(e.target) || e.touches.length > 1) return;   // pinch-zoom stays allowed
      const sc = e.target.closest(scrollers);
      if(sc){
        const t = e.touches[0], dy = t ? t.clientY - sy : 0;
        const vert = sc.scrollHeight > sc.clientHeight + 1;
        const horiz = sc.scrollWidth > sc.clientWidth + 1;
        const atTop = sc.scrollTop <= 0, atBottom = sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 1;
        if(horiz) return;                                      // the roster strip scrolls sideways
        if(vert && !((dy > 0 && atTop) || (dy < 0 && atBottom))) return;   // a real scroll inside the list
      }
      if(e.cancelable) e.preventDefault();
    }, { passive:false });
    // the on-screen keyboard can leave the page shifted — put it back
    // v4.10: while a text box has the keyboard, iOS keeps the box in view by
    // scrolling; fighting it (scrolling back at once) made the screen jump up
    // and down every couple of seconds. The game panel follows the visible
    // area on its own (--vvtop), so we only tidy up once the keyboard closes.
    const typing = ()=>{ const a = document.activeElement; return !!a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.isContentEditable); };
    const unshiftPanels = ()=>{
      ['screen-watch','screen-fulldraw'].forEach(id=>{ const el = document.getElementById(id); if(el && (el.scrollTop || el.scrollLeft)){ el.scrollTop = 0; el.scrollLeft = 0; } });
      document.querySelectorAll('#screen-watch .watch-content-wrap, #screen-watch #watch-live').forEach(el=>{ if(el.scrollTop || el.scrollLeft){ el.scrollTop = 0; el.scrollLeft = 0; } });
    };
    const resetShift = ()=>{
      if(!document.documentElement.classList.contains('watch-lock') || typing()) return;
      if(window.scrollY || document.documentElement.scrollTop) window.scrollTo(0, 0);
      unshiftPanels();
    };
    window.addEventListener('scroll', resetShift, { passive:true });
    document.addEventListener('focusout', ()=>{ setTimeout(resetShift, 120); setTimeout(resetShift, 450); });
    if(window.visualViewport) window.visualViewport.addEventListener('resize', ()=>setTimeout(resetShift, 60));
    window.addEventListener('resize', ()=>{
      const w = document.getElementById('screen-watch');
      document.documentElement.classList.toggle('watch-lock', !!w && !w.classList.contains('hidden') && window.innerWidth <= 859);
    });
  })();
  // v3.32: on a big screen the board (home, room setup, lobby, results…) is
  // enlarged so it fills the window as far as it can — like "zoom to fit".
  // Small screens and the live drawing/guessing views are left untouched.
  // v3.34: the scale depends only on the window size, never on the content,
  // so every screen gets the same frame and the same text size.
  var fitBoardBusy = false;
  function fitMainBoard(){
    const b = document.getElementById('main-board');
    if(!b || fitBoardBusy) return;
    // v3.68: a docked chat takes its column away from the game
    const dockW = document.body.classList.contains('chat-docked') ? (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--dock-w')) || 0) : 0;
    const W = window.innerWidth - dockW, H = window.innerHeight;
    const big = W >= (dockW ? 900 : 1200) && H >= 680;
    const wasFit = document.body.classList.contains('fit-frame');
    document.body.classList.toggle('fit-frame', big);
    // v4.65: amikor a lebegő (fit-frame) elrendezés bekapcsol, a nyitva maradt értesítő panelt becsukjuk — különben eltakarja a „Szoba létrehozása” gombot
    if(big && !wasFit){ try{ if(window.__subShutIfFloating) window.__subShutIfFloating(); }catch(e){} }
    const z = big ? Math.max(1, Math.min(1.8, W / 1500, H / 900)) : 1;
    document.documentElement.style.setProperty('--ui-z', z.toFixed(3));
    const usable = big && !b.classList.contains('hidden') && !b.classList.contains('wide-mode');
    if(!usable){ b.style.zoom = ''; b.style.width = ''; b.style.minHeight = ''; b.style.maxWidth = ''; return; }
    fitBoardBusy = true;
    // v4.10: the zoom is measured with the e-mail card OPEN, so opening or
    // closing it never makes the whole page jump to another size
    const subBox = document.getElementById('subscribe-box');
    const subWasCollapsed = !!subBox && subBox.classList.contains('collapsed');
    if(subWasCollapsed) subBox.classList.remove('collapsed');
    try{
      // body has 24px padding on each side
      b.style.zoom = z > 1.01 ? z.toFixed(3) : '';
      b.style.width = Math.floor((W - 48) / z) + 'px';
      b.style.minHeight = Math.floor((H - 48) / z) + 'px';
      b.style.maxWidth = 'none';
      // v3.35: a screen that is only a bit too tall (waiting room, results)
      // is scaled down until it fits — no scrolling. The long room setup
      // keeps the normal scale and scrolls, it would get far too small.
      for(let k = 0; k < 2; k++){
        b.style.minHeight = '';
        const h = b.getBoundingClientRect().height, availH = H - 48;
        const zc = parseFloat(b.style.zoom) || 1;
        if(h <= availH + 1) break;
        const nz = Math.max(1, zc * availH / h);
        if(nz < zc * 0.72) break;
        b.style.zoom = nz > 1.01 ? nz.toFixed(3) : '';
        b.style.width = Math.floor((W - 48) / nz) + 'px';
      }
      const zf = parseFloat(b.style.zoom) || 1;
      b.style.minHeight = Math.floor((H - 48) / zf) + 'px';
    } finally {
      if(subWasCollapsed) subBox.classList.add('collapsed');
      fitBoardLast = b.scrollHeight + 'x' + b.scrollWidth;
      fitBoardBusy = false;
    }
  }
  var fitBoardLast = '';
  // content that grows or shrinks (players joining, room list…) is re-fitted
  try{
    new ResizeObserver(()=>{
      if(fitBoardBusy) return;
      const b = document.getElementById('main-board');
      if(!document.body.classList.contains('fit-frame') || (b.scrollHeight + 'x' + b.scrollWidth) === fitBoardLast) return;
      clearTimeout(window.__fitR); window.__fitR = setTimeout(fitMainBoard, 150);
    }).observe(document.getElementById('main-board'));
  }catch(e){}
  window.addEventListener('resize', ()=>{ clearTimeout(window.__fitT); window.__fitT = setTimeout(fitMainBoard, 120); });
  fitMainBoard();

  function fatalError(msg){
    document.getElementById('error-detail').textContent = msg;
    document.body.classList.remove('booting');
    showOnly(['screen-error']);
  }

  // v4.10: a játékosszín automatikus (nincs választó)
  playerAvatars[selfId] = myAvatarColor;
  function nameDotHtml(peerId){
    const color = playerAvatars[peerId];
    const badge = acctBadgeHtml(peerId);   // v4.40: ✔ a regisztrált, igazolt név előtt
    if(!(typeof color === 'string' && SAFE_COLOR_RE.test(color))) return badge;
    const em = avatarImg(color) || avatarEmoji(color);   // v4.18 / v4.62: kép, ennek hiányában emoji
    return (em ? `<span class="name-av" aria-hidden="true">${em}</span>` : `<span class="name-dot" style="background:${color};"></span>`) + badge;
  }

  const wordsLoadedPromise = loadWords();

  // Someone can share a direct invite link like "?join=ABCDE" — detect it
  // up front so the home screen can offer a one-click "join" path instead
  // of making the person type the code in by hand.
  const pendingInviteCode = (new URLSearchParams(location.search).get('join') || '').toUpperCase().slice(0,5);

  try{
    showOnly(['screen-home']);
    document.body.classList.remove('booting');   // v4.33: the home screen's controls come alive
    // Wait (briefly) for the relay list, so the very FIRST room-list
    // connection attempt already offers it — no separate "switch to relay
    // later" step, and so no confusing back-and-forth status text.
    // (turnReady() never rejects — on any failure it still resolves with
    // whatever ice servers are available — so a plain .then is enough.)
    SRV.ready(2500).then(up=>{ if(up) connectDirectory(); else turnReady().then(connectDirectory); });   // v4.00
    wordsLoadedPromise.then(()=>{
      const note = document.getElementById('words-loading-note');
      if(note) note.remove();
    });
    if(pendingInviteCode){
      document.getElementById('invite-banner').classList.remove('hidden');
      document.getElementById('invite-room-hint').textContent = REJOIN_OFFERED
        ? '↩️ Újratöltődött az oldal — egy koppintással visszaléphetsz az előző szobádba.'
        : `Írd be a neved, és irány a szoba!`;
      document.getElementById('invite-join-wrap').classList.remove('hidden');
      document.getElementById('invite-or-label').classList.remove('hidden');
    }
    if(location.hash === '#admin'){
      showAdminLogin();
    }
    window.addEventListener('hashchange', ()=>{
      if(location.hash === '#admin') showAdminLogin();
    });
  } catch(e){
    fatalError('Váratlan hiba történt indításkor: ' + e.message);
  }

  document.getElementById('btn-invite-join').addEventListener('click', ()=>{
    const nameEl = document.getElementById('home-name');
    const warn = document.getElementById('home-warning');
    if(!nameEl.value.trim()){ warn.textContent = 'Írd be előbb a neved!'; return; }
    { const np = Account.nameProblem(nameEl.value); if(np){ warn.textContent = np; return; } }
    warn.textContent = '';
    myName = nameEl.value.trim().slice(0,16);
    sndClick();
    document.getElementById('join-code').value = pendingInviteCode;
    setJoinScreenMode(null);
    showOnly(['screen-join']);
    document.getElementById('btn-join-room').click();
  });

  // =====================================================================
  // HOME screen
  // =====================================================================
  document.getElementById('card-create').addEventListener('click', ()=>{
    const nameEl = document.getElementById('home-name');
    const warn = document.getElementById('home-warning');
    if(!nameEl.value.trim()){ warn.textContent = 'Írd be előbb a neved!'; return; }
    { const np = Account.nameProblem(nameEl.value); if(np){ warn.textContent = np; return; } }
    warn.textContent = '';
    myName = nameEl.value.trim().slice(0,16);
    sndClick();
    resetCreateScreen();   // a fresh room never inherits the old room's leftovers
    restoreCreatePrefs();  // but it does start from this player's own last choices
    showOnly(['screen-create']);
  });
  // v2.58: everything a player sets for themselves is remembered on this
  // device — the name and the room settings last used (theme, dark mode,
  // colour, volumes and chat sound were already kept).
  const CREATE_PREFS_KEY = 'picasso-create-prefs';
  function saveCreatePrefs(){
    try{
      const vis = document.querySelector('#visibility-row .pill.active');
      localStorage.setItem(CREATE_PREFS_KEY, JSON.stringify({
        difficulties: [...document.querySelectorAll('#difficulty-row .pill.active')].map(b=>b.dataset.tier),
        totalRounds: settings.totalRounds, roundsAreCycles: true, roundTime: settings.roundTime,
        hintsEnabled: settings.hintsEnabled, maxPlayers: settings.maxPlayers, wordChoices: settings.wordChoices, wrongPenalty: settings.wrongPenalty,
        guessMode: settings.guessMode, teamMode: !!settings.teamMode, drawMode: settings.drawMode || 'normal',
        customOnly: settings.customOnly, customOff: !!settings.customOff,
        visibility: vis ? vis.dataset.visibility : 'private',
        roomName: document.getElementById('room-name-input').value.slice(0,30)
      }));
    }catch(e){}
  }
  function restoreCreatePrefs(){
    let p = null;
    try{ p = JSON.parse(localStorage.getItem(CREATE_PREFS_KEY) || 'null'); }catch(e){ p = null; }
    if(!isPlainObject(p)) p = {};
    const pick = (row, attr, val, fallback)=>{
      const btns = [...document.querySelectorAll(`#${row} .pill`)];
      const hit = btns.find(b=>b.dataset[attr] === String(val)) || btns.find(b=>b.dataset[attr] === String(fallback));
      btns.forEach(b=>b.classList.toggle('active', b === hit));
      return hit ? hit.dataset[attr] : String(fallback);
    };
    const tiers = (Array.isArray(p.difficulties) ? p.difficulties : []).filter(t=>t === 'konnyu' || t === 'kozepes' || t === 'nehez');
    const useTiers = tiers.length ? tiers : ['konnyu','kozepes'];
    document.querySelectorAll('#difficulty-row .pill').forEach(b=>b.classList.toggle('active', useTiers.includes(b.dataset.tier)));
    settings.difficulties = useTiers.slice();
    settings.totalRounds = parseInt(pick('rounds-row', 'rounds', p.roundsAreCycles ? p.totalRounds : 2, 2), 10);
    // v3.46: a remembered custom number that is not one of the presets
    { const want = p.roundsAreCycles ? parseInt(p.totalRounds, 10) : NaN;
      if(Number.isFinite(want) && want >= 1 && want <= 20 && settings.totalRounds !== want){
        document.getElementById('rounds-custom-input').value = String(want);
        selectCustomRounds();
      } }
    settings.roundTime = parseInt(pick('time-row', 'time', p.roundTime, 60), 10);
    settings.hintsEnabled = pick('hints-row', 'hints', p.hintsEnabled === false ? 'off' : 'on', 'on') === 'on';
    settings.maxPlayers = parseInt(pick('maxplayers-row', 'maxplayers', p.maxPlayers, 0), 10);
    settings.wordChoices = parseInt(pick('choices-row', 'choices', p.wordChoices, 3), 10);
    settings.wrongPenalty = parseInt(pick('penalty-row', 'penalty', p.wrongPenalty, 1), 10);
    settings.guessMode = pick('guessmode-row', 'guessmode', p.guessMode === 'all' ? 'all' : 'first', 'first') === 'all' ? 'all' : 'first';
    settings.teamMode = pick('teammode-row', 'teammode', p.teamMode === true ? 'on' : 'off', 'off') === 'on';
    settings.drawMode = cleanDrawMode(pick('drawmode-row', 'drawmode', cleanDrawMode(p.drawMode), 'normal'));
    settings.teams = {};
    roomIsPublic = pick('visibility-row', 'visibility', p.visibility, 'private') === 'public';
    if(typeof p.roomName === 'string') document.getElementById('room-name-input').value = p.roomName.slice(0,30);
    settings.customWords = [];
    { const cm = pick('customonly-row', 'customonly', p.customOff ? 'off' : (p.customOnly ? 'only' : 'mix'), 'mix');
      settings.customOnly = cm === 'only'; settings.customOff = cm === 'off'; }

  }
  // ---- v3.25: own words, collected in the lobby from every player ----
  const MY_WORDS_KEY = 'picasso-my-words';
  let cwordsAction = null;
  let lobbyCustom = {};          // host only: peerId -> [words]
  const cwordsLastAt = {};
  let myWordsSendTimer = 0;
  function myWords(){
    const el = document.getElementById('lobby-words-input');
    return cleanCustomWords(el ? el.value : '').slice(0, MAX_WORDS_PER_PLAYER);
  }
  function updateMyWordsCount(){
    const n = myWords().length, el = document.getElementById('lobby-words-count');
    if(el) el.textContent = `${n} / ${MAX_WORDS_PER_PLAYER} szó` + (cleanCustomWords(document.getElementById('lobby-words-input').value).length > MAX_WORDS_PER_PLAYER ? ' (a többit nem küldjük el)' : '');
  }
  function sendMyWords(){
    const words = myWords();
    if(isHost){ lobbyCustom[selfId] = words; broadcastWordsSummary(); return; }
    if(cwordsAction && hostPeerId && !meta){ try{ cwordsAction.send({ words }, { target: hostPeerId }); }catch(e){} }
  }
  function wordsSummaryText(players, words){
    return words ? `📝 Eddig ${players} játékos összesen ${words} saját szót küldött be.` : '📝 Még senki nem küldött be saját szót.';
  }
  function broadcastWordsSummary(){
    if(!isHost) return;
    const ids = Object.keys(lobbyCustom).filter(id=>id === selfId || lobbyPlayers[id]);
    const players = ids.filter(id=>lobbyCustom[id].length).length;
    const words = ids.reduce((a,id)=>a + lobbyCustom[id].length, 0);
    const el = document.getElementById('lobby-words-summary'); if(el) el.textContent = wordsSummaryText(players, words);
    if(cwordsAction){ try{ cwordsAction.send({ summary:{ players, words } }); }catch(e){} }
  }
  // the host turns the submissions into the room's word list at game start
  function buildCustomEntries(ids){
    if(settings.customOff) return [];   // v3.63: this room plays with the built-in words only
    const list = [];
    ids.forEach(id=>(lobbyCustom[id] || []).forEach(w=>list.push({ w, by:[id] })));
    return cleanCustomEntries(list);
  }
  function handleCwordsMessage(data, peerId){
    if(!isPlainObject(data)) return;
    if(isHost){
      if(meta || !lobbyPlayers[peerId] || !Array.isArray(data.words)) return;   // lobby only
      const now = Date.now(); if(now - (cwordsLastAt[peerId] || 0) < 300) return; cwordsLastAt[peerId] = now;
      lobbyCustom[peerId] = cleanCustomWords(data.words).slice(0, MAX_WORDS_PER_PLAYER);
      broadcastWordsSummary();
    } else if(peerId === hostPeerId && isPlainObject(data.summary)){
      const el = document.getElementById('lobby-words-summary');
      if(el) el.textContent = wordsSummaryText(clampNum(data.summary.players, 0, 40, 0), clampNum(data.summary.words, 0, 1000, 0));
    }
  }
  (function setupMyWords(){
    const el = document.getElementById('lobby-words-input');
    try{ localStorage.removeItem(MY_WORDS_KEY); }catch(e){}   // v3.29: never kept on the device
    updateMyWordsCount();
    el.addEventListener('input', ()=>{
      updateMyWordsCount();
      clearTimeout(myWordsSendTimer);
      myWordsSendTimer = setTimeout(sendMyWords, 700);
    });
  })();
  document.querySelectorAll('#customonly-row .pill').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      sndClick();
      settings.customOnly = btn.dataset.customonly === 'only';
      settings.customOff = btn.dataset.customonly === 'off';   // v3.63: a room without own words
      document.querySelectorAll('#customonly-row .pill').forEach(b=>b.classList.toggle('active', b === btn));
    });
  });
  document.querySelectorAll('#difficulty-row .pill').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      const tier = btn.dataset.tier;
      const isActive = btn.classList.contains('active');
      const activeCount = document.querySelectorAll('#difficulty-row .pill.active').length;
      if(isActive && activeCount<=1) return;
      sndClick();
      btn.classList.toggle('active');
      const set = new Set(settings.difficulties);
      if(btn.classList.contains('active')) set.add(tier); else set.delete(tier);
      settings.difficulties = [...set];
    });
  });
  // v3.46: a custom number of rounds (1–20, what every version accepts) next to the presets
  function customRoundsValue(){
    const v = parseInt(document.getElementById('rounds-custom-input').value, 10);
    return Number.isFinite(v) ? Math.min(20, Math.max(1, v)) : null;
  }
  function selectCustomRounds(){
    const inp = document.getElementById('rounds-custom-input');
    if(customRoundsValue() === null) inp.value = '10';
    inp.value = String(customRoundsValue());
    settings.totalRounds = customRoundsValue();
    document.querySelectorAll('#rounds-row .pill').forEach(b=>b.classList.toggle('active', b.id === 'rounds-custom-pill'));
  }
  document.querySelectorAll('#rounds-row .pill').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      sndClick();
      if(btn.dataset.rounds === 'custom'){ selectCustomRounds(); document.getElementById('rounds-custom-input').focus(); return; }
      settings.totalRounds = parseInt(btn.dataset.rounds,10);
      document.querySelectorAll('#rounds-row .pill').forEach(b=>b.classList.remove('active'));
      btn.classList.add('active');
    });
  });
  (function(){
    const inp = document.getElementById('rounds-custom-input');
    inp.addEventListener('focus', ()=>{ if(customRoundsValue() !== null) selectCustomRounds(); });
    inp.addEventListener('input', ()=>{ if(customRoundsValue() !== null) selectCustomRounds(); });
    inp.addEventListener('change', ()=>{ if(customRoundsValue() !== null) selectCustomRounds(); else inp.value = ''; });
  })();
  document.querySelectorAll('#time-row .pill').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      sndClick();
      settings.roundTime = parseInt(btn.dataset.time,10);
      document.querySelectorAll('#time-row .pill').forEach(b=>b.classList.remove('active'));
      btn.classList.add('active');
    });
  });
  document.querySelectorAll('#choices-row .pill').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      sndClick();
      settings.wordChoices = parseInt(btn.dataset.choices,10);
      document.querySelectorAll('#choices-row .pill').forEach(b=>b.classList.remove('active'));
      btn.classList.add('active');
    });
  });
  document.querySelectorAll('#penalty-row .pill').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      sndClick();
      settings.wrongPenalty = parseInt(btn.dataset.penalty,10);
      document.querySelectorAll('#penalty-row .pill').forEach(b=>b.classList.remove('active'));
      btn.classList.add('active');
    });
  });
  document.querySelectorAll('#hints-row .pill').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      sndClick();
      settings.hintsEnabled = btn.dataset.hints === 'on';
      document.querySelectorAll('#hints-row .pill').forEach(b=>b.classList.remove('active'));
      btn.classList.add('active');
    });
  });
  document.querySelectorAll('#guessmode-row .pill').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      sndClick();
      settings.guessMode = btn.dataset.guessmode === 'all' ? 'all' : 'first';
      document.querySelectorAll('#guessmode-row .pill').forEach(b=>b.classList.remove('active'));
      btn.classList.add('active');
    });
  });
  // v4.36: team mode and the playful drawing modes
  document.querySelectorAll('#teammode-row .pill').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      sndClick();
      settings.teamMode = btn.dataset.teammode === 'on';
      document.querySelectorAll('#teammode-row .pill').forEach(b=>b.classList.remove('active'));
      btn.classList.add('active');
    });
  });
  document.querySelectorAll('#drawmode-row .pill').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      sndClick();
      settings.drawMode = cleanDrawMode(btn.dataset.drawmode);
      document.querySelectorAll('#drawmode-row .pill').forEach(b=>b.classList.remove('active'));
      btn.classList.add('active');
    });
  });
  document.querySelectorAll('#visibility-row .pill').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      sndClick();
      roomIsPublic = btn.dataset.visibility === 'public';
      document.querySelectorAll('#visibility-row .pill').forEach(b=>b.classList.remove('active'));
      btn.classList.add('active');
    });
  });
  document.querySelectorAll('#maxplayers-row .pill').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      if(btn.disabled) return;
      sndClick();
      settings.maxPlayers = parseInt(btn.dataset.maxplayers,10);
      document.querySelectorAll('#maxplayers-row .pill').forEach(b=>b.classList.remove('active'));
      btn.classList.add('active');
    });
  });


  // saved after the row's own handler has updated the settings
  document.querySelectorAll('#screen-create .pill-row .pill').forEach(btn=>{
    btn.addEventListener('click', ()=>{ if(!rematchMode) setTimeout(saveCreatePrefs, 0); });
  });
  document.getElementById('room-name-input').addEventListener('input', saveCreatePrefs);
  try{ restoreCreatePrefs(); }catch(e){}
  // the player's name
  (function(){
    const nameEl = document.getElementById('home-name');
    try{ const n = localStorage.getItem('picasso-name'); if(n && !nameEl.value) nameEl.value = n.slice(0,16); }catch(e){}
    nameEl.addEventListener('input', ()=>{ try{ localStorage.setItem('picasso-name', nameEl.value.trim().slice(0,16)); }catch(e){} });
  })();

  function setupActions(){
    const thisRoom = room;   // handlers of a room we already left must not touch the current one
    helloAction = room.makeAction('hello');
    settingsAction = room.makeAction('settings');
    roundAction = room.makeAction('round');
    strokeAction = room.makeAction('stroke');
    guessAction = room.makeAction('guess');   // guesser -> drawer only
    feedAction = room.makeAction('feed');     // drawer -> everybody: the checked guess
    resultAction = room.makeAction('result');
    scoreAction = room.makeAction('score');
    chatAction = room.makeAction('chat');
    typingAction = room.makeAction('typing');
    kickAction = room.makeAction('kick');
    voteKicks = {};
    voteKickAction = room.makeAction('vkick');
    voteKickAction.onMessage = (data, {peerId})=>{
      if(!isPlainObject(data)) return;
      const target = cleanPeerId(data.target);
      const players = currentRoomPlayerIds();
      if(!target || target === peerId || !players.includes(peerId) || !players.includes(target)) return;
      if(target === roomHostId()) return;                  // the owner can't be voted out of their own room
      if(tooOften(peerId, 'vkick', 1500)) return;
      const set = voteKicks[target] || (voteKicks[target] = new Set());
      if(set.has(peerId)) return;
      set.add(peerId);
      const eligible = players.filter(id=>id !== target);
      const votes = tallyVoteKick(target);
      if(voteKicks[target]){
        const name = target === selfId ? 'Téged' : roomNameOf(target);
        addSystemChatMessage(`🗳️ ${roomNameOf(peerId)} szavazást indított/szavazott: ${name} kizárása (${votes}/${voteKickNeed(eligible.length)})`);
      }
    };
    hintAction = room.makeAction('hint');
    reactionAction = room.makeAction('reaction');
    byeAction = room.makeAction('bye');
    chatReactAction = room.makeAction('chatreact');   // emoji reaction to one chat message
    guessReactAction = room.makeAction('greact');     // v4.42: emoji reaction to one guess
    kickReqAction = room.makeAction('kickreq');       // v4.44: a guest asks the owner to kick someone
    kickReqAction.onMessage = (data, {peerId})=>onKickRequest(data, peerId);
    guessReactAction.onMessage = (data, {peerId})=>{
      if(!isPlainObject(data) || !meta || !meta.playerNames[peerId]) return;
      const gid = clampNum(data.gid, 1, 1e6, 0), emoji = String(data.emoji || '');
      if(!gid || !CHAT_QUICK_REACTIONS.includes(emoji) || !currentRound || data.r !== roundKey(currentRound)) return;
      if(!peerChatReactGuard.check(peerId).ok) return;
      setGuessReaction(gid, emoji, peerId, !!data.on);
    };
    cwordsAction = room.makeAction('cwords');          // v3.25: guest -> host: own words; host -> all: summary
    cwordsAction.onMessage = (data, {peerId})=>handleCwordsMessage(data, peerId);
    wflagAction = room.makeAction('wflag');            // v3.27: "this word is broken" marks
    wflagAction.onMessage = (data, {peerId})=>handleWflagMessage(data, peerId);
    renameAction = room.makeAction('rename');          // v3.35: host -> one guest: "that name is taken, you are X"
    renameAction.onMessage = (data, {peerId})=>{
      if(isHost || !isPlainObject(data)) return;
      const nn = cleanName(data.name);
      if(hostPeerId === null){ pendingRename = { peerId, name:nn }; return; }
      if(peerId !== hostPeerId) return;
      applyHostRename(nn, !!data.quiet);
    };
    lateJoinAction = room.makeAction('latejoin');     // host -> everybody: someone joined the running game
    lateSyncAction = room.makeAction('latesync');     // host -> the newcomer: the full state of the game
    rematchVoteAction = room.makeAction('rmvote');     // "yes, I want another game" — a "no" just leaves the room
    closeMarkAction = room.makeAction('closemark');    // drawer -> everyone: "this guess is close!" (v2.54)
    closeMarkAction.onMessage = (data, {peerId})=>{
      if(!currentRound || peerId !== currentRound.drawerId || !isPlainObject(data)) return;
      if(data.r !== roundKey(currentRound)) return;
      const gid = clampNum(data.gid, 1, 1e6, 0);
      if(gid) applyCloseMark(gid);
    };
    turnSyncAction = room.makeAction('turnsync');
    // v3.54: "I'm behind, send me the whole game again" (guest -> host)
    resyncAction = room.makeAction('resync');
    resyncAction.onMessage = (_, {peerId})=>{
      if(!isHost || !meta || gameEnded || room !== thisRoom) return;
      if(!activePlayerIds.has(peerId) && !spectators[peerId]) return;
      const last = resyncSentAt.get(peerId) || 0;
      if(Date.now() - last < 5000) return;
      resyncSentAt.set(peerId, Date.now());
      clog('K14', `újraszinkron küldése: ${String(peerId).slice(0,5)}`);
      // v3.84: the same player keeps falling behind — tell the owner (once per 5 minutes) so it is no mystery
      try{
        const h = (resyncHist.get(peerId) || []).filter(t=>Date.now() - t < 60000); h.push(Date.now()); resyncHist.set(peerId, h);
        if(h.length >= 3 && Date.now() - (weakNoteAt.get(peerId) || 0) > 300000){
          weakNoteAt.set(peerId, Date.now());
          addSystemChatMessage(`⚠️ ${meta.playerNames[peerId] || 'Egy játékos'} gyenge kapcsolattal játszik, ezért lemarad. Ő kap egy javaslatot, hogy mit próbáljon.`);
        }
      }catch(e){}
      try{ lateSyncAction.send(buildLateSnapshot(), { target: peerId }); }catch(e){}
    };      // host -> everybody: the one true turn order (v2.52)
    // v2.63: game heartbeat. A dropped phone could stay in Trystero's peer
    // list as a "zombie" (connection neither closed nor working), so the
    // leave logic never ran: the game waited forever for a drawer who was
    // long gone. Every device now says "alive" every 4 s; someone silent
    // for 20 s counts as disconnected (with the usual grace period).
    // v3.54: the room owner repeats the turn order + where the game is,
    // every few seconds while a game runs (tiny message)
    const drawerBeacon = setInterval(()=>{
      if(room !== thisRoom){ clearInterval(drawerBeacon); return; }
      if(!meta || gameEnded || !currentRound || currentRound.drawerId !== selfId) return;
      if(processedResultRounds.has(roundKey(currentRound))) return;
      try{ roundAction.send(publicRound(currentRound)); }catch(e){}
    }, 5000);
    const beaconTimer = setInterval(()=>{
      if(room !== thisRoom){ clearInterval(beaconTimer); return; }
      if(!isHost || !meta || gameEnded || !currentRound) return;
      // v3.55: also which stage that drawing is in (0 choosing, 1 drawing, 2 over)
      const st = processedResultRounds.has(roundKey(currentRound)) ? 2 : (currentRound.phase === 'drawing' ? 1 : 0);
      try{ turnSyncAction.send({ turnOrder: meta.turnOrder, at: currentRound.idx, st, done: doneWords.slice(-60) }); }catch(e){}
    }, 5000);
    const aliveAction = room.makeAction('alive');
    aliveAction.onMessage = (_, {peerId})=>{
      if(room !== thisRoom) return;
      peerLastAlive.set(peerId, Date.now());
      // alive again after being away in the background / without a link
      const a = awayPeers.get(peerId);
      // v3.53: still sending "alive" after a "closing"/"background" note =
      // the page did not go away after all — keep the player, no removal
      if(a && Date.now() - a.since > 2500){
        setAway(peerId, null);
        if(pendingLeaveTimers.has(peerId)){ clearTimeout(pendingLeaveTimers.get(peerId)); pendingLeaveTimers.delete(peerId); }
      }
    };
    // v3.50: "I am closing" / "my phone put me in the background" / "I'm back".
    // Closing a tab is only waited for a few seconds (enough for a page
    // reload to come back as the same player); a phone in the background
    // for half a minute is taken as gone — before, both took over a minute.
    const presenceAction = room.makeAction('presence');
    const CLOSING_GRACE_MS = 10000;
    presenceAction.onMessage = (data, {peerId})=>{
      if(room !== thisRoom || !isPlainObject(data)) return;
      const known = (meta && activePlayerIds.has(peerId)) || lobbyPlayers[peerId] !== undefined || spectators[peerId] !== undefined;
      if(!known) return;
      if(data.s === 'closing'){
        setAway(peerId, 'closing');
        // guests wait a little longer, so a reload is first recognised by the room owner
        scheduleGraceLeave(peerId, CLOSING_GRACE_MS + (isHost ? 0 : 3000));
      } else if(data.s === 'background'){
        // v3.53: background is only SHOWN ("💤 háttérben"); nobody is removed
        // for it. Removing a phone after 30 s in the background made the room
        // unstable — e.g. the room owner sharing the invite in a chat app
        // was dropped and the room changed owner while others were joining.
        setAway(peerId, 'background');
      } else if(data.s === 'back'){
        setAway(peerId, null);
        if(pendingLeaveTimers.has(peerId)){ clearTimeout(pendingLeaveTimers.get(peerId)); pendingLeaveTimers.delete(peerId); }
      }
    };
    const sendPresence = st=>{ try{ if(room === thisRoom) presenceAction.send({ s: st }); }catch(e){} };
    window.__picassoPresence = sendPresence;
    document.addEventListener('visibilitychange', ()=>{
      if(room !== thisRoom) return;
      // only phones: a desktop tab in the background keeps running and
      // playing (and gets notifications), so it is not "away"
      if(!IS_MOBILE) return;
      sendPresence(document.visibilityState === 'hidden' ? 'background' : 'back');
    });
    const aliveTimer = setInterval(()=>{
      if(room !== thisRoom){ clearInterval(aliveTimer); return; }
      try{ aliveAction.send(1); }catch(e){}
    }, 4000);
    // v2.52: every device used to patch the turn order on its own when
    // somebody dropped out — at slightly different moments, so the orders
    // could drift apart and two players could end up each waiting for the
    // other to start the next round (seen: "Pettt waits for Ivett, Ivett
    // waits for Pettt"). The host's order is now the only one that counts.
    turnSyncAction.onMessage = (data, {peerId})=>{
      if(!meta || !isPlainObject(data) || peerId !== hostPeerId || isHost) return;
      if(!Array.isArray(data.turnOrder)) return;
      const order = data.turnOrder.slice(0,200).map(cleanPeerId);
      // v3.54: a turn order with a player I don't know = I'm out of date
      if(!order.length || !order.every(x=>meta.playerNames[x])){
        // v3.62 (review): usually the "X joined" message is just a moment
        // behind — only ask again if it stays unknown for a while
        unknownBeacons++;
        if(unknownBeacons >= 3) requestResync('ismeretlen játékos a sorrendben');
        return;
      }
      unknownBeacons = 0;
      const nextBefore = currentRound ? meta.turnOrder[currentRound.idx + 1] : null;
      meta.turnOrder = order;
      if(isPlainObject(data.handoff)) applyHostHandoff(data.handoff);
      if(Array.isArray(data.done)) noteUsedWords(data.done.slice(0, 80));
      // v3.54: the room owner also tells which drawing the game is at. If I
      // am still on an earlier one (I missed a round start — typical right
      // after joining a running game), I ask for the whole state again,
      // instead of waiting forever for someone who already drew.
      if(Number.isFinite(data.at)){
        const mine = currentRound ? currentRound.idx : -1;
        const iDraw = currentRound && currentRound.drawerId === selfId;
        // v3.55: same drawing, but I'm a stage behind (still "choosing" while
        // everybody watches the drawing, or still drawing while it's over)
        const myStage = !currentRound ? -1 : (processedResultRounds.has(roundKey(currentRound)) ? 2 : (currentRound.phase === 'drawing' ? 1 : 0));
        const behind = data.at > mine || (data.at === mine && Number.isFinite(data.st) && data.st > myStage);
        if(behind && !iDraw){ behindBeacons++; if(behindBeacons >= 2) requestResync(`le vagyok maradva (${mine}/${myStage} < ${data.at}/${data.st})`); }
        else behindBeacons = 0;
      }
      // v3.62 (review): only when the NEXT drawer really changed — the room
      // owner repeats this every 5 s, and re-running it restarted the
      // 10-second "Én jövök" countdown again and again
      if(showingRoundEnd && currentRound && processedResultRounds.has(roundKey(currentRound)) &&
         meta.turnOrder[currentRound.idx + 1] !== nextBefore){
        setupNextRoundControls(currentRound.idx);
      }
    };

    // A WebRTC connection to one specific peer can drop *and recover* on its
    // own — e.g. a phone's screen locking briefly disrupts its network stack
    // even though the person never left. So we don't react to onPeerLeave
    // immediately: we wait a grace period, and if the same peer reappears
    // (onPeerJoin fires again) within that window, we treat it as if nothing
    // happened instead of ending the game or handing off the pencil.
    // v2.53: 12 s → 45 s. Switching to another app or tab on a phone often
    // cuts every WebRTC link, and finding each other again can take a good
    // few seconds (the relays only re-announce periodically). Deliberate
    // exits still disappear instantly thanks to the "bye" message.
    const PEER_LEAVE_GRACE_MS = 45000;
    let pendingLeaveTimers = new Map(); // peerId -> timeout id
    // v2.63: when each peer last said "alive". Peers that never sent one
    // (older version) are judged by the connection list only, as before.
    const peerLastAlive = new Map();
    const ALIVE_STALE_MS = 20000;
    function isSilent(peerId){
      const t = peerLastAlive.get(peerId);
      return (t !== undefined) && (Date.now() - t > ALIVE_STALE_MS);
    }
    currentIsSilent = isSilent;
    currentScheduleGrace = (id, ms)=>{ try{ scheduleGraceLeave(id, ms); }catch(e){} };

    // Someone who deliberately leaves tells everyone first (see
    // leaveRoomAndGoHome), so we can remove them immediately instead of
    // waiting out the grace period meant for accidental disconnects.
    function removePeerNow(peerId, why){
      if(room !== thisRoom) return;
      lostSince.delete(peerId);
      awayPeers.delete(peerId);
      clog(why === 'bye' ? 'K07' : 'K06', `${why === 'bye' ? 'szándékosan kilépett' : 'kilépettnek véve'}: ${(meta && meta.playerNames[peerId]) || lobbyPlayers[peerId] || '?'} (${String(peerId).slice(0,5)}) · MQTT-jelenlét: ${peerAliveOnMqtt(peerId) ? 'IGEN' : 'nincs'}`);
      if(pendingLeaveTimers.has(peerId)){
        clearTimeout(pendingLeaveTimers.get(peerId));
        pendingLeaveTimers.delete(peerId);
      }
      if(spectators[peerId]){
        const sn = spectators[peerId];
        delete spectators[peerId];
        try{ addSystemChatMessage(`👀 ${sn} (néző) kilépett.`); }catch(e){}
        if(!document.getElementById('screen-lobby').classList.contains('hidden')) renderLobbyPlayers();
        try{ renderSpectatorBadge(); }catch(e){}
      }
      if(lobbyPlayers[peerId]){
        const leftName = lobbyPlayers[peerId];
        delete lobbyPlayers[peerId];
        renderLobbyPlayers();
        if(isHost){
          announceMyRoom();
          notifyRoomEvent(`🔴 ${leftName} kilépett a szobából (${Object.keys(lobbyPlayers).length} játékos maradt)`, 'leave-'+peerId);
        }
      }
      // The room owner is the only device that can start a game, admit
      // late-comers or run a rematch. Without them the room is a dead end,
      // so say so instead of leaving everybody waiting forever.
      // v2.55: the room owner is gone — the room lives on. Every device picks
      // the same successor on its own (the smallest peer id still present),
      // so no extra negotiation is needed.
      if(peerId === hostPeerId && !isHost) electNewHost(peerId);
      handlePeerLeftGame(peerId);
    }

    // A WebRTC connection can die silently while the tab is backgrounded —
    // a phone's screen locking mid-turn is the most common trigger — without
    // the normal onPeerLeave ever firing here: the JS engine itself can be
    // suspended while it's locked, so there's simply no moment for the
    // event to run before the person unlocks again. Meanwhile the OTHER
    // peers' own connections to that phone really did drop, so THEY
    // correctly see the person as having left — but the phone's own client
    // resumes none the wiser, still thinking everyone else is present, and
    // keeps drawing into a room that's now otherwise empty. Every time the
    // tab becomes visible again (and as a periodic safety net besides),
    // reality is checked directly against Trystero's own live connection
    // list, and anyone who's actually gone gets cleaned up the same way a
    // normal disconnect would.
    function livePeerIdSet(){
      if(room !== thisRoom || typeof room.getPeers !== 'function') return null;
      let live;
      try{ live = room.getPeers(); }catch(e){ return null; }
      if(Array.isArray(live)) return new Set(live);
      if(live && typeof live === 'object') return new Set(Object.keys(live));
      return null;
    }
    // v2.53: a peer missing from the live list now gets the same grace
    // period as a normal disconnect instead of being removed on the spot.
    // Before, a phone coming back from another app — its links still being
    // rebuilt, so the live list momentarily empty — removed EVERYONE else
    // right away, ended the game on its own screen and "kicked itself out".
    const graceExtended = new Map();
    function scheduleGraceLeave(peerId, shortMs){
      if(pendingLeaveTimers.has(peerId)){
        // v3.50: a page that said it is closing doesn't wait out a long grace
        if(!shortMs) return;
        clearTimeout(pendingLeaveTimers.get(peerId)); pendingLeaveTimers.delete(peerId);
      }
      if(!awayPeers.has(peerId)) setAway(peerId, 'lost');
      // v3.04: a reloaded page rejoins BEFORE its old connection is noticed
      // as dropped. When the old copy drops while a same-name copy is here
      // and connected, it's the same person: merge them now instead of
      // letting the old copy hold everyone up for the grace period.
      if(isHost && meta && !gameEnded && hostReplaceReloadedPlayer(peerId)) return;
      noteLost(peerId);
      // what's left of the overall deadline (a rebuilt connection doesn't restart it)
      const graceMs = shortMs || Math.min(PEER_LEAVE_GRACE_MS, Math.max(5000, LOST_LIMIT_MS - lostFor(peerId)));
      clog('K04', `türelmi idő indul (${Math.round(graceMs/1000)} mp; ${Math.round(lostFor(peerId)/1000)} mp óta nincs kapcsolat): ${(meta && meta.playerNames[peerId]) || lobbyPlayers[peerId] || '?'}${isSilent(peerId) ? ' — csendben van (K03)' : ''}`);
      const timer = setTimeout(()=>{
        pendingLeaveTimers.delete(peerId);
        if(room !== thisRoom) return;
        const again = livePeerIdSet();
        // came back in the meantime (or, after "closing", kept talking: it was not closed)
        const aw = awayPeers.get(peerId);
        const talkedSince = aw && aw.why === 'closing' && (peerLastAlive.get(peerId) || 0) > aw.since + 2500;
        if(again && again.has(peerId) && !isSilent(peerId) && (!aw || aw.why !== 'closing' || talkedSince)){ setAway(peerId, null); return; }
        if(isHost && meta && !gameEnded && hostReplaceReloadedPlayer(peerId)) return;   // it was a reload
        // v3.02: still in the room according to the direct MQTT channel —
        // only the connection broke. One more grace period while it's rebuilt.
        if(!shortMs && peerAliveOnMqtt(peerId) && (graceExtended.get(peerId) || 0) < 1 && lostFor(peerId) < LOST_LIMIT_MS - 5000){
          graceExtended.set(peerId, (graceExtended.get(peerId) || 0) + 1);
          clog('K05', `türelmi idő meghosszabbítva: ${(meta && meta.playerNames[peerId]) || lobbyPlayers[peerId] || '?'} az MQTT szerint még a szobában van`);
          scheduleGraceLeave(peerId);
          return;
        }
        removePeerNow(peerId);
      }, graceMs);
      pendingLeaveTimers.set(peerId, timer);
    }
    function reconcileWithLivePeers(){
      const liveIds = livePeerIdSet();
      if(!liveIds) return;
      new Set([...Object.keys(lobbyPlayers), ...activePlayerIds]).forEach(id=>{
        if(id !== selfId && (!liveIds.has(id) || isSilent(id))) scheduleGraceLeave(id);
      });
    }
    document.addEventListener('visibilitychange', ()=>{
      if(room === thisRoom && document.visibilityState === 'visible') reconcileWithLivePeers();
    });
    const reconcileTimer = setInterval(()=>{
      if(room !== thisRoom){ clearInterval(reconcileTimer); hideWeakConn(); return; }
      reconcileWithLivePeers();
      try{ weakLinkCheck(livePeerIdSet(), !!(hostPeerId && isSilent(hostPeerId))); }catch(e){}
    }, 5000);

    room.onPeerJoin = (peerId)=>{
      if(room !== thisRoom) return;
      setAway(peerId, null);
      if(pendingLeaveTimers.has(peerId)){
        clearTimeout(pendingLeaveTimers.get(peerId));
        pendingLeaveTimers.delete(peerId);
        const name = (meta && meta.playerNames[peerId]) || lobbyPlayers[peerId] || 'Valaki';
        addSystemChatMessage(`🔌 ${name} kapcsolata helyreállt.`);
        clog('K10', `${name} (${String(peerId).slice(0,5)}) visszatért a türelmi idő alatt`);
      } else {
        clog('K01', `kapcsolat létrejött: ${(meta && meta.playerNames[peerId]) || lobbyPlayers[peerId] || 'új játékos, neve még nem ismert'} (${String(peerId).slice(0,5)})`);
      }
      if(currentRound && currentRound.drawerId === selfId && currentRound.phase === 'drawing' &&
         !processedResultRounds.has(roundKey(currentRound))){
        fdNeedFull = true; fdStrokesDirty = true;
        laterInRoom(()=>maybeFlushStrokes(true), 800);
      }
      helloAction.send({
        name: myName, isHost, avatar: myAvatarColor, spectator: amSpectator || undefined, tk: Account.ticket || undefined,
        dev: isHost ? undefined : deviceId(), tok: isHost ? undefined : (banToken || (ensureBanToken(), undefined)),
        roomName: isHost ? currentRoomName : undefined,
        isPublic: isHost ? roomIsPublic : undefined,
        noCustom: isHost ? !!settings.customOff : undefined
      }, { target: peerId });
    };
    room.onPeerLeave = (peerId)=>{
      if(room !== thisRoom) return;
      noteLost(peerId);
      clog('K02', `kapcsolat bontva: ${(meta && meta.playerNames[peerId]) || lobbyPlayers[peerId] || '?'} (${String(peerId).slice(0,5)})${peerAliveOnMqtt(peerId) ? ' — MQTT szerint még a szobában van' : ''}`);
      // Two leave events for the same peer must not queue two timers.
      if(pendingLeaveTimers.has(peerId)){ clearTimeout(pendingLeaveTimers.get(peerId)); pendingLeaveTimers.delete(peerId); }
      // v3.03: the same grace as a silent peer gets — including the extra
      // time when the direct MQTT channel says they're still in the room
      scheduleGraceLeave(peerId);
    };
    // Simple per-peer flood protection for the chatty actions.
    function electNewHost(oldHostId){
      const candidates = Object.keys(lobbyPlayers)
        .filter(id=>id !== oldHostId && (!meta || activePlayerIds.has(id) || id === selfId))
        .sort();
      if(!candidates.length) return;
      const newId = candidates[0];
      const newName = (meta && meta.playerNames[newId]) || lobbyPlayers[newId] || 'Valaki';
      hostPeerId = newId;
      if(newId === selfId){
        isHost = true;
        try{
          helloAction.send({ name: myName, isHost: true, avatar: myAvatarColor, roomName: currentRoomName, isPublic: roomIsPublic, tk: Account.ticket || undefined });
        }catch(e){}
        // take over the room's entry in the public room list
        const listName = currentRoomName || `${myName} szobája`;
        // v3.09: …but not a finished game's room with fewer than two players
        // left — nobody could play in it (it used to reappear on the list
        // after the old host timed out of the rematch vote)
        const deadRoom = gameEnded && [...activePlayerIds].filter(id=>id !== oldHostId).length < 2;
        if(deadRoom){
          myHostedRoomAnnouncement = null;
        } else if(roomIsPublic){
          myHostedRoomAnnouncement = { code:roomCode, name:listName, hostName:myName };
          announceMyRoom();
        } else {
          roomFingerprint(roomCode).then(fp=>{
            if(room !== thisRoom || !isHost) return;
            if(gameEnded && activePlayerIds.size < 2) return;
            myHostedRoomAnnouncement = { id:fp, isPrivate:true, name:listName, hostName:myName };
            announceMyRoom();
          }).catch(()=>{});
        }
        addSystemChatMessage('👑 A szobanyitó kilépett — mostantól te vagy a szobanyitó.');
      } else {
        addSystemChatMessage(`👑 A szobanyitó kilépett — ${newName} lett az új szobanyitó.`);
      }
      if(!document.getElementById('screen-lobby').classList.contains('hidden')){
        document.getElementById('lobby-host-controls').classList.toggle('hidden', !isHost);
        const guestNote = document.getElementById('lobby-guest-note');
        guestNote.textContent = LOBBY_GUEST_NOTE;
        guestNote.classList.toggle('hidden', isHost);
        updateNotifyUI();
        renderLobbyPlayers();
      }
      if(gameEnded) refreshRematchUI();
    }
    const lastActionAt = new Map();   // peerId+':'+kind -> timestamp
    const peerReactTimes = new Map();
    function tooOften(peerId, kind, minGapMs){
      const k = peerId + ':' + kind;
      const now = Date.now();
      const prev = lastActionAt.get(k) || 0;
      if(now - prev < minGapMs) return true;
      lastActionAt.set(k, now);
      return false;
    }

    byeAction.onMessage = (data, {peerId})=>{
      removePeerNow(peerId, 'bye');
    };
    rematchVoteAction.onMessage = (data, {peerId})=>{
      // A "no" vote isn't a message at all — that player just leaves (their
      // own bye/disconnect already updates activePlayerIds everywhere), so
      // only a "yes" is ever sent, and only from someone we actually know.
      if(!isPlainObject(data) || data.vote !== 'yes' || !meta || !meta.playerNames[peerId]) return;
      rematchYesVotes.add(peerId);
      if(gameEnded) refreshRematchUI();
    };
    helloAction.onMessage = (data, {peerId})=>{
      if(!isPlainObject(data)) data = {};
      if(isHost && kickedPeers.has(peerId)) return;        // audit: a kirúgott nem jöhet vissza egy újabb hello-val
      if(isHost && peerId !== selfId && !verifiedPeers.has(peerId)){ gateHello(data, peerId); return; }   // v3.85: ban check first
      // v4.40: regisztrált nevet csak a gazdája használhat (a szobanyitó ellenőrzi; a saját szerver is)
      if(isHost && peerId !== selfId && nameApproved.get(peerId) !== nameKey(cleanName(data.name))){ approveHelloName(data, peerId); return; }
      noteAccountTicket(data, peerId);
      if(data.spectator === true && !data.isHost){ handleSpectatorHello(data, peerId); return; }
      if(spectators[peerId]){ delete spectators[peerId]; }
      const isNew = !lobbyPlayers[peerId];
      // A game is already running (or has just finished): the newcomer may still
      // join it, as long as the room's player limit allows. Departed players
      // don't count, so a freed-up seat can be taken.
      let admitLate = false;
      if(isNew && isHost && votedOutIds.has(peerId)){
        kickAction.send({ reason:'voted' }, { target:peerId });
        return;
      }
      if(isNew && isHost && meta){
        if(settings.maxPlayers > 0 && activePlayerIds.size >= settings.maxPlayers){
          kickAction.send({ reason:'full' }, { target:peerId });
          return;
        }
        admitLate = true;
      }
      if(isNew && isHost && !meta && settings.maxPlayers > 0 && Object.keys(lobbyPlayers).length >= settings.maxPlayers){
        // the lobby is already full — turn this newcomer away instead of letting them in
        kickAction.send({ reason:'full' }, { target:peerId });
        return;
      }
      if(isNew){ joinOrderIds.push(peerId); sndPlayerJoin(); }
      let incomingName = cleanName(data.name);
      if(isHost){
        const unique = uniqueNameFor(peerId, incomingName);
        if(unique !== incomingName){
          clog('K13', `névütközés: „${incomingName}” már foglalt — az új játékos neve: „${unique}”`);
          const holder = Object.keys(Object.assign({}, lobbyPlayers, (meta && meta.playerNames) || {})).find(id=>id !== peerId && id !== selfId && nameKey((meta && meta.playerNames[id]) || lobbyPlayers[id]) === nameKey(incomingName));
          if(holder) nameClash.set(peerId, { holder, orig: incomingName });   // v3.84: if the holder drops, this was a reload
          incomingName = unique;
          try{ renameAction && renameAction.send({ name: unique }, { target: peerId }); }catch(e){}
        }
      }
      lobbyPlayers[peerId] = incomingName;
      if(isNew && isHost) notifyRoomEvent(`🟢 ${lobbyPlayers[peerId]} belépett a szobába (${Object.keys(lobbyPlayers).length} játékos)`, 'join-'+peerId);
      if(isHost) announceMyRoom();
      if(typeof data.avatar === 'string' && SAFE_COLOR_RE.test(data.avatar)) playerAvatars[peerId] = data.avatar;
      // "I am the host" is a claim, not a fact — but it decides who may
      // change the settings, kick, or send a game snapshot. So it is only
      // believed from the first peer that claims it (normally the real
      // owner, whose hello arrives as part of the handshake), and never on
      // my own device if I am the host myself. A guest claiming it later
      // can no longer take those rights over.
      // (v2.55: also from a new owner once the previous one is really gone)
      const hostClaimAccepted = !!data.isHost && !isHost &&
        (hostPeerId === null || hostPeerId === peerId || (!lobbyPlayers[hostPeerId] && !activePlayerIds.has(hostPeerId))) &&
        // audit: a saját szerveren futó szobában a szerver tudja, ki nyitotta a szobát — más hiába állítja magáról
        (!room || typeof room.serverOwner !== 'function' || !room.serverOwner() || room.serverOwner() === peerId);
      if(hostClaimAccepted){
        hostPeerId = peerId;
        setTimeout(sendMyWords, 400);   // v3.25: my own words to the (new) host
        if(data.roomName){
          currentRoomName = cleanText(data.roomName, 60);
          document.getElementById('lobby-room-name').textContent = currentRoomName;
        }
        if(typeof data.noCustom === 'boolean'){
          roomNoCustom = data.noCustom;
          try{ if(!document.getElementById('screen-lobby').classList.contains('hidden')) renderLobbyPlayers(); }catch(e){}
        }
        if(typeof data.isPublic === 'boolean'){
          roomIsPublic = data.isPublic;
          updateLobbyVisibilityUI();
        }
        // A game snapshot that arrived before we knew who the host was is
        // applied now (the two messages can cross on slow connections).
        if(pendingRename && pendingRename.peerId === peerId){ const nn = pendingRename.name; pendingRename = null; applyHostRename(nn); }
        if(pendingLateSnapshot && pendingLateSnapshot.peerId === peerId){
          const snap = pendingLateSnapshot.snap;
          pendingLateSnapshot = null;
          applyLateSnapshot(snap);
        }
      }
      if(document.getElementById('screen-lobby').classList.contains('hidden') === false){
        renderLobbyPlayers();
      }
      if(admitLate) admitLateJoiner(peerId);
    };
    lateJoinAction.onMessage = (info, {peerId})=>{
      // only the room owner may announce a new player
      if(!meta || !isPlainObject(info) || peerId !== hostPeerId) return;
      applyLateJoinInfo(info);
    };
    lateSyncAction.onMessage = (snap, {peerId})=>{
      if(isHost || !isPlainObject(snap)) return;
      if(hostPeerId === null){
        // The host's hello has not arrived yet: hold on to the snapshot
        // instead of dropping it (that used to leave the newcomer stuck in
        // an empty lobby while everyone else was playing).
        pendingLateSnapshot = { peerId, snap };
        return;
      }
      if(peerId !== hostPeerId) return;
      if(resyncPending){
        resyncPending = false;
        if(currentRound && currentRound.drawerId === selfId && !processedResultRounds.has(roundKey(currentRound))) return;   // started drawing meanwhile
        lateJoinApplied = false; quietLateSnapshot = true;
      }
      applyLateSnapshot(snap);
      quietLateSnapshot = false;
    };
    kickAction.onMessage = (data, {peerId})=>{
      // this fires only on the device the kick was targeted at
      if(isHost) return;                                   // nobody kicks the owner out of their own room
      const fromHost = hostPeerId ? (peerId === hostPeerId) : !meta;
      if(!fromHost) return;                                // guests may not kick
      const reason = isPlainObject(data) ? data.reason : '';
      const msg = reason === 'voted'
        ? 'A többi játékos megszavazta, hogy kikerülj ebből a szobából.'
        : reason === 'banned'
        ? 'Ebbe a szobába (vagy az egész játékba) ki vagy tiltva, ezért nem léphetsz be.'
        : reason === 'update'
        ? 'A belépéshez frissítsd az oldalt (új verzió érhető el), aztán próbáld újra.'
        : reason === 'badname'
        ? 'Ez a név nem megengedett (megtévesztő vagy sértő). Válassz másik nevet.'
        : reason === 'regonly'
        ? 'Ebbe a szobába csak regisztrált játékosok léphetnek be. Lépj be a fiókodba (a neved fölötti gombbal), és próbáld újra.'
        : reason === 'nametaken'
        ? 'Ez a név egy regisztrált játékosé. Lépj be a fiókoddal, vagy válassz másik nevet.'
        : reason === 'full'
        ? 'Ez a szoba már megtelt.'
        : reason === 'started'
          ? 'Ebben a szobában már elindult a játék — várd meg a végét, vagy hozz létre saját szobát.'
          : 'A szobanyitó eltávolított a szobából.';
      leaveRoomAndGoHome();
      document.getElementById('home-warning').textContent = msg;
    };
    hintAction.onMessage = (data, {peerId})=>{
      // only the person actually drawing may reveal letters
      if(!isPlainObject(data) || !currentRound) return;
      if(peerId !== currentRound.drawerId){ if(meta && meta.playerNames[peerId] && !wasDrawerJustNow(peerId)) suspect(peerId, 'forged', 'betű-súgó, pedig nem ő rajzol'); return; }
      drawerSeenAt.set(peerId, Date.now());
      const mask = cleanText(data.mask, 200);
      if(!mask) return;
      showHint(mask);
    };
    reactionAction.onMessage = (data, {peerId})=>{
      if(!isPlainObject(data)) return;
      if(tooOften(peerId, 'reaction', 400)) return;        // no reaction spam
      // v4.26: and at most 4 per 10 s from one player, whatever their client does
      const now = Date.now(), arr = (peerReactTimes.get(peerId) || []).filter(t=>now - t < 10000);
      if(arr.length >= 4){ peerReactTimes.set(peerId, arr); suspect(peerId, 'react-flood', '10 mp alatt 4-nél több'); return; }
      arr.push(now); peerReactTimes.set(peerId, arr);
      spawnFloatingReaction(data.emoji, displayNameFor(peerId, lobbyPlayers[peerId]));
    };
    settingsAction.onMessage = (data, {peerId})=>{
      // Starting (or restarting) a game is the room owner's call only — a
      // guest must not be able to reset everybody's game or hand themselves
      // the first turn.
      if(isHost || peerId !== hostPeerId){ if(hostPeerId && peerId !== hostPeerId && peerId !== selfId) suspect(peerId, 'forged', 'játékindítás, pedig nem ő a szobanyitó'); return; }
      const clean = sanitizeMeta(data);
      if(!clean) return;
      applyMeta(clean);
    };
    roundAction.onMessage = (rd, {peerId})=>{
      if(!meta || !isPlainObject(rd)) return;              // not part of a running game
      if(!meta.playerNames[peerId]) return;                // unknown sender
      if(cleanPeerId(rd.drawerId) !== peerId){ suspect(peerId, 'forged', 'más nevében hirdetett kört'); return; }      // you may only announce your OWN round
      const idx = clampNum(rd.idx, 0, 500, -1);
      if(idx < 0 || idx >= meta.turnOrder.length) return;
      noteOfferedKeys(rd.offeredKeys);                    // v3.83
      // v3.57: I started a drawing too early (my copy of the game thought the
      // previous one was over), but its scheduled drawer is still on it —
      // I step back and follow theirs; my turn comes again after it
      if(currentRound && idx < currentRound.idx && currentRound.drawerId === selfId && meta.turnOrder[idx] === peerId &&
         activePlayerIds.has(peerId) && rd.phase === 'drawing' && !processedResultRounds.has(roundKey({ idx, drawerId: peerId }))){
        clog('K17', `visszalépek: #${idx} még fut (${String(peerId).slice(0,5)}), én túl korán indítottam a #${currentRound.idx}-et`);
        try{ stopTicker(); }catch(e){}
        try{ addSystemChatMessage('↩️ Még tart az előző rajz — a te köröd utána jön.'); }catch(e){}
        currentRound = null;
      }
      if(currentRound && idx < currentRound.idx) return;   // a stale round from earlier
      // v3.57: NEVER let a later drawing replace one that is still running
      // with its drawer present. Two people drawing at once (after a
      // turn-order mix-up) used to switch my screen to the other one's
      // round — the drawer drew "zongorázás" while the result said "héja".
      if(currentRound && idx > currentRound.idx && !processedResultRounds.has(roundKey(currentRound)) &&
         currentRound.drawerId !== peerId &&
         (currentRound.drawerId === selfId || (activePlayerIds.has(currentRound.drawerId) && currentRound.phase === 'drawing'))){
        clog('K16', `korai kör elutasítva: ${String(peerId).slice(0,5)} #${idx}, fut még #${currentRound.idx}`);
        // the other one is out of date: tell them which drawing is on
        if(currentRound.drawerId === selfId){ try{ roundAction.send(publicRound(currentRound), { target: peerId }); }catch(e){} }
        return;
      }
      const scheduled = meta.turnOrder[idx] === peerId;
      const sameRound = !!currentRound && currentRound.idx === idx;
      // A takeover is only legitimate while the scheduled drawer is gone
      // (that is exactly the mid-round handoff case).
      const takeover = sameRound && currentRound.drawerId !== peerId && (!activePlayerIds.has(currentRound.drawerId) || currentRound.drawerId === '__gone__');
      const continuing = sameRound && currentRound.drawerId === peerId;   // prepare -> drawing
      // v2.52 safety net: if my copy of the turn order disagrees about who
      // draws the NEXT round, but a player who is really here has already
      // started it (and I'm not the one expected to), follow them instead
      // of silently ignoring their round — that used to leave me staring at
      // the round-end screen while they drew for nobody.
      const prevDone = !currentRound || processedResultRounds.has(roundKey(currentRound));
      const catchUp = !scheduled && prevDone && activePlayerIds.has(peerId) &&
        idx === (currentRound ? currentRound.idx + 1 : 0) && meta.turnOrder[idx] !== selfId;
      if(catchUp) meta.turnOrder[idx] = peerId;
      if(!scheduled && !takeover && !continuing && !catchUp) return;
      const phase = rd.phase === 'drawing' ? 'drawing' : 'prepare';
      if(currentRound && currentRound.idx === idx && currentRound.drawerId === peerId && currentRound.phase === phase) return; // duplicate
      onEnterRound({
        idx,
        drawerId: peerId,
        drawerName: cleanText(meta.playerNames[peerId] || rd.drawerName || 'Valaki', 16),
        tier: TIER_INFO[rd.tier] ? rd.tier : 'konnyu',
        phase,
        roundStartAt: null,
        canvasAspect: clampNum(rd.canvasAspect, 0.2, 5, 900/500)
      });
    };
    strokeAction.onMessage = (strokes, {peerId})=>{
      // only the current drawer's pen ends up on everybody's canvas
      if(!currentRound) return;
      if(peerId !== currentRound.drawerId){
        if(meta && meta.playerNames[peerId] && !wasDrawerJustNow(peerId) && currentRound.phase === 'drawing') suspect(peerId, 'forged', 'rajzolt, pedig nem ő a rajzoló');
        return;
      }
      drawerSeenAt.set(peerId, Date.now());
      if(processedResultRounds.has(roundKey(currentRound))) return;
      if(Array.isArray(strokes)){
        latestStrokes = sanitizeStrokes(strokes);          // an older version sends the whole drawing
      } else if(isPlainObject(strokes) && strokes.k === 'f'){
        latestStrokes = sanitizeStrokes(strokes.s);
      } else if(isPlainObject(strokes) && strokes.k === 'd'){
        const base = clampNum(strokes.b, 0, MAX_STROKES, -1);
        // a gap (a missed message, or I only just arrived): wait for the next full copy
        if(base < 0 || base > latestStrokes.length) return;
        const combined = latestStrokes.slice(0, base).concat(sanitizeStrokes(strokes.s)).slice(0, MAX_STROKES);
        const total = combined.reduce((n,s)=>n + s.points.length, 0);
        if(total > MAX_TOTAL_POINTS) return;
        latestStrokes = combined;
      } else return;
      if(latestStrokes.length && currentRound) markDrawingSeen(roundKey(currentRound));
      scheduleWatchRedraw();
    };
    // Guesses go to the drawer ONLY. The drawer is the only device that knows the
    // word, so it checks every guess itself, shows it to everybody through the
    // 'feed' action (with the verdict) and, for the first correct one, ends the round.
    guessAction.onMessage = (data, {peerId})=>{
      const iAmReferee = !!currentRound && currentRound.drawerId === selfId && currentRound.phase === 'drawing' &&
        !processedResultRounds.has(roundKey(currentRound)) && (fdLastModAt !== null || fdStrokes.length > 0);   // v3.35: nothing drawn yet = no guessing (v4.42: a restored drawing counts too)
      if(!iAmReferee || !meta || !meta.playerNames[peerId]){
        // v4.42: the guesser thinks I draw — tell them why it did not count, and what is on
        if(meta && isPlainObject(data) && !tooOften(peerId, 'guessnack', 1500)){
          const t = cleanText(data.text, 80);
          const mine = !!currentRound && currentRound.drawerId === selfId && !processedResultRounds.has(roundKey(currentRound));
          const why = mine && currentRound.phase === 'drawing' && fdLastModAt === null ? 'empty' : (!meta.playerNames[peerId] ? 'unknown' : 'notdrawer');
          // v4.42: why the drawer refused — goes into the connection log, so a copied log shows the cause
          clog('K21', `tipp elutasítva (${why}) ${String(peerId).slice(0,5)}: kör=${currentRound ? currentRound.idx + '/' + (currentRound.drawerId === selfId ? 'én' : String(currentRound.drawerId).slice(0,5)) + '/' + currentRound.phase : '-'}, lezárt=${currentRound ? processedResultRounds.has(roundKey(currentRound)) : '-'}, vonalak=${fdStrokes.length}`);
          try{ feedAction.send({ nack: why, text: t }, { target: peerId }); }catch(e){}
          if(mine){ try{ roundAction.send(publicRound(currentRound), { target: peerId }); }catch(e){} }
        }
        return;
      }
      if(!isPlainObject(data)) return;
      if(tooOften(peerId, 'guess', 250)) return;           // no guess flooding
      let text = cleanText(data.text, 80);
      if(!text.trim()) return;
      { // v4.32: per-round flood / repeat limit (honest devices stay well below it)
        const lim = peerGuessGuard.check(peerId + '|' + roundKey(currentRound), text);
        if(!lim.ok){ if(lim.reason === 'rate') suspect(peerId, 'guess-flood', '8 mp alatt 14-nél több'); else noteDupDrop(peerId, 'guess-flood', 'ugyanaz a tipp újra'); return; }
      }
      const multi = settings.guessMode === 'all';
      // v2.89: someone who already found the word this round is done guessing
      // (their further "guesses" could only give the answer away)
      if(multi && roundHits.some(h=>h.pid === peerId)) return;
      const name = displayNameFor(peerId, data && data.name);
      if(ownWordDone.key === roundKey(currentRound) && ownWordDone.ids.has(peerId)) return;
      let verdict = guessVerdict(text, currentRound.word);
      // v4.10: a spoken guess comes with the speech recogniser's other
      // readings of the same word ("alts"); if one of them is right, it counts
      if(verdict !== 'correct' && Array.isArray(data.alts)){
        for(const a of data.alts.slice(0, 2)){   // audit: 4 helyett legfeljebb 2 másik olvasat
          const at = cleanText(a, 80);
          if(at.trim() && guessVerdict(at, currentRound.word) === 'correct'){ text = at; verdict = 'correct'; break; }
        }
      }
      const correct = verdict === 'correct';
      const gid = ++guessSeq;
      const rk = roundKey(currentRound);
      if(multi && correct){
        // In "everyone can guess" mode the round goes on, so the right answer
        // must not reach the others: only the guesser gets their own text back.
        // (the guesser has found it, so they may now get the exact word too —
        // their chat filter needs it, their guess may have been a ragged form)
        try{ feedAction.send({ pid:peerId, name, text, correct:true, gid, r: rk, w: currentRound.word }, { target: peerId }); }catch(e){}
        let others = [];
        try{ others = Object.keys((room && room.getPeers && room.getPeers()) || {}).filter(id=>id !== peerId); }catch(e){}
        others.forEach(id=>{ try{ feedAction.send({ pid:peerId, name, text:'', correct:true, gid, r: rk }, { target: id }); }catch(e){} });
        routeGuessEntry(peerId, name, '', true, gid);
      } else {
        feedAction.send({ pid:peerId, name, text, correct, gid, r: rk });
        routeGuessEntry(peerId, name, text, correct, gid);
      }
      if(verdict === 'close'){
        // the drawer no longer has to spot near-misses by hand
        applyCloseMark(gid);
        try{ if(closeMarkAction) closeMarkAction.send({ gid, r: rk }); }catch(err){}
      }
      if(!correct){
        // v4.14: every wrong guess costs the guesser WRONG_GUESS_PENALTY points
        if(roundWrong.key !== rk) roundWrong = { key: rk, counts:{} };
        roundWrong.counts[peerId] = (roundWrong.counts[peerId]||0) + 1;
        applyWrongGuessPenalty(peerId, gid, rk);   // v4.20: right away, -1
        return;
      }
      // Timing uses the drawer's own clock.
      const elapsedMs = Date.now() - currentRound.roundStartAt;
      // v4.32: found it almost before anything was on the paper — maybe luck, maybe not
      if(elapsedMs < 2500 && fdStrokes.length <= 1) suspect(peerId, 'fast-guess', `${(elapsedMs/1000).toFixed(1)} mp, ${fdStrokes.length} vonal után`);
      if(multi){
        roundHits.push({ pid:peerId, ms:elapsedMs });
        drawerCheckAllGuessed();
        return;
      }
      // First correct guess to reach the drawer wins — one referee, one
      // answer, so two people typing the word at the same moment can't end
      // up with different winners.
      finishRoundAsDrawer({ type:'correct', correctPlayerId:peerId, correctPlayerName:name,
        pointsForGuesser: roundPoints(elapsedMs/1000), elapsedMs });
    };
    feedAction.onMessage = (data, {peerId})=>{
      // v4.42: the drawer could not take my guess — say so instead of silence
      if(isPlainObject(data) && typeof data.nack === 'string' && meta && meta.playerNames[peerId]){
        const t = cleanText(data.text, 80);
        if(currentRound) myGuessGuard.forget(roundKey(currentRound), t);
        guessDelivered(t);
        if(data.nack === 'empty'){ const i = document.getElementById('watch-guess-input'); if(i && !i.value.trim()) i.value = t; try{ addSystemChatMessage('✏️ Még nincs semmi a lapon — várd meg, hogy rajzoljon valamit, aztán tippelj újra.'); }catch(e){} }
        else guessUndelivered(t, 'A rajzoló nem tudta fogadni a tippedet');
        return;
      }
      // only the current drawer may put entries into the guess feed
      if(!currentRound || !isPlainObject(data)) return;
      if(peerId !== currentRound.drawerId){ if(meta && meta.playerNames[peerId] && !wasDrawerJustNow(peerId)) suspect(peerId, 'forged', 'tipp-eredményt küldött, pedig nem ő a rajzoló'); return; }
      drawerSeenAt.set(peerId, Date.now());
      const pid = cleanPeerId(data.pid);
      if(pid === selfId) guessDelivered(cleanText(data.text, 80));
      const gid = data.r === roundKey(currentRound) ? clampNum(data.gid, 1, 1e6, 0) : 0;
      const text = cleanText(data.text, 80);
      if(data.correct && pid === selfId && data.own === true){
        markMyRoundHit(cleanText(data.w, 60) || text);
        const input = document.getElementById('watch-guess-input');
        if(input) input.placeholder = '🔒 Ez a te szavad volt — nem jár érte pont, várd meg a többieket…';
        showFxBanner('Ez a te szavad! 🔒', 'Elfogadtuk, de a saját szavadért nem jár pont');
        routeGuessEntry(pid, cleanText(data.name, 16), text + ' (saját szó, 0 pont)', false, gid);
        return;
      }
      if(data.correct && pid === selfId && settings.guessMode === 'all') markMyRoundHit(cleanText(data.w, 60) || text);
      routeGuessEntry(pid, cleanText(data.name, 16), text, !!data.correct, gid);
      // v4.20: a wrong guess costs 1 point at once (only the drawer's verdict counts)
      if(!data.correct && gid && data.r === roundKey(currentRound) && meta && meta.playerNames[pid]) applyWrongGuessPenalty(pid, gid, data.r);
    };
    resultAction.onMessage = (data, {peerId})=>{
      // v3.61: whatever my screen shows, a finished drawing's word (and the
      // other words that were offered with it) is never offered again in
      // this game — a device that missed a round used to offer it once more
      if(meta && isPlainObject(data) && meta.playerNames[peerId]){
        noteUsedWords([data.word].concat(Array.isArray(data.offered) ? data.offered.slice(0, 12) : []));
        if(typeof data.word === 'string') markUsedEver(data.word);
      }
      // The drawer alone decides how a round ends (see guessAction below).
      if(!currentRound || !isPlainObject(data)) return;
      if(peerId !== currentRound.drawerId){
        if(meta && meta.playerNames[peerId] && !wasDrawerJustNow(peerId) && Number.isFinite(data.idx) && data.idx === currentRound.idx && !processedResultRounds.has(roundKey(currentRound)))
          suspect(peerId, 'forged', 'lezárta a kört, pedig nem ő rajzol');
        return;
      }
      drawerSeenAt.set(peerId, Date.now());
      if(Number.isFinite(data.idx) && data.idx !== currentRound.idx) return;   // v3.62: a result of another drawing
      const type = data.type === 'correct' ? 'correct' : (data.type === 'pass' ? 'pass' : 'timeout');
      const clean = { type, word: cleanText(data.word, 60) };
      clean.wrong = {};   // v4.14
      if(isPlainObject(data.wrong)) Object.keys(data.wrong).slice(0, 40).forEach(k=>{
        const pid = cleanPeerId(k);
        if(meta && meta.playerNames[pid] && pid !== peerId) clean.wrong[pid] = clampNum(data.wrong[k], 0, 200, 0);
      });
      clean.offered = (Array.isArray(data.offered) ? data.offered : []).slice(0, 12).map(w=>cleanText(w, 60)).filter(Boolean);
      const maxMsAll = Math.max(1, Number(settings && settings.roundTime) || 1) * 1000;
      if(type === 'correct' && settings.guessMode === 'all'){
        // v2.89: every hit is checked and re-scored here, like the single one
        const seen = new Set();
        clean.hits = (Array.isArray(data.hits) ? data.hits : []).slice(0, 40).map(h=>{
          if(!isPlainObject(h)) return null;
          const pid = cleanPeerId(h.pid);
          if(!meta || !meta.playerNames[pid] || pid === peerId || seen.has(pid)) return null;
          seen.add(pid);
          return { pid, ms: clampNum(h.ms, 0, maxMsAll, maxMsAll) };
        }).filter(Boolean);
        if(!clean.hits.length) return;
        clean.hits.sort((a,b)=>a.ms-b.ms);
        clean.n = clampNum(data.n, clean.hits.length, 40, clean.hits.length);
        clean.correctPlayerId = clean.hits[0].pid;
        clean.correctPlayerName = displayNameFor(clean.hits[0].pid, '');
        clean.elapsedMs = clean.hits[0].ms;
        clean.pointsForGuesser = roundPoints(clean.elapsedMs / 1000);
        clean.drawMs = clampNum(data.drawMs, 0, maxMsAll, clean.elapsedMs);
        onRoundResolved(clean);
        return;
      }
      if(type === 'correct'){
        const pid = cleanPeerId(data.correctPlayerId);
        if(!meta || !meta.playerNames[pid]) return;        // a winner nobody knows
        if(pid === peerId) return;                         // audit: a rajzoló nem lehet a saját körének kitalálója
        clean.correctPlayerId = pid;
        clean.correctPlayerName = displayNameFor(pid, cleanText(data.correctPlayerName, 16));
        // v2.72: the points are NOT taken from the message — every device
        // recomputes them from the elapsed time with the same formula, so a
        // tampered result can give at most the normal maximum (100).
        const maxMs = Math.max(1, Number(settings && settings.roundTime) || 1) * 1000;
        clean.elapsedMs = clampNum(data.elapsedMs, 0, maxMs, maxMs);
        clean.pointsForGuesser = roundPoints(clean.elapsedMs / 1000);
        clean.drawMs = clampNum(data.drawMs, 0, maxMs, clean.elapsedMs);
      }
      onRoundResolved(clean);
    };
    scoreAction.onMessage = (data, {peerId})=>{
      // Everybody reports only their OWN total (the numbers themselves are
      // derived from the drawer's result message, which every device sees).
      // Writing into somebody else's score is refused.
      if(!isPlainObject(data) || !meta) return;
      const pid = cleanPeerId(data.playerId);
      if(pid !== peerId || !meta.playerNames[pid]) return;
      const total = clampNum(data.total, 0, 1e7, null);
      if(total === null) return;
      // v2.72: the total a player reports about themselves is only used to
      // heal a missed result message: it may not exceed what this device has
      // booked by more than one round's maximum (100 guessing + 100 drawing),
      // and a peer gets at most one such correction per round.
      const local = scores[pid] || 0;
      if(total === local) return;
      const rk = currentRound ? roundKey(currentRound) : 'none';
      // (only once this round is resolved here too, so a report racing ahead
      // of the result message can't get counted twice)
      if(currentRound && !processedResultRounds.has(rk)) return;
      // v3.18: nobody can guess AND draw in the same round, so one round is worth 100 at most
      if(total < local || total > local + 100 || scoreFixRound[pid] === rk) return;
      scoreFixRound[pid] = rk;
      scores[pid] = total;
      if(showingRoundEnd) renderScoreTable('roundend-scores', scoreRows());
      renderScoreboardWatch();
    };
    chatAction.onMessage = (data, {peerId})=>{
      const clean = sanitizeChatMessage(data, peerId);
      if(!clean){ if(isPlainObject(data) && data.type === 'voice' && typeof data.dataUrl === 'string' && data.dataUrl.length > MAX_VOICE_CHARS) suspect(peerId, 'bad-data', 'túl nagy hangüzenet'); return; }
      // v4.32: flood / repeat limits on the receiving side (the real protection)
      if(clean.type === 'voice'){
        if(!peerVoiceMsgGuard.check(peerId).ok){ suspect(peerId, 'voice-flood', 'percenként 4-nél több'); return; }
      } else {
        const lim = peerChatGuard.check(peerId, clean.text);
        if(!lim.ok){
          if(lim.reason === 'rate') suspect(peerId, 'chat-flood', '10 mp alatt 7-nél több');
          else noteDupDrop(peerId, 'chat-dup', cleanText(clean.text, 40));
          return;
        }
        // I am drawing and someone writes my word into the chat: the others may already have read it
        if(currentRound && currentRound.drawerId === selfId && currentRound.phase === 'drawing' && currentRound.word &&
           !processedResultRounds.has(roundKey(currentRound)) && squash(currentRound.word).length >= 3 &&
           squash(clean.text).includes(squash(currentRound.word))) suspect(peerId, 'spoiler', 'rajzolás közben');
      }
      typingPeers.delete(peerId);
      renderTypingIndicator();
      addChatMessage(clean, false, peerId);
    };
    chatReactAction.onMessage = (data, {peerId})=>{
      if(!data || typeof data !== 'object') return;
      const mid = cleanMsgId(data.mid);
      const emoji = String(data.emoji || '');
      // only known messages and only emojis from the fixed list are accepted
      if(!mid || !CHAT_QUICK_REACTIONS.includes(emoji) || !chatMsgIndex.has(mid)) return;
      if(!peerChatReactGuard.check(peerId).ok){ suspect(peerId, 'chatreact-flood', '10 mp alatt 12-nél több'); return; }   // v4.32
      const on = !!data.on;
      setChatReaction(mid, emoji, peerId, on);
      // someone reacted to MY message while the chat is closed: show it on the badge
      const entry = chatMsgIndex.get(mid);
      if(on && entry && entry.mine && document.getElementById('chat-panel').classList.contains('hidden')){
        chatUnread++; updateChatBadge();
      }
    };
    typingAction.onMessage = (data, {peerId})=>{
      if(!isPlainObject(data)) return;
      // the name shown is the one we already know for this peer, never the
      // one the message claims
      const known = (meta && meta.playerNames[peerId]) || lobbyPlayers[peerId] || spectators[peerId];
      if(!known) return;
      if(data.typing && typingPeers.size < 40){ typingPeers.set(peerId, cleanText(known, 16)); typingSeenAt.set(peerId, Date.now()); }
      else { typingPeers.delete(peerId); typingSeenAt.delete(peerId); }
      renderTypingIndicator();
    };
  }

  // =====================================================================
  // Presence — react to players leaving mid-game: announce it in chat,
  // hand the pencil to someone else if the drawer disappears, and end the
  // game automatically if everyone else is gone.
  // =====================================================================
  let activePlayerIds = new Set();
  let gameEnded = false;   // true from the final scoreboard until a rematch starts
  let hostPeerId = null;   // on guests: the room owner's peer id (learned from their hello)
  // v2.72: vote kick — any player may vote to remove someone; a majority of
  // the others is enough, and the room owner's device carries it out.
  let voteKickAction = null;
  let voteKicks = {};                 // target peerId -> Set of voter peerIds
  let votedOutIds = new Set();        // host only: players voted out of this room
  function roomHostId(){ return isHost ? selfId : hostPeerId; }
  function currentRoomPlayerIds(){
    if(meta) return Object.keys(meta.playerNames).filter(id=>activePlayerIds.has(id));
    return Object.keys(lobbyPlayers);
  }
  function roomNameOf(id){ return (meta && meta.playerNames[id]) || lobbyPlayers[id] || 'Valaki'; }
  function voteKickNeed(eligibleCount){ return Math.max(2, Math.floor(eligibleCount/2) + 1); }
  function tallyVoteKick(target){
    const players = currentRoomPlayerIds();
    if(!players.includes(target)){ delete voteKicks[target]; return; }
    const eligible = players.filter(id=>id !== target);
    const set = voteKicks[target] || new Set();
    const votes = [...set].filter(v=>eligible.includes(v)).length;
    const need = voteKickNeed(eligible.length);
    if(isHost && votes >= need && target !== selfId){
      votedOutIds.add(target);
      try{ kickAction.send({ reason:'voted' }, { target }); }catch(e){}
      enforceKick(target);
      reportKick(target, 'vote');
      const name = roomNameOf(target);
      delete voteKicks[target];
      if(!meta){ delete lobbyPlayers[target]; renderLobbyPlayers(); announceMyRoom(); }
      addSystemChatMessage(`🗳️ ${name} a többiek szavazata alapján kikerült a szobából.`);
      return votes;
    }
    return votes;
  }
  async function castVoteKick(target, confirmed){
    if(!voteKickAction || !target || target === selfId || target === roomHostId()) return;
    const players = currentRoomPlayerIds();
    if(!players.includes(target)) return;
    const eligible = players.filter(id=>id !== target);
    if(eligible.length < 2){ askInfo('Szavazásos kizáráshoz legalább 3 játékos kell a szobában.'); return; }
    const name = roomNameOf(target);
    const set = voteKicks[target] || (voteKicks[target] = new Set());
    if(set.has(selfId)){ askInfo(`Már szavaztál ${name} kizárására.`); return; }
    if(!confirmed && !(await askConfirm(`Szavazol ${name} kizárására?\n\nHa a többi játékos többsége (${voteKickNeed(eligible.length)} fő) is így szavaz, kikerül a szobából.`, { ok:'Szavazok' }))) return;
    sndClick();
    set.add(selfId);
    try{ voteKickAction.send({ target }); }catch(e){}
    const votes = tallyVoteKick(target);
    if(voteKicks[target]) addSystemChatMessage(`🗳️ Szavazás ${name} kizárásáról: ${votes}/${voteKickNeed(eligible.length)}`);
  }

  function pickNextActiveDrawer(currentIdx){
    const order = meta.turnOrder;
    for(let step=1; step<=order.length; step++){
      const pos = (currentIdx+step) % order.length;
      if(activePlayerIds.has(order[pos])) return { id: order[pos], borrowedPos: pos };
    }
    return { id: [...activePlayerIds][0], borrowedPos: null };
  }

  function handlePeerLeftGame(peerId){
    if(!meta || !activePlayerIds.has(peerId)) return;
    activePlayerIds.delete(peerId);
    typingPeers.delete(peerId);
    renderTypingIndicator();
    const name = meta.playerNames[peerId] || 'Valaki';
    addSystemChatMessage(`🔌 ${name} kilépett a játékból, vagy megszakadt a kapcsolata. (K06)`);
    renderRosters();

    // The game is already over (final scoreboard, or the rematch settings
    // screen): don't restart the "game ended" flow or yank the screen away —
    // just make sure the rematch controls reflect who is really still here.
    if(gameEnded){
      refreshRematchUI();
      return;
    }
    if(activePlayerIds.size <= 1){
      triggerAutoGameEnd();
      return;
    }
    if(showingRoundEnd && currentRound && processedResultRounds.has(roundKey(currentRound))){
      // The next drawer left while everyone was waiting for them to press
      // "Én jövök" — without this the game would wait for them forever.
      const nextIdx = currentRound.idx + 1;
      if(nextIdx < meta.turnOrder.length && meta.turnOrder[nextIdx] === peerId){
        const { id: newId, borrowedPos } = pickNextActiveDrawer(nextIdx);
        if(borrowedPos !== null && borrowedPos > nextIdx) meta.turnOrder.splice(borrowedPos, 1);
        meta.turnOrder[nextIdx] = newId;
        setupNextRoundControls(currentRound.idx);
      }
    }
    handOffAbandonedRound(peerId, name, 'left');
  }

  // The current round's drawer is gone (left, or came back with a reloaded
  // page that no longer knows the word): the next active player takes the
  // pencil with a new word. Runs on every device with the same inputs, so
  // everyone picks the same person.
  // v4.41: ONLY the room owner decides who takes over, and tells everyone.
  // Before, every device picked on its own — and when two devices saw the
  // drop differently (one as "left", the other as "reloaded"), two players
  // were told to draw the same round at once, each refusing the other's.
  const pendingHandoffs = new Map();   // round idx -> fallback timer (guests waiting for the owner's decision)
  function hostAlive(){
    return !!hostPeerId && hostPeerId !== selfId && (activePlayerIds.has(hostPeerId) || !!lobbyPlayers[hostPeerId]) && !peerLooksGone(hostPeerId);
  }
  function handOffAbandonedRound(goneId, name, why){
    if(!meta || gameEnded) return;
    if(currentRound && currentRound.drawerId === goneId && !processedResultRounds.has(roundKey(currentRound))){
      processedResultRounds.add(roundKey(currentRound));
      stopTicker();
      try{ clog('K11', `félbemaradt kör átadva — ${why === 'reload' ? 'a rajzoló oldala újratöltődött' : 'a rajzoló kilépett'}: ${name}`); }catch(e){}
      const idx = currentRound.idx;
      if(!isHost && hostAlive()){
        // a guest waits for the owner's decision (applyHostHandoff); if it never comes, it decides itself
        showHandoffNotice(why === 'reload'
          ? `🔄 ${escapeHtml(name)} oldala rajzolás közben újratöltődött.<br>⏳ Mindjárt kiderül, ki veszi át…`
          : `🔌 ${escapeHtml(name)} kilépett rajzolás közben.<br>⏳ Mindjárt kiderül, ki veszi át…`, 2200);
        clearTimeout(pendingHandoffs.get(idx));
        pendingHandoffs.set(idx, laterInRoom(()=>{
          pendingHandoffs.delete(idx);
          if(!meta || gameEnded || !currentRound || currentRound.idx !== idx || currentRound.drawerId !== goneId) return;
          if(hostAlive()){ requestResync('a szobanyitó nem jelezte, ki rajzol'); return; }
          decideHandoff(goneId, name, why, idx);
        }, 7000));
        return;
      }
      decideHandoff(goneId, name, why, idx);
    }
    hostSyncTurnOrder();
  }
  function decideHandoff(goneId, name, why, idx){
    {
      const { id: takeoverId, borrowedPos } = pickNextActiveDrawer(currentRound.idx);
      const takeoverName = meta.playerNames[takeoverId] || 'Valaki';
      // The takeover person is "spending" one of their own future turns to
      // cover this aborted round right now — so remove that future slot
      // from the schedule, otherwise they'd be asked to draw again later
      // for a turn they already effectively took. (Only safe to splice out
      // slots that come *after* the current round — the rare wraparound
      // case where borrowedPos is earlier is left alone rather than risk
      // shuffling rounds that already happened.)
      if(borrowedPos !== null && borrowedPos > currentRound.idx){
        meta.turnOrder.splice(borrowedPos, 1);
      }
      const HANDOFF_DELAY = 2200;
      showHandoffNotice(why === 'reload'
        ? `🔄 ${escapeHtml(name)} oldala rajzolás közben újratöltődött.<br>🎨 ${escapeHtml(takeoverName)} veszi át, új szóval folytatjuk!`
        : `🔌 ${escapeHtml(name)} kilépett rajzolás közben.<br>🎨 ${escapeHtml(takeoverName)} veszi át, új szóval folytatjuk!`, HANDOFF_DELAY);
      addSystemChatMessage(`🎨 ${takeoverName} veszi át a rajzolást — új szóval folytatjuk!`);
      if(isHost){ try{ turnSyncAction.send({ turnOrder: meta.turnOrder, handoff: { idx, gone: goneId, id: takeoverId, why: why === 'reload' ? 'reload' : 'left' } }); }catch(e){} }
      if(takeoverId === selfId){
        const takeoverIdx = currentRound.idx;
        // Guarded: if I leave the room (or the game moves on) during the
        // 2.2 s notice, this must not start a round in a room I'm no longer in.
        laterInRoom(()=>{
          if(!meta || gameEnded) return;
          if(!currentRound || currentRound.idx !== takeoverIdx) return;
          startRoundAsDrawer(takeoverIdx);
        }, HANDOFF_DELAY);
      }
    }
    hostSyncTurnOrder();
  }
  // GUEST: the owner's decision about a dropped drawer's round
  function applyHostHandoff(h){
    if(!meta || gameEnded || !isPlainObject(h)) return;
    const idx = clampNum(h.idx, 0, 500, -1), id = cleanPeerId(h.id), gone = cleanPeerId(h.gone);
    if(idx < 0 || !id || !meta.playerNames[id]) return;
    if(!currentRound || currentRound.idx !== idx) return;
    clearTimeout(pendingHandoffs.get(idx)); pendingHandoffs.delete(idx);
    const already = processedResultRounds.has(roundKey(currentRound));
    if(currentRound.drawerId === id) return;                       // already following the right drawer
    const mineWrong = currentRound.drawerId === selfId && id !== selfId;
    if(!already && !mineWrong && currentRound.drawerId !== gone) return;   // a different, live round — not ours to touch
    if(mineWrong){
      // my device picked me on its own (the owner's message was late): I step back
      clog('K11', `átadás: a szobanyitó szerint ${String(id).slice(0,5)} rajzol, nem én — visszalépek`);
      try{ stopTicker(); }catch(e){}
      try{ addSystemChatMessage('↩️ Mégsem te rajzolsz most — a szobanyitó másnak adta át a kört.'); }catch(e){}
    }
    processedResultRounds.add(roundKey(currentRound));
    const takeoverName = meta.playerNames[id] || 'Valaki';
    if(!mineWrong){
      showHandoffNotice(`🎨 ${escapeHtml(takeoverName)} veszi át a rajzolást, új szóval folytatjuk!`, 2200);
      addSystemChatMessage(`🎨 ${takeoverName} veszi át a rajzolást — új szóval folytatjuk!`);
    }
    // the takeover's round must be accepted as a takeover: the old drawer counts as gone here too
    if(gone && gone !== id && gone !== selfId) activePlayerIds.delete(gone);
    if(mineWrong) currentRound.drawerId = '__gone__';
    if(id === selfId){
      laterInRoom(()=>{
        if(!meta || gameEnded || !currentRound || currentRound.idx !== idx) return;
        startRoundAsDrawer(idx);
      }, 2200);
    }
  }

  function showHandoffNotice(html, durationMs){
    const el = document.getElementById('handoff-notice');
    document.getElementById('handoff-notice-text').innerHTML = html;
    el.classList.remove('hidden');
    setTimeout(()=>{ el.classList.add('hidden'); }, durationMs);   // always hide, even after leaving
  }

  // v4.27: the end-of-game badges, computed identically on every device
  function computeAwards(){
    const out = [];
    if(!meta) return out;
    const known = id=>!!meta.playerNames[id];
    if(gameStats.fastestGuess && known(gameStats.fastestGuess.playerId)){
      out.push({ key:'fast', title:'⚡ Leggyorsabb tippelő', ids:[gameStats.fastestGuess.playerId], note:`${(gameStats.fastestGuess.ms/1000).toFixed(1)} mp` });
    }
    const dr = Object.entries(gameStats.drawerPoints).filter(([id,pts])=>pts>0 && known(id)).sort((a,b)=>b[1]-a[1]);
    if(dr.length) out.push({ key:'draw', title:'🎨 Legjobb rajzoló', ids:[dr[0][0]], note:`${dr[0][1]} pont rajzolásból` });
    const top = (map, min)=>{
      const e = Object.entries(map||{}).filter(([id,v])=>known(id) && v >= min);
      if(!e.length) return null;
      const mx = Math.max(...e.map(x=>x[1]));
      return { ids: e.filter(x=>x[1] === mx).map(x=>x[0]), val: mx };
    };
    const st = top(gameStats.bestStreak, STREAK_SHOW);
    if(st) out.push({ key:'streak', title:'🔥 Leghosszabb sorozat', ids:st.ids, note:`${st.val} jó tipp egymás után` });
    const fh = top(gameStats.firstHits, 2);
    if(fh) out.push({ key:'first', title:'🥇 Villámkezű', ids:fh.ids, note:`${fh.val}× ő találta ki elsőként` });
    const flawless = Object.keys(gameStats.hits||{}).filter(id=>known(id) && gameStats.hits[id] >= 3 && !(gameStats.wrongs[id]||0));
    if(flawless.length && flawless.length <= 3) out.push({ key:'flawless', title:'🎯 Hibátlan tippelő', ids:flawless, note:'egyetlen rossz tipp nélkül' });
    const br = top(gameStats.wrongs, 3);
    if(br) out.push({ key:'brave', title:'🤪 Legbátrabb tippelő', ids:br.ids, note:`${br.val} tévedés — de legalább próbálkozott` });
    return out;
  }
  function renderGameStatsAwards(){
    const el = document.getElementById('gameend-awards');
    if(!el) return;
    el.innerHTML = computeAwards().map(a=>{
      const who = a.ids.slice(0,3).map(id=>`${nameDotHtml(id)}${escapeHtml(meta.playerNames[id])}`).join(' és ');
      return `<div class="award-chip"><span class="award-title">${a.title}</span>${who} (${a.note})</div>`;
    }).join('');
  }

  function triggerAutoGameEnd(){
    stopTicker();
    gameEnded = true;
    rematchYesVotes = new Set();
    const rows = scoreRows();
    showOnly(['screen-gameend']);
    document.getElementById('gameend-winner').textContent = 'Vége — a többi játékos kilépett.';
    renderScoreTable('gameend-scores', rows);
    renderGameStatsAwards();
    renderGallery();
    refreshRematchUI();
    sndTimeout();
  }

  // =====================================================================
  // Joining a game that is already running
  //
  // Every device keeps its own copy of the game state, so a newcomer needs a
  // full snapshot, and everybody else needs to learn about the newcomer in
  // exactly the same way. The room owner (host) is the single authority: it
  // checks the player limit, adds the player, re-plans the drawing turns that
  // are still to come, sends the snapshot to the newcomer and tells everyone
  // else. The turn order is sent as a whole list, so all devices agree.
  // =====================================================================
  let latestStrokes = [];       // last drawing received (kept even before the watch screen is up)
  let lastHintMask = null;      // last letter hint shown to me
  let lateJoinApplied = false;  // true once a snapshot of a running game has been applied
  let lateElapsedMs = 0;        // how much of the current round had already passed when I joined
  let pendingLateSnapshot = null; // a snapshot that arrived before we knew who the host is


  // ---- validators for whole game objects coming off the network ----------
  // v3.18: the room owner's own words — trimmed, deduplicated, capped
  function cleanCustomWords(raw){
    const list = Array.isArray(raw) ? raw : (typeof raw === 'string' ? raw.split(/[\n,;]+/) : []);
    const seen = new Set(), out = [];
    for(const w of list.slice(0, 600)){
      const t = cleanText(w, MAX_CUSTOM_WORD_LEN).replace(/\s+/g, ' ').trim();
      const k = t.toLocaleLowerCase('hu');
      if(t.length < 2 || seen.has(k)) continue;
      seen.add(k); out.push(t);
      if(out.length >= MAX_CUSTOM_WORDS) break;
    }
    return out;
  }
  // v3.25: the room's own words, each with the players who sent it in
  // ({ w, by:[peerId…] }). Plain strings from older versions have no author.
  function cleanCustomEntries(raw){
    const byKey = new Map();
    (Array.isArray(raw) ? raw : []).slice(0, 600).forEach(item=>{
      const w0 = isPlainObject(item) ? item.w : item;
      const w = cleanText(w0, MAX_CUSTOM_WORD_LEN).replace(/\s+/g, ' ').trim();
      if(w.length < 2) return;
      const k = squash(w);
      if(!k) return;
      const by = isPlainObject(item) && Array.isArray(item.by) ? item.by.slice(0, 20).map(cleanPeerId).filter(Boolean) : [];
      if(byKey.has(k)){ const e = byKey.get(k); by.forEach(id=>{ if(!e.by.includes(id)) e.by.push(id); }); }
      else if(byKey.size < MAX_CUSTOM_WORDS) byKey.set(k, { w, by });
    });
    return [...byKey.values()];
  }
  // v4.36 ---- team mode + drawing modes --------------------------------
  // Teams are stored by (normalised) player name, so they survive a
  // reconnect (which gives the player a new connection id). Scoring itself
  // is unchanged: a team's score is the sum of its members' points.
  const DRAW_MODES = { normal:{ label:'Hagyományos' }, fade:{ label:'👻 Eltűnő tinta', note:'A vonalak pár másodperc után eltűnnek — figyelj, amíg látszik!' },
    oneline:{ label:'➰ Egy vonal', note:'A rajzoló egyetlen vonalat húzhat, a ceruza felemelése nélkül.' } };
  function cleanDrawMode(v){ return (v === 'fade' || v === 'oneline') ? v : 'normal'; }
  function cleanTeams(t){
    const out = {};
    if(isPlainObject(t)) Object.keys(t).slice(0, 40).forEach(k=>{ const key = nameKey(cleanText(k, 16)); if(key && (t[k] === 0 || t[k] === 1)) out[key] = t[k]; });
    return out;
  }
  const TEAM_INFO = [{ name:'Piros', emoji:'🔴', cls:'team-a' }, { name:'Kék', emoji:'🔵', cls:'team-b' }];
  function teamsOn(){ return !!(meta && settings && settings.teamMode); }
  function teamOf(id){
    if(!teamsOn()) return -1;
    const k = nameKey(meta.playerNames[id] || '');
    const t = settings.teams && settings.teams[k];
    if(t === 0 || t === 1) return t;
    // someone who joined after the start: the same answer on every device
    let h = 0; for(let i = 0; i < k.length; i++) h = (h * 31 + k.charCodeAt(i)) >>> 0;
    return h % 2;
  }
  function teamScores(){
    const out = [0, 0];
    if(teamsOn()) Object.keys(meta.playerNames).forEach(id=>{ const t = teamOf(id); if(t >= 0) out[t] += scores[id] || 0; });
    return out;
  }
  // the host shuffles the players and deals them out alternately — the turn
  // order follows the same shuffle, so the teams take turns drawing
  function dealTeams(ids, nameOf){
    for(let i = ids.length - 1; i > 0; i--){ const j = Math.floor(Math.random() * (i + 1)); [ids[i], ids[j]] = [ids[j], ids[i]]; }
    const teams = {};
    ids.forEach((id, i)=>{ const k = nameKey(nameOf(id) || ''); if(k) teams[k] = i % 2; });
    return teams;
  }
  function announceGameMode(){
    if(!meta) return;
    const lines = [];
    if(teamsOn()){
      const mine = teamOf(selfId);
      const members = t => Object.keys(meta.playerNames).filter(id=>teamOf(id) === t).map(id=>meta.playerNames[id]).join(', ');
      try{ addSystemChatMessage(`👥 Csapatmód — 🔴 Piros: ${members(0) || '—'} · 🔵 Kék: ${members(1) || '—'}`); }catch(e){}
      if(mine >= 0 && !amSpectator) lines.push(`${TEAM_INFO[mine].emoji} ${TEAM_INFO[mine].name} csapat`);
      else lines.push('👥 Csapatmód');
    }
    const dm = DRAW_MODES[settings.drawMode];
    if(settings.drawMode !== 'normal' && dm){
      try{ addSystemChatMessage(`${dm.label} mód — ${dm.note}`); }catch(e){}
      lines.push(dm.label + ' mód');
    }
    if(lines.length){ try{ showFxBanner(lines[0], lines[1] || (teamsOn() ? (teamOf(selfId) >= 0 && !amSpectator ? 'Ebben a csapatban játszol' : 'Két csapat játszik egymás ellen') : '')); }catch(e){} }
  }
  function sanitizeSettings(st){
    const s = isPlainObject(st) ? st : {};
    const out = {
      difficulties: Array.isArray(s.difficulties) ? s.difficulties.filter(d=>d==='konnyu' || d==='kozepes' || d==='nehez') : [],
      totalRounds: clampNum(s.totalRounds, 1, 20, 2),
      roundTime: clampNum(s.roundTime, 10, 900, 60),
      maxPlayers: clampNum(s.maxPlayers, 0, 20, 0),
      hintsEnabled: s.hintsEnabled !== false,
      wordChoices: WORD_CHOICE_OPTIONS.includes(Number(s.wordChoices)) ? Number(s.wordChoices) : 3,
      wrongPenalty: WRONG_PENALTY_OPTIONS.includes(Number(s.wrongPenalty)) ? Number(s.wrongPenalty) : 1,
      guessMode: s.guessMode === 'all' ? 'all' : 'first',
      teamMode: s.teamMode === true,
      drawMode: cleanDrawMode(s.drawMode),
      teams: cleanTeams(s.teams),
      customWords: cleanCustomEntries(s.customWords),
      customOnly: s.customOnly === true && s.customOff !== true,
      customOff: s.customOff === true
    };
    if(out.difficulties.length === 0) out.difficulties = ['konnyu','kozepes'];
    return out;
  }
  // A game description is only accepted if it is complete and consistent:
  // known players, a turn order made up of those players, and me in it.
  function sanitizeMeta(m){
    if(!isPlainObject(m) || !isPlainObject(m.playerNames)) return null;
    const names = {};
    Object.entries(m.playerNames).slice(0,40).forEach(([id,n])=>{
      const cid = cleanPeerId(id);
      if(cid) names[cid] = cleanText(n || 'Valaki', 16) || 'Valaki';
    });
    if(!names[selfId]) return null;                  // this game isn't mine
    const order = (Array.isArray(m.turnOrder) ? m.turnOrder : [])
      .slice(0,200).map(cleanPeerId).filter(id=>names[id]);
    if(order.length === 0) return null;
    return { settings: sanitizeSettings(m.settings), started:true, turnOrder:order, playerNames:names };
  }
  // Drawing data: no NaN/Infinity, no absurd sizes or colours, hard caps on
  // how much geometry one message may contain.
  // Chat: unknown senders are ignored, the displayed name is the one we
  // already know for that peer, and sizes are capped.
  function sanitizeChatMessage(data, peerId){
    if(!isPlainObject(data)) return null;
    const known = (meta && meta.playerNames[peerId]) || lobbyPlayers[peerId];
    if(!known) return null;
    const now = Date.now();
    const out = {
      type: data.type === 'voice' ? 'voice' : 'text',
      id: cleanMsgId(data.id),
      name: cleanName(known),
      ts: clampNum(data.ts, now-86400000, now+86400000, now)
    };
    if(out.type === 'voice'){
      const url = typeof data.dataUrl === 'string' ? data.dataUrl : '';
      if(!url.startsWith('data:audio/') || url.length > MAX_VOICE_CHARS) return null;
      out.dataUrl = url;
    } else {
      out.text = cleanText(data.text, MAX_CHAT_CHARS);
      if(!out.text.trim()) return null;
    }
    if(isPlainObject(data.replyTo)){
      const rid = cleanMsgId(data.replyTo.id);
      if(rid) out.replyTo = { id:rid, name:cleanName(data.replyTo.name), snippet:cleanText(data.replyTo.snippet, 80) };
    }
    return out;
  }

  // Re-plans the turns that have not started yet, so the newcomer gets their
  // fair share. The current round and the next one are left alone (someone may
  // already be getting ready for it), and the total number of rounds never changes.
  // HOST: make sure nobody who is gone is scheduled for the next round or
  // any later one, then tell everybody the result.
  function hostSyncTurnOrder(){
    if(!isHost || !meta || gameEnded) return;
    const idx = currentRound ? currentRound.idx : -1;
    const nextIdx = idx + 1;
    const roundDone = !!currentRound && processedResultRounds.has(roundKey(currentRound));
    // v3.45: turns of players who are gone are removed, not reassigned —
    // so the remaining rounds get shorter instead of others drawing more
    if(meta.turnOrder.slice(nextIdx).some(id=>!activePlayerIds.has(id))) dropGoneFutureTurns(nextIdx);
    try{ if(turnSyncAction) turnSyncAction.send({ turnOrder: meta.turnOrder }); }catch(e){}
    if(showingRoundEnd && roundDone) setupNextRoundControls(idx);
  }
  // v3.26: "Kör 2 / 3 · 4. rajz" — a round is one drawing per player
  // v3.45: rounds are read from the turn order itself — a new round starts
  // when someone would draw for the second time. So when a player leaves and
  // their turns are dropped, the following rounds simply get shorter
  // (3 players -> 2 players = 2 drawings per round), on every device alike.
  let roundSegCache = { key:'', seg:null };
  function roundSegments(){
    if(!meta) return { of:[], start:[], len:[] };
    const key = meta.turnOrder.join(',');
    if(roundSegCache.key === key && roundSegCache.seg) return roundSegCache.seg;
    const of = [], start = [], len = [];
    let seen = new Set(), r = -1;
    meta.turnOrder.forEach((id, i)=>{
      if(r < 0 || seen.has(id)){ r++; seen = new Set(); start.push(i); len.push(0); }
      seen.add(id); of.push(r); len[r]++;
    });
    const seg = { of, start, len };
    roundSegCache = { key, seg };
    return seg;
  }
  function drawingsPerRound(idx){
    const sg = roundSegments();
    if(!sg.of.length) return 1;
    const i = Math.min(Math.max(0, idx == null ? (currentRound ? currentRound.idx : 0) : idx), sg.of.length - 1);
    return sg.len[sg.of[i]] || 1;
  }
  function drawingPosInRound(idx){
    const sg = roundSegments();
    const i = Math.min(Math.max(0, idx), sg.of.length - 1);
    return sg.of.length ? (i - sg.start[sg.of[i]] + 1) : 1;
  }
  function totalRoundCount(){ return Math.max(1, roundSegments().len.length); }
  function roundOfTurn(idx){
    const sg = roundSegments();
    if(!sg.of.length) return 1;
    return sg.of[Math.min(Math.max(0, idx), sg.of.length - 1)] + 1;
  }
  function roundLabel(idx){
    if(!meta) return '';
    const per = drawingsPerRound(idx);
    return `Kör ${roundOfTurn(idx)} / ${totalRoundCount()}` + (per > 1 ? ` · ${drawingPosInRound(idx)}/${per}. rajz` : '');
  }
  // HOST: drop every future turn of players who are gone (instead of handing
  // their turns to the others), and never let one person draw twice in a row.
  function dropGoneFutureTurns(fromIdx){
    const order = meta.turnOrder;
    const head = order.slice(0, fromIdx);
    let tail = order.slice(fromIdx).filter(id=>activePlayerIds.has(id));
    for(let i = 0; i < tail.length; i++){
      const prev = i === 0 ? head[head.length - 1] : tail[i-1];
      if(tail[i] === prev){
        const j = tail.findIndex((id, k)=>k > i && id !== prev);
        if(j > i){ const t = tail[i]; tail[i] = tail[j]; tail[j] = t; }
      }
    }
    meta.turnOrder = head.concat(tail);
  }
  function rebuildFutureTurns(){
    const order = meta.turnOrder;
    // v3.54: the next TWO drawings stay as they are — the next drawer may
    // already be choosing a word on their own device
    const start = (currentRound ? currentRound.idx : 0) + 3;
    if(start >= order.length) return;
    const cand = [...activePlayerIds];
    if(cand.length === 0) return;
    const joinRank = id => { const i = joinOrderIds.indexOf(id); return i < 0 ? 999 : i; };
    const counts = {}; cand.forEach(id=>{ counts[id] = 0; });
    for(let i=0; i<start && i<order.length; i++){
      if(counts[order[i]] !== undefined) counts[order[i]]++;
    }
    for(let i=start; i<order.length; i++){
      const prev = order[i-1];
      const sorted = cand.slice().sort((a,b)=> counts[a]-counts[b] || joinRank(a)-joinRank(b));
      const pick = sorted.find(id=>id !== prev) || sorted[0];
      order[i] = pick; counts[pick]++;
    }
  }

  function currentHintMask(){
    if(currentRound && currentRound.drawerId === selfId && hintSentInitial && currentRound.word){
      return computeHintMask(currentRound.word, hintRevealedCount);
    }
    return lastHintMask;
  }

  // v4.30: while I am the drawer and the drawing is not over, revealedWords also
  // holds the words I was offered — the secret one among them. They must not go
  // into a snapshot (any guest can ask for one with a resync request).
  function snapshotRevealedWords(resolved){
    if(!currentRound || resolved || currentRound.drawerId !== selfId) return revealedWords.slice(-700);
    const secret = new Set([currentRound.word].concat(
      (Array.isArray(currentRound.choices) ? currentRound.choices : []).map(c=>c && c.w),
      Array.isArray(currentRound.offeredWords) ? currentRound.offeredWords : []
    ).filter(Boolean).map(w=>squash(w)));
    return revealedWords.filter(w=>!secret.has(squash(w))).slice(-700);
  }
  function buildLateSnapshot(){
    const resolved = !!(currentRound && processedResultRounds.has(roundKey(currentRound)));
    const drawing = !!(currentRound && currentRound.phase === 'drawing' && !resolved);
    return {
      meta: { settings, turnOrder: meta.turnOrder, playerNames: meta.playerNames },
      active: [...activePlayerIds],
      scores,
      round: currentRound ? publicRound(currentRound) : null,   // never contains the secret word
      resolved,
      elapsedMs: (drawing && fdRoundStartAt) ? Math.max(0, Date.now() - fdRoundStartAt) : 0,
      hintMask: currentHintMask(),
      revealedWords: snapshotRevealedWords(resolved),
      offeredKeys: [...offeredKeySet].slice(-300),   // only what older versions announced (v4.30 announces none)
      gameStats,
      gameEnded
    };
  }

  // HOST: let one more player into the running game.
  // v3.35: the room owner keeps every player's name unique. Whoever had the
  // name first keeps it; a newcomer with the same name becomes "Name 2"
  // (3, 4…). A player who only reloaded the page (same name, the old copy no
  // longer connected) is NOT a clash — that is them coming back.
  // v3.84: an old copy that is still in the live list but clearly dead (said it
  // was closing, silent, no connection) is NOT a second person — a reload
  // used to get "Name 2" because the old link had not been noticed as dropped yet
  function peerLooksGone(id){
    const a = awayPeers.get(id);
    if(a && (a.why === 'lost' || a.why === 'closing')) return true;
    if(currentIsSilent && currentIsSilent(id)) return true;
    return goneOnMqtt.has(id) && Date.now() - goneOnMqtt.get(id) < 120000;
  }
  // host: new peer id -> { holder, orig } when it had to be renamed because of a name clash
  const nameClash = new Map();
  function uniqueNameFor(peerId, name){
    let livePeers = {};
    try{ livePeers = (room && room.getPeers && room.getPeers()) || {}; }catch(e){}
    const holderIds = new Set([selfId, ...Object.keys(lobbyPlayers)]);
    if(meta) Object.keys(meta.playerNames).forEach(id=>holderIds.add(id));
    Object.keys(spectators).forEach(id=>holderIds.add(id));
    const takenKeys = new Set();
    holderIds.forEach(id=>{
      if(id === peerId) return;
      const n = id === selfId ? myName : ((meta && meta.playerNames[id]) || lobbyPlayers[id] || spectators[id]);
      if(!n) return;
      if(id !== selfId){
        const live = (id in livePeers) && (!meta || activePlayerIds.has(id) || !!spectators[id]) &&
          !(goneOnMqtt.has(id) && Date.now() - goneOnMqtt.get(id) < 120000) && !peerLooksGone(id);
        if(!live) return;
      }
      takenKeys.add(nameKey(n));
    });
    if(!takenKeys.has(nameKey(name))) return name;
    const base = name.replace(/\s+\d+$/, '').trim() || name;
    for(let i = 2; i < 100; i++){
      const suf = ' ' + i;
      const cand = base.slice(0, 16 - suf.length).trim() + suf;
      if(!takenKeys.has(nameKey(cand))) return cand;
    }
    return name;
  }
  document.getElementById('join-as-spectator').addEventListener('change', e=>{
    joinAsSpectator = e.target.checked;
    try{ sndClick(); }catch(err){}
  });
  // v3.38: a spectator said hello — kept apart from the players, so the turn
  // order, scores, player limit, guess checks and host election never see them
  function handleSpectatorHello(data, peerId){
    const isNewSpec = !spectators[peerId];
    if(isNewSpec && isHost && votedOutIds.has(peerId)){ kickAction.send({ reason:'voted' }, { target:peerId }); return; }
    if(isNewSpec && isHost && Object.keys(spectators).length >= MAX_SPECTATORS){ kickAction.send({ reason:'full' }, { target:peerId }); return; }
    let nm = cleanName(data.name);
    if(isHost){
      const unique = uniqueNameFor(peerId, nm);
      if(unique !== nm){ nm = unique; try{ renameAction && renameAction.send({ name: unique }, { target: peerId }); }catch(e){} }
    }
    spectators[peerId] = nm;
    delete lobbyPlayers[peerId];
    if(typeof data.avatar === 'string' && SAFE_COLOR_RE.test(data.avatar)) playerAvatars[peerId] = data.avatar;
    if(isNewSpec){
      sndPlayerJoin();
      if(isHost) notifyRoomEvent(`👀 ${nm} nézőként belépett a szobába`, 'join-'+peerId);
      try{ addSystemChatMessage(`👀 ${nm} nézőként csatlakozott.`); }catch(e){}
      // a game is already running: the spectator gets the full picture, but no seat
      if(isHost && meta){ try{ lateSyncAction.send(buildLateSnapshot(), { target:peerId }); }catch(e){} }
    }
    if(!document.getElementById('screen-lobby').classList.contains('hidden')) renderLobbyPlayers();
    try{ renderSpectatorBadge(); }catch(e){}
  }
  function spectatorListHtml(){
    const ids = Object.keys(spectators);
    if(!ids.length) return '';
    return `<div class="spectator-row" aria-label="Nézők"><span class="spec-label">👀 Nézők:</span>` +
      ids.map(id=>`<span class="spec-chip${id===selfId?' me':''}">${escapeHtml(spectators[id])}${id===selfId?' (Te)':''}${
        isHost && id !== selfId ? `<button class="spec-kick" data-peer="${escapeHtml(id)}" title="Eltávolítás" aria-label="${escapeHtml(spectators[id])} eltávolítása">✕</button>` : ''}</span>`).join('') + `</div>`;
  }
  function renderSpectatorBadge(){
    const b = document.getElementById('spectator-badge');
    if(!b) return;
    const n = Object.keys(spectators).length;
    b.classList.toggle('hidden', !amSpectator && n === 0);
    b.textContent = amSpectator ? `👀 Nézőként követed a játékot${n > 1 ? ` · ${n} néző` : ''}` : `👀 ${n} néző`;
  }

  // v3.37: the rename is shown in a real dialog that has to be confirmed
  function showRenameNotice(oldName, newName){
    const ov = document.getElementById('rename-overlay');
    document.getElementById('rename-text').textContent = `Már van „${oldName}” nevű játékos a szobában, ezért hogy mindenki meg tudjon különböztetni titeket, automatikusan új nevet kaptál.`;
    document.getElementById('rename-old').textContent = oldName;
    document.getElementById('rename-new').textContent = newName;
    ov.classList.remove('hidden');
    try{ sndClick(); }catch(e){}
    setTimeout(()=>{ try{ document.getElementById('btn-rename-ok').focus(); }catch(e){} }, 50);
  }
  document.getElementById('weak-conn-close').addEventListener('click', hideWeakConn);
  document.getElementById('weak-conn-reload').addEventListener('click', ()=>{ try{ location.reload(); }catch(e){} });
  document.getElementById('btn-rename-ok').addEventListener('click', ()=>{
    document.getElementById('rename-overlay').classList.add('hidden');
  });
  document.getElementById('rename-overlay').addEventListener('keydown', e=>{
    if(e.key === 'Enter' || e.key === 'Escape'){ e.preventDefault(); document.getElementById('rename-overlay').classList.add('hidden'); }
  });
  // v3.35: on the guest — the owner said my name was taken in this room
  function applyHostRename(newName, quiet){
    if(!newName || newName === myName) return;
    const old = myName;
    myName = newName;              // only for this room; the saved name stays as typed
    try{ helloAction.send({ name: myName, isHost:false, avatar: myAvatarColor, spectator: amSpectator || undefined, dev: deviceId(), tok: banToken || undefined, tk: Account.ticket || undefined }); }catch(e){}
    if(quiet){ try{ addSystemChatMessage(`🔄 Visszakaptad a neved: ${myName}.`); }catch(e){} }   // v3.84: no "name taken" popup when it was only a reload
    else try{ showRenameNotice(old, myName); }catch(e){}
    try{ if(!document.getElementById('screen-lobby').classList.contains('hidden')) renderLobbyPlayers(); }catch(e){}
    try{ renderRosters(); }catch(e){}
  }

  function admitLateJoiner(peerId){
    if(!meta) return;
    const name = lobbyPlayers[peerId] || 'Valaki';
    // v2.52: a page reload gives the same person a brand-new network id.
    // If a player with the same name dropped out of this game, this is them
    // coming back: they keep their points and their place in the order
    // instead of appearing twice with the score split in two.
    const norm = n => String(n||'').trim().toLowerCase();
    // v3.04: a quick reload comes back while the old copy is still waiting
    // out its grace period (still "active"). A same-name player we have no
    // live connection with any more is that old copy, not a second person.
    let livePeers = {};
    try{ livePeers = (room && room.getPeers && room.getPeers()) || {}; }catch(e){}
    const replaces = Object.keys(meta.playerNames).find(id=>
      id !== peerId && id !== selfId && norm(meta.playerNames[id]) === norm(name) &&
      (!activePlayerIds.has(id) || !(id in livePeers) || peerLooksGone(id) || (goneOnMqtt.has(id) && Date.now() - goneOnMqtt.get(id) < 120000))) || null;
    if(replaces) clog('K12', `${name} visszatért új oldallal — a régi példánya (${String(replaces).slice(0,5)}) helyett`);
    if(replaces) mergeReturningPlayer(replaces, peerId);
    meta.playerNames[peerId] = name;
    activePlayerIds.add(peerId);
    if(scores[peerId] === undefined) scores[peerId] = 0;
    if(!gameEnded) rebuildFutureTurns();
    const info = { peerId, name, avatar: playerAvatars[peerId] || '', turnOrder: meta.turnOrder.slice(), replaces };
    lateJoinAction.send(info);                                    // everybody in the room
    lateSyncAction.send(buildLateSnapshot(), { target:peerId });  // the newcomer
    applyLateJoinInfo(info);                                      // and me
    // v3.04: the returning player was drawing this very round — their new
    // page doesn't know the word, so the round is handed on (the others do
    // the same in applyLateJoinInfo, from the same turn order)
    if(replaces) handOffAbandonedRound(replaces, name, 'reload');
    announceMyRoom();
  }

  function mergeReturningPlayer(oldId, newId){
    if(!meta || !meta.playerNames[oldId] || oldId === newId) return;
    scores[newId] = (scores[newId]||0) + (scores[oldId]||0);
    delete scores[oldId];
    if(settings && Array.isArray(settings.customWords)) settings.customWords.forEach(e=>{
      if(isPlainObject(e) && Array.isArray(e.by)) e.by = e.by.map(id=> id === oldId ? newId : id);
    });
    meta.turnOrder = meta.turnOrder.map(id=> id === oldId ? newId : id);
    if(gameStats.drawerPoints[oldId]){
      gameStats.drawerPoints[newId] = (gameStats.drawerPoints[newId]||0) + gameStats.drawerPoints[oldId];
      delete gameStats.drawerPoints[oldId];
    }
    if(gameStats.fastestGuess && gameStats.fastestGuess.playerId === oldId) gameStats.fastestGuess.playerId = newId;
    GS_COUNT_KEYS.forEach(k=>{
      const m = gameStats[k]; if(!m || m[oldId] === undefined) return;
      m[newId] = (k === 'streak' || k === 'bestStreak') ? Math.max(m[newId]||0, m[oldId]) : (m[newId]||0) + m[oldId];
      delete m[oldId];
    });
    if(playerAvatars[oldId] && !playerAvatars[newId]) playerAvatars[newId] = playerAvatars[oldId];
    const j = joinOrderIds.indexOf(oldId);
    if(j >= 0) joinOrderIds[j] = newId;
    activePlayerIds.delete(oldId);
    delete meta.playerNames[oldId];
  }

  // HOST: oldId's connection dropped and a same-name player is connected —
  // a page reload. Announce it like a returning player (applyLateJoinInfo
  // merges it everywhere and hands on the round if they were drawing).
  function hostReplaceReloadedPlayer(oldId){
    if(!isHost || !meta || gameEnded || !meta.playerNames[oldId]) return false;
    let live = {};
    try{ live = (room && room.getPeers && room.getPeers()) || {}; }catch(e){}
    const norm = n => String(n||'').trim().toLowerCase();
    const name = meta.playerNames[oldId];
    const twin = Object.keys(meta.playerNames).find(id=>
      id !== oldId && id !== selfId && activePlayerIds.has(id) && (id in live) &&
      (norm(meta.playerNames[id]) === norm(name) || (nameClash.get(id) && nameClash.get(id).holder === oldId)));
    if(!twin) return false;
    clog('K12', `${name} visszatért új oldallal — a régi példánya (${String(oldId).slice(0,5)}) helyett`);
    mergeReturningPlayer(oldId, twin);
    if(norm(meta.playerNames[twin]) !== norm(name)){            // v3.84: it had been renamed to "Name 2" — it gets its own name back
      meta.playerNames[twin] = name;
      if(lobbyPlayers[twin]) lobbyPlayers[twin] = name;
      try{ renameAction && renameAction.send({ name, quiet:true }, { target: twin }); }catch(e){}
    }
    nameClash.delete(twin);
    if(!gameEnded) rebuildFutureTurns();
    const info = { peerId: twin, name, avatar: playerAvatars[twin] || '', turnOrder: meta.turnOrder.slice(), replaces: oldId };
    try{ lateJoinAction.send(info); }catch(e){}
    addSystemChatMessage(`🔄 ${name} visszatért a játékba — a pontjai megmaradtak.`);
    renderRosters();
    handOffAbandonedRound(oldId, name, 'reload');
    announceMyRoom();
    return true;
  }
  // EVERYONE already in the game: a player has been added by the host.
  function applyLateJoinInfo(info){
    if(!meta) return;
    const id = cleanPeerId(info.peerId);
    if(!id || id === selfId && !isHost) return;    // the newcomer learns everything from the snapshot
    const name = cleanText(info.name || 'Valaki', 16) || 'Valaki';
    const oldId = info.replaces ? cleanPeerId(info.replaces) : null;
    // the host decides who is returning (it may be an old copy that still
    // looked active here, waiting out its grace period)
    const returning = !!(oldId && meta.playerNames[oldId] && oldId !== selfId && !isHost);
    if(returning) mergeReturningPlayer(oldId, id);
    const isNewToGame = !meta.playerNames[id] && !returning;
    if(returning && id !== selfId) addSystemChatMessage(`🔄 ${name} visszatért a játékba — a pontjai megmaradtak.`);
    meta.playerNames[id] = name;
    activePlayerIds.add(id);
    if(scores[id] === undefined) scores[id] = 0;
    if(typeof info.avatar === 'string' && SAFE_COLOR_RE.test(info.avatar)) playerAvatars[id] = info.avatar;
    if(Array.isArray(info.turnOrder)){
      const order = info.turnOrder.slice(0,200).map(cleanPeerId);
      if(order.length && order.every(x=>meta.playerNames[x])) meta.turnOrder = order;
    }
    if(showingRoundEnd && currentRound && processedResultRounds.has(roundKey(currentRound))){
      try{ setupNextRoundControls(currentRound.idx); }catch(e){}
    }
    // the same announcement can legitimately arrive twice (host re-send):
    // only say it out loud the first time
    if(id !== selfId && isNewToGame) addSystemChatMessage(`🟢 ${name} csatlakozott a játékhoz.`);
    renderRosters();
    if(returning && id !== selfId) handOffAbandonedRound(oldId, name, 'reload');
    if(gameEnded){
      renderScoreTable('gameend-scores', scoreRows());
      refreshRematchUI();
    }
    // the drawer re-sends the drawing so far, so the newcomer doesn't see a blank page
    if(id !== selfId && currentRound && currentRound.drawerId === selfId && currentRound.phase === 'drawing' &&
       !processedResultRounds.has(roundKey(currentRound))){
      laterInRoom(()=>{
        try{
          if(!strokeAction) return;
          strokeAction.send(fdFullPayload(), { target:id });
        }catch(e){}
      }, 800);
    }
  }

  function showLateWaiting(text){
    showOnly(['screen-watch']);
    document.getElementById('watch-round-indicator').textContent =
      currentRound ? roundLabel(currentRound.idx) : '';
    document.getElementById('watch-hint-chip').classList.add('hidden');
    document.getElementById('watch-waiting').classList.remove('hidden');
    document.getElementById('watch-live').classList.add('hidden');
    document.getElementById('watch-timer').classList.add('hidden');
    document.getElementById('watch-waiting-text').textContent = text;
    renderScoreboardWatch();
  }

  // NEWCOMER: take over the game state the host sent, and step into the game.
  let quietLateSnapshot = false;
  function applyLateSnapshot(snap){
    // Idempotent on purpose: a snapshot that arrives twice (resend, or a
    // buffered one applied after the host's hello) must not wipe the state
    // that has already been applied and start the round over.
    if(lateJoinApplied) return;
    const clean = sanitizeMeta(snap.meta);
    if(!clean) return;                               // not addressed to me / unusable
    const names = clean.playerNames;
    const newSettings = clean.settings;

    stopTicker();
    meta = clean;
    settings = newSettings;
    scores = {};
    Object.entries(snap.scores || {}).forEach(([id,v])=>{ if(names[cleanPeerId(id)]) scores[cleanPeerId(id)] = clampNum(v, 0, 1e6, 0); });
    Object.keys(names).forEach(id=>{ if(scores[id] === undefined) scores[id] = 0; });
    activePlayerIds = new Set((Array.isArray(snap.active) ? snap.active : []).map(cleanPeerId).filter(id=>names[id]));
    if(!amSpectator) activePlayerIds.add(selfId);
    gameEnded = !!snap.gameEnded;
    if(!quietLateSnapshot){ revealedWords = []; offeredKeySet = new Set(); }
    noteOfferedKeys((Array.isArray(snap.offeredKeys) ? snap.offeredKeys : []).slice(0, 300));
    noteUsedWords((Array.isArray(snap.revealedWords) ? snap.revealedWords : []).slice(-700));   // v3.62: merged on a resync
    const gs = snap.gameStats || {};
    gameStats = newGameStats();
    if(gs.fastestGuess && typeof gs.fastestGuess === 'object' && names[cleanPeerId(gs.fastestGuess.playerId)]){
      gameStats.fastestGuess = { playerId:cleanPeerId(gs.fastestGuess.playerId), ms:clampNum(gs.fastestGuess.ms, 0, 1e7, 0) };
    }
    Object.entries(gs.drawerPoints || {}).forEach(([id,v])=>{ if(names[cleanPeerId(id)]) gameStats.drawerPoints[cleanPeerId(id)] = clampNum(v, 0, 1e6, 0); });
    GS_COUNT_KEYS.forEach(k=>{
      Object.entries(isPlainObject(gs[k]) ? gs[k] : {}).forEach(([id,v])=>{ const c = cleanPeerId(id); if(names[c]) gameStats[k][c] = clampNum(v, 0, 1000, 0); });
    });
    processedResultRounds = new Set();
    lateJoinApplied = true;
    pendingLateSnapshot = null;
    showingRoundEnd = false;
    hintRevealedCount = 0;
    lastHintMask = null;
    if(!quietLateSnapshot) addSystemChatMessage(amSpectator ? '👀 Nézőként csatlakoztál a futó játékhoz.' : '🎮 Menet közben csatlakoztál a játékhoz.');

    if(gameEnded){
      renderGameEnd(scoreRows(), true);
      return;
    }
    const r = snap.round;
    if(!r || typeof r !== 'object'){
      currentRound = null;
      showOnly(['screen-watch']);
      document.getElementById('watch-round-indicator').textContent = '';
      document.getElementById('watch-waiting').classList.remove('hidden');
      document.getElementById('watch-live').classList.add('hidden');
      document.getElementById('watch-timer').classList.add('hidden');
      document.getElementById('watch-waiting-text').textContent = 'Csatlakoztál a játékhoz — mindjárt kezdődik a kör!';
      renderScoreboardWatch();
      return;
    }
    const rd = {
      idx: clampNum(r.idx, 0, 500, 0),
      drawerId: cleanPeerId(r.drawerId),
      drawerName: cleanText(names[cleanPeerId(r.drawerId)] || r.drawerName || 'Valaki', 16),
      tier: TIER_INFO[r.tier] ? r.tier : 'konnyu',
      phase: r.phase === 'drawing' ? 'drawing' : 'prepare',
      roundStartAt: null,
      canvasAspect: clampNum(r.canvasAspect, 0.2, 5, 900/500)
    };
    if(!names[rd.drawerId] || rd.drawerId === selfId){
      // a round whose drawer nobody knows (or "me", which is impossible for
      // a newcomer): wait for the next round announcement instead
      currentRound = null;
      showLateWaiting('Csatlakoztál a játékhoz — mindjárt kezdődik a kör!');
      return;
    }
    currentRound = rd;
    if(snap.resolved){
      processedResultRounds.add(roundKey(rd));
      // v3.54: if the next drawing is mine, I get the "Én jövök" button —
      // otherwise everybody would wait for me while I wait for them
      if(meta.turnOrder[rd.idx + 1] === selfId){
        showOnly(['screen-roundend']);
        showingRoundEnd = true;
        const banner = document.getElementById('roundend-banner');
        banner.textContent = '🎨 Te jössz a következő rajzzal!';
        banner.className = 'result-banner win';
        document.getElementById('roundend-word').innerHTML = '';
        renderScoreTable('roundend-scores', scoreRows());
        setupNextRoundControls(rd.idx);
        return;
      }
      showLateWaiting('Ez a kör éppen véget ért — mindjárt jön a következő!');
      return;
    }
    // A round that has already run out of time must not restart the clock
    // for the newcomer: cap the elapsed time at the round length.
    lateElapsedMs = Math.min(clampNum(snap.elapsedMs, 0, 1e7, 0), settings.roundTime*1000);
    enterWatching(rd.idx, rd);
    if(typeof snap.hintMask === 'string' && snap.hintMask) showHint(cleanText(snap.hintMask, 120));
    if(rd.phase === 'drawing' && latestStrokes.length && watchCtx) watchRedraw(latestStrokes);
  }

  // Forgets the previous room's action handles. They belong to a room we
  // have left, so sending on them is pointless (and can throw).
  function clearRoomActions(){
    helloAction = settingsAction = roundAction = strokeAction = guessAction = feedAction =
      resultAction = scoreAction = chatAction = typingAction = kickAction = hintAction =
      reactionAction = byeAction = chatReactAction = guessReactAction = kickReqAction = lateJoinAction = lateSyncAction =
      rematchVoteAction = turnSyncAction = closeMarkAction = voteKickAction = null;
      cwordsAction = null; lobbyCustom = {}; wflagAction = null;
      { const lw = document.getElementById('lobby-words-input'); if(lw){ lw.value = ''; try{ updateMyWordsCount(); }catch(e){} } }
      const ws = document.getElementById('lobby-words-summary'); if(ws) ws.textContent = '';
  }

  // v4.11: which network THIS room uses ('srv' = own game server, 'p2p' =
  // direct/hybrid). Fixed when the room is created or joined, and every
  // reconnect of the same room uses the same one. It used to be re-decided on
  // every call from the server's state at that moment, so a host and a guest
  // (or a reconnect) could end up on two different networks that never meet.
  let currentRoomMode = null;
  function connect(code, opts){
    const expectPeer = opts && opts.expectPeer;
    const timeoutMs = (opts && opts.timeoutMs) || 7000;
    return new Promise((resolve, reject)=>{
      try{
        // Every attempt is its own "generation": callbacks left over from an
        // earlier attempt or an earlier room can no longer do anything.
        roomGeneration++;
        if(room){
          // v2.97: a failed join attempt says goodbye, so another guest it
          // did reach doesn't keep showing it as a ghost player
          if(expectPeer){ try{ if(byeAction) byeAction.send({}); }catch(e){} }
          try{ if(typeof room.leave === 'function') room.leave(); }catch(e){}
          room = null;
        }
        clearRoomActions();
        pendingLateSnapshot = null;
        if(expectPeer){
          // v2.97: a fresh attempt starts from nobody
          hostPeerId = null;
          Object.keys(lobbyPlayers).forEach(id=>{ if(id !== selfId) delete lobbyPlayers[id]; });
          Object.keys(spectators).forEach(id=>{ if(id !== selfId) delete spectators[id]; });
          joinOrderIds = [selfId];
        }
        setConnStatus('connecting', 'Kapcsolódás a hálózathoz…');
        const viaSrv = (opts && opts.mode) ? opts.mode === 'srv' : SRV.up;   // v4.00: saját szerver, ha elérhető
        currentRoomMode = viaSrv ? 'srv' : 'p2p';
        clog('J01', `szoba ${code}: ${expectPeer ? 'belépés vendégként' : (meta ? 'újrakapcsolódás játék közben' : 'szobanyitóként')} · hálózat: ${viaSrv ? 'saját szerver' : ROOM_NET} · TURN: ${turnIceServers.length ? 'van' : 'nincs'}`);
        room = viaSrv ? makeServerRoom(code) : makeHybridRoom(roomJoin(ROOM_NET === 'mqtt' ? MQTT_CFG : TRYSTERO_CFG, code, {
          handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS,
          onJoinError: (d)=>{
            roomConnErrors++;
            noteConnError('szoba', d);
            try{ console.warn('[PIC-ASS-O] room connection problem:', d && d.error); }catch(e){}
          }
        }), code);
        setupActions();
        // v2.77: a guest is only "connected" once somebody actually answered
        if(expectPeer) setConnStatus('connecting', 'Keresem a szobát…');
        else setConnStatus(null, 'Kapcsolódva a szobához');
        document.getElementById('chat-toggle-btn').classList.remove('hidden');
        document.getElementById('reaction-toggle-btn').classList.remove('hidden');
        if(!expectPeer){
          resolve({ metPeer:false });
          return;
        }
        // Guests joining an existing room shouldn't just trust that the code
        // was valid — wait to actually see the host (or another player)
        // show up on THIS room's own connection before declaring success.
        // This is deliberately independent of the room-directory connection,
        // so a flaky/blocked directory (some mobile browsers restrict the
        // WebSocket relays used for peer discovery) can't by itself prevent
        // a perfectly good direct join.
        // v2.97: "in" means connected to the HOST. Meeting another guest
        // first is fine, but it doesn't count: a guest who only reached
        // another guest used to be let into the lobby while the host never
        // saw them (and never would), so the attempt stopped too early.
        let settled = false, metOther = false;
        const gen = roomGeneration;
        const timer = setTimeout(()=>{
          if(settled) return;
          settled = true;
          clearInterval(hostCheck);
          resolve({ metPeer:false, metOther });
        }, Math.max(1000, timeoutMs));
        const hostCheck = setInterval(()=>{
          if(settled || gen !== roomGeneration){ clearInterval(hostCheck); return; }
          if(hostPeerId && lobbyPlayers[hostPeerId] !== undefined){
            settled = true;
            clearTimeout(timer); clearInterval(hostCheck);
            setConnStatus(null, 'Kapcsolódva a szobához');
            resolve({ metPeer:true, metOther:true });
          }
        }, 250);
        const priorOnPeerJoin = room.onPeerJoin;
        room.onPeerJoin = (peerId)=>{
          if(priorOnPeerJoin) priorOnPeerJoin(peerId);
          metOther = true;
        };
      }catch(e){
        reject(e);
      }
    });
  }

  // =====================================================================
  // Room directory — an always-on, tiny "who is hosting what" channel, so the
  // home screen can list open public rooms live (no backend involved).
  //
  // It is deliberately redundant, because a single peer-to-peer channel can
  // fail for reasons outside our control (blocked relays on a mobile network,
  // a router that won't loop traffic back inside the LAN, ...):
  //   1. Trystero over Nostr relays   — the main path
  //   2. Trystero over BitTorrent trackers — an independent second network
  //   3. BroadcastChannel             — instant, for tabs of the same browser
  // Hosts re-announce their room every few seconds, and a listed room simply
  // expires if it stops being announced, so a lost message can't leave a room
  // missing (or a dead one lingering) for long.
  // =====================================================================

  // A closed room must never broadcast its real code (the code IS the network
  // room id, so anyone who saw it could just walk in). Instead it announces a
  // one-way fingerprint of the code: enough to check "is this the right code?"
  // on the join screen, but not to read the code back. PBKDF2 makes brute
  // forcing the short code from the fingerprint deliberately slow.
  // Honest limitation: a room code is 5 characters from a 32-character
  // alphabet, i.e. about 33 million possibilities. The fingerprint makes
  // guessing the code from a listing SLOW, it does not make it impossible —
  // an offline brute force with enough hardware stays feasible. Treat a
  // closed room as "not casually findable", not as secret.
  // Scheme letter = which parameters were used, so devices running
  // different versions can still verify each other's rooms:
  //   p: = 20 000 PBKDF2 iterations (up to v2.35)
  //   q: = 150 000 PBKDF2 iterations (from v2.36)
  //   f: = plain hash fallback where WebCrypto is unavailable
  //   s: = 150 000 iterations with a RANDOM salt per room (from v4.33), written
  //        into the fingerprint itself ("s:" + 8 hex salt + 16 hex bits). With
  //        the old fixed salt every possible code could be hashed ONCE and then
  //        every closed room in the list looked up at once; now each room
  //        would need its own full search.
  const FP_ITERATIONS = { p:20000, q:150000, s:150000 };
  const FP_DEFAULT_SCHEME = 's';
  async function roomFingerprint(code, scheme, announced){
    const which = FP_ITERATIONS[scheme] ? scheme : FP_DEFAULT_SCHEME;
    let salt = 'picasso-room-dir-v1', saltHex = '';
    if(which === 's'){
      saltHex = (typeof announced === 'string' && /^s:[0-9a-f]{8}/.test(announced)) ? announced.slice(2, 10)
        : Array.from(crypto.getRandomValues(new Uint8Array(4)), b=>b.toString(16).padStart(2,'0')).join('');
      salt = 'picasso-room-dir-v2|' + saltHex;
    }
    try{
      if(window.crypto && crypto.subtle){
        const enc = new TextEncoder();
        const key = await crypto.subtle.importKey('raw', enc.encode(code), 'PBKDF2', false, ['deriveBits']);
        const bits = await crypto.subtle.deriveBits({ name:'PBKDF2', salt:enc.encode(salt), iterations:FP_ITERATIONS[which], hash:'SHA-256' }, key, 64);
        return which + ':' + saltHex + [...new Uint8Array(bits)].map(b=>b.toString(16).padStart(2,'0')).join('');
      }
    }catch(e){}
    // Fallback for very old / non-secure contexts (no WebCrypto) — a plain hash.
    let h1 = 0x811c9dc5, h2 = 0x9747b28c;
    const str = salt + code;
    for(let i=0;i<str.length;i++){
      h1 = Math.imul(h1 ^ str.charCodeAt(i), 16777619) >>> 0;
      h2 = Math.imul(h2 ^ str.charCodeAt(i), 2246822519) >>> 0;
    }
    return 'f:' + h1.toString(16).padStart(8,'0') + h2.toString(16).padStart(8,'0');
  }

  function directoryBroadcast(msg){
    // v4.00: szerver módban a szoba csak a szerveren (és a többi fülön) jelenik meg,
    // így régi, P2P-s eszközök nem próbálnak olyan szobába lépni, amit nem érnek el
    if(SRV.up){
      if(room && room.viaServer && typeof room.whenJoined === 'function' && !msg.removed){
        room.whenJoined().then(()=>SRV.send({ t:'dir', d: msg }));
      } else SRV.send({ t:'dir', d: msg });
      try{ if(dirChannel) dirChannel.postMessage(Object.assign({}, msg, { srv:1 })); }catch(e){}
      return;
    }
    try{ dirqPublish({ t:'ann', d: msg }); }catch(e){}
    dirTransports.forEach(t=>{ try{ t.action.send(msg); }catch(e){} });
    try{ if(dirChannel) dirChannel.postMessage(msg); }catch(e){}
  }
  // What the room announces about itself. Once the game has started the room
  // stays in the list (marked as "in progress"), and the player count is the
  // number of players actually in the game, so the limit can be checked.
  function roomAnnouncement(){
    return {
      ...myHostedRoomAnnouncement,
      players: meta ? activePlayerIds.size : Object.keys(lobbyPlayers).length,
      max: settings.maxPlayers,
      inGame: !!meta && !gameEnded,
      regOnly: roomRegOnly || undefined
    };
  }
  function announceMyRoom(){
    if(!myHostedRoomAnnouncement) return;
    directoryBroadcast(roomAnnouncement());
  }
  function withdrawMyRoom(){
    if(myHostedRoomAnnouncement){
      directoryBroadcast({ code: myHostedRoomAnnouncement.code, id: myHostedRoomAnnouncement.id, removed: true });
    }
    myHostedRoomAnnouncement = null;
  }

  // Room announcements come from anyone on the public directory channel, so
  // every field is clamped and the number of listed rooms is capped. (A
  // hostile peer can still announce a room that does not exist — that is
  // inherent to a directory with no server; the only real check is that
  // joining it simply won't work.)
  function handleDirectoryMessage(data){
    if(!isPlainObject(data)) return;
    // v4.00: a szerveres és a P2P-s szobák nem keverednek (egymást nem érnék el)
    if(!data.removed && !!data.srv !== !!SRV.up) return;
    // public rooms are keyed by their code, closed rooms by the code's fingerprint
    const key = cleanText(data.code || data.id || '', 40);
    if(!key || /[<>]/.test(key)) return;
    if(data.removed){
      if(knownRooms.delete(key)) renderRoomList();
      return;
    }
    if(!data.name || typeof data.name !== 'string') return;
    const isPrivate = !data.code;
    const isNewRoom = !knownRooms.has(key);
    if(isNewRoom && knownRooms.size >= MAX_KNOWN_ROOMS) return;
    knownRooms.set(key, {
      key,
      code: isPrivate ? '' : key,
      fp: isPrivate ? key : '',
      isPrivate,
      name: cleanText(data.name, 60),
      hostName: cleanText(data.hostName, 20),
      verified: data.verified === true && dirFromServer,
      regOnly: data.regOnly === true,   // v4.40: a szerver igazolta, hogy a szobanyitó regisztrált játékos
      players: clampNum(data.players, 0, 999, 0),
      max: clampNum(data.max, 0, 999, 0),
      inGame: !!data.inGame,
      lastSeen: Date.now()
    });
    if(isNewRoom) sndPlayerJoin();
    renderRoomList();
  }

  function pruneKnownRooms(){
    const now = Date.now();
    let changed = false;
    for(const [code, info] of knownRooms){
      if(now - info.lastSeen > DIR_TTL_MS){ knownRooms.delete(code); changed = true; }
    }
    if(changed) renderRoomList();
  }

  // v2.54: warn phone users whose browser is known to break the P2P links.
  // Seen in practice: Messenger's in-app browser got as far as swapping
  // connection offers and then failed; Samsung Internet's built-in tracker
  // blocking found nobody at all. Chrome / Safari worked on the same phones.
  (function browserWarning(){
    const ua = navigator.userAgent || '';
    const isAndroid = /Android/i.test(ua);
    const isIOS = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if(!isAndroid && !isIOS) return;
    let app = null;
    if(/FBAN|FBAV|FB_IAB|FB4A|FBIOS|MessengerForiOS|Orca-Android/i.test(ua)) app = /Messenger|Orca/i.test(ua) ? 'Messenger' : 'Facebook vagy Messenger';
    else if(/Instagram/i.test(ua)) app = 'Instagram';
    else if(/MicroMessenger/i.test(ua)) app = 'WeChat';
    else if(/\bLine\//i.test(ua)) app = 'LINE';
    else if(/TikTok|musical_ly|BytedanceWebview/i.test(ua)) app = 'TikTok';
    else if(/Snapchat/i.test(ua)) app = 'Snapchat';
    else if(/; wv\)/.test(ua) && isAndroid) app = 'egy alkalmazás beépített';
    const samsung = !app && /SamsungBrowser/i.test(ua);
    if(!app && !samsung) return;
    const box = document.getElementById('browser-warning');
    const home = isIOS ? 'Safari' : 'Chrome';
    document.getElementById('bw-title').textContent = app
      ? `Most ${app === 'egy alkalmazás beépített' ? 'egy alkalmazás beépített' : 'a ' + app + ' beépített'} böngészőjében vagy`
      : 'A Samsung böngésző nem ajánlott ehhez a játékhoz';
    document.getElementById('bw-text').textContent = app
      ? `Ebben a játékosok gyakran nem tudnak kapcsolódni egymáshoz. Nyisd meg a játékot ${home}-ban${isIOS ? ' (jobb alsó vagy felső sarokban: ⋯ / iránytű ikon → Megnyitás a böngészőben)' : ''}.`
      : 'A Samsung Internet beépített követésvédelme miatt a játék gyakran nem találja a többieket. Használj ajánlott böngészőt: nyisd meg a játékot Chrome-ban.';
    const chromeBtn = document.getElementById('bw-open-chrome');
    if(isAndroid){
      chromeBtn.addEventListener('click', ()=>{
        const u = location.href.replace(/^https?:\/\//, '');
        location.href = `intent://${u}#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=${encodeURIComponent(location.href)};end`;
      });
    } else chromeBtn.classList.add('hidden');
    document.getElementById('bw-copy').addEventListener('click', async (e)=>{
      const btn = e.currentTarget;
      try{ await navigator.clipboard.writeText(location.href); btn.textContent = '✅ Kimásolva — illeszd be a böngészőbe'; }
      catch(err){ prompt('Másold ki ezt a linket, és nyisd meg a böngészőben:', location.href); }
    });
    box.classList.remove('hidden');
    // v2.72: besides the banner on the home screen, a one-off pop-up on
    // every screen — people arriving from a Messenger link or a QR code often
    // never scroll to the banner.
    const recommended = isIOS ? 'Safari' : 'Chrome';
    const modal = document.getElementById('bw-modal');
    document.getElementById('bw-modal-text').textContent = (app
      ? `Úgy látom, ${app === 'egy alkalmazás beépített' ? 'egy alkalmazás beépített' : 'a ' + app + ' beépített'} böngészőjében nyitottad meg a játékot. Ebben a többiek gyakran nem látnak téged, és te sem őket. `
      : 'Úgy látom, a Samsung Internet böngészőt használod. Ebben a játék gyakran nem találja a többi játékost. ')
      + `A legjobb élményhez nyisd meg ajánlott böngészőben: ${isIOS ? 'iPhone-on a Safariban (⋯ vagy iránytű ikon → Megnyitás a böngészőben)' : 'telefonon a Chrome-ban'}.`;
    const mChrome = document.getElementById('bw-modal-chrome');
    if(isAndroid) mChrome.addEventListener('click', ()=>chromeBtn.click());
    else mChrome.classList.add('hidden');
    document.getElementById('bw-modal-copy').addEventListener('click', async (e)=>{
      const btn = e.currentTarget;
      try{ await navigator.clipboard.writeText(location.href); btn.textContent = `✅ Kimásolva — illeszd be a ${recommended}-ba`; }
      catch(err){ prompt(`Másold ki ezt a linket, és nyisd meg ${recommended}-ban:`, location.href); }
    });
    document.getElementById('bw-modal-stay').addEventListener('click', ()=>{
      modal.classList.add('hidden');
      try{ sessionStorage.setItem('picasso-bw-modal-seen', '1'); }catch(e){}
      document.dispatchEvent(new Event('picasso-bw-closed'));
    });
    let seen = false;
    try{ seen = sessionStorage.getItem('picasso-bw-modal-seen') === '1'; }catch(e){}
    if(!seen) modal.classList.remove('hidden');
  })();

  // v2.49: the last few connection-error texts, shown in the ⓘ report —
  // on a phone the console isn't visible, and the exact wording tells a
  // failed ICE path apart from a handshake/decryption problem.
  const recentConnErrors = [];
  function noteConnError(where, d){
    const msg = String((d && d.error) || 'ismeretlen hiba').slice(0, 160);
    clog('K09', `[${where}] ${msg}`);
    recentConnErrors.push(`${new Date().toLocaleTimeString('hu-HU')} [${where}] ${msg}`);
    if(recentConnErrors.length > 4) recentConnErrors.shift();
  }
  function attachDirectoryTransport(name, joinFn, getSockets, cfg){
    try{
      const r = joinFn(cfg || TRYSTERO_CFG, DIRECTORY_ROOM_ID, {
        // v2.66: 10 s (Trystero's default) is too short for an iPhone on a
        // network that blocks UDP — it can only go through the relay over
        // TCP/TLS, which takes longer to set up.
        handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS,
        onJoinError: (d)=>{
          dirConnErrors++;
          noteConnError('szobalista/' + name, d);
          try{ console.warn('[PIC-ASS-O] directory connection problem:', d && d.error); }catch(e){}
          updateDirectoryStatusUI();
        }
      });
      const action = r.makeAction('roominfo');
      const t = { name, room:r, action, peers:new Set(), getSockets };
      r.onPeerJoin = (peerId)=>{
        t.peers.add(peerId);
        updateDirectoryStatusUI();
        if(myHostedRoomAnnouncement){
          try{ action.send(roomAnnouncement(), { target:peerId }); }catch(e){}
        }
      };
      r.onPeerLeave = (peerId)=>{
        t.peers.delete(peerId);
        updateDirectoryStatusUI();
      };
      action.onMessage = (data)=> handleDirectoryMessage(data);
      dirTransports.push(t);
      updateDirectoryStatusUI();
    }catch(e){
      // Non-fatal: the list just relies on the remaining channels.
    }
  }

  function startDirectoryTransports(){
    if(dirStarted) return;
    dirStarted = true;
    dirStartedTurnless = !!TURN_CREDENTIALS_URL && turnIceServers.length === 0 && turnLoadState !== 'dead';
    // v2.94: a phone whose direct MQTT room list already works needs no WebRTC list
    if(IS_MOBILE && dirqConnectedOnce){ dirPaused = false; dirStartedAt = Date.now(); updateDirectoryStatusUI(); return; }
    dirPaused = false;
    dirStartedAt = Date.now();
    // v2.50: BitTorrent first on every device. Phones run only ONE network
    // (two pools of pre-built connections crash iOS Safari), so there it
    // replaces Nostr; PCs keep Nostr as an extra second network.
    // v2.60: phones still run only ONE network, but no longer stay stuck
    // on one that finds nobody: the torrent trackers accepted the phone yet
    // delivered no one (while Nostr worked on the PC). If the chosen network
    // finds no players within 20 s, the phone switches to the other one,
    // and keeps alternating until one of them works.
    // v2.65: networks in order of reliability. PCs run all of them; phones
    // one at a time (two pools crash iOS Safari), starting with the last one
    // that worked, and moving on to the next if it finds nobody in 20 s.
    const nets = [];
    if(TrysteroMqtt) nets.push({ name:'mqtt', join:TrysteroMqtt.joinRoom, socks:TrysteroMqtt.getRelaySockets, cfg:MQTT_CFG });
    nets.push({ name:'nostr', join:joinRoom, socks:Trystero.getRelaySockets, cfg:DIR_CFG });
    if(TrysteroTorrent) nets.push({ name:'torrent', join:TrysteroTorrent.joinRoom, socks:TrysteroTorrent.getRelaySockets, cfg:TORRENT_CFG });
    if(IS_MOBILE && nets.length > 1){
      let net = nets.find(n=>n.name === mobileDirNet) || nets[0];
      mobileDirNet = net.name;
      attachDirectoryTransport(net.name, net.join, net.socks, net.cfg);
      const gen = ++mobileDirGen;
      const check = ()=>{
        if(gen !== mobileDirGen || dirPaused || !dirStarted) return;
        if(directoryPeerCount() > 0) return;
        // v2.62: never switch while in a room/game (it disturbed the game links)
        if(room){ setTimeout(check, 20000); return; }
        // v2.68: "found nobody" is normal when nobody else is online — e.g. a
        // phone that has just opened a room. Only MQTT still works reliably,
        // so a phone stays on it while its brokers are reachable, and one on
        // another network returns to it. (A hosting phone used to wander off
        // to a dead network, and nobody else could see its room.)
        const best = nets[0];
        if(net.name === best.name){
          let open = 0;
          try{ open = Object.values(best.socks() || {}).filter(ws=>ws && ws.readyState === 1).length; }catch(e){}
          if(open > 0){ setTimeout(check, 20000); return; }
          advanceMobileDirNet(nets);
        } else {
          mobileDirNet = best.name;
          try{ localStorage.setItem('picasso-mobile-dir-net-v2', mobileDirNet); }catch(e){}
        }
        restartDirectoryTransports();
      };
      setTimeout(check, 20000);
    } else {
      nets.forEach(n=>attachDirectoryTransport(n.name, n.join, n.socks, n.cfg));
    }
    updateDirectoryStatusUI();
  }

  // Tears the room-list connections down and builds them again. Needed after
  // the iPhone fix: connections created BEFORE the microphone permission
  // still carry the hidden address, only new ones get the real one.
  function restartDirectoryTransports(){
    const leaving = dirTransports.map(t=>{
      try{ return (t.room && typeof t.room.leave === 'function') ? t.room.leave() : null; }catch(e){ return null; }
    });
    dirTransports = [];
    dirStarted = false;
    dirConnErrors = 0;
    updateDirectoryStatusUI();
    Promise.allSettled(leaving).then(()=>setTimeout(startDirectoryTransports, 500));
  }

  // v2.65: manual refresh — reconnects the room list from scratch (fresh
  // relay connections, fresh announcements). On a phone that has found
  // nobody, it also moves on to the next network right away.
  let lastManualRefresh = 0;
  function manualDirectoryRefresh(){
    const now = Date.now();
    if(now - lastManualRefresh < 5000) return;   // no hammering the relays
    lastManualRefresh = now;
    const btn = document.getElementById('btn-room-list-refresh');
    if(btn){ btn.disabled = true; setTimeout(()=>{ btn.disabled = false; }, 5000); }
    try{ sndClick(); }catch(e){}
    if(room) return;
    if(SRV.up){ SRV.send({ t:'dirsync' }); return; }   // v4.00
    // v2.68: a phone always refreshes back onto the most reliable network
    if(IS_MOBILE){ mobileDirNet = TrysteroMqtt ? 'mqtt' : 'nostr'; try{ localStorage.setItem('picasso-mobile-dir-net-v2', mobileDirNet); }catch(e){} }
    dirPaused = false;
    if(dirStarted) restartDirectoryTransports(); else startDirectoryTransports();
  }
  document.getElementById('btn-room-list-refresh').addEventListener('click', manualDirectoryRefresh);

  function connectDirectory(){
    // v2.94: a phone first gives the direct MQTT list up to 8 s; only if that
    // doesn't come up does it fall back to the WebRTC room list
    const startWebrtcList = ()=>{ if(!dirPaused && !SRV.up) startDirectoryTransports(); };
    // v4.00: a szerver adja a szobalistát — ha 3 mp alatt feláll, a WebRTC-s
    // lista el sem indul (telefonon ez a legnagyobb erőforrás-zabáló)
    SRV.onDir = (d)=>{ dirFromServer = true; try{ handleDirectoryMessage(d); }catch(e){} dirFromServer = false; };
    SRV.onUp = ()=>{ try{ announceMyRoom(); updateDirectoryStatusUI(); renderRanglistaLink(); }catch(e){} };
    if(SRV.enabled && !SRV.up){
      SRV.ready(3000).then(ok=>{ if(!ok) connectDirectoryP2P(startWebrtcList); else updateDirectoryStatusUI(); });
    } else if(!SRV.up) connectDirectoryP2P(startWebrtcList);
    try{
      if('BroadcastChannel' in window){
        dirChannel = new BroadcastChannel('picasso-room-directory-v1');
        dirChannel.onmessage = (e)=>{
          const d = e.data;
          if(d && d.sync){ announceMyRoom(); return; }
          handleDirectoryMessage(d);
        };
        dirChannel.postMessage({ sync:true }); // ask other tabs to announce right now
      }
    }catch(e){}
    setInterval(()=>{ announceMyRoom(); pruneKnownRooms(); }, DIR_HEARTBEAT_MS);
    setInterval(updateDirectoryStatusUI, 1500);
    updateDirectoryStatusUI();
  }
  function connectDirectoryP2P(startWebrtcList){
    if(IS_MOBILE && !dirqConnectedOnce && dirqState !== 'failed'){
      const t0 = Date.now();
      const wait = ()=>{
        if(dirqConnectedOnce || dirqState === 'failed' || Date.now() - t0 > 8000){ startWebrtcList(); return; }
        setTimeout(wait, 250);
      };
      wait();
    } else startWebrtcList();
  }

  // ---- iPhone / Safari: reveal the local network address to WebRTC -------
  // WebKit only shows a device's local address to WebRTC after the page got
  // microphone (or camera) permission. So the fix is: ask for the mic once,
  // close it IMMEDIATELY (nothing is recorded or sent), and rebuild the
  // connections. The effect lasts until the page is reloaded.
  async function unlockAppleLocalNetwork(){
    if(appleNetUnlocked) return 'ok';
    if(!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return 'unsupported';
    try{
      const s = await navigator.mediaDevices.getUserMedia({ audio:true });
      s.getTracks().forEach(t=>{ try{ t.stop(); }catch(e){} });
      appleNetUnlocked = true;
      try{ localStorage.setItem('picasso-apple-net-fix', '1'); }catch(e){}
      return 'ok';
    }catch(e){
      appleFixLastErr = (e && e.name) || '';
      if(e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')) return 'denied';
      if(e && (e.name === 'NotReadableError' || e.name === 'AbortError')) return 'busy';
      return 'unsupported';
    }
  }
  function appleFixFailureText(result){
    if(IS_IN_APP_BROWSER) return 'A Messenger/Facebook beépített böngészője nem engedi ezt a javítást. Nyisd meg az oldalt Safariban: a jobb felső ⋯ menü → „Megnyitás böngészőben", majd próbáld újra.';
    if(result === 'denied') return 'A mikrofon-engedélyt letiltottad, ezért a javítás nem működik. A címsor bal oldalán lévő „aA" (vagy Beállítások → Safari → Mikrofon) alatt engedélyezheted, utána próbáld újra.';
    if(result === 'busy') return 'A mikrofont most egy másik alkalmazás használja (pl. zene, hívás, hangfelvétel). Állítsd le, majd próbáld újra.';
    const standalone = navigator.standalone === true || (window.matchMedia && matchMedia('(display-mode: standalone)').matches);
    const tail = appleFixLastErr ? ` (hibakód: ${appleFixLastErr})` : '';
    if(standalone) return 'A kezdőképernyőre tett alkalmazásban ez a javítás nem érhető el. Nyisd meg a játékot Safariban, vagy kérd meg a szobanyitót, hogy küldjön meghívó-linket — azzal közvetlenül be tudsz lépni.' + tail;
    return 'Ezen a készüléken a javítás nem működik. Nem baj: a szobanyitó meghívó-linkjével közvetlenül is be tudsz lépni a szobába, a lista nélkül.' + tail;
  }
  function updateAppleFixUI(){
    const box = document.getElementById('apple-fix-box');
    if(!box) return;
    // Once a relay server is active it is ALSO used on the room list's
    // very first attempt (see RTC_CONFIG above), so it already bypasses the
    // hidden-local-address problem the mic trick works around — offering
    // that button here would ask for a permission that cannot help.
    // v2.66: offered even with a relay configured — an iPhone on a network
    // that blocks UDP still timed out through the relay, while the mic
    // trick lets it reach a PC on the same wifi directly.
    const show = !SRV.up && IS_APPLE_WEBKIT && !IS_STANDALONE && !appleNetUnlocked && !dirPaused &&
      dirConnErrors > 0 && directoryPeerCount() === 0;
    box.classList.toggle('hidden', !show);
    if(!show || appleFixBusy) return;
    const btn = document.getElementById('btn-apple-fix');
    if(appleFixFailure){
      // keep showing WHY it failed; retrying only makes sense after the user
      // changed something (permission, other app), so the button says so
      document.getElementById('apple-fix-text').textContent = appleFixFailureText(appleFixFailure.result);
      const retryable = appleFixFailure.result === 'denied' || appleFixFailure.result === 'busy';
      btn.classList.toggle('hidden', !retryable);
      btn.textContent = '🔁 Újrapróbálom';
    } else {
      document.getElementById('apple-fix-text').textContent = APPLE_FIX_EXPLAIN;
      btn.classList.remove('hidden');
      btn.textContent = '📶 iPhone-kapcsolat javítása';
    }
  }
  document.getElementById('btn-apple-fix').addEventListener('click', async ()=>{
    if(appleFixBusy) return;
    appleFixBusy = true;
    sndClick();
    const btn = document.getElementById('btn-apple-fix');
    const txt = document.getElementById('apple-fix-text');
    btn.disabled = true;
    txt.textContent = 'Engedélyezd a mikrofont a felugró ablakban…';
    const result = await unlockAppleLocalNetwork();
    btn.disabled = false;
    appleFixBusy = false;
    if(result === 'ok'){
      appleFixFailure = null;
      txt.textContent = 'Kész — újracsatlakozás a szobalistához…';
      restartDirectoryTransports();
      setTimeout(updateAppleFixUI, 1200);
    } else {
      appleFixFailure = { result, errName: appleFixLastErr };
      updateAppleFixUI();
    }
  });
  document.getElementById('btn-apple-fix-join').addEventListener('click', async ()=>{
    if(appleFixBusy) return;
    appleFixBusy = true;
    sndClick();
    const warn = document.getElementById('join-warning');
    warn.style.color = 'var(--chalk-dim)';
    warn.textContent = 'Engedélyezd a mikrofont a felugró ablakban…';
    const result = await unlockAppleLocalNetwork();
    appleFixBusy = false;
    if(result === 'ok'){
      document.getElementById('apple-fix-join-wrap').classList.add('hidden');
      restartDirectoryTransports();
      document.getElementById('btn-join-room').click();   // new connections now carry the real address
    } else {
      appleFixFailure = { result, errName: appleFixLastErr };
      warn.style.color = 'var(--red)';
      warn.textContent = appleFixFailureText(result);
      if(result !== 'denied' && result !== 'busy') document.getElementById('apple-fix-join-wrap').classList.add('hidden');
    }
  });
  // If the fix was used before AND the site's microphone permission is set to
  // "Allow" (so no prompt would appear), apply it silently at start-up.
  (async function(){
    if(!IS_APPLE_WEBKIT) return;
    try{ if(localStorage.getItem('picasso-apple-net-fix') !== '1') return; }catch(e){ return; }
    try{
      if(!navigator.permissions || !navigator.permissions.query) return;
      const st = await navigator.permissions.query({ name:'microphone' });
      if(st && st.state === 'granted'){
        const r = await unlockAppleLocalNetwork();
        if(r === 'ok' && dirStarted) restartDirectoryTransports();
      }
    }catch(e){}
  })();

  function directoryPeerCount(){
    if(SRV.up) return Math.max(0, (SRV.online || 1) - 1);   // v4.00: a szerver számolja
    return Math.max(dirTransports.reduce((m,t)=>Math.max(m, t.peers.size), 0), dirqPeerCount());
  }

  // =====================================================================
  // v2.94: DIRECT room list over MQTT. The rooms are announced as plain
  // messages through public MQTT brokers — no WebRTC, so no STUN, no relay,
  // no direct device-to-device link needed just to SEE a room.
  // Why: an iPhone kept the WebRTC room list's 20 ready-made connections
  // open (and rebuilt them every minute) for the whole visit. After a while
  // it could not gather any network address at all any more (STUN 0,
  // relay 0 in its report), so it neither saw the PC's room nor could it
  // connect. On a phone the WebRTC room list is now not started at all
  // while this channel works: the phone opens WebRTC connections only when
  // it actually joins a room — fresh ones, with the relay already loaded.
  // PCs keep the old list too, so not-yet-updated devices still see them.
  // =====================================================================
  // =====================================================================
  // v3.17: MQTT FALLBACK TRANSPORT ("tartalék út").
  // When WebRTC can't be built between two devices (router hairpinning,
  // iPhone mDNS, VPN, strict firewall, carrier NAT…), the game data goes
  // over the same MQTT brokers (secure WebSocket, port 443-like wss) that
  // already carry the room list. Everything is end-to-end encrypted with a
  // key derived from the room code, so the public brokers see only noise.
  // The game code doesn't know about it: it gets a "hybrid room" with the
  // same API (makeAction / getPeers / onPeerJoin / onPeerLeave / leave).
  // A peer is used over MQTT only while no direct WebRTC link exists to it;
  // as soon as WebRTC comes up it takes over, silently.
  // =====================================================================
  const FB_GRACE_MS = 6000;      // how long WebRTC gets before we fall back
  const FB_BEACON_MS = 2000, FB_TTL_MS = 16000, FB_CHUNK = 40000;
  let fbCur = null;              // the active fallback channel (one room at a time)
  function fbB64(u8){ let s=''; for(let i=0;i<u8.length;i+=0x8000) s+=String.fromCharCode.apply(null,u8.subarray(i,i+0x8000)); return btoa(s); }
  function fbUnB64(s){ const b=atob(s); const u=new Uint8Array(b.length); for(let i=0;i<b.length;i++) u[i]=b.charCodeAt(i); return u; }
  function fbSubscribeOn(client){
    if(!fbCur || !client || !client.connected) return;
    try{ client.subscribe(fbCur.topic, { qos:0 }); }catch(e){}
  }
  function fbOnBrokerConnect(client){ fbSubscribeOn(client); }
  function fbRaw(obj){
    if(!fbCur) return;
    let payload; try{ payload = JSON.stringify(obj); }catch(e){ return; }
    const topic = fbCur.topic;
    dirqClients.forEach(c=>{ try{ if(c.client && c.client.connected) c.client.publish(topic, payload, { qos:0, retain:false }); }catch(e){} });
  }
  function fbOnMessage(topic, buf){
    const ch = fbCur;
    if(!ch || topic !== ch.topic) return;
    let m; try{ m = JSON.parse(String(buf)); }catch(e){ return; }
    if(!isPlainObject(m)) return;
    const from = cleanPeerId(m.f);
    if(!from || from === selfId) return;
    ch.onRaw(from, m);
  }
  // v4.12: one slow derivation for everything public that is computed from a
  // room code (fallback topic + key, knock key). 150 000 PBKDF2 rounds: about
  // 0.1 s once per room on a phone, but trying all ~33 million codes becomes
  // very expensive. Results are cached, so each value is computed once.
  const slowCodeCache = new Map();
  function slowCodeBits(label, code, nBits){
    const ck = label + '|' + code + '|' + nBits;
    if(slowCodeCache.has(ck)) return slowCodeCache.get(ck);
    const p = (async ()=>{
      const enc = new TextEncoder();
      const key = await crypto.subtle.importKey('raw', enc.encode(String(code)), 'PBKDF2', false, ['deriveBits']);
      const bits = await crypto.subtle.deriveBits({ name:'PBKDF2', salt: enc.encode('picasso-' + label + '-v412|' + APP_ID), iterations:150000, hash:'SHA-256' }, key, nBits);
      return new Uint8Array(bits);
    })();
    p.catch(()=>slowCodeCache.delete(ck));
    if(slowCodeCache.size > 200) slowCodeCache.clear();
    slowCodeCache.set(ck, p);
    return p;
  }
  // =====================================================================
  // v4.00: a játékszoba a saját szerveren (lásd SRV fent). Ugyanaz a felület,
  // mint a "hibrid szobáé" (makeAction / getPeers / onPeerJoin / onPeerLeave /
  // leave), így a játék kódja nem tudja, és nem is kell tudnia, melyik úton megy.
  // A szerver a szobakódot nem kapja meg, csak egy lassított (PBKDF2) lenyomatát.
  // Az üzenetek tartalmát viszont látja (nincs végpontok közötti titkosítás).
  // =====================================================================
  function makeServerRoom(code){
    const r = { rid:null, members:new Set(), actions:new Map(), closed:false };
    let appJoin = null, appLeave = null;
    const pendingJoins = [], pre = [];
    const fireJoin = id => { if(appJoin){ try{ appJoin(id); }catch(e){ console.error(e); } } else pendingJoins.push(id); };
    const fireLeave = id => { const i = pendingJoins.indexOf(id); if(i >= 0){ pendingJoins.splice(i,1); return; } if(appLeave){ try{ appLeave(id); }catch(e){ console.error(e); } } };
    r._sync = (list)=>{
      if(r.closed) return;
      const now = new Set((list || []).filter(id=>typeof id === 'string' && id !== selfId));
      Array.from(r.members).forEach(id=>{ if(!now.has(id)){ r.members.delete(id); fireLeave(id); } });
      now.forEach(id=>{ if(!r.members.has(id)){ r.members.add(id); fireJoin(id); } });
    };
    r._join = (id)=>{ if(r.closed || !id || id === selfId || r.members.has(id)) return; r.members.add(id); clog('K01', `kapcsolat (szerver): ${String(id).slice(0,5)}`); fireJoin(id); };
    r._leave = (id)=>{ if(r.closed || !r.members.delete(id)) return; clog('K02', `kilépett (szerver): ${String(id).slice(0,5)}`); fireLeave(id); };
    r._msg = (a, d, from)=>{
      if(r.closed || !from || from === selfId) return;
      if(!r.members.has(from)){ r.members.add(from); fireJoin(from); }
      const act = r.actions.get(a);
      if(act) act.deliver(d, from);
    };
    function out(obj){ if(r.rid) SRV.send(obj); else pre.push(obj); }
    r.ready = (async ()=>{
      // v4.11: the server room id is a SLOW (PBKDF2, 150 000 rounds) fingerprint of
      // the code, like the room-list fingerprint — a plain SHA-256 could be
      // brute-forced back to the 5-letter code in moments by anyone who saw it.
      const enc = new TextEncoder();
      const key = await crypto.subtle.importKey('raw', enc.encode(code), 'PBKDF2', false, ['deriveBits']);
      const t = await crypto.subtle.deriveBits({ name:'PBKDF2', salt: enc.encode('picasso-srv-room-v2|' + APP_ID), iterations:150000, hash:'SHA-256' }, key, 256);
      if(r.closed) return;
      r.rid = 'v2:' + Array.from(new Uint8Array(t)).map(b=>b.toString(16).padStart(2,'0')).join('');
      SRV.attach(r);
      SRV.send({ t:'join', room: r.rid, dev: (()=>{ try{ return deviceId(); }catch(e){ return undefined; } })() });
      pre.splice(0).forEach(o=>SRV.send(o));
    })().catch(e=>{ try{ console.warn('[PIC-ASS-O] server room failed:', e && e.message); }catch(err){} });
    return {
      makeAction(name){
        let handler = null; const buffered = [];
        const deliver = (d, peerId)=>{ if(handler){ try{ handler(d, { peerId }); }catch(e){ console.error(e); } } else buffered.push([d, peerId]); };
        r.actions.set(name, { deliver });
        return {
          send(data, opts = {}){
            if(r.closed) return Promise.resolve();
            let to;
            if(opts && opts.target != null) to = (Array.isArray(opts.target) ? opts.target : [opts.target]).filter(id=>typeof id === 'string');
            if(to && !to.length) return Promise.resolve();
            out(to ? { t:'send', a:name, d:data, to } : { t:'send', a:name, d:data });
            return Promise.resolve();
          },
          get onMessage(){ return handler; },
          set onMessage(h){ handler = h; buffered.splice(0).forEach(([d,p])=>deliver(d,p)); },
          onReceiveProgress: null
        };
      },
      getPeers(){ const o = {}; r.members.forEach(id=>{ o[id] = { server:true }; }); return o; },
      fallbackPeerCount(){ return 0; },
      viaServer: true,
      // audit: a szerver szerinti szobanyitó (null, ha nem ismert vagy már nincs a szobában)
      serverOwner(){ return r.owner && (r.owner === selfId || r.members.has(r.owner)) ? r.owner : null; },
      serverKick(id){ if(r.rid && typeof id === 'string') SRV.send({ t:'kick', id }); },
      // v4.12: resolves once the server has been asked to put us in the room —
      // the room list announcement must come AFTER that (the server checks it)
      whenJoined(){ return r.ready.then(()=>{}, ()=>{}); },
      get onPeerJoin(){ return appJoin; },
      set onPeerJoin(h){ appJoin = h; if(h) pendingJoins.splice(0).forEach(fireJoin); },
      get onPeerLeave(){ return appLeave; },
      set onPeerLeave(h){ appLeave = h; },
      leave(){
        if(r.closed) return null;
        if(r.rid) SRV.send({ t:'leave' });
        r.closed = true;
        SRV.detach(r);
        return null;
      }
    };
  }

  function makeHybridRoom(rtc, code){
    const ch = { topic:null, key:null, ready:null, seq:0, seen:new Map(), parts:new Map(),
                 heard:new Map(), firstHeard:new Map(), viaFb:new Set(), joined:new Set(),
                 actions:new Map(), sendChain:Promise.resolve(), recvChain:Promise.resolve(), closed:false };
    let appJoin = null, appLeave = null;
    const pendingJoins = [];
    const rtcPeers = ()=>{ try{ return rtc.getPeers() || {}; }catch(e){ return {}; } };
    const fbAlive = id => { const t = ch.heard.get(id); return !!t && Date.now() - t < FB_TTL_MS; };
    // v3.87: a direct link can "freeze": the browser still lists it, but nothing gets through for
    // tens of seconds, then everything arrives at once. If a peer has been silent on the direct
    // link (it normally sends a sign of life every 4 s) but is alive on the fallback, we send to
    // it over the fallback until the direct link speaks again.
    const lastDirect = new Map(), stalledLogged = new Set();
    const DIRECT_STALL_MS = 9000;
    const directStalled = (id, pc)=>{
      if(!fbAlive(id)) return false;                       // no alternative: keep trying direct
      let bad = false;
      try{
        const cs = pc && pc.connectionState, ics = pc && pc.iceConnectionState;
        bad = cs === 'disconnected' || cs === 'failed' || ics === 'disconnected' || ics === 'failed';
      }catch(e){}
      const t = lastDirect.get(id);
      if(!bad && t !== undefined && Date.now() - t > DIRECT_STALL_MS) bad = true;
      if(bad && !stalledLogged.has(id)){ stalledLogged.add(id); clog('F04', `a közvetlen kapcsolat akadozik, ideiglenesen a tartalék úton küldök: ${String(id).slice(0,5)}`); }
      if(!bad && stalledLogged.delete(id)) clog('F05', `a közvetlen kapcsolat helyreállt: ${String(id).slice(0,5)}`);
      return bad;
    };
    const fireJoin = id => { if(appJoin){ try{ appJoin(id); }catch(e){ console.error(e); } } else pendingJoins.push(id); };
    const fireLeave = id => { if(appLeave){ try{ appLeave(id); }catch(e){ console.error(e); } } };
    ch.ready = (async ()=>{
      // v4.12: topic AND key come from a slow PBKDF2 of the code (they used to be
      // plain SHA-256, so anyone reading the public MQTT broker could try all
      // codes against the topic in moments and then decrypt the room)
      const bits = await slowCodeBits('fb', code, 96 + 256);
      ch.topic = 'picasso/' + APP_ID + '/fb2/' + Array.from(bits.slice(0,12), b=>b.toString(16).padStart(2,'0')).join('');
      ch.key = await crypto.subtle.importKey('raw', bits.slice(12), 'AES-GCM', false, ['encrypt','decrypt']);
      if(ch.closed) return;
      fbCur = ch;
      dirqClients.forEach(c=>fbSubscribeOn(c.client));
      fbRaw({ f:selfId, t:'hi' });
    })().catch(e=>{ try{ console.warn('[PIC-ASS-O] fallback unavailable:', e && e.message); }catch(err){} });

    // ---- direct (WebRTC) side
    rtc.onPeerJoin = id=>{
      lastDirect.set(id, Date.now());
      if(ch.viaFb.delete(id)) clog('F02', `közvetlen kapcsolat létrejött, a tartalék út helyett ezt használjuk: ${String(id).slice(0,5)}`);
      if(!ch.joined.has(id)){ ch.joined.add(id); fireJoin(id); }
    };
    rtc.onPeerLeave = id=>{
      if(!ch.closed && fbAlive(id)){
        ch.viaFb.add(id);
        clog('F03', `közvetlen kapcsolat megszakadt, átváltás a tartalék útra (MQTT): ${String(id).slice(0,5)}`);
        return;
      }
      if(ch.joined.delete(id)){ ch.viaFb.delete(id); fireLeave(id); }
    };

    // ---- fallback side
    ch.onRaw = (from, m)=>{
      if(ch.closed) return;
      if(m.t === 'hi'){
        const isNew = !fbAlive(from);
        ch.heard.set(from, Date.now());
        if(isNew){ ch.firstHeard.set(from, Date.now()); fbRaw({ f:selfId, t:'hi' }); }
        return;
      }
      if(m.t === 'bye'){
        ch.heard.delete(from);
        if(ch.viaFb.has(from) && !(from in rtcPeers())){ ch.viaFb.delete(from); if(ch.joined.delete(from)) fireLeave(from); }
        return;
      }
      if(m.t !== 'd' || typeof m.c !== 'string') return;
      ch.heard.set(from, Date.now());
      const mid = from + ':' + m.i;
      if(Array.isArray(m.to) && !m.to.includes(selfId)) return;
      let full = m.c;
      if(typeof m.n === 'number' && m.n > 1){
        const pk = mid;
        if(ch.seen.has(pk)) return;
        let rec = ch.parts.get(pk);
        if(!rec){ rec = { n:m.n, got:{}, cnt:0, t:Date.now() }; ch.parts.set(pk, rec); }
        if(rec.got[m.p] !== undefined) return;
        rec.got[m.p] = m.c; rec.cnt++;
        if(rec.cnt < rec.n) return;
        ch.parts.delete(pk);
        full = ''; for(let p=0;p<rec.n;p++) full += rec.got[p];
      }
      if(ch.seen.has(mid)) return;           // same message via another broker
      ch.seen.set(mid, Date.now());
      ch.recvChain = ch.recvChain.then(async ()=>{
        if(!ch.key) await ch.ready;
        const raw = fbUnB64(full);
        const pt = await crypto.subtle.decrypt({ name:'AES-GCM', iv: raw.subarray(0,12) }, ch.key, raw.subarray(12));
        const msg = JSON.parse(new TextDecoder().decode(pt));
        if(!isPlainObject(msg) || typeof msg.a !== 'string') return;
        // a message proves the sender is in the room (knows the code)
        if(!ch.joined.has(from)){ ch.viaFb.add(from); ch.joined.add(from); clog('F01', `kapcsolat a tartalék úton (MQTT): ${String(from).slice(0,5)}`); fireJoin(from); }
        const a = ch.actions.get(msg.a);
        if(a) a.deliver(msg.d, from);
      }).catch(()=>{});
    };
    function fbSend(actionName, data, targets){
      if(!targets.length || ch.closed) return Promise.resolve();
      const seq = ++ch.seq;
      ch.sendChain = ch.sendChain.then(async ()=>{
        if(!ch.key) await ch.ready;
        if(!ch.key) return;
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const pt = new TextEncoder().encode(JSON.stringify({ a:actionName, d:data }));
        const ct = new Uint8Array(await crypto.subtle.encrypt({ name:'AES-GCM', iv }, ch.key, pt));
        const all = new Uint8Array(12 + ct.length); all.set(iv,0); all.set(ct,12);
        const c = fbB64(all);
        const n = Math.max(1, Math.ceil(c.length / FB_CHUNK));
        for(let p=0;p<n;p++) fbRaw({ f:selfId, t:'d', i:seq, to:targets, n, p, c:c.slice(p*FB_CHUNK,(p+1)*FB_CHUNK) });
      }).catch(()=>{});
      return ch.sendChain;
    }

    // housekeeping: beacon, fall back after the grace time, time out the silent
    const tick = setInterval(()=>{
      if(ch.closed) return;
      fbRaw({ f:selfId, t:'hi' });
      const peers = rtcPeers(), now = Date.now();
      ch.heard.forEach((t, id)=>{
        if(now - t > FB_TTL_MS) return;
        if(id in peers || ch.joined.has(id)) return;
        if(now - (ch.firstHeard.get(id) || now) >= FB_GRACE_MS){
          ch.viaFb.add(id); ch.joined.add(id);
          clog('F01', `a közvetlen (WebRTC) kapcsolat nem jött létre ${Math.round(FB_GRACE_MS/1000)} mp alatt — tartalék út (MQTT): ${String(id).slice(0,5)}`);
          fireJoin(id);
        }
      });
      Array.from(ch.viaFb).forEach(id=>{
        if(id in peers){ ch.viaFb.delete(id); return; }
        if(!fbAlive(id)){ ch.viaFb.delete(id); if(ch.joined.delete(id)) fireLeave(id); }
      });
      ch.seen.forEach((t,k)=>{ if(now - t > 60000) ch.seen.delete(k); });
      ch.parts.forEach((r,k)=>{ if(now - r.t > 60000) ch.parts.delete(k); });
    }, FB_BEACON_MS);

    const hybrid = {
      makeAction(name){
        const ra = rtc.makeAction(name);
        let handler = null; const buffered = [];
        const deliver = (d, peerId)=>{ if(handler){ try{ handler(d, { peerId }); }catch(e){ console.error(e); } } else buffered.push([d, peerId]); };
        ra.onMessage = (d, meta)=>{ const pid = meta && meta.peerId; if(pid) lastDirect.set(pid, Date.now()); deliver(d, pid); };
        ch.actions.set(name, { deliver });
        return {
          async send(data, opts = {}){
            const peers = rtcPeers();
            let want = opts.target;
            if(want == null) want = Array.from(new Set(Object.keys(peers).concat(Array.from(ch.joined))));
            else if(!Array.isArray(want)) want = [want];
            const stalled = new Set(want.filter(id=>id in peers && directStalled(id, peers[id])));
            const direct = want.filter(id=>id in peers && !stalled.has(id));
            const viaFb = want.filter(id=>(!(id in peers) || stalled.has(id)) && ch.joined.has(id));
            const jobs = [];
            if(direct.length) jobs.push(ra.send(data, Object.assign({}, opts, { target: opts.target == null && !stalled.size && direct.length === Object.keys(peers).length ? undefined : direct })));
            if(viaFb.length) jobs.push(fbSend(name, data, viaFb));
            await Promise.all(jobs);
          },
          get onMessage(){ return handler; },
          set onMessage(h){ handler = h; buffered.splice(0).forEach(([d,p])=>deliver(d,p)); },
          get onReceiveProgress(){ return ra.onReceiveProgress; },
          set onReceiveProgress(h){ ra.onReceiveProgress = h; }
        };
      },
      getPeers(){
        const out = Object.assign({}, rtcPeers());
        ch.viaFb.forEach(id=>{ if(!(id in out) && fbAlive(id)) out[id] = { fallback:true }; });
        return out;
      },
      fallbackPeerCount(){ return Array.from(ch.viaFb).filter(fbAlive).length; },
      get onPeerJoin(){ return appJoin; },
      set onPeerJoin(h){ appJoin = h; if(h) pendingJoins.splice(0).forEach(fireJoin); },
      get onPeerLeave(){ return appLeave; },
      set onPeerLeave(h){ appLeave = h; },
      leave(){
        if(!ch.closed){
          fbRaw({ f:selfId, t:'bye' });
          ch.closed = true; clearInterval(tick);
          if(fbCur === ch){
            const topic = ch.topic;
            fbCur = null;
            dirqClients.forEach(c=>{ try{ if(c.client && c.client.connected && topic) c.client.unsubscribe(topic); }catch(e){} });
          }
        }
        try{ return rtc.leave(); }catch(e){ return null; }
      }
    };
    return hybrid;
  }

  function dirqOpenCount(){ return dirqClients.filter(c=>c.client && c.client.connected).length; }
  function dirqPeerCount(){
    const now = Date.now(); let n = 0;
    for(const [id, t] of dirqSeen){ if(now - t > DIRQ_HERE_TTL) dirqSeen.delete(id); else n++; }
    return n;
  }
  function dirqPublish(obj){
    let payload;
    try{ payload = JSON.stringify(Object.assign({ s: selfId }, obj)); }catch(e){ return; }
    if(payload.length > DIRQ_MAX_BYTES) return;
    dirqClients.forEach(c=>{ try{ if(c.client && c.client.connected) c.client.publish(DIRQ_TOPIC, payload, { qos:0, retain:false }); }catch(e){} });
  }
  function dirqOnMessage(topic, buf){
    if(topic !== DIRQ_TOPIC) return;
    let m;
    try{ const str = String(buf); if(str.length > DIRQ_MAX_BYTES) return; m = JSON.parse(str); }catch(e){ return; }
    if(!isPlainObject(m)) return;
    const from = cleanPeerId(m.s);
    if(!from || from === selfId) return;
    const prev = dirqSeen.get(from);
    const isNew = !prev || Date.now() - prev > DIRQ_HERE_TTL;
    dirqSeen.set(from, Date.now());
    if(isNew){ announceMyRoom(); updateDirectoryStatusUI(); }   // a newcomer hears about my room at once
    if(m.t === 'ann' && isPlainObject(m.d)) handleDirectoryMessage(m.d);
    // v2.96: "knocking" — a guest waiting to get into a room says so over
    // this channel too, and the host answers. It doesn't connect anyone; it
    // tells us whether the two devices can HEAR each other at all, so a
    // failed join can say which half is broken.
    if(m.t === 'knock' && typeof m.k === 'string' && myKnockKey && m.k === myKnockKey && isHost && roomCode){
      const name = cleanText(m.n, 16) || 'valaki';
      const rec = knocksHeard.get(from) || { name, count:0, first:Date.now(), last:0 };
      // the same knock arrives once per broker: count (and answer) it once
      if(Date.now() - rec.last > 1500){
        rec.name = name; rec.count++; rec.last = Date.now();
        knocksHeard.set(from, rec);
        dirqPublish({ t:'knockack', k: m.k, to: from });
      }
    }
    if(m.t === 'inroom' && typeof m.k === 'string' && roomPresenceKey && m.k === roomPresenceKey){
      roomAliveOnMqtt.set(from, Date.now());
    }
    // v3.10: cross-device diagnostics — only between devices that share a
    // room or a knock (the key is a hash of the room code)
    if((m.t === 'diagreq' || m.t === 'diag') && typeof m.k === 'string' && diagKeyMatches(m.k)){
      if(m.t === 'diag' && isPlainObject(m.d) && (!m.to || m.to === selfId)){
        const prev = peerDiags.get(from);
        peerDiags.set(from, { d: m.d, at: Date.now() });
        if(!prev || Date.now() - prev.at > 5000) clog('D01', `diagnosztika érkezett: ${diagPeerName(from, '?')} (${String(from).slice(0,5)})`);
      }
      if(m.t === 'diagreq' && isKnownDiagPeer(from)) sendMyDiag(m.k, from);
    }
    // v3.04: a page in this room is closing / reloading — no need to wait
    // for its connection to time out
    if(m.t === 'gone' && typeof m.k === 'string' && roomPresenceKey && m.k === roomPresenceKey &&
       !(goneOnMqtt.has(from) && Date.now() - goneOnMqtt.get(from) < 5000)){      // once, not once per broker
      roomAliveOnMqtt.delete(from);
      goneOnMqtt.set(from, Date.now());
      clog('K13', `${(meta && meta.playerNames[from]) || lobbyPlayers[from] || '?'} (${String(from).slice(0,5)}) oldala bezárult vagy újratöltődik`);
      if(room && currentScheduleGrace && ((meta && activePlayerIds.has(from)) || lobbyPlayers[from] !== undefined)){ setAway(from, 'closing'); currentScheduleGrace(from, 10000 + (isHost ? 0 : 3000)); }
    }
    if(m.t === 'knockack' && m.to === selfId && typeof m.k === 'string' && pendingKnockKey && m.k === pendingKnockKey){
      knockAckedAt = Date.now();
      knownDiagPeers.add(from);
    }
  }
  // =====================================================================
  // v3.02: keeping a game alive through a broken connection.
  // Every device in a room says "I'm here" every 4 s over the direct MQTT
  // channel (no WebRTC involved). If the direct link to a player dies but
  // that player is evidently still in the room, it isn't a leave: this
  // device rejoins the room, which makes the signalling servers introduce
  // the two again right away (left alone, a long-running room can take
  // minutes to notice). The game state is kept; the returning connection
  // gets the current state the same way a late joiner does.
  // =====================================================================
  function peerAliveOnMqtt(id){ const t = roomAliveOnMqtt.get(id); return !!t && Date.now() - t < 12000; }
  const partialLogged = new Set();
  // v3.12: one diagnosis per player in the chat (repeated only if it changes)
  const chatDiagSaid = new Map();            // peerId -> text
  const chatDiagAskedAt = new Map();         // peerId -> ms
  function diagnoseInChat(id){
    if(Date.now() - (chatDiagAskedAt.get(id) || 0) < 30000) return;
    chatDiagAskedAt.set(id, Date.now());
    requestDiag(roomPresenceKey, 'megszakadt kapcsolat');
    setTimeout(async ()=>{
      const pd = peerDiags.get(id);
      if(!pd) return;
      const name = cleanText(pd.d.name, 16) || displayNameFor(id, '');
      const lines = diagnose(await buildDiagSummary(), pd.d, name);
      const text = lines.join(' ');
      if(chatDiagSaid.get(id) === text) return;
      chatDiagSaid.set(id, text);
      addSystemChatMessage(`🔎 ${name}: ${text}`);
      clog('D02', `diagnózis (${name}): ` + lines.join(' | '));
    }, 12000);
  }
  const missingSince = new Map();
  // v3.03: an overall deadline per player, kept across rebuilds (each rebuild
  // is a new room connection with fresh timers, which used to mean "retry
  // forever" when the link never came back): after this long without a
  // working connection the player is treated as gone after all.
  const LOST_LIMIT_MS = 95000;
  const lostSince = new Map();                 // peerId -> first moment without a working link
  function noteLost(id){ if(!lostSince.has(id)) lostSince.set(id, Date.now()); }
  function lostFor(id){ const t = lostSince.get(id); return t ? Date.now() - t : 0; }
  let lastRebuildAt = 0, rebuildTimes = [];
  setInterval(async ()=>{
    // presence
    const code = (room && roomCode) ? String(roomCode) : '';
    if(code !== roomPresenceCode){
      roomPresenceCode = code; roomAliveOnMqtt.clear(); missingSince.clear();
      roomPresenceKey = code ? await knockKeyFor(code + '|room') : '';
    }
    if(!roomPresenceKey) return;
    dirqPublish({ t:'inroom', k: roomPresenceKey });
    // watchdog
    const expected = new Set(meta ? [...activePlayerIds] : Object.keys(lobbyPlayers));
    expected.delete(selfId);
    let peers = {};
    try{ peers = (room && room.getPeers && room.getPeers()) || {}; }catch(e){}
    const now = Date.now();
    let broken = [];
    expected.forEach(id=>{
      const cut = !(id in peers) || (currentIsSilent && currentIsSilent(id));
      if(cut) noteLost(id); else lostSince.delete(id);
      if(cut && peerAliveOnMqtt(id) && lostFor(id) < LOST_LIMIT_MS - 15000){
        if(!missingSince.has(id)) missingSince.set(id, now);
        if(now - missingSince.get(id) >= 6000) broken.push(id);
      } else missingSince.delete(id);
    });
    rebuildTimes = rebuildTimes.filter(t=>now - t < 300000);
    // v3.12: rebuilding means leaving and re-joining the WHOLE room, which
    // also cuts every link that still works. So only when the links to
    // everyone are gone (the trouble is on this side). A single broken link
    // while others work is left to the library and the grace period — it
    // used to cut the healthy players too, again and again.
    const healthy = [...expected].filter(id=>(id in peers) && !(currentIsSilent && currentIsSilent(id)));
    if(broken.length && healthy.length){
      broken.forEach(id=>{
        if(!partialLogged.has(id)){ partialLogged.add(id); clog('K14', `kapcsolat megszakadt ${displayNameFor(id, '') || '?'} felé, de a többiekkel él — nem bontom le a szobát miatta`); }
        diagnoseInChat(id);
      });
    } else partialLogged.clear();
    if(broken.length && !healthy.length && now - lastRebuildAt > 25000 && rebuildTimes.length < 5 && roomCode){
      lastRebuildAt = now; rebuildTimes.push(now);
      broken.forEach(id=>missingSince.delete(id));
      const names = broken.map(id=>displayNameFor(id, '')).filter(Boolean).join(', ');
      addSystemChatMessage(`🔄 Megszakadt a kapcsolat${names ? ' ' + names + ' felé' : ''}, de még itt van — újraépítem… (K08)`);
      broken.forEach(id=>diagnoseInChat(id));
      clog('K08', `szobakapcsolat újraépítése — elérhetetlen: ${names || broken.join(',')} (MQTT szerint a szobában vannak)`);
      try{ await connect(roomCode, { mode: currentRoomMode || undefined }); }catch(e){}
    }
  }, 4000);
  // =====================================================================
  // v3.10: CROSS-DEVICE DIAGNOSTICS. When something goes wrong (a guest
  // can't get in, the host sees someone stuck "joining", a connection
  // drops), the devices swap their network facts over the MQTT channel —
  // which keeps working when the direct link doesn't — and each side can
  // then say WHERE the problem is, in words. The ⓘ report includes the
  // other side's facts too, so one report is enough.
  // =====================================================================
  function diagKeyMatches(k){ return !!k && (k === roomPresenceKey || k === myKnockKey || k === pendingKnockKey); }
  function currentDiagKey(){ return roomPresenceKey || pendingKnockKey || myKnockKey || ''; }
  // =====================================================================
  // v3.16: a REAL relay test. Getting a relay address from the TURN server
  // doesn't prove it passes data (e.g. with the monthly quota used up it may
  // still hand out addresses). So: two connections on THIS device, allowed
  // to talk ONLY through the relay, and a message sent across. It arrives
  // → the relay works; it doesn't → it doesn't, whatever else it claims.
  // =====================================================================
  let turnRelayTest = null;          // { ok, ms, at, why }
  let turnRelayTestRunning = null;
  function runTurnRelayTest(){
    if(turnRelayTestRunning) return turnRelayTestRunning;
    turnRelayTestRunning = (async ()=>{
      const t0 = Date.now();
      if(!turnIceServers.length || typeof RTCPeerConnection === 'undefined'){
        turnRelayTest = { ok:false, ms:0, at:Date.now(), why: turnIceServers.length ? 'nincs WebRTC' : 'nincs közvetítő beállítva' };
        return turnRelayTest;
      }
      let a, b;
      try{
        const cfg = { iceServers: turnIceServers, iceTransportPolicy:'relay' };
        a = new RTCPeerConnection(cfg); b = new RTCPeerConnection(cfg);
        a.onicecandidate = (e)=>{ if(e.candidate) b.addIceCandidate(e.candidate).catch(()=>{}); };
        b.onicecandidate = (e)=>{ if(e.candidate) a.addIceCandidate(e.candidate).catch(()=>{}); };
        const ch = a.createDataChannel('relaytest');
        const arrived = new Promise(res=>{ b.ondatachannel = (ev)=>{ ev.channel.onmessage = (m)=>res(m.data === 'ping'); }; });
        ch.onopen = ()=>{ try{ ch.send('ping'); }catch(e){} };
        await a.setLocalDescription(await a.createOffer());
        await b.setRemoteDescription(a.localDescription);
        await b.setLocalDescription(await b.createAnswer());
        await a.setRemoteDescription(b.localDescription);
        const ok = await Promise.race([arrived, new Promise(r=>setTimeout(()=>r(false), 12000))]);
        turnRelayTest = { ok: !!ok, ms: Date.now() - t0, at: Date.now(), why: ok ? '' : 'az üzenet 12 mp alatt sem ért át a közvetítőn' };
      }catch(e){
        turnRelayTest = { ok:false, ms: Date.now() - t0, at: Date.now(), why: String(e && e.message || e).slice(0, 80) };
      } finally {
        try{ a && a.close(); }catch(e){} try{ b && b.close(); }catch(e){}
        turnRelayTestRunning = null;
      }
      clog(turnRelayTest.ok ? 'T01' : 'T02', `közvetítő (TURN) adattovábbítás-próba: ${turnRelayTest.ok ? 'MŰKÖDIK' : 'NEM MŰKÖDIK — ' + turnRelayTest.why} (${turnRelayTest.ms} ms)`);
      return turnRelayTest;
    })();
    return turnRelayTestRunning;
  }
  // v3.11: two devices on the same network share their public address. Only
  // a short hash of it is sent, never the address itself.
  // v4.33: only 12 bits (3 hex digits), salted with the room code. The old
  // 48-bit hash had a public salt, so trying all ~4 billion IPv4 addresses
  // gave the address back — and it went out on public MQTT brokers. 12 bits
  // still tell "probably the same wifi", but say nothing about the address.
  let pubHashCache = { key:'', h:'' };
  async function publicAddrHash(){
    const ip = lastNatInfo && lastNatInfo.pubIp;
    if(!ip) return '';
    const key = ip + '|' + (roomCode || '');
    if(pubHashCache.key === key) return pubHashCache.h;
    try{
      const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(APP_ID + '|net2|' + String(roomCode || '').toUpperCase() + '|' + ip));
      const h = Array.from(new Uint8Array(d)).slice(0, 2).map(b=>b.toString(16).padStart(2,'0')).join('').slice(0, 3);
      pubHashCache = { key, h };
      return h;
    }catch(e){ return ''; }
  }
  // v4.33: diagnostics are answered only for devices we actually know: room
  // members, a guest knocking on my room, or the host that answered my knock
  const knownDiagPeers = new Set();
  function isKnownDiagPeer(id){
    return knownDiagPeers.has(id) || knocksHeard.has(id) || !!lobbyPlayers[id] || !!(meta && meta.playerNames[id]) || id === hostPeerId;
  }
  function diagPeerName(id, fallback){
    return cleanText((meta && meta.playerNames[id]) || lobbyPlayers[id] || (knocksHeard.get(id) || {}).name || fallback || 'a másik fél', 16);
  }
  async function buildDiagSummary(){
    // a fresh look at this device's network (at most once a minute; ~8 s)
    if(!lastNatInfo || Date.now() - lastNatCheckAt > 60000){
      lastNatCheckAt = Date.now();
      try{ await checkNat(); }catch(e){}
    }
    if(turnIceServers.length && (!turnRelayTest || Date.now() - turnRelayTest.at > 300000)){
      try{ await runTurnRelayTest(); }catch(e){}
    }
    let peers = 0;
    try{ peers = room && room.getPeers ? Object.keys(room.getPeers() || {}).length : 0; }catch(e){}
    const ua = navigator.userAgent;
    const dev = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac/.test(ua) ? 'Mac' : 'egyéb';
    // v4.33: this goes out on PUBLIC brokers (anyone can read the topic) — only
    // technical facts: no nickname, no connection log, no error texts
    return {
      v: APP_VERSION, dev, apple: IS_APPLE_WEBKIT, inapp: IS_IN_APP_BROWSER,
      mqtt: [dirqOpenCount(), dirqClients.length], turn: turnLoadState, turnN: turnIceServers.length,
      probe: turnProbeInfo ? !!turnProbeInfo.relay : null,
      nat: lastNatInfo ? { host: lastNatInfo.host, mdns: lastNatInfo.mdns, srflx: lastNatInfo.srflx, relay: lastNatInfo.relay, ms: lastNatInfo.ms } : null,
      net: await publicAddrHash(),
      relayOk: turnRelayTest ? turnRelayTest.ok : null,
      unlocked: !!appleNetUnlocked, host: !!isHost, inRoom: !!room, peers,
      online: navigator.onLine, vis: document.visibilityState
    };
  }
  async function sendMyDiag(k, to){
    try{ const d = await buildDiagSummary(); dirqPublish({ t:'diag', k, to: to || '', d }); }catch(e){}
  }
  // ask the other side(s) for their facts and send mine
  const diagAskedAt = new Map();
  function requestDiag(k, reason){
    if(!k) return;
    const last = diagAskedAt.get(k) || 0;
    if(Date.now() - last < 45000) return;          // not more than that
    diagAskedAt.set(k, Date.now());
    clog('D00', `diagnosztika kérése a másik féltől (${reason})`);
    dirqPublish({ t:'diagreq', k });
    sendMyDiag(k, '');
  }
  // In words: where the problem is. `me` and `other` are summaries (other may be missing).
  function diagnose(me, other, otherName){
    const who = otherName || 'a másik fél';
    const out = [];
    const facts = (d, label)=>{
      const n = d && d.nat;
      const you = label === 'A te eszközöd';
      const tryIt = you ? 'Próbáld mobilneten, vagy a blokkoló nélkül.' : 'Próbálja mobilneten, vagy a blokkoló nélkül.';
      if(d && d.mqtt && d.mqtt[1] && d.mqtt[0] === 0) out.push(`${label} nem éri el a szobalista-szervereket (MQTT 0/${d.mqtt[1]}) — a hálózata vagy egy blokkoló tiltja őket.`);
      if(d && d.online === false) out.push(`${label} szerint nincs internetkapcsolat.`);
      if(n && n.srflx === 0 && n.relay === 0){
        out.push(`${label} semmilyen hálózati címet nem tud szerezni (se STUN, se közvetítő) — a hálózat vagy egy blokkoló (VPN-es reklámszűrő, céges/iskolai wifi, router-védelem) tiltja a kapcsolatot. ${tryIt}`);
      } else if(n && n.relay === 0){
        const why = d.turn === 'failed' ? 'nem töltődött be (tiltja valami, vagy nincs internet)'
                  : d.turn === 'dead' ? 'betöltődött, de a szerver nem ad címet — valószínűleg elfogyott a közvetítő-szolgáltató havi kerete'
                  : d.turn === 'loading' ? 'még töltődik' : 'nem ad címet';
        out.push(`${label} eszközén nem működik a közvetítő (TURN ${why}); közvetlenül (STUN) tud kapcsolódni, de ha a másik oldal hálózata ezt nem engedi, nem jön létre a kapcsolat.`);
      }
      if(d && d.vis === 'hidden' && !you) out.push(`${label} játéka a háttérben volt (másik app vagy lezárt képernyő).`);
      if(d && d.inapp) out.push(`${label} a Messenger/Instagram beépített böngészőjében ${you ? 'fut a játék' : 'játszik'} — Safariban vagy Chrome-ban megbízhatóbb.`);
    };
    if(!other){
      out.push(`${who} eszközétől nem jött diagnosztika. Vagy ő sem éri el a háttércsatornát (MQTT), vagy régebbi verziót használ — frissítse az oldalt.`);
      facts(me, 'A te eszközöd');
      return out;
    }
    if(other.v && me.v && other.v !== me.v) out.push(`Eltérő verzió: nálad ${me.v}, ${who}-nál ${other.v} — frissítsétek az oldalt mindkét eszközön.`);
    // v3.16: the relay test is the strongest evidence there is
    const relayDead = [me.relayOk === false ? 'a te eszközödön' : '', other.relayOk === false ? `${who} eszközén` : ''].filter(Boolean);
    if(relayDead.length){
      out.push(`A közvetítő (TURN) ${relayDead.join(' és ')} ad ugyan címet, de ADATOT NEM TOVÁBBÍT (a próbaüzenet nem ért át). Ilyenkor csak azok tudnak összekapcsolódni, akiknek közvetlenül is megy — mobilnetről vagy szigorú hálózatról senki. Leggyakoribb ok: elfogyott a közvetítő-szolgáltató havi ingyenes kerete, vagy a hálózat tiltja a közvetítő forgalmát.`);
    } else if(me.relayOk === true && other.relayOk === true){
      out.push(`A közvetítő mindkét eszközön bizonyítottan továbbítja az adatot.`);
    }
    // v3.11: the same network (same public address) — the classic same-wifi case
    const sameNet = !!(me.net && other.net && me.net === other.net);
    if(sameNet){
      if(me.apple && !me.unlocked){
        out.push(`Ugyanazon a hálózaton (wifin) vagy, mint ${who}, és ezen az iPhone-on nincs bekapcsolva az „iPhone-kapcsolat javítása”. Ilyenkor az iPhone elrejti a helyi címét, a router pedig gyakran nem engedi, hogy a két eszköz a közös internetcímen át találja meg egymást. Megoldás: koppints az „iPhone-kapcsolat javítása” gombra, és engedélyezd a mikrofont (a játék nem vesz fel semmit) — vagy válts mobilnetre.`);
      } else if(other.apple && !other.unlocked){
        out.push(`${who} ugyanazon a hálózaton (wifin) van, mint te, és az ő iPhone-ján nincs bekapcsolva az „iPhone-kapcsolat javítása”. Ilyenkor az iPhone elrejti a helyi címét, a router pedig gyakran nem engedi, hogy a két eszköz a közös internetcímen át találja meg egymást. Megoldás: ${who} koppintson az „iPhone-kapcsolat javítása” gombra, és engedélyezze a mikrofont — vagy váltson mobilnetre.`);
      } else {
        out.push(`Ugyanazon a hálózaton (wifin) vagytok ${who}-val, és a router nem engedi, hogy a két eszköz a közös internetcímen át találja meg egymást. Megoldás: az egyik eszköz váltson mobilnetre, vagy a routerben kapcsold ki a kliensek elkülönítését (AP isolation / vendéghálózat).`);
      }
    }
    facts(me, 'A te eszközöd');
    facts(other, who);
    const mr = me.nat ? me.nat.relay : null, or = other.nat ? other.nat.relay : null;
    if(mr > 0 && or > 0 && out.length <= 1 && !sameNet && !relayDead.length){
      out.push(`Mindkét eszköz kap közvetítő címet, és mindkettő hallja a másikat, a közvetlen kapcsolat mégsem jön létre. Ilyenkor a közvetítő szerver utasíthatja el a forgalmat (Metered keret), vagy egy tűzfal/router-védelem szakítja meg a már induló kapcsolatot.`);
    }
    if(!out.length) out.push('Mindkét eszköz hálózata rendben lévőnek tűnik — valószínűleg átmeneti hiba volt. Próbáljátok újra.');
    return out;
  }
  function fmtDiag(d){
    if(!d) return '—';
    const n = d.nat ? `helyi ${d.nat.host}, álnév ${d.nat.mdns}, STUN ${d.nat.srflx}, közvetítő ${d.nat.relay}` : 'nincs mérés';
    const rt = d.relayOk === true ? 'közvetítő-próba: MŰKÖDIK · ' : d.relayOk === false ? 'közvetítő-próba: NEM MŰKÖDIK · ' : '';
    return rt + `v${d.v} · ${d.dev}${d.apple ? ` (Apple, helyi-cím javítás: ${d.unlocked ? 'BE' : 'ki'})` : ''}${d.net ? ' · hálózat #' + d.net : ''}${d.inapp ? ' · beépített böngésző' : ''} · MQTT ${d.mqtt ? d.mqtt.join('/') : '?'} · TURN: ${d.turn} (${d.turnN}) · címek: ${n} · ${d.host ? 'szobanyitó' : 'vendég'}, kapcsolódott társak: ${d.peers} · ${d.online === false ? 'OFFLINE' : 'online'} · ${d.vis === 'hidden' ? 'háttérben' : 'előtérben'}`;
  }
  async function showJoinDiagnosis(){
    const box = document.getElementById('join-diag');
    if(!box) return;
    box.classList.remove('hidden');
    box.innerHTML = '🔎 <b>Diagnózis készül…</b> (a szobanyitó eszközének adatait is lekérem)';
    const key = pendingKnockKey || lastJoinKnockKey;
    if(key){ diagAskedAt.delete(key); requestDiag(key, 'sikertelen csatlakozás'); }
    const me = await buildDiagSummary();
    for(let i = 0; i < 10 && !latestPeerDiag(); i++) await new Promise(r=>setTimeout(r, 500));
    const other = latestPeerDiag();
    const lines = diagnose(me, other && other.d, other && diagPeerName(other.id, 'a szobanyitó') || 'a szobanyitó');
    const fixHere = IS_APPLE_WEBKIT && !appleNetUnlocked && other && other.d && me.net && other.d.net === me.net;
    box.innerHTML = '🔎 <b>Diagnózis:</b><ul>' + lines.map(l=>'<li>' + escapeHtml(l) + '</li>').join('') + '</ul>' +
      (fixHere ? '<div style="margin-top:8px;text-align:center;"><button class="secondary small" id="join-diag-fix">📶 iPhone-kapcsolat javítása és újrapróbálás</button></div>' : '') +
      '<div style="margin-top:6px;opacity:.8;">A részletek (mindkét eszközé) a fenti ⓘ jelre koppintva másolhatók.</div>';
    const fb = document.getElementById('join-diag-fix');
    if(fb) fb.addEventListener('click', ()=>{
      const orig = document.getElementById('btn-apple-fix-join');
      if(orig) orig.click(); else unlockAppleLocalNetwork();
    });
    clog('D02', 'diagnózis: ' + lines.join(' | '));
  }
  // the freshest diagnostic from anyone else about the current situation
  function latestPeerDiag(){
    let best = null;
    peerDiags.forEach((v, id)=>{ if(Date.now() - v.at < 180000 && (!best || v.at > best.at)) best = { id, ...v }; });
    return best;
  }
  // the room code is never sent in the clear, only a short hash of it
  // v4.12: slow (PBKDF2) like every other value derived from a room code that
  // goes out on a public network — a fast hash of a 5-letter code can be
  // reversed by simply trying all ~33 million codes.
  async function knockKeyFor(code){
    try{
      const b = await slowCodeBits('knock', String(code).toUpperCase(), 96);
      return Array.from(b, x=>x.toString(16).padStart(2,'0')).join('');
    }catch(e){ return ''; }
  }
  // phones: once the direct list works, drop the WebRTC one (never while in a room —
  // there the room shares its connections)
  function stopWebrtcDirectoryOnPhone(){
    if(!IS_MOBILE || room || !dirTransports.length) return;
    mobileDirGen++;                                   // stops the phone's network-switching check
    dirTransports.forEach(t=>{ try{ if(t.room && typeof t.room.leave === 'function') t.room.leave(); }catch(e){} });
    dirTransports = [];
    updateDirectoryStatusUI();
  }
  async function startDirectMqttDirectory(){
    let lib = null;
    try{
      const mod = await Promise.race([
        import('../vendor/mqtt.js'),
        new Promise((_, rej)=>setTimeout(()=>rej(new Error('timeout')), 12000))
      ]);
      lib = (mod && mod.default && typeof mod.default.connect === 'function') ? mod.default : mod;
      if(!lib || typeof lib.connect !== 'function') throw new Error('no mqtt');
    }catch(e){
      dirqState = 'failed';
      try{ console.warn('[PIC-ASS-O] direct MQTT room list unavailable:', e && e.message); }catch(err){}
      updateDirectoryStatusUI();
      return;
    }
    DIRQ_BROKERS.forEach(url=>{
      try{
        const client = lib.connect(url, {
          clean:true, keepalive:30, connectTimeout:10000, reconnectPeriod:5000,
          clientId: 'pic_' + String(selfId).slice(0,12) + '_' + Math.random().toString(36).slice(2,7)
        });
        client.on('connect', ()=>{
          try{ fbOnBrokerConnect(client); }catch(e){}
          clog('M01', `MQTT kapcsolódva: ${String(url).replace(/^wss?:\/\//,'')}`);
          dirqConnectedOnce = true; dirqState = 'ok';
          try{
            client.subscribe(DIRQ_TOPIC, { qos:0 }, ()=>{ dirqPublish({ t:'here' }); announceMyRoom(); });
          }catch(e){}
          stopWebrtcDirectoryOnPhone();
          updateDirectoryStatusUI();
        });
        client.on('message', dirqOnMessage);
        client.on('message', fbOnMessage);
        client.on('error', ()=>{});
        client.on('close', ()=>{ clog('M02', `MQTT kapcsolat bontva: ${String(url).replace(/^wss?:\/\//,'')}`); try{ updateDirectoryStatusUI(); }catch(e){} });
        dirqClients.push({ url, client });
      }catch(e){}
    });
    setInterval(()=>dirqPublish({ t:'here' }), DIRQ_HERE_MS);
  }
  // v4.33: the public MQTT brokers are needed only for the direct (P2P) way.
  // While the own game server works, nobody's address goes to three outside
  // brokers: they are started only if the server does not answer within 3 s,
  // or later, if it stays unreachable for 10 s.
  let dirqStarted = false;
  function ensureDirectMqttDirectory(why){
    if(dirqStarted) return;
    dirqStarted = true;
    try{ clog('M00', 'nyilvános MQTT-szobalista indul: ' + why); }catch(e){}
    startDirectMqttDirectory();
  }
  if(!SRV.enabled) ensureDirectMqttDirectory('nincs saját szerver beállítva');
  else {
    SRV.ready(3000).then(up=>{ if(!up) ensureDirectMqttDirectory('a játékszerver nem válaszolt'); });
    let srvDownSince = 0;
    setInterval(()=>{
      if(dirqStarted) return;
      if(SRV.up){ srvDownSince = 0; return; }
      if(!srvDownSince) srvDownSince = Date.now();
      else if(Date.now() - srvDownSince > 10000) ensureDirectMqttDirectory('a játékszerver 10 mp óta nem érhető el');
    }, 2000);
  }
  // host side of knocking: keep my key in step with the room I'm hosting
  setInterval(async ()=>{
    const want = (isHost && roomCode) ? String(roomCode) : '';
    if(want === myKnockKeyCode) return;
    myKnockKeyCode = want;
    knocksHeard.clear();
    myKnockKey = want ? await knockKeyFor(want) : '';
  }, 1000);
  function relaySummary(){
    let open = 0, total = 0;
    try{ open += dirqOpenCount(); total += dirqClients.length; }catch(e){}
    dirTransports.forEach(t=>{
      try{
        const socks = (t.getSockets && t.getSockets()) || {};
        Object.values(socks).forEach(ws=>{ total++; if(ws && ws.readyState === 1) open++; });
      }catch(e){}
    });
    return { open, total };
  }
  function updateDirectoryStatusUI(){
    const peers = directoryPeerCount();
    const countEl = document.getElementById('global-player-count');
    if(countEl) countEl.textContent = `🧑‍🎨 Jelenleg ${peers+1} játékos játszik`;
    const st = document.getElementById('room-list-status');
    if(!st) return;
    if(dirPaused){
      st.textContent = ' ⏸ a szobalista ki van kapcsolva, mert az előző betöltés összeomlott — koppints ide a bekapcsolásához';
      st.style.cursor = 'pointer';
      return;
    }
    if(SRV.up){   // v4.00
      st.textContent = `${peers+1} játékos online`; st.classList.add('ok');
      st.style.cursor = 'pointer';
      st.title = 'A szobák és a játék a saját játékszerveren keresztül mennek.';
      setRoomEmpty('Még nincs nyitva szoba', 'Hozz létre egyet, és hívd meg a többieket!');
      updateAppleFixUI();
      return;
    }
    const { open, total } = relaySummary();
    const age = Date.now() - dirStartedAt;
    let txt;
    if(open === 0 && age > 15000) txt = '🔴 nincs kapcsolat a hálózathoz';
    else if(open === 0) txt = '🟡 kapcsolódás…';
    else if(peers === 0 && dirConnErrors > 0 && turnIceServers.length === 0 && IS_APPLE_WEBKIT && !appleNetUnlocked)
      txt = '🟠 találtam másik játékost, de az iPhone nem tud vele kapcsolatot építeni — lásd lent';
    else if(turnLoadState === 'dead')
      txt = '🔴 a közvetítő szerver nem működik (valószínűleg elfogyott a havi ingyenes keret) — csak azonos wifin lévők tudnak kapcsolódni';
    else if(peers === 0 && dirConnErrors > 0 && turnIceServers.length > 0)
      // TURN was already offered on this very attempt and it STILL failed —
      // worth saying explicitly, since it points at the relay/network
      // itself rather than at the hidden-local-address problem.
      txt = '🟠 találtam másik játékost, de a közvetítő szerveren keresztül sem sikerült kapcsolódni';
    else if(peers === 0 && dirConnErrors > 0) txt = '🟠 találtam másik játékost, de nem sikerült vele kapcsolatot építeni';
    else if(peers === 0) txt = `🟢 kapcsolódva · még nincs más online`;
    else txt = `🟢 ${peers+1} játékos online`;
    st.textContent = txt.replace(/^[🟢🟡🟠🔴]\s*/u, ''); st.classList.toggle('ok', txt.startsWith('🟢'));
    st.style.cursor = 'pointer';
    st.title = `Hálózati szerverek: ${open}/${total} elérhető. Talált játékosok: ${peers}. Koppints a részletekért.`;
    // "No rooms" is only true if we can actually hear the others. When every
    // connection failed we simply don't know — say that instead.
    if(peers === 0 && dirConnErrors > 0) setRoomEmpty('Most nem látom a szobákat', 'Nem jött létre kapcsolat a többi eszközzel — ettől még lehet nyitott szoba.');
    else setRoomEmpty('Még nincs nyitva szoba', 'Hozz létre egyet, és hívd meg a többieket!');
    updateAppleFixUI();
  }

  // Quick, honest network check — no server involved. Two STUN servers are
  // asked from the SAME local socket: if the router maps them to different
  // public ports it is a "symmetric" NAT, where a direct device-to-device
  // connection to another strict network is impossible in principle.
  function checkNat(){
    return new Promise(resolve=>{
      if(typeof RTCPeerConnection === 'undefined'){ resolve('ez a böngésző nem támogatja a WebRTC-t'); return; }
      let pc, done = false;
      const srflx = []; let globalV6 = 0;
      let hostRaw = 0, hostMdns = 0, relayCount = 0;
      const natT0 = Date.now();
      const finish = ()=>{
        if(done) return; done = true;
        try{ pc.close(); }catch(e){}
        // how this device shows its LOCAL address — the key fact for same-wifi play
        const relayTxt = turnIceServers.length
          ? (relayCount ? '; közvetítő (TURN) szerver ELÉRHETŐ' : '; közvetítő (TURN) szerver NEM érhető el erről az eszközről')
          : '';
        const local = hostRaw ? 'a helyi cím látható'
          : hostMdns ? 'a helyi cím álnéven (mDNS) látszik'
          : 'a helyi cím REJTVE van' + (IS_APPLE_WEBKIT ? ' (iPhone/Safari — használd a „Kapcsolat javítása" gombot)' : '');
        lastNatInfo = { host: hostRaw, mdns: hostMdns, srflx: srflx.length, relay: relayCount, ms: Date.now() - natT0,
                        pubIp: (srflx.find(c=>!String(c.ip).includes(':')) || srflx[0] || {}).ip || '' };
        if(srflx.length === 0){
          resolve('a STUN-szerverek nem érhetők el — a hálózat blokkolhatja a WebRTC-t; ' + local + relayTxt);
        } else if(new Set(srflx.map(c=>c.ip)).size === 1 && new Set(srflx.map(c=>c.port)).size > 1){
          resolve('szigorú (szimmetrikus) NAT — másik szigorú hálózattal nem tud közvetlenül kapcsolódni' + (globalV6 ? ' (IPv6 címe van, ez néha segít)' : '') + '; ' + local + relayTxt);
        } else {
          resolve('nyitott NAT — a közvetlen kapcsolat valószínűleg működik' + (globalV6 ? ' (IPv6 is van)' : '') + '; ' + local + relayTxt);
        }
      };
      try{
        pc = new RTCPeerConnection({ iceServers:[
          { urls:'stun:stun.l.google.com:19302' }, { urls:'stun:stun.cloudflare.com:3478' } ].concat(turnIceServers) });
        pc.createDataChannel('nat');
        pc.onicecandidate = (e)=>{
          if(!e.candidate){ finish(); return; }
          const m = /\s(\S+)\s(\d+)\styp\s(\w+)/.exec(e.candidate.candidate || '');
          if(!m) return;
          if(m[3] === 'srflx') srflx.push({ ip:m[1], port:m[2] });
          if(m[3] === 'relay') relayCount++;
          if(m[3] === 'host'){
            if(/\.local$/i.test(m[1])) hostMdns++;
            else{
              hostRaw++;
              if(m[1].includes(':') && !/^(fe80|fc|fd)/i.test(m[1])) globalV6++;
            }
          }
        };
        pc.createOffer().then(o=>pc.setLocalDescription(o)).catch(finish);
        setTimeout(finish, turnIceServers.length ? 8000 : 5000);
      }catch(e){ finish(); }
    });
  }
  async function showNetDiagnostics(){
    const lines = [`PIC-ASS-O v${APP_VERSION}`];
    try{
      lines.push(`Szobalista közvetlenül (MQTT, WebRTC nélkül): ${dirqOpenCount()}/${dirqClients.length} bróker elérhető, talált játékosok: ${dirqPeerCount()}` + (dirqState === 'failed' ? ' — NEM töltődött be' : ''));
      dirqClients.forEach(c=>lines.push(`   ${c.client && c.client.connected ? 'OK' : 'nincs kapcsolat'}  ${String(c.url).replace(/^wss?:\/\//,'')}`));
    }catch(e){}
    if(IS_MOBILE && dirTransports.length === 0 && dirqConnectedOnce) lines.push('WebRTC-s szobalista: telefonon kikapcsolva (a közvetlen lista működik)');
    // v2.96: the game room's own signalling servers
    try{
      if(roomCode && ROOM_NET === 'mqtt' && TrysteroMqtt && TrysteroMqtt.getRelaySockets){
        const socks = TrysteroMqtt.getRelaySockets() || {};
        const ent = Object.entries(socks);
        lines.push(`A szoba jelzőszerverei (mqtt): ${ent.filter(([u,ws])=>ws && ws.readyState === 1).length}/${ent.length} elérhető`);
        ent.forEach(([url, ws])=>lines.push(`   ${ws ? ['nyitás…','OK','záródik','ZÁRVA'][ws.readyState] : '—'}  ${String(url).replace(/^wss?:\/\//,'')}`));
      }
    }catch(e){}
    if(isHost && knocksHeard.size){
      knocksHeard.forEach((k)=>lines.push(`Csatlakozni próbált (MQTT-n hallottam): ${k.name}, ${k.count}× — utoljára ${Math.round((Date.now()-k.last)/1000)} mp-e`));
    }
    if(!isHost && roomCode) lines.push(`A szobanyitó ${knockAckedAt || lastJoinKnockAcked ? 'VÁLASZOLT a kopogtatásomra (hall engem)' : 'nem válaszolt a kopogtatásomra'}${joinRetriedEver ? ' · automatikus újrapróbálás megtörtént' : ''}`);
    dirTransports.forEach(t=>{
      let open = 0, total = 0;
      try{
        const socks = (t.getSockets && t.getSockets()) || {};
        Object.values(socks).forEach(ws=>{ total++; if(ws && ws.readyState === 1) open++; });
      }catch(e){}
      lines.push(`Jelzőszerverek (${t.name}): ${open}/${total} elérhető, talált játékosok: ${t.peers.size}`);
      // v2.60: list each signalling server by name, so two devices' lists
      // can be compared (do they actually share a working server?)
      try{
        const socks = (t.getSockets && t.getSockets()) || {};
        Object.entries(socks).forEach(([url, ws])=>{
          const st = ws ? ['nyitás…','OK','záródik','ZÁRVA'][ws.readyState] : '—';
          lines.push(`   ${st}  ${String(url).replace(/^wss?:\/\//,'')}`);
        });
      }catch(e){}
    });
    if(dirTransports.length === 0 && !dirqConnectedOnce) lines.push('Jelzőszerverek: még nincs kapcsolat');
    lines.push(`Sikertelen kapcsolatépítések (szobalista): ${dirConnErrors}`);
    // v2.77: the game room's own connection (joining / lobby)
    if(roomCode){
      let peers = 0;
      try{ peers = room && typeof room.getPeers === 'function' ? Object.keys(room.getPeers() || {}).length : 0; }catch(e){}
      lines.push(`Szoba: ${roomCode} (hálózat: ${ROOM_NET}) · ${isHost ? 'szobanyitó' : 'vendég'} · kapcsolódott társak: ${peers}${(room && room.fallbackPeerCount && room.fallbackPeerCount()) ? ` (ebből tartalék úton, MQTT-n: ${room.fallbackPeerCount()})` : ''} · sikertelen kapcsolatépítések a szobában: ${roomConnErrors}`);
    }
    recentConnErrors.forEach(e=>lines.push('Hiba: ' + e));
    if(IS_APPLE_WEBKIT) lines.push(`Apple böngészőmotor: igen${IS_IN_APP_BROWSER ? ' (beépített böngésző — pl. Messenger)' : ''} · helyi-cím javítás: ${appleNetUnlocked ? 'bekapcsolva' : 'nincs bekapcsolva'}`);
    lines.push('Közvetítő (TURN): ' + ({
      off:'nincs beállítva', loading:'betöltés…', failed:'a betöltés NEM sikerült (rossz API-kulcs, elfogyott a keret, vagy hálózati hiba lehet)',
      ok:`beállítva (${turnIceServers.length} szerver), minden kapcsolat ezt is felajánlja`,
      dead:`a belépési adatok megjöttek (${deadTurnCount} szerver), de a szerver NEM ad közvetítő címet — elfogyott a közvetítő-szolgáltató havi kerete, törölték a hozzáférést, vagy ez a hálózat blokkolja`
    }[turnLoadState] || turnLoadState));
    lines.push('Böngésző: ' + navigator.userAgent);
    lines.push('Hálózat ellenőrzése…');
    const st = document.getElementById('room-list-status');
    if(st) st.textContent = ' ⏳ hálózat ellenőrzése…';
    lines[lines.length-1] = 'Ennek az eszköznek a hálózata: ' + await checkNat();
    // v2.74: raw numbers — they tell a blocked network apart from a browser
    // that stops gathering addresses early
    if(lastNatInfo) lines.push(`Címjelöltek: helyi ${lastNatInfo.host}, álnév ${lastNatInfo.mdns}, STUN ${lastNatInfo.srflx}, közvetítő ${lastNatInfo.relay} · ${lastNatInfo.ms} ms`);
    if(turnProbeInfo) lines.push(`Induláskori TURN-próba: ${turnProbeInfo.relay ? 'kapott közvetítő címet' : 'NEM kapott közvetítő címet'} (${turnProbeInfo.ms} ms)`);
    if(turnIceServers.length){
      lines.push('Közvetítő adattovábbítás-próba…');
      const rt = await runTurnRelayTest();
      lines[lines.length-1] = `Közvetítő adattovábbítás-próba: ${rt.ok ? 'MŰKÖDIK (a próbaüzenet átért)' : 'NEM MŰKÖDIK — ' + rt.why} (${rt.ms} ms)`;
    }
    if(appleFixFailure) lines.push(`Helyi-cím javítás eredménye: ${appleFixFailure.result}${appleFixFailure.errName ? ' / ' + appleFixFailure.errName : ''}`);
    if(IS_APPLE_WEBKIT && lastNatInfo && lastNatInfo.srflx === 0 && lastNatInfo.relay === 0){
      lines.push('');
      lines.push('👉 Ez az iPhone most egyetlen külső címet sem kapott. Próbáld ezeket, egyenként:');
      lines.push('1. Nyomd meg az „iPhone-kapcsolat javítása” gombot, és engedélyezd a mikrofont.');
      lines.push('2. Beállítások → Safari → Speciális → Fejlett követés- és ujjlenyomat-védelem: „Ki” vagy „Privát böngészés”.');
      lines.push('3. Beállítások → Wi-Fi → (i) a hálózat mellett → „IP-cím követésének korlátozása” kikapcsolása.');
      lines.push('4. Kapcsold ki a VPN-t / iCloud privát továbbítást, ha be van kapcsolva.');
      lines.push('5. Próbáld mobilnettel (wifi ki): ha így megy, a wifi-router/hálózat szűr.');
    }
    updateDirectoryStatusUI();
    // v3.10: the other side's facts (over MQTT) and the verdict
    try{
      const k = currentDiagKey();
      if(k){
        diagAskedAt.delete(k); requestDiag(k, 'ⓘ jelentés');
        for(let i = 0; i < 8 && !latestPeerDiag(); i++) await new Promise(r=>setTimeout(r, 500));
      }
      const me = await buildDiagSummary();
      lines.push('— Ez az eszköz röviden —', fmtDiag(me));
      const others = [...peerDiags.entries()].filter(([id, v])=>Date.now() - v.at < 180000);
      others.forEach(([id, v])=>{
        lines.push(`— ${diagPeerName(id, '?')} eszköze (automatikusan, a háttércsatornán; ${Math.round((Date.now()-v.at)/1000)} mp-es) —`, fmtDiag(v.d));
      });
      const o = latestPeerDiag();
      lines.push('— 🔎 DIAGNÓZIS —');
      if(o || roomCode || lastJoinKnockKey) diagnose(me, o && o.d, o && diagPeerName(o.id)).forEach(l=>lines.push('• ' + l));
      else diagnose(me, { v: me.v, mqtt:[1,1], nat:{ relay:1, srflx:1 } }, '').forEach(l=>lines.push('• ' + l));
    }catch(e){}
    lines.push('— Kapcsolati napló (utolsó 25 esemény) —');
    connLog.slice(-25).forEach(l=>lines.push(l));
    const report = lines.join('\n');
    // iPhone won't let you select text in an alert, so the report is also
    // put on the clipboard when the browser allows it
    let copied = false;
    try{
      if(navigator.clipboard && navigator.clipboard.writeText){ await navigator.clipboard.writeText(report); copied = true; }
    }catch(e){}
    alert(report + (copied ? '\n\n(📋 A szöveg a vágólapra került — beillesztheted egy üzenetbe.)' : ''));
  }
  (function(){
    const st = document.getElementById('room-list-status');
    if(st) st.addEventListener('click', (e)=>{
      e.preventDefault(); e.stopPropagation();
      if(dirPaused){ startDirectoryTransports(); return; }
      showNetDiagnostics();
    });
  })();

  const ROOM_EMPTY_HTML = '<div class="room-empty"><span class="room-empty-ico"><svg viewBox="0 0 32 24" aria-hidden="true"><circle cx="11" cy="7" r="4.5" fill="currentColor"/><path d="M2 22c.8-6 4.5-8.5 9-8.5s8.2 2.5 9 8.5Z" fill="currentColor"/><circle cx="22" cy="8" r="3.8" fill="currentColor" opacity=".75"/><path d="M19 13.8c.9-.2 1.9-.3 3-.3 4 0 7.2 2.2 8 8.5h-8.2c-.3-3.5-1.3-6.2-2.8-8.2Z" fill="currentColor" opacity=".75"/></svg></span><span class="room-empty-txt"><b id="room-empty-title">Még nincs nyitva szoba</b><p id="room-list-empty">Hozz létre egyet, és hívd meg a többieket!</p></span></div>';
  function setRoomEmpty(title, sub){
    const t = document.getElementById('room-empty-title'), p = document.getElementById('room-list-empty');
    if(t) t.textContent = title; if(p) p.textContent = sub;
  }
  function renderRoomList(){
    const listEl = document.getElementById('room-list');
    // v4.17: joinable rooms first (public, waiting), full rooms last
    const isFull = r => r.max > 0 && r.players >= r.max;
    const rank = r => isFull(r) ? 3 : (r.isPrivate ? 2 : (r.inGame ? 1 : 0));
    const rooms = [...knownRooms.values()].sort((a,b)=>
      (rank(a) - rank(b)) || a.name.localeCompare(b.name, 'hu'));
    const sig = rooms.map(r=>[r.key,r.isPrivate?1:0,r.name,r.hostName,r.players,r.max,r.inGame?1:0].join('|')).join('~');
    if(sig === lastRoomListSig) return;
    lastRoomListSig = sig;
    if(rooms.length === 0){
      listEl.innerHTML = ROOM_EMPTY_HTML;
      return;
    }
    // v4.17: compact, scannable rows — name, host, head-count, status in
    // words (not just colour) and one clear action
    listEl.innerHTML = rooms.map(r => {
      const full = isFull(r);
      const players = Math.max(0, Number(r.players) || 0), max = Math.max(0, Number(r.max) || 0);
      const count = `${players}${max ? '/' + max : ''} játékos`;
      const status = full ? '<span class="rs rs-full">Megtelt</span>'
        : (r.inGame ? '<span class="rs rs-game">Játék folyik</span>' : '<span class="rs rs-wait">Várakozik</span>');
      const kind = (r.isPrivate ? '<span class="rs rs-priv">🔒 Zárt</span>' : '') + (r.regOnly ? '<span class="rs rs-priv" title="Csak regisztrált játékosok léphetnek be">✔ Csak regisztráltak</span>' : '');
      const action = full ? 'Megtelt' : (r.isPrivate ? 'Kóddal' : 'Belépés');
      const initial = escapeHtml((Array.from(String(r.hostName || '?').trim())[0] || '?').toUpperCase());
      return `
      <div class="room-item ${r.isPrivate ? 'is-private' : 'is-public'}${full ? ' full' : ''}" data-key="${escapeHtml(r.key)}" role="button" tabindex="${full ? -1 : 0}" aria-disabled="${full ? 'true' : 'false'}">
        <span class="ri-av" aria-hidden="true">${initial}</span>
        <div class="ri-main">
          <div class="room-item-name">${escapeHtml(r.name)}</div>
          <div class="room-item-meta">${r.verified ? '<span class="acct-badge" title="Regisztrált játékos">✔</span>' : ''}${escapeHtml(r.hostName)} szobája</div>
          <div class="ri-tags"><span class="rs rs-count">👥 ${count}</span>${status}${kind}</div>
        </div>
        <span class="ri-go">${action}</span>
      </div>`;
    }).join('');
    listEl.querySelectorAll('.room-item:not(.full)').forEach(el=>{
      el.addEventListener('keydown', (e)=>{ if(e.key === 'Enter' || e.key === ' '){ e.preventDefault(); el.click(); } });
    });
    listEl.querySelectorAll('.room-item:not(.full)').forEach(el=>{
      el.addEventListener('click', ()=>{
        const info = knownRooms.get(el.dataset.key);
        if(!info) return;
        const nameEl = document.getElementById('home-name');
        const warn = document.getElementById('home-warning');
        if(!nameEl.value.trim()){ warn.textContent = 'Írd be előbb a neved!'; return; }
        { const np = Account.nameProblem(nameEl.value); if(np){ warn.textContent = np; return; } }
        warn.textContent = '';
        myName = nameEl.value.trim().slice(0,16);
        sndClick();
        if(info.isPrivate){
          // Closed room: ask for the code first, then join from the join screen.
          setJoinScreenMode({ fp: info.fp, name: info.name });
          showOnly(['screen-join']);
          const codeEl = document.getElementById('join-code');
          codeEl.value = '';
          setTimeout(()=>{ try{ codeEl.focus(); }catch(e){} }, 50);
        } else {
          // Public room: no code needed — join immediately.
          setJoinScreenMode(null);
          document.getElementById('join-code').value = info.code;
          showOnly(['screen-join']);
          document.getElementById('btn-join-room').click();
        }
      });
    });
  }

  // The join screen doubles as the "enter the code" screen for closed rooms.
  function setJoinScreenMode(privateInfo){
    pendingPrivateRoom = privateInfo || null;
    document.getElementById('apple-fix-join-wrap').classList.add('hidden');
    const section = document.getElementById('join-code-section');
    const preview = document.getElementById('join-room-preview');
    const warn = document.getElementById('join-warning');
    warn.textContent = '';
    warn.style.color = 'var(--red)';
    if(privateInfo){
      section.style.display = '';
      preview.textContent = `🔒 „${privateInfo.name}” — zárt szoba. Írd be a szoba kódját a belépéshez!`;
      preview.classList.remove('hidden');
    } else {
      section.style.display = 'none';
      preview.classList.add('hidden');
    }
  }

  // =====================================================================
  // Chat — text messages + short voice notes, available on every screen
  // once connected (floats above the fullscreen drawing mode too).
  // =====================================================================
  let chatUnread = 0;
  let mediaRecorder = null, recordedChunks = [], recordStopTimer = null;
  let recordStream = null, recordStarting = false, recordDiscard = false;
  let typingPeers = new Map(); // peerId -> name, currently typing
  let iAmTyping = false;
  let typingStopTimer = null;

  // v2.75: no separate chat-sound switch any more — the chat ping is a game
  // sound, so the Játékhangok volume slider controls it.
  const chatSoundEnabled = true;
  function updateChatSoundIcon(){}

  const EMOJI_PICKS = [
    '😀','😂','🤣','😅','😉','😊','😍','😘','😜','🤔','😎','🥳',
    '😱','😭','😡','🤯','👍','👎','👏','🙌','🙏','💪','🤝','✌️',
    '❤️','💔','🔥','⭐','🎉','🎨','✏️','🏆','😴','🤫','👀','💡'
  ];

  function escapeHtml(s){
    // Quotes are escaped too: this is also used inside HTML attributes
    // (title="…", data-…="…"), where a bare " would let a player's name break out.
    return String(s === undefined || s === null ? '' : s)
      .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
      .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
  }
  function updateChatBadge(){
    const badge = document.getElementById('chat-unread-badge');
    if(chatUnread > 0){ badge.textContent = chatUnread > 9 ? '9+' : String(chatUnread); badge.classList.remove('hidden'); }
    else badge.classList.add('hidden');
  }
  function formatClockTime(ts){
    const d = new Date(ts || Date.now());
    return String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0');
  }
  // =====================================================================
  // Chat: every message gets an id, so it can be replied to and reacted to.
  // Everything that arrives from another device is validated first: ids must
  // look like ids, reaction emojis must come from the fixed list, and all
  // text is escaped before it is shown.
  // =====================================================================
  const CHAT_QUICK_REACTIONS = ['👍','😂','❤️','😱','👏','🤔','😡'];
  const CHAT_MAX_MESSAGES = 250;      // how many messages stay in the panel
  const chatMsgIndex = new Map();     // message id -> { name, snippet, el, mine }
  const chatReactions = new Map();    // message id -> Map(emoji -> Set(peerId))
  let replyingTo = null;              // { id, name, snippet } while a reply is being written
  function newMsgId(){ return Date.now().toString(36) + Math.random().toString(36).slice(2,8); }
  function cleanMsgId(v){ const t = String(v || ''); return /^[a-z0-9]{6,24}$/i.test(t) ? t : ''; }
  function chatSnippet(data){ return data.type === 'voice' ? '🎙️ hangüzenet' : String(data.text || '').slice(0,80); }
  function resetChatState(){
    chatMsgIndex.clear(); chatReactions.clear();
    clearReply();
  }

  // v3.56: classic text smileys become emoji in chat — on every device the
  // same way, whatever version the sender has. Only stand-alone smileys
  // (space or start/end around them), so links like https:// stay intact.
  const SMILEYS = [
    [">:(", "😠"], [":'(", "😢"], [":-D", "😄"], [":D", "😄"], ["xD", "😆"], ["XD", "😆"],
    [":-)", "🙂"], [":)", "🙂"], ["(:", "🙂"], [":-(", "🙁"], [":(", "🙁"], [";-)", "😉"], [";)", "😉"],
    [":-P", "😛"], [":P", "😛"], [":p", "😛"], [";P", "😜"], [";p", "😜"], [":-O", "😮"], [":O", "😮"], [":o", "😮"],
    [":*", "😘"], [":-*", "😘"], ["<3", "❤️"], ["</3", "💔"], ["B)", "😎"], ["8)", "😎"], [":/", "😕"], [":-/", "😕"],
    [":|", "😐"], ["^^", "😊"], ["^_^", "😊"], ["o_O", "🤨"], ["O_o", "🤨"], ["-_-", "😑"], [":3", "😺"], ["T_T", "😭"]
  ].sort((a,b)=>b[0].length - a[0].length);
  const SMILEY_RE = new RegExp('(^|\\s)(' + SMILEYS.map(([k])=>k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')(?=$|\\s|[.,!?])', 'g');
  const SMILEY_MAP = new Map(SMILEYS);
  // the unmistakable ones work glued to a word too ("ok:)", ":P:P")
  const GLUED = [":-D", ":D", ":-)", ":)", ":-(", ":(", ";-)", ";)", ":-P", ":P", ";P", ":-O", ":O", ":'(", "<3", ">:("];
  const GLUED_RE = new RegExp('(' + GLUED.sort((a,b)=>b.length-a.length).map(k=>k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')(?![A-Za-z0-9])', 'g');
  function smileysToEmoji(t){
    const out = String(t == null ? '' : t).replace(SMILEY_RE, (m, pre, k)=> pre + (SMILEY_MAP.get(k) || k));
    return /https?:\/\//i.test(out) ? out : out.replace(GLUED_RE, k=> SMILEY_MAP.get(k) || k);
  }
  function addChatMessage(data, mine, peerId){
    const el = document.createElement('div');
    el.className = 'chat-msg' + (mine ? ' mine' : '');
    const mid = cleanMsgId(data.id);
    const timeStr = formatClockTime(data.ts);
    const who = `${nameDotHtml(peerId)}${escapeHtml(data.name)}`;
    let html = `<div class="who">${who} <span class="chat-time">${timeStr}</span></div>`;
    const rt = (data.replyTo && typeof data.replyTo === 'object') ? data.replyTo : null;
    if(rt){
      html += `<div class="chat-quote" data-ref="${escapeHtml(cleanMsgId(rt.id))}"><b>${escapeHtml(String(rt.name || '').slice(0,16))}</b> ${escapeHtml(String(rt.snippet || '').slice(0,80))}</div>`;
    }
    if(data.type !== 'voice') html += `<div class="chat-body">${escapeHtml(smileysToEmoji(data.text))}</div>`;
    el.innerHTML = html;
    if(data.type === 'voice'){
      const audioEl = document.createElement('audio');
      audioEl.controls = true;
      // v4.32: no download / save option on the player (the browser's own menu included)
      audioEl.setAttribute('controlsList', 'nodownload noplaybackrate noremoteplayback');
      audioEl.disableRemotePlayback = true;
      audioEl.addEventListener('contextmenu', (e)=>e.preventDefault());
      audioEl.draggable = false;
      // set as a property (never parsed as HTML), and only if it really is audio data
      if(typeof data.dataUrl === 'string' && data.dataUrl.startsWith('data:audio/')) audioEl.src = data.dataUrl;
      el.appendChild(audioEl);
    }
    if(mid){
      // only messages that carry an id can be replied to / reacted to
      el.dataset.mid = mid;
      el.insertAdjacentHTML('beforeend',
        '<div class="chat-reacts"></div>' +
        '<div class="chat-msg-actions">' +
          '<button type="button" class="cm-btn cm-react" title="Reagálás" aria-label="Reagálás emojival">😊</button>' +
          '<button type="button" class="cm-btn cm-reply" title="Válasz" aria-label="Válasz erre az üzenetre">↩</button>' +
        '</div>');
      chatMsgIndex.set(mid, { name:cleanText(data.name, 16), snippet:chatSnippet(data), el, mine:!!mine });
    }
    const list = document.getElementById('chat-messages');
    // v3.46: several people writing at once — messages always land in the
    // order they were written, even if one arrives a moment later
    const ts = Number(data.ts) || Date.now();
    el.dataset.ts = String(ts);
    let before = null;
    for(let c = list.lastElementChild; c; c = c.previousElementSibling){
      if(c.dataset && c.dataset.ts && Number(c.dataset.ts) > ts) before = c; else break;
    }
    list.insertBefore(el, before);
    // A long session used to grow the message list (and with it every voice
    // recording it holds) without any limit. Old messages are dropped from
    // the DOM *and* from the id/reaction indexes together, so the two can't
    // drift apart.
    while(list.children.length > CHAT_MAX_MESSAGES){
      const first = list.firstElementChild;
      if(!first) break;
      const oldMid = first.dataset ? first.dataset.mid : '';
      if(oldMid){ chatMsgIndex.delete(oldMid); chatReactions.delete(oldMid); }
      list.removeChild(first);
    }
    list.scrollTop = list.scrollHeight;
    if(!mine){
      if(chatSoundEnabled) sndChatPing();
      if(data && data.type !== 'voice' && typeof data.text === 'string') srAnnounce(`${cleanName(data.name)}: ${data.text}`);
      if(document.getElementById('chat-panel').classList.contains('hidden')){
        // On a phone, popping the panel open used to cover the drawing the
        // moment a message came in. Instead: bump the icon and bump the
        // unread badge (already visible) — the person opens it when ready.
        // Desktop keeps the old pop-open behaviour, where a small corner
        // panel doesn't get in the way of anything.
        if(IS_MOBILE){
          chatUnread++; updateChatBadge();
          bumpChatIcon();
        } else {
          openChatPanel({ focusInput:false });
        }
      }
    }
  }
  let chatBumpTimer = null;
  function bumpChatIcon(){
    const btn = document.getElementById('chat-toggle-btn');
    btn.classList.remove('bump');
    void btn.offsetWidth;   // restart the animation even if it's already mid-bump
    btn.classList.add('bump');
    clearTimeout(chatBumpTimer);
    chatBumpTimer = setTimeout(()=>btn.classList.remove('bump'), 650);
  }
  function addSystemChatMessage(text){
    const el = document.createElement('div');
    el.className = 'chat-msg system';
    el.textContent = text;
    const list = document.getElementById('chat-messages');
    list.appendChild(el);
    while(list.children.length > CHAT_MAX_MESSAGES){
      const first = list.firstElementChild;
      if(!first) break;
      const oldMid = first.dataset ? first.dataset.mid : '';
      if(oldMid){ chatMsgIndex.delete(oldMid); chatReactions.delete(oldMid); }
      list.removeChild(first);
    }
    list.scrollTop = list.scrollHeight;
    if(document.getElementById('chat-panel').classList.contains('hidden')){
      chatUnread++;
      updateChatBadge();
    }
  }
  // v3.46: the "is typing" line never changes the size of the chat (it used
  // to pop in and out and push the messages around when several people
  // typed), it is always one short line, and a typer who went quiet without
  // a "stopped" message disappears from it after a few seconds.
  const typingSeenAt = new Map();
  function renderTypingIndicator(){
    const el = document.getElementById('chat-typing-indicator');
    const now = Date.now();
    typingPeers.forEach((_, id)=>{ if(now - (typingSeenAt.get(id) || now) > 7000){ typingPeers.delete(id); typingSeenAt.delete(id); } });
    const names = [...typingPeers.values()];
    el.classList.remove('hidden');
    if(names.length === 0){ el.textContent = ''; el.classList.add('idle'); return; }
    el.classList.remove('idle');
    el.textContent = names.length === 1 ? `✏️ ${names[0]} gépel…`
      : names.length === 2 ? `✏️ ${names[0]} és ${names[1]} gépelnek…`
      : `✏️ ${names.length} ember gépel…`;
  }
  setInterval(()=>{ if(typingPeers.size) renderTypingIndicator(); }, 2000);

  // v3.45: the message list follows new messages as long as you are at the
  // bottom (also while the panel was closed, or a picture/voice message grows
  // after it arrived). If you scrolled up to read, a "new message" pill shows.
  let chatStick = true;
  function chatToEnd(){
    const list = document.getElementById('chat-messages');
    list.scrollTop = list.scrollHeight;
    requestAnimationFrame(()=>{ list.scrollTop = list.scrollHeight; });
    const pill = document.getElementById('chat-new-below'); if(pill) pill.classList.add('hidden');
    chatStick = true;
  }
  (function(){
    const list = document.getElementById('chat-messages');
    const panel = document.getElementById('chat-panel');
    const pill = document.createElement('button');
    pill.id = 'chat-new-below'; pill.type = 'button'; pill.className = 'hidden'; pill.textContent = '⬇ Új üzenet';
    pill.addEventListener('click', chatToEnd);
    panel.appendChild(pill);
    list.addEventListener('scroll', ()=>{
      chatStick = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
      if(chatStick) pill.classList.add('hidden');
    }, { passive:true });
    new MutationObserver(muts=>{
      const added = muts.some(m=>m.addedNodes.length);
      if(chatStick || panel.classList.contains('hidden')) chatToEnd();
      else if(added) pill.classList.remove('hidden');
    }).observe(list, { childList:true, subtree:true });
    try{ new ResizeObserver(()=>{ if(chatStick) list.scrollTop = list.scrollHeight; }).observe(list); }catch(e){}
    // resize handle (top-left corner) — size kept on this device
    const KEY = 'picasso-chat-size';
    try{ const v = JSON.parse(localStorage.getItem(KEY) || 'null');
      if(v && v.w && v.h){ panel.style.setProperty('--chat-w', v.w + 'px'); panel.style.setProperty('--chat-h', v.h + 'px'); } }catch(e){}
    const h = document.createElement('div');
    h.id = 'chat-resize'; h.title = 'Húzd a méretezéshez (dupla kattintás: alapméret)';
    panel.appendChild(h);
    let sx = 0, sy = 0, sw = 0, sh = 0, r0 = null;
    h.addEventListener('pointerdown', e=>{
      e.preventDefault(); h.setPointerCapture(e.pointerId);
      const r = panel.getBoundingClientRect();
      sx = e.clientX; sy = e.clientY; sw = r.width; sh = r.height; r0 = r;
      panel.classList.add('resizing');
    });
    h.addEventListener('pointermove', e=>{
      if(!panel.classList.contains('resizing')) return;
      // v3.49: the grabbed (top-left) corner follows the mouse, the opposite
      // (bottom-right) corner stays exactly where it was
      const w = Math.round(Math.min(r0.right - 8, window.innerWidth - 16, Math.max(300, sw + sx - e.clientX)));
      const hh = Math.round(Math.min(r0.bottom - 8, window.innerHeight - 16, Math.max(260, sh + sy - e.clientY)));
      panel.style.setProperty('--chat-w', w + 'px'); panel.style.setProperty('--chat-h', hh + 'px');
      panel.style.maxHeight = 'none';
      panel.style.left = (r0.right - w) + 'px'; panel.style.top = (r0.bottom - hh) + 'px';
      panel.style.right = 'auto'; panel.style.bottom = 'auto';
      if(chatStick) list.scrollTop = list.scrollHeight;
    });
    const end = ()=>{
      if(!panel.classList.contains('resizing')) return;
      panel.classList.remove('resizing');
      const r = panel.getBoundingClientRect();
      try{ localStorage.setItem(KEY, JSON.stringify({ w: Math.round(r.width), h: Math.round(r.height) })); }catch(e){}
      // the window now has a fixed place: remember it like a moved window
      panel.dataset.userPos = '1';
      try{ localStorage.setItem('picasso-chat-pos', JSON.stringify({ fx: r.left / window.innerWidth, fy: r.top / window.innerHeight })); }catch(e){}
    };
    h.addEventListener('pointerup', end); h.addEventListener('pointercancel', end);
    h.addEventListener('dblclick', ()=>{
      panel.style.removeProperty('--chat-w'); panel.style.removeProperty('--chat-h');
      try{ localStorage.removeItem(KEY); }catch(e){}
    });
  })();
  // v3.48: move the chat window like a desktop window — press and hold its
  // title bar (≈0.35 s; with a mouse a plain drag works too), then drag.
  // The place is kept on this device; double-click the title bar to reset.
  (function(){
    const panel = document.getElementById('chat-panel');
    const head = document.getElementById('chat-header');
    const KEY = 'picasso-chat-pos';
    const m = 8;
    const clampXY = (x, y)=>{
      const w = panel.offsetWidth || 340, h = panel.offsetHeight || 300;
      return [Math.round(Math.max(m, Math.min(x, window.innerWidth - w - m))), Math.round(Math.max(m, Math.min(y, window.innerHeight - h - m)))];
    };
    const place = (x, y)=>{
      const [cx, cy] = clampXY(x, y);
      panel.style.left = cx + 'px'; panel.style.top = cy + 'px';
      panel.style.right = 'auto'; panel.style.bottom = 'auto';
      panel.dataset.userPos = '1';
    };
    const restore = ()=>{
      let v = null; try{ v = JSON.parse(localStorage.getItem(KEY) || 'null'); }catch(e){}
      if(!v || typeof v.fx !== 'number') return;
      place(v.fx * window.innerWidth, v.fy * window.innerHeight);
    };
    const reset = ()=>{
      try{ localStorage.removeItem(KEY); }catch(e){}
      delete panel.dataset.userPos;
      ['left','top','right','bottom'].forEach(k=>panel.style.removeProperty(k));
    };
    window.__restoreChatPos = restore;
    let timer = null, dragging = false, sx = 0, sy = 0, ox = 0, oy = 0, pid = null;
    head.style.touchAction = 'none';
    head.addEventListener('pointerdown', e=>{
      if(e.target.closest('button') || e.button > 0) return;
      if(panel.classList.contains('docked')) return;   // v3.68: a docked chat stays put (🪟 to float it again)
      const r = panel.getBoundingClientRect();
      sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top; pid = e.pointerId;
      const start = ()=>{
        dragging = true; timer = null;
        panel.classList.add('chat-dragging');
        try{ head.setPointerCapture(pid); }catch(err){}
        try{ navigator.vibrate && navigator.vibrate(15); }catch(err){}
      };
      if(e.pointerType === 'mouse') timer = setTimeout(start, 120);
      else timer = setTimeout(start, 350);
    });
    head.addEventListener('pointermove', e=>{
      if(e.pointerId !== pid) return;
      if(!dragging){
        // a mouse that already moves starts dragging at once; a finger that
        // moves before the hold is up is not a drag
        if(timer && Math.hypot(e.clientX - sx, e.clientY - sy) > 6){
          clearTimeout(timer); timer = null;
          if(e.pointerType === 'mouse'){ dragging = true; panel.classList.add('chat-dragging'); try{ head.setPointerCapture(pid); }catch(err){} }
        }
        if(!dragging) return;
      }
      e.preventDefault();
      place(ox + e.clientX - sx, oy + e.clientY - sy);
    });
    const end = ()=>{
      if(timer){ clearTimeout(timer); timer = null; }
      if(!dragging) return;
      dragging = false; pid = null;
      panel.classList.remove('chat-dragging');
      const r = panel.getBoundingClientRect();
      try{ localStorage.setItem(KEY, JSON.stringify({ fx: r.left / window.innerWidth, fy: r.top / window.innerHeight })); }catch(e){}
      // v3.68: let go against the left/right edge = pin it there as a side column
      try{
        if(window.innerWidth >= 1000 && window.matchMedia('(pointer:fine)').matches){
          if(r.left <= 12) setDock('left'); else if(r.right >= window.innerWidth - 12) setDock('right');
        }
      }catch(e){}
    };
    head.addEventListener('pointerup', end); head.addEventListener('pointercancel', end);
    head.addEventListener('dblclick', e=>{ if(!e.target.closest('button')) reset(); });
    head.title = 'Tartsd lenyomva és húzd az áthelyezéshez · dupla kattintás: alaphelyzet';
    window.addEventListener('resize', ()=>{ if(panel.dataset.userPos === '1') restore(); });
    restore();
  })();
  // ===== v3.70: chat settings — font size (kept on this device) =====
  (function(){
    const KEY = 'picasso-chat-fs';
    const panel = document.getElementById('chat-panel');
    const box = document.getElementById('chat-settings');
    const btn = document.getElementById('chat-settings-btn');
    let fs = 1;
    try{ const v = parseFloat(localStorage.getItem(KEY)); if(v >= 0.7 && v <= 1.8) fs = v; }catch(e){}
    const apply = ()=>{
      fs = Math.round(Math.min(1.8, Math.max(0.7, fs)) * 100) / 100;
      panel.style.setProperty('--chat-fs', String(fs));
      document.getElementById('chat-fs-val').textContent = Math.round(fs * 100) + '%';
      document.querySelectorAll('#chat-fs-row .pill').forEach(b=>b.classList.toggle('active', Math.abs(parseFloat(b.dataset.fs) - fs) < 0.01));
      try{ localStorage.setItem(KEY, String(fs)); }catch(e){}
      try{ chatToEnd(); }catch(e){}
    };
    const toggle = open=>{
      const on = open === undefined ? box.classList.contains('hidden') : open;
      box.classList.toggle('hidden', !on);
      btn.setAttribute('aria-expanded', on ? 'true' : 'false');
    };
    btn.addEventListener('click', e=>{ e.stopPropagation(); sndClick(); toggle(); });
    document.querySelectorAll('#chat-fs-row .pill').forEach(b=>b.addEventListener('click', ()=>{ sndClick(); fs = parseFloat(b.dataset.fs); apply(); }));
    document.getElementById('chat-fs-minus').addEventListener('click', ()=>{ sndClick(); fs -= 0.05; apply(); });
    document.getElementById('chat-fs-plus').addEventListener('click', ()=>{ sndClick(); fs += 0.05; apply(); });
    document.addEventListener('click', e=>{ if(!box.classList.contains('hidden') && !box.contains(e.target) && e.target !== btn) toggle(false); });
    document.addEventListener('keydown', e=>{ if(e.key === 'Escape') toggle(false); });
    apply();
  })();
  // ===== v3.68: dockable chat (desktop) =====
  // Pinned, the chat becomes a full-height side column and the game uses
  // the rest of the screen — nothing is covered. The drawing keeps its
  // proportions (it is stored in relative coordinates), it is only shown
  // smaller. Phones keep the floating chat.
  const DOCK_KEY = 'picasso-chat-dock';
  let chatDock = null;   // { side:'left'|'right', w }
  try{ const v = JSON.parse(localStorage.getItem(DOCK_KEY) || 'null'); if(v && (v.side === 'left' || v.side === 'right')) chatDock = { side:v.side, w: Math.min(640, Math.max(260, Number(v.w) || 360)) }; }catch(e){}
  const dockAllowed = ()=> window.innerWidth >= 1000 && window.matchMedia('(pointer:fine)').matches;
  function saveDock(){ try{ chatDock ? localStorage.setItem(DOCK_KEY, JSON.stringify(chatDock)) : localStorage.removeItem(DOCK_KEY); }catch(e){} }
  function applyDockLayout(){
    const panel = document.getElementById('chat-panel');
    const on = !!chatDock && dockAllowed() && !panel.classList.contains('hidden');
    const was = document.body.classList.contains('chat-docked') + ':' + (document.body.classList.contains('chat-dock-left') ? 'l' : 'r') + ':' + document.documentElement.style.getPropertyValue('--dock-w');
    document.body.classList.toggle('chat-docked', on);
    document.body.classList.toggle('chat-dock-left', on && chatDock.side === 'left');
    document.body.classList.toggle('chat-dock-right', on && chatDock.side === 'right');
    panel.classList.toggle('docked', on);
    if(on) document.documentElement.style.setProperty('--dock-w', Math.round(chatDock.w) + 'px');
    else document.documentElement.style.removeProperty('--dock-w');
    const btn = document.getElementById('chat-dock-btn');
    if(btn){ btn.textContent = on ? '🪟' : '📌'; btn.title = on ? 'Lebegő ablakká alakítás' : 'Rögzítés a képernyő szélére (oldalsáv)'; btn.classList.toggle('hidden', !dockAllowed()); }
    const now = document.body.classList.contains('chat-docked') + ':' + (document.body.classList.contains('chat-dock-left') ? 'l' : 'r') + ':' + document.documentElement.style.getPropertyValue('--dock-w');
    if(now !== was) requestAnimationFrame(()=>window.dispatchEvent(new Event('resize')));
  }
  function setDock(side){
    if(side){ chatDock = { side, w: (chatDock && chatDock.w) || 380 }; }
    else chatDock = null;
    saveDock(); applyDockLayout();
    try{ chatToEnd(); }catch(e){}
  }
  document.getElementById('chat-dock-btn').addEventListener('click', e=>{
    e.stopPropagation(); sndClick();
    if(chatDock) setDock(null);
    else { const r = document.getElementById('chat-panel').getBoundingClientRect(); setDock(r.left + r.width/2 < window.innerWidth/2 ? 'left' : 'right'); }
  });
  (function(){
    const panel = document.getElementById('chat-panel');
    new MutationObserver(()=>applyDockLayout()).observe(panel, { attributes:true, attributeFilter:['class'] });
    window.addEventListener('resize', ()=>{ const was = document.body.classList.contains('chat-docked'); if(was !== (!!chatDock && dockAllowed() && !panel.classList.contains('hidden'))) applyDockLayout(); });
    // the inner edge of the column can be dragged to make it wider/narrower
    const edge = document.createElement('div');
    edge.id = 'chat-dock-resize'; edge.title = 'Húzd a szélesség állításához';
    panel.appendChild(edge);
    let sx = 0, sw = 0, on = false;
    edge.addEventListener('pointerdown', e=>{ if(!chatDock) return; e.preventDefault(); on = true; sx = e.clientX; sw = chatDock.w; edge.setPointerCapture(e.pointerId); document.body.classList.add('dock-resizing'); });
    edge.addEventListener('pointermove', e=>{
      if(!on) return;
      const d = chatDock.side === 'right' ? sx - e.clientX : e.clientX - sx;
      chatDock.w = Math.round(Math.min(Math.min(640, window.innerWidth * 0.45), Math.max(260, sw + d)));
      document.documentElement.style.setProperty('--dock-w', chatDock.w + 'px');
    });
    const end = ()=>{ if(!on) return; on = false; document.body.classList.remove('dock-resizing'); saveDock(); window.dispatchEvent(new Event('resize')); };
    edge.addEventListener('pointerup', end); edge.addEventListener('pointercancel', end);
    applyDockLayout();
  })();
  function openChatPanel(opts){
    const panel = document.getElementById('chat-panel');
    panel.classList.remove('hidden');
    if(window.__restoreChatPos) window.__restoreChatPos();
    chatToEnd();
    chatUnread = 0; updateChatBadge();
    if(opts && opts.focusInput) document.getElementById('chat-text-input').focus();
  }
  document.getElementById('chat-toggle-btn').addEventListener('click', ()=>{
    sndClick();
    const panel = document.getElementById('chat-panel');
    if(panel.classList.contains('hidden')) openChatPanel({ focusInput:true });
    else panel.classList.add('hidden');
  });
  document.getElementById('chat-close-btn').addEventListener('click', ()=>{
    document.getElementById('chat-panel').classList.add('hidden');
  });
  // =====================================================================
  // v3.26: the chat and quick-reaction buttons can be moved anywhere —
  // long-press (≈0.45 s), drag, release. Dropping one on the "alaphelyzet"
  // target puts it back. Positions are kept per device, as fractions of
  // the screen, so they survive rotation and resizing.
  // =====================================================================
  (function movableFabs(){
    const KEY = 'picasso-fab-pos';
    const FABS = { chat:'chat-toggle-btn', react:'reaction-toggle-btn' };
    const POPUPS = { chat:'chat-panel', react:'reaction-picker' };
    let saved = {}, anyDragging = false;
    try{ const v = JSON.parse(localStorage.getItem(KEY) || '{}'); if(isPlainObject(v)) saved = v; }catch(e){}
    const store = ()=>{ try{ localStorage.setItem(KEY, JSON.stringify(saved)); }catch(e){} };
    const setPx = (el, x, y)=>{
      el.style.setProperty('left', x + 'px', 'important'); el.style.setProperty('top', y + 'px', 'important');
      el.style.setProperty('right', 'auto', 'important'); el.style.setProperty('bottom', 'auto', 'important');
    };
    const clearPx = el=>['left','top','right','bottom'].forEach(k=>el.style.removeProperty(k));
    function clampPos(el, x, y){
      const w = el.offsetWidth || 50, h = el.offsetHeight || 50, m = 6;
      return [Math.min(Math.max(m, x), window.innerWidth - w - m), Math.min(Math.max(m, y), window.innerHeight - h - m)];
    }
    function apply(name){
      const el = document.getElementById(FABS[name]);
      if(!el) return;
      const p = saved[name];
      if(!p || !Number.isFinite(p.fx) || !Number.isFinite(p.fy)){ clearPx(el); if(el.classList.contains('fab-moved')) el.classList.remove('fab-moved'); return; }
      const [x, y] = clampPos(el, p.fx * window.innerWidth, p.fy * window.innerHeight);
      setPx(el, x, y); if(!el.classList.contains('fab-moved')) el.classList.add('fab-moved');
    }
    // the chat panel / reaction picker open next to a moved button
    function placePopup(name){
      const btn = document.getElementById(FABS[name]), pop = document.getElementById(POPUPS[name]);
      if(!btn || !pop) return;
      if(pop.dataset.userPos === '1') return;   // v3.48: the person placed the chat window themselves
      if(!saved[name] || pop.classList.contains('hidden')){ if(!saved[name]) clearPx(pop); return; }
      const r = btn.getBoundingClientRect(), pw = pop.offsetWidth, ph = pop.offsetHeight, m = 8;
      let y = r.top - ph - 8;
      if(y < m) y = r.bottom + 8;
      if(y + ph > window.innerHeight - m) y = Math.max(m, window.innerHeight - ph - m);
      let x = r.right - pw;
      if(x < m) x = Math.min(r.left, window.innerWidth - pw - m);
      x = Math.max(m, Math.min(x, window.innerWidth - pw - m));
      setPx(pop, x, y);
    }
    const target = document.createElement('div');
    target.id = 'fab-reset-target'; target.className = 'hidden'; target.setAttribute('aria-hidden', 'true');
    target.textContent = '↺ Húzd ide az alaphelyzethez';
    document.body.appendChild(target);
    const overTarget = (cx, cy)=>{ const r = target.getBoundingClientRect(); return cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom; };

    Object.keys(FABS).forEach(name=>{
      const el = document.getElementById(FABS[name]);
      if(!el) return;
      let timer = 0, dragging = false, startX = 0, startY = 0, offX = 0, offY = 0, suppressClick = false, pid = null;
      const cancel = ()=>{ clearTimeout(timer); timer = 0; };
      el.addEventListener('pointerdown', e=>{
        if(e.button !== undefined && e.button !== 0) return;
        startX = e.clientX; startY = e.clientY; pid = e.pointerId;
        const r = el.getBoundingClientRect(); offX = e.clientX - r.left; offY = e.clientY - r.top;
        cancel();
        timer = setTimeout(()=>{
          timer = 0; dragging = true; anyDragging = true; suppressClick = true;
          try{ el.setPointerCapture(pid); }catch(err){}
          el.classList.add('fab-dragging'); target.classList.remove('hidden');
          document.getElementById(POPUPS[name]).classList.add('hidden');
          try{ navigator.vibrate && navigator.vibrate(18); }catch(err){}
        }, 450);
      });
      el.addEventListener('pointermove', e=>{
        if(!dragging){ if(timer && Math.hypot(e.clientX - startX, e.clientY - startY) > 10) cancel(); return; }
        e.preventDefault();
        const [x, y] = clampPos(el, e.clientX - offX, e.clientY - offY);
        setPx(el, x, y);
        target.classList.toggle('over', overTarget(e.clientX, e.clientY));
      });
      const finish = e=>{
        cancel();
        if(!dragging) return;
        const dropReset = !!(e && e.type === 'pointerup' && overTarget(e.clientX, e.clientY));
        dragging = false; anyDragging = false;
        el.classList.remove('fab-dragging'); target.classList.add('hidden'); target.classList.remove('over');
        try{ el.releasePointerCapture(pid); }catch(err){}
        if(dropReset){ delete saved[name]; }
        else{
          const r = el.getBoundingClientRect();
          saved[name] = { fx: r.left / window.innerWidth, fy: r.top / window.innerHeight };
        }
        store(); apply(name); placePopup(name);
      };
      el.addEventListener('pointerup', finish);
      el.addEventListener('pointercancel', finish);
      el.addEventListener('contextmenu', e=>e.preventDefault());
      // the click that ends a drag must not open the chat / picker
      el.addEventListener('click', e=>{ if(suppressClick){ suppressClick = false; e.stopImmediatePropagation(); e.preventDefault(); return; } setTimeout(()=>placePopup(name), 0); }, true);
      apply(name);
    });
    window.addEventListener('resize', ()=>{ Object.keys(FABS).forEach(n=>{ apply(n); placePopup(n); }); });
    // a button that was hidden while the page loaded gets its place once it shows up
    const mo = new MutationObserver(()=>{ if(!anyDragging) Object.keys(FABS).forEach(apply); });
    Object.values(FABS).forEach(id=>{ const el = document.getElementById(id); if(el) mo.observe(el, { attributes:true, attributeFilter:['class'] }); });
    window.picassoResetFabs = ()=>{ saved = {}; store(); Object.keys(FABS).forEach(n=>{ apply(n); clearPx(document.getElementById(POPUPS[n])); }); };
  })();


  // =====================================================================
  // Quick reactions — a lightweight, low-friction way to react during
  // gameplay without opening the chat panel.
  // =====================================================================
  // Only these emojis are ever rendered — whatever a peer sends is checked
  // against this list first, so a modified client can't inject markup.
  const REACTION_EMOJIS = ['👏','😂','😱','❤️','🤔','😡','🤦'];
  function spawnFloatingReaction(emoji, name){
    if(!REACTION_EMOJIS.includes(emoji)) return;
    const layer = document.getElementById('floating-reactions-layer');
    while(layer.children.length > 24) layer.removeChild(layer.firstElementChild);   // no reaction flood
    const el = document.createElement('div');
    el.className = 'floating-reaction';
    el.style.left = (20 + Math.random()*60) + '%';
    el.innerHTML = `${emoji}<span class="fr-name">${escapeHtml(name||'')}</span>`;
    layer.appendChild(el);
    setTimeout(()=>{ el.remove(); }, 5100);
  }
  document.getElementById('reaction-toggle-btn').addEventListener('click', (e)=>{
    e.stopPropagation();
    sndClick();
    document.getElementById('reaction-picker').classList.toggle('hidden');
  });
  // v4.26: at most REACT_MAX quick reactions per REACT_WINDOW_MS — after
  // that the button rests until the window frees up (no endless spamming
  // from the keyboard). The other devices enforce a limit too.
  const REACT_MAX = 3, REACT_WINDOW_MS = 10000;
  let myReactTimes = [], reactCoolTimer = null;
  function reactCooldownLeft(){
    const now = Date.now();
    myReactTimes = myReactTimes.filter(t=>now - t < REACT_WINDOW_MS);
    if(myReactTimes.length < REACT_MAX) return 0;
    return REACT_WINDOW_MS - (now - myReactTimes[0]);
  }
  function showReactCooldown(){
    const btn = document.getElementById('reaction-toggle-btn');
    let hint = document.getElementById('reaction-cool-hint');
    if(!hint){
      hint = document.createElement('div'); hint.id = 'reaction-cool-hint'; hint.setAttribute('role', 'status');
      document.body.appendChild(hint);
    }
    clearInterval(reactCoolTimer);
    const tick = ()=>{
      const left = reactCooldownLeft();
      if(left <= 0){
        clearInterval(reactCoolTimer); hint.classList.remove('show');
        if(btn) btn.classList.remove('react-cooling');
        document.querySelectorAll('.reaction-pick-btn').forEach(b=>b.classList.remove('react-cooling'));
        return;
      }
      hint.textContent = `⏳ Lassíts egy kicsit — újabb reakció ${Math.ceil(left/1000)} mp múlva`;
      hint.classList.add('show');
      if(btn) btn.classList.add('react-cooling');
      document.querySelectorAll('.reaction-pick-btn').forEach(b=>b.classList.add('react-cooling'));
    };
    tick(); reactCoolTimer = setInterval(tick, 250);
  }
  function sendMyReaction(emoji){
    if(!reactionAction || !REACTION_EMOJIS.includes(emoji)) return false;
    if(reactCooldownLeft() > 0){ showReactCooldown(); return false; }
    myReactTimes.push(Date.now());
    reactionAction.send({ emoji, name: myName });
    spawnFloatingReaction(emoji, myName);
    if(reactCooldownLeft() > 0) showReactCooldown();   // that was the last one for now
    return true;
  }
  document.querySelectorAll('.reaction-pick-btn').forEach((btn, i)=>{
    // v4.11: show which number key sends this reaction
    const k = document.createElement('span');
    k.className = 'rk'; k.textContent = String(i+1); k.setAttribute('aria-hidden', 'true');
    btn.appendChild(k);
    btn.title = (btn.title ? btn.title + ' — ' : '') + 'gyorsbillentyű: ' + (i+1);
    btn.addEventListener('click', ()=>{
      sendMyReaction(btn.dataset.emoji);
      document.getElementById('reaction-picker').classList.add('hidden');
    });
  });
  // v4.11: number keys 1–7 send a quick reaction — never while typing
  // (guess box, chat, any input), and never with Ctrl/Alt/Cmd held
  document.addEventListener('keydown', (e)=>{
    if(e.ctrlKey || e.altKey || e.metaKey || e.repeat) return;
    const t = e.target;
    if(t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    const m = /^(?:Digit|Numpad)([1-9])$/.exec(e.code || '');
    if(!m) return;
    const btns = document.querySelectorAll('.reaction-pick-btn');
    const btn = btns[Number(m[1]) - 1];
    if(!btn || !reactionAction) return;
    if(document.getElementById('reaction-toggle-btn').classList.contains('hidden')) return;   // not in a room
    e.preventDefault();
    if(sendMyReaction(btn.dataset.emoji)){
      btn.classList.remove('rk-hit'); void btn.offsetWidth; btn.classList.add('rk-hit');
    }
  });
  document.addEventListener('click', (e)=>{
    const picker = document.getElementById('reaction-picker');
    if(!picker.classList.contains('hidden') && !picker.contains(e.target) && e.target.id !== 'reaction-toggle-btn'){
      picker.classList.add('hidden');
    }
  });

  function stopTypingNotice(){
    if(iAmTyping && typingAction){
      iAmTyping = false;
      typingAction.send({ name:myName, typing:false });
    }
    clearTimeout(typingStopTimer);
  }
  document.getElementById('chat-text-input').addEventListener('input', ()=>{
    if(!typingAction) return;
    if(!iAmTyping){
      iAmTyping = true;
      typingAction.send({ name:myName, typing:true });
    }
    clearTimeout(typingStopTimer);
    typingStopTimer = setTimeout(stopTypingNotice, 2000);
  });

  // ---- replies ----
  function startReply(mid){
    const e = chatMsgIndex.get(mid);
    if(!e) return;
    replyingTo = { id:mid, name:e.name, snippet:e.snippet };
    const bar = document.getElementById('chat-reply-bar');
    bar.querySelector('.rtext').innerHTML = `↩ Válasz: <b>${escapeHtml(e.name)}</b> ${escapeHtml(e.snippet)}`;
    bar.classList.remove('hidden');
    document.getElementById('chat-text-input').focus();
  }
  function clearReply(){
    replyingTo = null;
    const bar = document.getElementById('chat-reply-bar');
    if(bar) bar.classList.add('hidden');
  }
  // what to attach to an outgoing message (and forget it afterwards)
  function takeReplyMeta(){
    const r = replyingTo;
    clearReply();
    return r ? { id:r.id, name:r.name, snippet:r.snippet } : null;
  }
  document.getElementById('chat-reply-cancel').addEventListener('click', ()=>{ sndClick(); clearReply(); });

  function jumpToChatMessage(mid){
    const e = chatMsgIndex.get(mid);
    if(!e) return;                       // the original is not in this device's chat (joined later)
    e.el.scrollIntoView({ block:'center', behavior:'smooth' });
    e.el.classList.remove('flash'); void e.el.offsetWidth; e.el.classList.add('flash');
    setTimeout(()=>e.el.classList.remove('flash'), 1400);
  }

  // ---- emoji reactions on a single message ----
  function chatReactionNames(set){
    return [...set].map(pid=> pid === selfId ? 'Te'
      : ((meta && meta.playerNames[pid]) || lobbyPlayers[pid] || 'Valaki')).join(', ');
  }
  function renderChatReactions(mid){
    const entry = chatMsgIndex.get(mid);
    if(!entry) return;
    const box = entry.el.querySelector('.chat-reacts');
    if(!box) return;
    const m = chatReactions.get(mid);
    box.innerHTML = m ? [...m.entries()].map(([emoji, set])=>
      `<button type="button" class="react-chip${set.has(selfId) ? ' mine' : ''}" data-emoji="${emoji}" title="${escapeHtml(chatReactionNames(set))}">${emoji} ${set.size}</button>`
    ).join('') : '';
  }
  function setChatReaction(mid, emoji, pid, on){
    let m = chatReactions.get(mid);
    if(!m){ m = new Map(); chatReactions.set(mid, m); }
    let set = m.get(emoji);
    if(!set){ set = new Set(); m.set(emoji, set); }
    if(on) set.add(pid); else set.delete(pid);
    if(set.size === 0) m.delete(emoji);
    renderChatReactions(mid);
  }
  function toggleMyChatReaction(mid, emoji){
    if(!chatReactAction || !CHAT_QUICK_REACTIONS.includes(emoji) || !chatMsgIndex.has(mid)) return;
    const m = chatReactions.get(mid);
    const has = !!(m && m.get(emoji) && m.get(emoji).has(selfId));
    setChatReaction(mid, emoji, selfId, !has);
    const rl = myChatReactGuard.check('me');   // v4.32
    if(!rl.ok){ slowNote('chat', rl); return; }
    chatReactAction.send({ mid, emoji, on:!has });
  }
  function closeReactRows(){
    document.querySelectorAll('#chat-messages .chat-react-row').forEach(r=>r.remove());
  }
  function toggleReactRow(msgEl){
    const existing = msgEl.querySelector('.chat-react-row');
    closeReactRows();
    if(existing) return;
    const row = document.createElement('div');
    row.className = 'chat-react-row';
    row.innerHTML = CHAT_QUICK_REACTIONS.map(em=>`<button type="button" class="react-pick" data-emoji="${em}" aria-label="Reagálás: ${em}">${em}</button>`).join('');
    msgEl.appendChild(row);
    const list = document.getElementById('chat-messages');
    list.scrollTop = Math.min(list.scrollHeight, list.scrollTop + 40);
  }
  // one listener for all messages (they are created and removed all the time)
  document.getElementById('chat-messages').addEventListener('click', (e)=>{
    const quote = e.target.closest('.chat-quote');
    if(quote){ jumpToChatMessage(quote.dataset.ref); return; }
    const btn = e.target.closest('button');
    const msgEl = e.target.closest('.chat-msg');
    if(!btn || !msgEl || !msgEl.dataset.mid) return;
    const mid = msgEl.dataset.mid;
    if(btn.classList.contains('cm-reply')){ sndClick(); closeReactRows(); startReply(mid); }
    else if(btn.classList.contains('cm-react')){ sndClick(); toggleReactRow(msgEl); }
    else if(btn.classList.contains('react-pick')){ sndClick(); toggleMyChatReaction(mid, btn.dataset.emoji); closeReactRows(); }
    else if(btn.classList.contains('react-chip')){ sndClick(); toggleMyChatReaction(mid, btn.dataset.emoji); }
  });

  // v2.89: the answer can't be given away in the chat — not by the drawer,
  // and (in "everyone can guess" mode) not by someone who has already found it.
  function roundSecretForChat(){
    if(!currentRound || processedResultRounds.has(roundKey(currentRound))) return null;
    if(currentRound.drawerId === selfId && currentRound.phase === 'drawing' && currentRound.word) return squash(currentRound.word);
    if(myRoundHit && myRoundHit.key === roundKey(currentRound) && myRoundHit.text) return myRoundHit.text;
    return null;
  }
  function voiceLockedNow(){
    if(!currentRound || processedResultRounds.has(roundKey(currentRound))) return false;
    if(currentRound.drawerId === selfId && currentRound.phase === 'drawing') return true;
    return !!(myRoundHit && myRoundHit.key === roundKey(currentRound));
  }
  function sendChatText(){
    const input = document.getElementById('chat-text-input');
    const text = input.value.trim().slice(0, MAX_CHAT_CHARS);
    if(!text || !chatAction) return;
    const secret = roundSecretForChat();
    if(secret && secret.length >= 2 && squash(text).includes(secret)){
      addSystemChatMessage('🤫 A megoldást nem írhatod a chatbe, amíg tart a kör!');
      try{ shakeEl(input); }catch(e){}
      return;
    }
    const lim = myChatGuard.check('me', text);   // v4.32
    if(!lim.ok){ slowNote('chat', lim); try{ shakeEl(input); }catch(e){} return; }
    input.value = '';
    stopTypingNotice();
    const data = { type:'text', id:newMsgId(), name:myName, text, ts:Date.now() };
    const reply = takeReplyMeta();
    if(reply) data.replyTo = reply;
    chatAction.send(data);
    addChatMessage(data, true, selfId);
  }
  document.getElementById('chat-send-btn').addEventListener('click', sendChatText);
  document.getElementById('chat-text-input').addEventListener('keydown', (e)=>{
    if(e.key === 'Enter') sendChatText();
  });

  // ---- emoji picker ----
  const emojiPickerEl = document.getElementById('emoji-picker');
  EMOJI_PICKS.forEach(em=>{
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'emoji-pick-btn';
    btn.textContent = em;
    btn.addEventListener('click', ()=>{
      const input = document.getElementById('chat-text-input');
      input.value += em;
      input.dispatchEvent(new Event('input'));
      // Only refocus on desktop; on a touch screen it would pop the keyboard
      // back up over the emoji list after every single emoji.
      if(!(window.matchMedia && window.matchMedia('(pointer:coarse)').matches)) input.focus();   // desktop only
    });
    emojiPickerEl.appendChild(btn);
  });
  document.getElementById('chat-emoji-btn').addEventListener('click', (e)=>{
    e.stopPropagation();
    const nowHidden = emojiPickerEl.classList.toggle('hidden');
    document.getElementById('chat-panel').classList.toggle('emoji-open', !nowHidden);
    // On a phone the on-screen keyboard would eat most of the (small) screen
    // and squash the emoji list — so close it while the list is open.
    if(!nowHidden){ try{ document.getElementById('chat-text-input').blur(); }catch(err){} }
  });
  document.addEventListener('click', (e)=>{
    if(!emojiPickerEl.classList.contains('hidden') && !emojiPickerEl.contains(e.target) && e.target.id !== 'chat-emoji-btn'){
      emojiPickerEl.classList.add('hidden');
      document.getElementById('chat-panel').classList.remove('emoji-open');
    }
  });

  function blobToDataUrl(blob){
    return new Promise((resolve, reject)=>{
      const reader = new FileReader();
      reader.onloadend = ()=>resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  // Stops a running recording and — importantly — releases the microphone.
  // Leaving the room (or the page) with the mic still open used to keep the
  // recording indicator on until the tab was closed.
  function stopRecording(discard){
    if(discard) recordDiscard = true;
    clearTimeout(recordStopTimer);
    recordStopTimer = null;
    try{
      if(mediaRecorder && mediaRecorder.state === 'recording') mediaRecorder.stop();
    }catch(e){}
    if(recordStream){
      try{ recordStream.getTracks().forEach(t=>t.stop()); }catch(e){}
      recordStream = null;
    }
    document.getElementById('chat-mic-btn').classList.remove('recording');
    document.getElementById('chat-mic-hint').classList.add('hidden');
  }
  document.getElementById('chat-mic-btn').addEventListener('click', async ()=>{
    const btn = document.getElementById('chat-mic-btn');
    const hint = document.getElementById('chat-mic-hint');
    if(mediaRecorder && mediaRecorder.state === 'recording'){
      mediaRecorder.stop();
      return;
    }
    if(recordStarting) return;                       // double tap: one recorder at a time
    if(voiceLockedNow()){ addSystemChatMessage('🤫 Amíg tart a kör, hangüzenetet nem küldhetsz — így a megoldás sem csúszhat ki.'); return; }
    if(!chatAction){ addChatMessage({ name:'Rendszer', text:'Hangüzenetet csak szobában tudsz küldeni.' }, false); return; }
    if(!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined'){
      addChatMessage({ name:'Rendszer', text:'Ez a böngésző nem támogatja a hangfelvételt — írj inkább szöveges üzenetet.' }, false);
      return;
    }
    recordStarting = true;
    const gen = roomGeneration;
    try{
      const stream = await navigator.mediaDevices.getUserMedia({ audio:true });
      if(gen !== roomGeneration){                    // left the room while asking for permission
        stream.getTracks().forEach(t=>t.stop());
        return;
      }
      recordStream = stream;
      recordedChunks = [];
      recordDiscard = false;
      // A browser may not support the default container: fall back to
      // whatever it does support instead of throwing.
      let rec = null;
      // v4.33: MP4/AAC first where the browser can record it — that plays
      // everywhere (older iPhones can't play the WebM/Opus that Chrome records
      // by default); otherwise the browser's own choice, as before
      const candidates = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', '', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
      for(const mime of candidates){
        try{
          if(mime && MediaRecorder.isTypeSupported && !MediaRecorder.isTypeSupported(mime)) continue;
          rec = mime ? new MediaRecorder(stream, { mimeType:mime }) : new MediaRecorder(stream);
          break;
        }catch(err){ rec = null; }
      }
      if(!rec){
        stream.getTracks().forEach(t=>t.stop());
        recordStream = null;
        addChatMessage({ name:'Rendszer', text:'Ez a böngésző nem támogatja a hangfelvételt — írj inkább szöveges üzenetet.' }, false);
        return;
      }
      mediaRecorder = rec;
      rec.ondataavailable = (e)=>{ if(e.data && e.data.size>0) recordedChunks.push(e.data); };
      rec.onstop = async ()=>{
        btn.classList.remove('recording');
        hint.classList.add('hidden');
        clearTimeout(recordStopTimer);
        recordStopTimer = null;
        if(recordStream){
          try{ recordStream.getTracks().forEach(t=>t.stop()); }catch(e){}
          recordStream = null;
        }
        const chunks = recordedChunks;
        recordedChunks = [];
        // the room may have changed while the recorder was finishing up
        if(recordDiscard || gen !== roomGeneration || chunks.length === 0 || !chatAction) return;
        try{
          const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
          const dataUrl = await blobToDataUrl(blob);
          if(gen !== roomGeneration || !chatAction) return;
          if(voiceLockedNow()){ addSystemChatMessage('🤫 A hangüzenet nem ment el: amíg tart a kör, nem küldhetsz hangüzenetet.'); return; }
          if(typeof dataUrl !== 'string' || dataUrl.length > MAX_VOICE_CHARS){
            addChatMessage({ name:'Rendszer', text:'Ez a hangüzenet túl nagy lett — próbáld meg rövidebben.' }, false);
            return;
          }
          const vlim = myVoiceMsgGuard.check('me');   // v4.32
          if(!vlim.ok){ slowNote('chat', vlim); return; }
          const data = { type:'voice', id:newMsgId(), name:myName, dataUrl, ts:Date.now() };
          const reply = takeReplyMeta();
          if(reply) data.replyTo = reply;
          chatAction.send(data);
          addChatMessage(data, true, selfId);
        }catch(err){
          addChatMessage({ name:'Rendszer', text:'A hangüzenetet nem sikerült elkészíteni.' }, false);
        }
      };
      rec.start();
      btn.classList.add('recording');
      hint.classList.remove('hidden');
      recordStopTimer = setTimeout(()=>{
        if(mediaRecorder && mediaRecorder.state === 'recording') mediaRecorder.stop();
      }, 15000);
    }catch(e){
      if(recordStream){
        try{ recordStream.getTracks().forEach(t=>t.stop()); }catch(err){}
        recordStream = null;
      }
      const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
      addChatMessage({ name:'Rendszer', text: denied
        ? 'A mikrofon használatát letiltottad — a böngésző címsora melletti ikonnál engedélyezheted.'
        : 'Nem sikerült elérni a mikrofont: ' + ((e && e.message) || 'ismeretlen hiba') }, false);
    }finally{
      recordStarting = false;
    }
  });

  let roomActionInProgress = false;   // guards against double taps on create/join
  // v3.09: is a room with this name already on the list? (not counting my own)
  function roomNameTaken(name){
    const norm = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const n = norm(name);
    if(!n) return false;
    try{ pruneKnownRooms(); }catch(e){}
    for(const info of knownRooms.values()){
      if(norm(info.name) === n && !(myHostedRoomAnnouncement && info.code && info.code === myHostedRoomAnnouncement.code)) return true;
    }
    return false;
  }
  document.getElementById('room-name-input').addEventListener('input', ()=>{
    document.getElementById('room-name-warning').classList.add('hidden');
  });
  document.getElementById('btn-create-room').addEventListener('click', async ()=>{
    if(roomActionInProgress) return;
    {
      const typed = document.getElementById('room-name-input').value.trim();
      const warnEl = document.getElementById('room-name-warning');
      if(typed && roomNameTaken(typed)){
        warnEl.textContent = `Már van „${typed}” nevű szoba a listán. Válassz másik nevet, hogy ne keverjétek össze!`;
        warnEl.classList.remove('hidden');
        try{ document.getElementById('room-name-input').focus(); }catch(e){}
        return;
      }
      warnEl.classList.add('hidden');
    }
    const createBtn = document.getElementById('btn-create-room');
    roomActionInProgress = true;
    createBtn.disabled = true;
    sndClick();
    const createLabel = createBtn.textContent;
    if(turnLoadState === 'loading' || turnLoadState === 'failed') createBtn.textContent = 'Kapcsolat előkészítése… ⏳';
    await turnReady(9000);
    createBtn.textContent = createLabel;
    // v4.49: állandó saját kód (regisztráltaknak) és „csak regisztráltak” szoba
    const ownCode = Account.user && Account.user.roomCode && document.getElementById('opt-owncode').checked ? Account.user.roomCode : '';
    roomRegOnly = !!(Account.user && document.getElementById('opt-regonly').checked);
    roomCode = ownCode || genRoomCode();
    banHostKey = ''; banToken = '';
    {
      let opened = await banCall({ action:'open', room: roomCode, dev: deviceId() });
      if(opened && opened.error === 'reserved' && ownCode){ document.getElementById('home-warning').textContent = 'Az állandó kódodat most nem lehetett megnyitni — lépj be újra.'; }
      for(let i = 0; i < 3 && opened && (opened.error === 'taken' || opened.error === 'reserved'); i++){ roomCode = genRoomCode(); opened = await banCall({ action:'open', room: roomCode, dev: deviceId() }); }
      if(opened && opened.banned){
        roomCode = '';
        document.getElementById('home-warning').textContent = banText(opened);
        roomActionInProgress = false; createBtn.disabled = false;
        return;
      }
      if(opened && opened.hostKey){ banHostKey = opened.hostKey; banToken = opened.token || ''; }
    }
    isHost = true;
    joinOrderIds = [selfId];
    lobbyPlayers = { [selfId]: myName };
    spectators = {}; amSpectator = false; document.body.classList.remove('is-spectator');
    const nameInput = document.getElementById('room-name-input');
    let roomName = nameInput.value.trim() || `${myName} szobája`;
    // the default name is made unique by itself: "Adam szobája (2)"
    if(!nameInput.value.trim() && roomNameTaken(roomName)){
      for(let i = 2; i < 20; i++){ const c = `${myName} szobája (${i})`; if(!roomNameTaken(c)){ roomName = c; break; } }
    }
    currentRoomName = roomName;
    askNotifyPermission();   // right inside the click, as browsers require
    // Read the visibility straight from the toggle, so it can never disagree
    // with what is shown (joining someone else's room resets the variable).
    const activeVis = document.querySelector('#visibility-row .pill.active');
    roomIsPublic = !!activeVis && activeVis.dataset.visibility === 'public';
    try{
      // v4.11: give the game server a moment before deciding where the room lives
      if(SRV.enabled && !SRV.up){ try{ await SRV.ready(2500); }catch(e){} }
      await ensureAccountTicket();
      await connect(roomCode);
      if(roomIsPublic){
        myHostedRoomAnnouncement = { code:roomCode, name:roomName, hostName:myName };
      } else {
        // closed rooms are listed too, but only via a fingerprint of the code
        const fp = await roomFingerprint(roomCode);
        myHostedRoomAnnouncement = { id:fp, isPrivate:true, name:roomName, hostName:myName };
      }
      announceMyRoom();
      sndRoomCreated();
      enterLobby();
      try{ notifyRoomOpened(roomName, myName, roomIsPublic, roomCode); }catch(e){}
    }catch(e){
      fatalError('Nem sikerült csatlakozni a hálózathoz: ' + ((e && e.message) || 'ismeretlen hiba'));
    }finally{
      roomActionInProgress = false;
      createBtn.disabled = false;
    }
  });

  document.getElementById('btn-join-room').addEventListener('click', async ()=>{
    if(roomActionInProgress) return;
    const codeEl = document.getElementById('join-code');
    const warn = document.getElementById('join-warning');
    const btn = document.getElementById('btn-join-room');
    const code = codeEl.value.trim().toUpperCase().slice(0,5);
    if(code.length < 4){ warn.style.color = 'var(--red)'; warn.textContent = 'Add meg a teljes kódot.'; return; }
    roomActionInProgress = true;
    btn.disabled = true;
    sndClick();
    if(turnLoadState === 'loading' || turnLoadState === 'failed'){
      warn.style.color = 'var(--chalk-dim)';
      warn.textContent = 'Kapcsolat előkészítése…';
    }
    await turnReady(9000);
    banToken = '';
    {
      const ent = await banCall({ action:'enter', room: code, dev: deviceId() });
      if(ent && ent.banned){
        warn.style.color = 'var(--red)';
        warn.textContent = banText(ent);
        roomActionInProgress = false; btn.disabled = false;
        return;
      }
      if(ent && ent.token) banToken = ent.token;
    }
    if(pendingPrivateRoom){
      // Closed room picked from the list: check the typed code against the
      // room's fingerprint before even trying to connect.
      // verify with the same scheme the room announced, so a room opened by
      // an older version can still be joined
      const fp = await roomFingerprint(code, pendingPrivateRoom.fp.charAt(0), pendingPrivateRoom.fp);
      const sameScheme = fp.charAt(0) === pendingPrivateRoom.fp.charAt(0);
      if(sameScheme && fp !== pendingPrivateRoom.fp){
        warn.style.color = 'var(--red)';
        warn.textContent = 'Hibás kód — próbáld újra!';
        roomActionInProgress = false;
        btn.disabled = false;
        return;
      }
    }
    lateJoinApplied = false;
    pendingLateSnapshot = null;
    hostPeerId = null;
    meta = null;
    currentRound = null;
    gameEnded = false; statsRecordedThisGame = false;
    scores = {};
    activePlayerIds = new Set();
    processedResultRounds = new Set();
    showingRoundEnd = false;
    latestStrokes = [];
    roomCode = code;
    isHost = false;
    roomIsPublic = false; // will be corrected by the host's hello, if different
    roomRegOnly = false;
    roomNoCustom = false;
    amSpectator = joinAsSpectator;
    joinOrderIds = amSpectator ? [] : [selfId];
    lobbyPlayers = amSpectator ? {} : { [selfId]: myName };
    spectators = amSpectator ? { [selfId]: myName } : {};
    document.body.classList.toggle('is-spectator', amSpectator);

    // v2.78: ONE continuous attempt instead of three short ones. A handshake
    // through the relay (TURN) — typical on a phone on mobile data — can take
    // 15–30 s; the old 12 s attempts left the room and started over, killing
    // the handshake that was almost done, so often only the 3rd one got
    // lucky. Now the same connection keeps going for up to 45 s, with a
    // live counter so it's clear something is happening.
    const JOIN_WAIT_MS = 45000;
    roomConnErrors = 0;
    let joinRetried = false;
    let joined = false;
    let srvHadNoRoom = false;
    const joinT0 = Date.now();
    const joinTick = setInterval(()=>{
      const sec = Math.round((Date.now() - joinT0)/1000);
      warn.style.color = 'var(--chalk-dim)';
      warn.textContent = sec < 15
        ? `Csatlakozás a szobához…\u00a0(${sec}\u00a0mp)`
        : `Lassú a kapcsolat, még próbálkozom…\u00a0(${sec}\u00a0mp)`;
    }, 1000);
    try{
      warn.style.color = 'var(--chalk-dim)';
      warn.textContent = 'Csatlakozás a szobához…';
      try{
        // v2.96: knock on the host's door over the direct list while waiting
        pendingKnockKey = await knockKeyFor(roomCode);
        knockAckedAt = 0;
        const knock = ()=>{ if(pendingKnockKey) dirqPublish({ t:'knock', k: pendingKnockKey }); };   // v4.33: no nickname on public brokers
        knock();
        const knockTimer = setInterval(knock, 3000);
        // v3.10: still not in after 15 s → swap diagnostics with the host
        const diagTimer = setTimeout(()=>{ if(pendingKnockKey) requestDiag(pendingKnockKey, 'nem sikerül csatlakozni'); }, 15000);
        try{
          // v4.11: the room may live on the game server or on the direct (P2P)
          // network, depending on what the HOST could reach when it opened it.
          // Try the server first (it answers within seconds), then the direct way.
          if(SRV.enabled && !SRV.up){ try{ await SRV.ready(3000); }catch(e){} }
          await ensureAccountTicket();   // v4.50: a névigazoló jegy a belépés ELŐTT legyen meg („csak regisztráltak” szoba, névvédelem)
          const firstMode = SRV.up ? 'srv' : 'p2p';
          let result = await connect(roomCode, { expectPeer:true, timeoutMs: firstMode === 'srv' ? 9000 : JOIN_WAIT_MS, mode:firstMode });
          if(!result.metPeer && firstMode === 'srv' && roomCode){
            clog('J05', 'a szoba nem válaszolt a játékszerveren — próbálom a közvetlen (P2P) úton');
            warn.style.color = 'var(--chalk-dim)';
            try{ await turnReady(9000, true); }catch(e){}
            // v4.33: the game server works but has no such room — the direct way
            // gets 15 s only (it used to be 45 s, the player waited almost a minute
            // for a mistyped code)
            srvHadNoRoom = true;
            result = await connect(roomCode, { expectPeer:true, timeoutMs:15000, mode:'p2p' });
          }
          // the host demonstrably hears us, but no connection came of it:
          // one fresh attempt (new connection offers) before giving up
          if(!result.metPeer && (knockAckedAt || result.metOther) && roomCode){
            joinRetried = true; joinRetriedEver = true;
            warn.style.color = 'var(--chalk-dim)';
            result = await connect(roomCode, { expectPeer:true, timeoutMs:35000, mode: currentRoomMode || undefined });
          }
          if(result.metPeer) joined = true;
        } finally {
          clearInterval(knockTimer);
          clearTimeout(diagTimer);
          lastJoinKnockAcked = !!knockAckedAt;
          lastJoinKnockKey = pendingKnockKey;
          pendingKnockKey = '';
        }
      } finally { clearInterval(joinTick); }
      if(!joined){
        showJoinDiagnosis();
        try{ if(room && byeAction) byeAction.send({}); }catch(e){}
        await new Promise(r=>setTimeout(r, 400));     // let the goodbye go out
        try{ if(room && typeof room.leave === 'function') room.leave(); }catch(e){}
        room = null;
        clearRoomActions();
      }
      roomActionInProgress = false;
      btn.disabled = false;
      if(!joined){
        setConnStatus('error', 'Nem sikerült kapcsolódni');
        // nothing to talk to: put the in-room UI away again
        clearRoomActions();
        document.getElementById('chat-toggle-btn').classList.add('hidden');
        document.getElementById('reaction-toggle-btn').classList.add('hidden');
        warn.style.color = 'var(--red)';
        const appleCase = currentRoomMode !== 'srv' && IS_APPLE_WEBKIT && !IS_STANDALONE && !appleNetUnlocked && turnIceServers.length === 0;
        warn.textContent = (srvHadNoRoom && !knockAckedAt && !lastJoinKnockAcked)
          ? 'Nincs ilyen nyitott szoba — ellenőrizd a kódot, vagy kérj új meghívót a szobanyitótól.'
          : currentRoomMode === 'srv'
          ? 'Ez a szoba nem található a játékszerveren — lehet, hogy már megszűnt, vagy elírtad a kódot. Kérj új meghívót a szobanyitótól.'
          : roomConnErrors > 0
          ? (appleCase
              ? 'Megtaláltam a szobát, de az iPhone nem tud kapcsolatot építeni a többiekkel. ' + APPLE_FIX_EXPLAIN
              : turnIceServers.length > 0
                ? 'Megtaláltam a szobát, de a közvetítő szerveren keresztül sem sikerült kapcsolódni. Koppints a szobalista melletti ⓘ jelre a kezdőképernyőn, és nézd meg, mit ír a „közvetítő" sorban.'
                : 'Megtaláltam a szobát, de a két eszköz hálózata nem engedi a közvetlen kapcsolatot (gyakori mobilneten). Próbáld wifiről, vagy koppints a szobalista melletti ⓘ jelre a kezdőképernyőn a részletekért.')
          : (lastJoinKnockAcked
              // v2.96: we KNOW the host is there and hears us
              ? 'A szobanyitó látja, hogy csatlakozni szeretnél, de a két eszköz között nem jött létre a közvetlen kapcsolat. Próbáld újra; ha most sem megy, koppints a fenti ⓘ jelre, és küldd el a jelentést a szobanyitó ⓘ jelentésével együtt.'
              : 'Nem sikerült elérni a szobát — lehet, hogy már megszűnt, vagy elindult a játék. Kérj új meghívót a szobanyitótól, vagy próbáld újra. A fenti ⓘ jel mutatja a hálózati részleteket.');
        // On iPhone the fix is also worth offering when nobody answered at
        // all: a failed direct connection doesn't always get reported.
        document.getElementById('apple-fix-join-wrap').classList.toggle('hidden', !appleCase);
        return;
      }
      warn.textContent = '';
      document.getElementById('apple-fix-join-wrap').classList.add('hidden');
      // v4.36: …and so it is when the host pressed Start while this join was still
      // finishing — going back to the lobby then hid the game (fatal for the first drawer)
      if(!lateJoinApplied && !meta) enterLobby();   // (joining a running game: the game screen is already up)
    }catch(e){
      roomActionInProgress = false;
      btn.disabled = false;
      warn.style.color = 'var(--red)';
      warn.textContent = 'Nem sikerült csatlakozni: ' + ((e && e.message) || 'ismeretlen hiba');
    }
  });

  // =====================================================================
  // LOBBY
  // =====================================================================
  const LOBBY_GUEST_NOTE = 'Várakozás, amíg a szobanyitó elindítja a játékot…';
  function enterLobby(){
    showOnly(['screen-lobby']);
    document.getElementById('lobby-room-name').textContent = currentRoomName;
    document.getElementById('lobby-code').textContent = roomCode;
    updateLobbyVisibilityUI();
    updateNotifyUI();
    document.getElementById('lobby-host-controls').classList.toggle('hidden', !isHost);
    const guestNote = document.getElementById('lobby-guest-note');
    guestNote.textContent = LOBBY_GUEST_NOTE;   // clear any "the owner left" notice from a previous room
    guestNote.classList.toggle('hidden', isHost);
    renderLobbyPlayers();
    renderSpectatorBadge();
  }
  function updateLobbyVisibilityUI(){
    document.getElementById('lobby-code-section').classList.toggle('hidden', roomIsPublic);
    document.getElementById('lobby-public-note').classList.toggle('hidden', !roomIsPublic);
  }
  // v2.97: the host sees who is trying to get in right now (heard over the
  // direct MQTT list), so a guest stuck at "Csatlakozás…" isn't invisible
  function pendingKnockers(){
    if(!isHost || meta) return [];
    const now = Date.now(), out = [];
    knocksHeard.forEach((k, id)=>{ if(now - k.last < 7000 && lobbyPlayers[id] === undefined) out.push(k.name); });
    return out;
  }
  let lastPendingSig = '', lobbyDiagShownFor = '';
  setInterval(async ()=>{
    // v3.10: someone has been knocking for 20 s+ → swap diagnostics, show the verdict
    try{
      if(isHost && !meta && myKnockKey){
        let stuck = null;
        knocksHeard.forEach((k, id)=>{ if(Date.now() - k.last < 7000 && Date.now() - k.first > 20000 && lobbyPlayers[id] === undefined) stuck = { id, ...k }; });
        const box = document.getElementById('lobby-diag');
        if(stuck){
          requestDiag(myKnockKey, `${stuck.name} nem tud csatlakozni`);
          const pd = peerDiags.get(stuck.id);
          const lines = pd ? diagnose(await buildDiagSummary(), pd.d, stuck.name) : null;
          if(lines && lobbyDiagShownFor !== stuck.id + '|' + lines.join('|')){
            lobbyDiagShownFor = stuck.id + '|' + lines.join('|');
            box.innerHTML = `🔎 <b>Miért nem tud ${escapeHtml(stuck.name)} csatlakozni?</b><ul>` + lines.map(l=>'<li>' + escapeHtml(l) + '</li>').join('') + '</ul>';
            box.classList.remove('hidden');
            clog('D02', `diagnózis (${stuck.name}): ` + lines.join(' | '));
          }
        } else if(box && !pendingKnockers().length){ box.classList.add('hidden'); }
      }
    }catch(e){}
    const sig = pendingKnockers().join('|');
    if(sig !== lastPendingSig){
      lastPendingSig = sig;
      try{ if(!document.getElementById('screen-lobby').classList.contains('hidden')) renderLobbyPlayers(); }catch(e){}
    }
  }, 1500);
  function renderLobbyPlayers(){
    const ids = Object.keys(lobbyPlayers);
    const pending = pendingKnockers();
    document.getElementById('lobby-players').innerHTML = pending.map(n=>
      `<div class="player-chip pending" title="Most próbál csatlakozni — a kapcsolat még épül">⏳ ${escapeHtml(n)} csatlakozik…</div>`).join('') + ids.map(id=>{
      const canKick = isHost && id !== selfId;
      const canVote = !isHost && id !== selfId && id !== hostPeerId;
      const away = awayLabel(id);
      return `<div class="player-chip ${id===selfId?'me':''}${away?' away':''}"${away?` title="${away}"`:''}>
        ${nameDotHtml(id)}${escapeHtml(lobbyPlayers[id])}${id===selfId?' (Te)':''}${away?` <small class="chip-away">💤 ${away}</small>`:''}
        ${canKick ? `<button class="lobby-kick-btn" data-peer="${escapeHtml(id)}" title="Kirúgás" aria-label="${escapeHtml(lobbyPlayers[id])} eltávolítása a szobából">✕</button>` : ''}
        ${canVote ? `<button class="lobby-kick-btn lobby-vote-btn" data-peer="${escapeHtml(id)}" title="Szavazás vagy jelzés a szobanyitónak" aria-label="Szavazás vagy jelzés: ${escapeHtml(lobbyPlayers[id])}">🚩</button>` : ''}
      </div>`;
    }).join('');
    document.querySelectorAll('.lobby-vote-btn').forEach(btn=>{
      btn.addEventListener('click', (e)=>{ e.stopPropagation(); playerActionMenu(btn.dataset.peer); });
    });
    document.querySelectorAll('.lobby-kick-btn:not(.lobby-vote-btn)').forEach(btn=>{
      btn.addEventListener('click', (e)=>{ e.stopPropagation(); hostKickPlayer(btn.dataset.peer); });
    });
    document.getElementById('lobby-players').insertAdjacentHTML('beforeend', spectatorListHtml());
    document.querySelectorAll('.spec-kick').forEach(btn=>{
      btn.addEventListener('click', async (e)=>{
        e.stopPropagation();
        const pid = btn.dataset.peer, nm = spectators[pid] || 'A néző';
        if(!(await askConfirm(`Biztosan eltávolítod ${nm} nézőt a szobából?`, { ok:'Eltávolítom' }))) return;
        sndClick();
        kickAction.send({ reason:'kicked' }, { target:pid });
        enforceKick(pid);
        reportKick(pid);
        delete spectators[pid];
        renderLobbyPlayers();
      });
    });
    document.getElementById('lobby-words-box').classList.toggle('hidden', amSpectator || (isHost ? !!settings.customOff : roomNoCustom));
    const note = document.getElementById('lobby-count-note');
    if(amSpectator){
      note.textContent = `👀 Nézőként vagy itt — látsz mindent, de nem rajzolsz és nem tippelsz. Játékosok: ${ids.length} fő`;
    } else if(isHost && ids.length < 2){
      note.textContent = `Csatlakozott: ${ids.length} fő — az induláshoz legalább 2 játékos kell.`;
    } else if(isHost && settings.maxPlayers > 0){
      note.textContent = `Csatlakozott: ${ids.length} / ${settings.maxPlayers} fő`;
    } else {
      note.textContent = `Csatlakozott: ${ids.length} fő`;
    }
    if(isHost){
      const sb = document.getElementById('btn-start-match');
      sb.disabled = ids.length < 2;
      // v4.29: a disabled button says what it is waiting for
      sb.textContent = ids.length < 2 ? '⏳ Még 1 játékos kell' : 'Indítás! 🚀';
    }
  }

  function buildTurnOrder(ids){
    settings.totalRounds = Math.min(20, Math.max(1, parseInt(settings.totalRounds, 10) || 2));
    const turnOrder = [];
    // v3.26: one round = every player draws once (capped at 200 drawings)
    const total = Math.min(200, settings.totalRounds * ids.length);
    for(let i=0;i<total;i++) turnOrder.push(ids[i % ids.length]);
    return turnOrder;
  }

  document.getElementById('btn-start-match').addEventListener('click', ()=>{
    if(!isHost || meta || !settingsAction) return;      // already running / not my call
    const ids = joinOrderIds.filter(id=>lobbyPlayers[id]);
    if(ids.length < 2) return;
    document.getElementById('btn-start-match').disabled = true;
    sndWhoosh();
    settings.teams = settings.teamMode ? dealTeams(ids, id=>lobbyPlayers[id]) : {};
    const turnOrder = buildTurnOrder(ids);
    const playerNames = {}; ids.forEach(id=>playerNames[id]=lobbyPlayers[id]);
    lobbyCustom[selfId] = myWords();
    settings.customWords = buildCustomEntries(ids);
    const payload = { settings, started:true, turnOrder, playerNames };
    settingsAction.send(payload);
    applyMeta(payload);
    // the room stays in the list — people can still join the running game
    if(isHost) announceMyRoom();
  });

  function applyMeta(m){
    setTimeout(()=>{ try{ playTickAt = 0; flushPlayTime(); }catch(e){} }, 0);   // v3.52: start the play clock
    const clean = sanitizeMeta(m);
    if(!clean) return;
    // v3.61: a new game starts with no word marks at all
    try{ Object.keys(wordFlags).forEach(k=>delete wordFlags[k]); reportableRound = null; }catch(e){}
    stopTicker();
    meta = clean;
    settings = clean.settings;
    lastRoundRecap = null; roundEndReleased = false;           // v3.26: a new game, no previous round
    try{ for(const k in roundGuessLog) delete roundGuessLog[k]; }catch(e){}   // v3.31: fresh guess log
    { const lb = document.getElementById('btn-last-round'); if(lb) lb.classList.add('hidden'); }
    scores = {};
    Object.keys(clean.playerNames).forEach(id=>{ scores[id]=0; });
    activePlayerIds = new Set(Object.keys(clean.playerNames));
    gameEnded = false; statsRecordedThisGame = false;
    rematchYesVotes = new Set(); rematchDeadline = 0;
    processedResultRounds = new Set();
    revealedWords = []; doneWords = []; offeredKeySet = new Set();
    gameStats = newGameStats();
    galleryItems = [];
    // A new game (or a rematch) starts from a clean slate — leftovers from
    // the previous game used to make late messages look "older" than the
    // new round and get dropped.
    currentRound = null;
    showingRoundEnd = false;
    lateJoinApplied = false;
    pendingLateSnapshot = null;
    lateElapsedMs = 0;
    latestStrokes = [];
    lastHintMask = null;
    hintRevealedCount = 0;
    setTimeout(()=>{ try{ announceGameMode(); }catch(e){} }, 700);
    if(clean.turnOrder[0] === selfId){
      startRoundAsDrawer(0);
    } else {
      // Everyone else waits for the first drawer's round announcement. The
      // waiting screen is shown right away, so a lost round message can't
      // leave somebody sitting in the lobby while the game is already on.
      showLateWaiting(`${clean.playerNames[clean.turnOrder[0]] || 'A rajzoló'} most nézi meg a szavát... mindjárt kezdődik a rajzolás!`);
    }
  }

  function startRoundAsDrawer(idx){
    if(!meta || !roundAction) return;                // left the room in the meantime
    if(idx < 0 || idx >= meta.turnOrder.length) return;
    const choices = pickWordChoices(settings.difficulties, revealedWords, settings.wordChoices || 3);
    choices.forEach(c=>{ if(c && c.w && !revealedWords.includes(c.w)) revealedWords.push(c.w); });   // v3.28: never offered again
    // v4.30: the offered words' fingerprints are NOT announced any more. The
    // word list is public, so anyone could hash every word and match them —
    // with one word to choose from that gave the secret word away. The words
    // are kept out of later rounds anyway: here via revealedWords, everywhere
    // else from the round result, which lists them once the drawing is over.
    const rd = {
      idx, drawerId:selfId, drawerName:myName, word:null, tier:choices[0].tier, choices,
      phase:'prepare', roundStartAt:null
    };
    currentRound = rd;
    resetBrushDefaults();
    roundAction.send(publicRound(rd));   // the word stays on this device
    enterPrepareMine(idx, rd);
  }

  function onEnterRound(rd){
    // My own rounds are driven locally (that's where the word lives); a
    // round announced by someone else can never be "mine".
    if(!rd || !meta || rd.drawerId === selfId) return;
    if(!currentRound || roundKey(currentRound) !== roundKey(rd)) latestStrokes = [];
    currentRound = rd;
    enterWatching(rd.idx, rd);
  }

  // ---------------------------------------------------------------
  // DRAWER FLOW
  // ---------------------------------------------------------------
  let fdCtx=null, fdStrokes=[], fdCurrentStroke=null, fdDrawing=false;
  const FD_DEFAULT_COLOR = '#222222', FD_DEFAULT_SIZE = 7;
  let fdBrushColor = FD_DEFAULT_COLOR, fdBrushSize = FD_DEFAULT_SIZE, fdEraser = false;
  // Every new round (and so every new game, since round 0 goes through the
  // same path) starts fresh: default black, default thickness, eraser off
  // — whatever the drawer picked last time doesn't carry over and surprise
  // them, or the next drawer, at the start of a turn.
  function resetBrushDefaults(){
    fdBrushColor = FD_DEFAULT_COLOR;
    fdBrushSize = FD_DEFAULT_SIZE;
    fdEraser = false;
    fdTool = 'pen';
    document.querySelectorAll('#fd-tools .fd-tool').forEach(b=>b.classList.toggle('active', b.dataset.tool === 'pen'));
    const swatches = document.querySelectorAll('#fd-swatches .swatch');
    swatches.forEach((s,i)=>s.classList.toggle('selected', i===0));
    const sizeInput = document.getElementById('fd-brush-size');
    if(sizeInput) sizeInput.value = FD_DEFAULT_SIZE;
    const customColor = document.getElementById('fd-custom-color');
    if(customColor) customColor.value = FD_DEFAULT_COLOR;
    const eraserBtn = document.getElementById('fd-btn-eraser');
    if(eraserBtn){ eraserBtn.style.background = ''; eraserBtn.style.color = ''; }
    try{ updateSizeDot(); }catch(e){}
  }
  let fdLastFlush=0;
  let fdRoundTimeTotal=60, fdRoundStartAt=null;

  // ---- 10-second auto-press --------------------------------------------
  // A button armed with armAutoPress() shows a countdown in its label and
  // presses itself when it reaches zero, so a player who wandered off can't
  // stall the whole room. Pressing it by hand (or the button disappearing,
  // e.g. because the player left) cancels the countdown.
  const AUTO_PRESS_SECONDS = 10;
  function disarmAutoPress(btn){
    if(!btn) return;
    if(btn._autoTimer){ clearInterval(btn._autoTimer); btn._autoTimer = null; }
    if(btn.dataset.baseLabel) btn.textContent = btn.dataset.baseLabel;
  }
  let choicePointerAt = 0;
  let choiceHover = false;   // v4.11: a mouse pointer is over the word choices
  (function(){
    const el = document.getElementById('prep-choices');
    el.addEventListener('pointerover', e=>{ if(e.pointerType === 'mouse') choiceHover = true; });
    el.addEventListener('pointerleave', ()=>{ choiceHover = false; });
    const grab = ()=>{
      choicePointerAt = Date.now();
      el.querySelectorAll('button').forEach(b=>disarmAutoPress(b));
      // touched but did not pick (slid off the word): a short new countdown
      clearTimeout(el._rearm);
      el._rearm = setTimeout(()=>{
        if(!currentRound || currentRound.drawerId !== selfId || currentRound.phase === 'drawing' || el.classList.contains('hidden')) return;
        const bs = [...el.querySelectorAll('button')];
        if(bs.length && !bs.some(x=>x._autoTimer)) armAutoPress(bs[Math.floor(Math.random()*bs.length)], 5);
      }, 2500);
    };
    el.addEventListener('pointerdown', grab, true);
    el.addEventListener('touchstart', grab, { capture:true, passive:true });
  })();
  function armAutoPress(btn, seconds){
    if(!btn) return;
    disarmAutoPress(btn);
    if(!btn.dataset.baseLabel) btn.dataset.baseLabel = btn.textContent.trim();
    const base = btn.dataset.baseLabel;
    const endAt = Date.now() + (seconds || AUTO_PRESS_SECONDS)*1000;
    const tick = ()=>{
      // hidden (screen changed / left the room): stop quietly, don't press
      if(btn.getClientRects().length === 0){ disarmAutoPress(btn); return; }
      const left = Math.max(0, Math.ceil((endAt - Date.now())/1000));
      btn.textContent = `${base} (${left})`;
      if(left <= 0){
        disarmAutoPress(btn);
        // v3.58: a finger/mouse already on one of the words wins over the
        // automatic pick — they used to fire in the same instant
        if(btn.closest && btn.closest('#prep-choices') && Date.now() - choicePointerAt < 1500) return;
        // v4.11: the mouse is right over the words (about to click one) — wait
        // a few more seconds instead of snatching a different word away
        if(btn.closest && btn.closest('#prep-choices') && choiceHover && Date.now() < endAt + 5000){
          btn._autoTimer = setInterval(tick, 250); return;
        }
        if(btn.closest && btn.closest('#prep-choices')) btn.dataset.autoPicked = '1';
        btn.click();
      }
    };
    btn._autoTimer = setInterval(tick, 250);
    btn.textContent = `${base} (${seconds || AUTO_PRESS_SECONDS})`;
  }
  ['btn-prep-reveal','btn-prep-start','btn-next-round-mine'].forEach(id=>{
    const b = document.getElementById(id);
    b.addEventListener('click', ()=>disarmAutoPress(b));
  });
  document.getElementById('btn-roundend-continue').addEventListener('click', ()=>{
    roundEndReleased = true;
    if(currentRound && meta && currentRound.drawerId !== selfId) enterWatching(currentRound.idx, currentRound);
  });
  document.getElementById('btn-last-round').addEventListener('click', openLastRoundRecap);
  (function(){
    const ov = document.getElementById('lastround-overlay');
    const close = ()=>ov.classList.add('hidden');
    document.getElementById('lastround-close-btn').addEventListener('click', close);
    ov.addEventListener('click', e=>{ if(e.target === ov) close(); });
    document.addEventListener('keydown', e=>{ if(e.key === 'Escape' && !ov.classList.contains('hidden')) close(); });
  })();

  function enterPrepareMine(idx, rd){
    if(!meta) return;
    try{ if(navigator.vibrate) navigator.vibrate([160, 90, 160]); }catch(e){}   // v4.36: you're up
    showOnly(['fd-prepare']);
    document.getElementById('prep-round-num').textContent = roundOfTurn(idx);
    document.getElementById('prep-round-total').textContent = totalRoundCount();
    const pd = document.getElementById('prep-drawing-num');
    if(pd){ const per = drawingsPerRound(idx); pd.textContent = per > 1 ? `${drawingPosInRound(idx)}. rajz a ${per}-ból` : ''; }
    {
      // v4.29: the text follows the room setting instead of always saying "three"
      const n = Number(settings.wordChoices) || 3;
      document.getElementById('prep-word-hidden').textContent = n === 1
        ? 'Egy szót kapsz 🙈 — csak te látod a saját eszközödön.'
        : `${n} szó közül választhatsz 🙈 — csak te látod őket a saját eszközödön.`;
    }
    document.getElementById('prep-word-hidden').classList.remove('hidden');
    document.getElementById('prep-word-shown').classList.add('hidden');
    document.getElementById('prep-tier-badge').classList.add('hidden');
    document.getElementById('btn-prep-reveal').classList.remove('hidden');
    document.getElementById('btn-prep-start').classList.add('hidden');
    disarmAutoPress(document.getElementById('btn-prep-start'));
    const choicesEl = document.getElementById('prep-choices');
    choicesEl.querySelectorAll('button').forEach(disarmAutoPress);
    choicesEl.innerHTML = '';
    choicesEl.classList.add('hidden');
    armAutoPress(document.getElementById('btn-prep-reveal'));
  }
  document.getElementById('btn-prep-reveal').addEventListener('click', ()=>{
    if(!currentRound || currentRound.drawerId !== selfId || currentRound.phase === 'drawing') return;
    sndWhoosh();
    document.getElementById('prep-word-hidden').classList.add('hidden');
    document.getElementById('btn-prep-reveal').classList.add('hidden');
    const choicesEl = document.getElementById('prep-choices');
    choicesEl.innerHTML = '';
    const list = Array.isArray(currentRound.choices) && currentRound.choices.length
      ? currentRound.choices : [pickWordAvoidingRepeats(settings.difficulties, revealedWords)];
    choicesEl.classList.toggle('many', list.length > 4);
    const prepRound = currentRound;   // v4.11: these buttons belong to THIS word choice only
    const buttons = list.map((c, k)=>{
      const tierInfo = TIER_INFO[c.tier] || TIER_INFO.konnyu;
      const b = document.createElement('button');
      b.type = 'button';
      b.style.animationDelay = (k*70) + 'ms';
      // v2.75: once it has popped in, the entrance animation is removed, so
      // hovering can no longer restart it (the word used to blink away)
      b.addEventListener('animationend', ()=>{ b.classList.add('popped'); b.style.animationDelay = ''; }, { once:true });
      b.textContent = c.w;
      b.title = tierInfo.label;
      b.style.background = tierInfo.color;
      b.addEventListener('click', ()=>{
        if(currentRound !== prepRound){ clog('K18', `régi szógomb megnyomva, kihagyva: ${c.w}`); return; }
        const auto = b.dataset.autoPicked === '1';
        delete b.dataset.autoPicked;
        buttons.forEach(disarmAutoPress);
        chooseWordAndStart(c, auto);
      });
      choicesEl.appendChild(b);
      return b;
    });
    // v4.29: the button colours mean difficulty — say so under the words
    {
      const tiers = [...new Set(list.map(c=>c.tier))].filter(t=>TIER_INFO[t]);
      if(tiers.length > 1){
        const lg = document.createElement('div');
        lg.className = 'choice-legend';
        lg.innerHTML = tiers.map(t=>`<span><i style="background:${TIER_INFO[t].color}"></i>${escapeHtml(TIER_INFO[t].label.split(' · ')[0])}</span>`).join('');
        choicesEl.appendChild(lg);
      }
    }
    choicesEl.classList.remove('hidden');
    // Nobody picks in time: one of the three is chosen at random.
    armAutoPress(buttons[Math.floor(Math.random()*buttons.length)]);
  });
  // ===== v3.40: "Mi ez?" — what does the word look like? =====
  // Only on the drawer's own device; the clock keeps running. A short
  // summary + picture from the Hungarian Wikipedia, with an image search as
  // the always-working fallback.
  const whatIsCache = new Map();
  async function fetchJson(url){
    const ctrl = new AbortController(); const t = setTimeout(()=>ctrl.abort(), 6000);
    try{ const r = await fetch(url, { signal: ctrl.signal }); return r.ok ? await r.json() : null; }
    finally{ clearTimeout(t); }
  }
  async function wikiSummary(title){
    const d = await fetchJson('https://hu.wikipedia.org/api/rest_v1/page/summary/' + encodeURIComponent(title.replace(/ /g,'_')) + '?redirect=true');
    if(!d || d.type === 'disambiguation' || !d.extract) return null;
    // v3.47: an article about a film, band, person, village… that only shares
    // the name is not what the drawer needs ("Ász" the film, "Fészek" the club)
    const about = (String(d.description || '') + ' ' + String(d.extract || '').slice(0, 160)).toLowerCase();
    const offTopic = WI_OFFTOPIC.test(String(d.description || '').toLowerCase()) ||
      /^[^.]{0,120}\b(település|község|városrész|falu|amerikai film|magyar film|horror|vígjáték|thriller|akciófilm|filmsorozat|filmdráma|televíziós sorozat|tévésorozat|együttes|zenekar|nagylemez|stúdióalbum|kislemez|regény|folyóirat|videójáték|labdarúgó|színész|énekes|politikus|keresztnév|vezetéknév|családnév)\b/.test(about);
    let img = (d.thumbnail && d.thumbnail.source) || '';
    // maps, flags, coats of arms, logos, charts and portraits are not pictures of the thing
    if(img && WI_BADIMG.test(decodeURIComponent(img))) img = '';
    return { title: d.title, text: d.extract, img, offTopic,
             url: (d.content_urls && d.content_urls.desktop && d.content_urls.desktop.page) || '' };
  }
  const WI_OFFTOPIC = /(film|sorozat|album|kislemez|dal\b|együttes|zenekar|regény|könyv|folyóirat|magazin|újság|videójáték|település|község|falu|város\b|megye|egyértelműsítő|keresztnév|vezetéknév|családnév|labdarúgó|színész|énekes|politikus|író\b|festő\b|zeneszerző|cég|vállalat|márka|párt\b)/;
  const WI_BADIMG = /(map|térkép|terkep|locator|location|lage|flag|zászló|zaszlo|coat[_ ]of[_ ]arms|címer|cimer|wappen|logo|emblem|signature|aláírás|diagram|chart|graph|grafikon|icon|ikon|portrait|portré|seal|stamp|bélyeg|scheme|séma|svg\.png)/i;
  // the drawer can hide a picture that does not fit; remembered on this device
  const WI_HIDE_KEY = 'picasso-whatis-noimg';
  function wiHiddenImgs(){ try{ const v = JSON.parse(localStorage.getItem(WI_HIDE_KEY) || '[]'); return Array.isArray(v) ? v : []; }catch(e){ return []; } }
  function wiHideImg(word){ try{ const v = wiHiddenImgs(); if(!v.includes(word)){ v.push(word); localStorage.setItem(WI_HIDE_KEY, JSON.stringify(v.slice(-500))); } }catch(e){} }
  // v3.42: only answers that really belong to the word. A search hit that
  // merely mentions the word somewhere ("hegedűhúr" -> "kvantálás") is thrown
  // away; a compound word is explained through its parts instead.
  const wiNorm = t=>String(t||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase()
    .replace(/\s*\(.*?\)\s*/g,'').replace(/[^a-z0-9]/g,'');
  function wiRelevant(title, word){
    const t = wiNorm(title), w = wiNorm(word);
    if(!t || !w) return false;
    if(t === w) return true;
    // inflected/plural titles ("hegedűk") or a slightly longer form of the same word
    if(t.length >= 4 && w.startsWith(t) && w.length - t.length <= 2) return true;
    // v4.69: számjegyes toldalék ("Piranha 3D", "Alma 2") más cikk: film, játék, sorozat
    if(w.length >= 4 && t.startsWith(w) && t.length - w.length <= 3 && !/\d/.test(t.slice(w.length))) return true;
    return false;
  }
  let wiWordSet = null;
  function splitCompound(word){
    if(!wiWordSet){
      wiWordSet = new Set();
      try{ WORDS.forEach(x=>{ const v = String(x.w||'').toLowerCase(); if(/^[a-záéíóöőúüű]{2,}$/.test(v)) wiWordSet.add(v); }); }catch(e){}
    }
    const w = String(word||'').toLowerCase().trim();
    if(!/^[a-záéíóöőúüű]{5,}$/.test(w)) return null;
    // both parts known words is best; otherwise the longest known first part
    // with a real-looking rest ("tigris" + "minta", "hegedű" + "húr")
    let best = null;
    for(let k = 2; k <= w.length - 3; k++){
      const a = w.slice(0,k), b = w.slice(k);
      const ka = wiWordSet.has(a), kb = wiWordSet.has(b);
      if(!ka && !kb) continue;
      if(!ka && a.length < 3) continue;
      const score = (ka && kb ? 100 : 0) + (ka ? a.length : 0) + (kb ? b.length : 0);
      if(!best || score > best.score) best = { a, b, score };
    }
    return best ? [best.a, best.b] : null;
  }
  async function lookupWord(word){
    if(whatIsCache.has(word)) return whatIsCache.get(word);
    let res = null;
    // 1) the article for the word itself (redirects only if they still match)
    try{ const r = await wikiSummary(word); if(r && !r.offTopic && wiRelevant(r.title, word)) res = r; }catch(e){}
    // 2) a compound word: explain both parts
    if(!res){
      const parts = splitCompound(word);
      if(parts){
        const got = await Promise.all(parts.map(p=>wikiSummary(p).then(r=>r && !r.offTopic && wiRelevant(r.title, p) ? r : null).catch(()=>null)));
        // v3.43: only when BOTH parts are explained — half an answer misleads ("autósiskola" ≠ "iskola")
        if(got.every(Boolean)) res = { compound:true, parts: parts.map((p,k)=>({ w:p, r:got[k] })) };
      }
    }
    // 3) a search — but only a hit whose title is this very word
    if(!res){
      try{
        const sr = await fetchJson('https://hu.wikipedia.org/w/api.php?action=query&list=search&srlimit=8&format=json&origin=*&srsearch=' + encodeURIComponent(word));
        const hits = ((sr && sr.query && sr.query.search) || []).filter(h=>wiRelevant(h.title, word));
        for(const h of hits){ const r = await wikiSummary(h.title).catch(()=>null); if(r && !r.offTopic){ res = r; break; } }
      }catch(e){}
    }
    // v3.43: whole sentences only — never stop in the middle of one
    const cut = (t, n)=>{
      if(!t) return t;
      const sent = String(t).replace(/\s+/g,' ').trim().match(/[^.!?]+(?:[.!?]+|$)/g) || [t];
      let out = '';
      for(const x of sent){ if(out && (out + x).length > n) break; out += x; }
      return out.trim();
    };
    if(res && res.text) res.text = cut(res.text, 320);
    if(res && res.compound) res.parts.forEach(pt=>{ if(pt.r) pt.r.text = cut(pt.r.text, 200); });
    whatIsCache.set(word, res);
    return res;
  }
  let whatIsWord = '';
  // v4.68: saját rajz a szóhoz (szokepek/<kód>.webp, a szó SHA-1 első 10 hexa jegye); ha nincs, a Wikipédia képe marad
  async function wiOwnImg(word){
    try{
      if(!(window.crypto && crypto.subtle)) return '';
      const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(String(word).trim()));
      return 'szokepek/' + Array.from(new Uint8Array(buf)).slice(0,5).map(b=>b.toString(16).padStart(2,'0')).join('') + '.webp';
    }catch(e){ return ''; }
  }
  async function openWhatIs(word){
    if(!word) return;
    whatIsWord = word;
    sndClick();
    const ov = document.getElementById('whatis-overlay');
    document.getElementById('whatis-title').textContent = word;
    const body = document.getElementById('whatis-body');
    body.innerHTML = '<div class="whatis-loading">Keresem… ⏳</div>';
    document.getElementById('whatis-search').href = 'https://www.google.com/search?tbm=isch&safe=active&q=' + encodeURIComponent(word);
    ov.classList.remove('hidden');
    const [res, own] = await Promise.all([lookupWord(word), wiOwnImg(word)]);
    if(whatIsWord !== word || ov.classList.contains('hidden')) return;
    const ownImg = alt=>`<img class="whatis-img" alt="" src="${escapeHtml(own)}"${alt ? ` data-alt="${escapeHtml(alt)}"` : ''} loading="eager">`;
    if(!res){
      if(own){ body.innerHTML = ownImg('') + `<p class="whatis-text">Leírást nem találtam, de így rajzolhatod le. ✏️</p>`; wireWhatIsImg(body, word); return; }
      body.innerHTML = `<p class="whatis-none">Erről a szóról nem találtam megbízható leírást. 🤔<br>Nézd meg képeken — a gomb új lapon nyílik, az óra közben megy tovább.</p>`;
      return;
    }
    if(res.compound){
      const found = res.parts.filter(pt=>pt.r);
      const img = (found.find(pt=>pt.r.img) || {}).r;
      const head = `Összetett szó, a részei: <b>${res.parts.map(pt=>escapeHtml(pt.w)).join(' + ')}</b>`;
      body.innerHTML =
        `<div class="whatis-approx">${head}</div>` +
        (own ? ownImg(img && img.img) : (img ? `<img class="whatis-img" alt="" src="${escapeHtml(img.img)}" referrerpolicy="no-referrer" loading="eager">` : '')) +
        found.map(pt=>`<p class="whatis-text"><b>${escapeHtml(pt.w)}:</b> ${escapeHtml(pt.r.text)}</p>`).join('') +
        `<div class="whatis-src-row">Forrás: Wikipédia</div>`;
      wireWhatIsImg(body, word);
      return;
    }
    body.innerHTML =
      (own ? ownImg(res.img) : (res.img ? `<img class="whatis-img" alt="" src="${escapeHtml(res.img)}" referrerpolicy="no-referrer" loading="eager">` : '')) +
      `<p class="whatis-text">${escapeHtml(res.text)}</p>` +
      (res.url ? `<a class="whatis-src" href="${escapeHtml(res.url)}" target="_blank" rel="noopener noreferrer">Forrás: Wikipédia ↗</a>` : '');
    wireWhatIsImg(body, word);
  }
  function wireWhatIsImg(body, word){
    const img = body.querySelector('.whatis-img');
    if(!img) return;
    if(wiHiddenImgs().includes(word)){ img.remove(); return; }
    img.addEventListener('error', ()=>{
      const alt = img.dataset.alt;   // v4.68: nincs saját rajz → a Wikipédia képe
      if(alt){ delete img.dataset.alt; img.referrerPolicy = 'no-referrer'; img.src = alt; return; }
      img.remove(); bad.remove();
    });
    const bad = document.createElement('button');
    bad.type = 'button'; bad.className = 'whatis-badimg'; bad.textContent = '🚫 Nem ez a kép';
    bad.title = 'A kép nem ehhez a szóhoz tartozik — elrejtem, és ennél a szónál többé nem mutatom';
    bad.addEventListener('click', ()=>{ wiHideImg(word); img.remove(); bad.remove(); });
    img.insertAdjacentElement('afterend', bad);
  }
  function closeWhatIs(){
    whatIsWord = '';
    const ov = document.getElementById('whatis-overlay');
    if(ov) ov.classList.add('hidden');
  }
  document.getElementById('whatis-close').addEventListener('click', closeWhatIs);
  document.getElementById('whatis-ok').addEventListener('click', closeWhatIs);
  document.getElementById('whatis-overlay').addEventListener('click', e=>{ if(e.target.id === 'whatis-overlay') closeWhatIs(); });
  document.addEventListener('keydown', e=>{ if(e.key === 'Escape' && !document.getElementById('whatis-overlay').classList.contains('hidden')) closeWhatIs(); });
  document.getElementById('fd-whatis').addEventListener('click', ()=>{
    if(currentRound && currentRound.drawerId === selfId && currentRound.word) openWhatIs(currentRound.word);
  });

  // v4.11: the word that was actually picked (and shown on the drawer's bar)
  // is locked here — the round can only ever end with this word
  let lockedWord = null;
  function chooseWordAndStart(choice, autoPicked){
    if(!currentRound || currentRound.drawerId !== selfId || !roundAction) return;
    if(currentRound.phase === 'drawing'){              // already started (double press)
      if(choice && choice.w !== currentRound.word) clog('K18', `második szóválasztás elutasítva: ${choice.w} (marad: ${currentRound.word})`);
      return;
    }
    sndWhoosh();
    const choicesEl = document.getElementById('prep-choices');
    choicesEl.querySelectorAll('button').forEach(disarmAutoPress);
    choicesEl.classList.add('hidden');
    closeWhatIs();
    currentRound = Object.assign({}, currentRound, {
      word: choice.w, tier: TIER_INFO[choice.tier] ? choice.tier : 'konnyu',
      phase:'drawing', roundStartAt: Date.now()
    });
    // v3.61: the other offered words are kept (sent with the result) — they
    // used to be deleted here, so the other devices never learned them
    currentRound.offeredWords = (Array.isArray(currentRound.choices) ? currentRound.choices : []).map(c=>c && c.w).filter(Boolean).slice(0, 12);
    delete currentRound.choices;
    // enterDrawingMine measures the *actual* drawing area on this device and
    // stamps its real aspect ratio onto currentRound, so every watcher can
    // reproduce the drawing at the same proportions.
    enterDrawingMine(currentRound.idx, currentRound);
    roundAction.send(publicRound(currentRound));
    // v3.58: show clearly WHICH word was taken (an automatic pick in the
    // last moment used to go unnoticed — you drew one word, the game had another)
    lockedWord = { key: roundKey(currentRound), w: choice.w };   // v4.11
    clog('K18', `szó kiválasztva: ${choice.w}${autoPicked ? ' (automatikus)' : ''}`);
    showChosenWordFlash(choice.w, autoPicked);
  }
  function showChosenWordFlash(w, autoPicked){
    const el = document.getElementById('chosen-word-flash');
    if(!el) return;
    // v4.11: say it plainly when the game picked, not the drawer
    el.firstChild.textContent = autoPicked ? '⏱️ Lejárt a választás — a játék ezt adta: ' : '✏️ Ezt rajzolod: ';
    el.querySelector('b').textContent = w;
    el.classList.remove('hidden', 'go'); void el.offsetWidth; el.classList.add('go');
    clearTimeout(el._t); el._t = setTimeout(()=>el.classList.add('hidden'), 2200);
    const bar = document.getElementById('fd-word-text');
    if(bar){ bar.classList.remove('word-pulse'); void bar.offsetWidth; bar.classList.add('word-pulse'); }
  }

  function enterDrawingMine(idx, rd){
    clog('J02', `${idx+1}. kör — én rajzolok · játékosok: ${[...activePlayerIds].length}`);
    showOnly(['screen-fulldraw']);
    roundHits = [];
    fdStrokes = []; fdCurrentStroke = null; fdDrawing = false; fdLastFlush = 0; fdShapeBase = null;
    fdResetStreamState();
    fdResetHistory(); painterReset(fdPainter);
    fdLastModAt = null;
    requestAnimationFrame(()=>{ try{ updateFdHistoryButtons(); updateSizeDot(); }catch(e){} });
    document.getElementById('fd-guess-feed').innerHTML = '';
    renderRosters();
    // The drawer keeps seeing the word while drawing (set BEFORE the canvas is
    // measured below, so the aspect ratio sent to the watchers includes the bar).
    const fdWordEl = document.getElementById('fd-word-text');
    fdWordEl.innerHTML = '';
    const fdWordInner = document.createElement('span');
    fdWordInner.className = 'fdw-inner';
    fdWordInner.textContent = rd.word || '';
    fdWordEl.appendChild(fdWordInner);
    requestAnimationFrame(fitFdWord);
    const fdTier = TIER_INFO[rd.tier] || TIER_INFO.konnyu;
    const fdTierEl = document.getElementById('fd-tier-badge');
    fdTierEl.textContent = fdTier.label; fdTierEl.style.background = fdTier.color;
    fdRoundStartAt = rd.roundStartAt;
    fdRoundTimeTotal = settings.roundTime;
    startTicker(document.getElementById('fd-timer'), true);   // v4.31: before measuring (the clock is part of the top bar)
    setupFdCanvas();
    clearFdCanvas();
    startAfkWatch();
    fdStartModeTimers();
    if(practice) stopAfkWatch();
    else if(fdMode() !== 'normal') setTimeout(()=>{ try{ showDrawToast(fdMode() === 'fade' ? '👻 Eltűnő tinta: a vonalaid 6 mp után eltűnnek!' : '➰ Egy vonal: egyetlen vonalat húzhatsz, a ceruza felemelése nélkül.'); }catch(e){} }, 2400);
    const wrap = document.getElementById('fd-canvas-wrap');
    rd.canvasAspect = CANVAS_ASPECT;
  }

  // A canvas can legitimately be 0 px wide for a moment (screen still being
  // laid out, rotation, a hidden panel): every size is floored at 1 so no
  // division ever produces Infinity/NaN — those used to travel over the
  // network and break the drawing on every other device.
  // v2.85: every drawing is SQUARE, on every device. Before, the drawing
  // area took the drawer's screen shape (tall on a phone, wide on a PC), so
  // the other side saw it shrunk into a strip with big unusable margins. Now
  // the drawer gets the biggest square that fits, centred, and everyone else
  // shows exactly that square — what you can draw on is what they see.
  const CANVAS_ASPECT = 1;
  function fdCanvasSize(){
    const wrap = document.getElementById('fd-canvas-wrap');
    const W = Math.max(1, wrap.clientWidth), H = Math.max(1, wrap.clientHeight);
    let w = W, h = w / CANVAS_ASPECT;
    if(h > H){ h = H; w = h * CANVAS_ASPECT; }
    return { w: Math.max(1, Math.floor(w)), h: Math.max(1, Math.floor(h)), W, H };
  }
  // v2.91: the size the drawing canvas was really set up with. Everything
  // that paints uses THIS — reading the live frame size instead meant that
  // if the frame grew after setup (fonts loading, a browser bar hiding),
  // every stroke was painted enlarged and shifted down-right of the finger.
  let fdPaperW = 0, fdPaperH = 0;
  function fdPaperSize(){
    if(fdPaperW > 0 && fdPaperH > 0) return { w: fdPaperW, h: fdPaperH };
    return fdCanvasSize();
  }
  function setupFdCanvas(){
    try{ const wc = document.getElementById('watch-canvas'); if(wc && IS_APPLE_WEBKIT && document.getElementById('screen-watch').classList.contains('hidden')) releaseCanvas(wc); }catch(e){}   // v4.21
    const canvas = document.getElementById('fd-canvas');
    const ctx = canvas.getContext && canvas.getContext('2d');
    if(!ctx) return false;                       // no 2D canvas support
    fdCtx = ctx;
    // v2.86: where the guess list sits BESIDE the drawing (PC, landscape
    // phone), the drawing area is shrunk to exactly the square, so the list
    // sits right next to the paper instead of across an empty dark strip
    const wrapEl = document.getElementById('fd-canvas-wrap');
    const cw = document.getElementById('fd-content-wrap');
    if(cw && getComputedStyle(cw).flexDirection === 'row'){
      const feed = document.getElementById('fd-guess-feed');
      const fs = feed ? getComputedStyle(feed) : null;
      const feedW = feed ? feed.offsetWidth + (parseFloat(fs.marginLeft)||0) + (parseFloat(fs.marginRight)||0) : 0;
      const side = Math.max(120, Math.floor(Math.min(cw.clientHeight - 20, cw.clientWidth - feedW - 20)));
      wrapEl.style.flex = `0 0 ${side}px`;
      wrapEl.style.height = side + 'px';
    } else { wrapEl.style.flex = ''; wrapEl.style.height = ''; }
    const { w, h, W, H } = fdCanvasSize();
    canvas.style.left = Math.floor((W - w)/2) + 'px';
    canvas.style.top = Math.floor((H - h)/2) + 'px';
    canvas.style.right = 'auto'; canvas.style.bottom = 'auto';
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    fdPaperW = w; fdPaperH = h;
    // the time bar runs along the top edge of the paper, not the whole screen
    const tb = document.getElementById('fd-timebar');
    if(tb){ tb.style.left = Math.floor((W - w)/2) + 'px'; tb.style.width = w + 'px'; tb.style.right = 'auto'; tb.style.top = Math.floor((H - h)/2) + 'px'; }
    const dpr = Math.min(CANVAS_DPR_MAX, Math.max(1, window.devicePixelRatio || 1));
    canvas.width = Math.max(1, Math.round(w*dpr));
    canvas.height = Math.max(1, Math.round(h*dpr));
    fdCtx.setTransform(dpr,0,0,dpr,0,0);
    return true;
  }
  function clearFdCanvas(){
    if(!fdCtx) return;
    const { w, h } = fdPaperSize();
    fdCtx.clearRect(0,0,w,h);
    fdCtx.fillStyle = paperColor();
    fdCtx.fillRect(0,0,w,h);
    if(canvasLooksDead(fdCtx, 'fd')) rescueCanvases('rajzolói');   // v4.21
  }
  // One shared painter for both the drawer's and the watchers' canvas, so a
  // drawing can never look different on the two sides. A stroke made of a
  // single point (a quick tap) is painted as a dot — as a path it was
  // simply invisible everywhere.
  // v2.55 paint bucket. Works on the pixels already on the canvas (so it is
  // replayed in stroke order on every device), with a colour tolerance for
  // anti-aliased edges and a 1px grow so no light halo is left along lines.
  function floodFillAt(ctx, nx, ny, hex){
    const cv = ctx.canvas, W = Math.min(cv.width, ctx.__limitW || cv.width), H = cv.height;
    if(!W || !H) return;
    const px = Math.min(W-1, Math.max(0, Math.floor(nx*W))), py = Math.min(H-1, Math.max(0, Math.floor(ny*H)));
    // v4.22: on iPhone a canvas that ran out of memory reads back as empty —
    // then the paint would flood the whole page. The paper canvas has a guard
    // strip that is always plain paper: if it doesn't read back as paper, the
    // read-back is broken, so don't fill (the painter rebuilds and retries).
    if(ctx.__paperRGB && ctx.__limitW){
      try{
        const g = ctx.getImageData(ctx.__limitW + 2, 1, 1, 1).data, pr = ctx.__paperRGB;
        if(g[3] < 250 || Math.abs(g[0]-pr[0]) > 8 || Math.abs(g[1]-pr[1]) > 8 || Math.abs(g[2]-pr[2]) > 8){ ctx.__broken = true; return; }
      }catch(e){ ctx.__broken = true; return; }
    }
    let img;
    try{ img = ctx.getImageData(0,0,W,H); }catch(e){ ctx.__broken = true; return; }
    const d = img.data;
    const r = parseInt(hex.slice(1,3),16), g = parseInt(hex.slice(3,5),16), b = parseInt(hex.slice(5,7),16);
    const start = (py*W+px)*4;
    const tr = d[start], tg = d[start+1], tb = d[start+2];
    if(Math.abs(tr-r) < 8 && Math.abs(tg-g) < 8 && Math.abs(tb-b) < 8) return;   // already this colour
    const TOL = 48;
    const mask = new Uint8Array(W*H);
    const match = (i)=>{ const o = i*4; return Math.abs(d[o]-tr) <= TOL && Math.abs(d[o+1]-tg) <= TOL && Math.abs(d[o+2]-tb) <= TOL; };
    const stack = [py*W+px];
    while(stack.length){
      let i = stack.pop();
      if(mask[i]) continue;
      const y = (i / W) | 0;
      let x = i - y*W;
      while(x > 0 && !mask[i-1] && match(i-1)){ x--; i--; }
      let upOpen = false, downOpen = false;
      while(x < W && !mask[i] && match(i)){
        mask[i] = 1;
        if(y > 0){ const u = i-W; if(!mask[u] && match(u)){ if(!upOpen){ stack.push(u); upOpen = true; } } else upOpen = false; }
        if(y < H-1){ const dn = i+W; if(!mask[dn] && match(dn)){ if(!downOpen){ stack.push(dn); downOpen = true; } } else downOpen = false; }
        x++; i++;
      }
    }
    // the whole page flooded although lines were already on it: the lines were
    // not seen (broken read-back) — a real fill can't pass through them
    if(ctx.__hasInk){
      let n = 0; for(let i=0; i<W*H; i++) n += mask[i];
      if(n >= W*H - 2){ ctx.__broken = true; return; }
    }
    for(let i=0; i<W*H; i++){
      let paint = mask[i] === 1;
      if(!paint){
        const x = i % W;
        paint = (x > 0 && mask[i-1] === 1) || (x < W-1 && mask[i+1] === 1) || (i >= W && mask[i-W] === 1) || (i < W*H-W && mask[i+W] === 1);
      }
      if(paint){ const o = i*4; d[o] = r; d[o+1] = g; d[o+2] = b; d[o+3] = 255; }
    }
    ctx.putImageData(img, 0, 0);
  }
  // v3.13: iOS/Safari has a hard cap on the total memory all canvases may
  // use and does NOT reliably free a canvas that is merely dropped. Once the
  // cap is reached, new or redrawn canvases come out BLACK. A canvas shrunk
  // to 0×0 gives its memory back immediately.
  function releaseCanvas(cv){ try{ cv.width = 0; cv.height = 0; }catch(e){} }
  // v4.21: iPhone Safari has a small, shared memory budget for canvases; when
  // it runs out, a canvas silently "dies" and shows black. So: at most 2×
  // resolution there (3× used 2.25× more memory for no visible gain), free
  // the canvas that isn't on screen, and check that the visible one still
  // paints — if not, rebuild its memory and repaint from the stroke list.
  const CANVAS_DPR_MAX = IS_APPLE_WEBKIT ? 2 : 3;
  const canvasCheckAt = {};
  function canvasLooksDead(ctx, id){
    // throttled: reading a pixel back is not free
    const now = Date.now();
    if(now - (canvasCheckAt[id] || 0) < 1200) return false;
    canvasCheckAt[id] = now;
    try{
      if(typeof ctx.isContextLost === 'function' && ctx.isContextLost()) return true;
      const d = ctx.getImageData(1, 1, 1, 1).data;
      const pc = paperColor();
      const want = [parseInt(pc.slice(1,3),16), parseInt(pc.slice(3,5),16), parseInt(pc.slice(5,7),16)];
      // the corner is always plain paper (just painted); anything far from it = the canvas no longer paints
      return d[3] < 200 || Math.abs(d[0]-want[0]) + Math.abs(d[1]-want[1]) + Math.abs(d[2]-want[2]) > 90;
    }catch(e){ return false; }
  }
  let canvasRescueCount = 0, canvasRescueAt = 0;
  function rescueCanvases(which){
    if(Date.now() - canvasRescueAt < 3000) return;   // never loop
    canvasRescueAt = Date.now();
    canvasRescueCount++;
    clog('C02', `a ${which} vászon nem rajzolt (a böngésző elvette a memóriáját) — újraépítés (${canvasRescueCount}.)`);
    // free everything that can be rebuilt, then rebuild the visible canvas
    try{ [fdPainter, watchPainter].forEach(P=>{ if(P && P.cv){ releaseCanvas(P.cv); P.cv = null; P.ctx = null; } painterReset(P); }); }catch(e){}
    const fdShown = !document.getElementById('screen-fulldraw').classList.contains('hidden');
    const other = document.getElementById(fdShown ? 'watch-canvas' : 'fd-canvas');
    if(other) releaseCanvas(other);
    const cv = document.getElementById(fdShown ? 'fd-canvas' : 'watch-canvas');
    if(cv) releaseCanvas(cv);
    setTimeout(()=>{
      try{
        if(fdShown){ if(setupFdCanvas()) fdRedrawAll(); }
        else{
          const w = document.getElementById('watch-canvas');
          watchCtx = (w.getContext && w.getContext('2d')) || null;
          fitWatchArea(); watchRedraw(lastWatchStrokes);
        }
      }catch(e){}
    }, 30);
  }
  // v3.05: pen pressure (0…1) → width multiplier. A light touch is thin,
  // a normal press (≈0.5) is the chosen size, a hard press about 1.6×.
  function penWidthFactor(p){
    const v = Number.isFinite(p) ? p : 0.5;
    return Math.min(1.65, Math.max(0.25, 0.3 + 1.35 * v));
  }
  function drawStrokeOn(ctx, s, w, h){
    if(!s || !Array.isArray(s.points) || s.points.length === 0) return;
    if(s.t === 'fill'){
      floodFillAt(ctx, s.points[0].x, s.points[0].y, renderColorFor(s.color));
      return;
    }
    const color = s.eraser ? paperColor() : renderColorFor(s.color);
    const lw = Math.max(0.5, s.sizeFrac * w);
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    ctx.strokeStyle = color; ctx.lineWidth = lw;
    const pts = s.points;
    if((s.t === 'line' || s.t === 'circle' || s.t === 'rect') && pts.length >= 2){
      const a = pts[0], z = pts[pts.length-1];
      ctx.beginPath();
      if(s.t === 'line'){
        ctx.moveTo(a.x*w, a.y*h); ctx.lineTo(z.x*w, z.y*h);
      } else if(s.t === 'rect'){
        ctx.rect(Math.min(a.x,z.x)*w, Math.min(a.y,z.y)*h, Math.max(0.5, Math.abs(z.x-a.x)*w), Math.max(0.5, Math.abs(z.y-a.y)*h));
      } else {
        const cx = (a.x+z.x)/2*w, cy = (a.y+z.y)/2*h;
        const rx = Math.max(0.5, Math.abs(z.x-a.x)/2*w), ry = Math.max(0.5, Math.abs(z.y-a.y)/2*h);
        ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI*2);
      }
      ctx.stroke();
      return;
    }
    if(pts.length === 1){
      ctx.beginPath();
      ctx.fillStyle = color;
      ctx.arc(pts[0].x*w, pts[0].y*h, lw/2, 0, Math.PI*2);
      ctx.fill();
      return;
    }
    // v3.05: a pen stroke with pressure: each piece of the curve gets the
    // width of the pressure at its point
    if(s.pr && pts.length >= 2){
      const pw = (p)=>Math.max(0.5, lw * penWidthFactor(p));
      if(pts.length === 2){
        ctx.lineWidth = pw(pts[1].p); ctx.beginPath(); ctx.moveTo(pts[0].x*w, pts[0].y*h); ctx.lineTo(pts[1].x*w, pts[1].y*h); ctx.stroke();
        return;
      }
      for(let i=1; i<pts.length-1; i++){
        const a = pts[i-1], b = pts[i], c = pts[i+1];
        const sx = i === 1 ? a.x : (a.x+b.x)/2, sy = i === 1 ? a.y : (a.y+b.y)/2;
        ctx.lineWidth = pw(b.p);
        ctx.beginPath(); ctx.moveTo(sx*w, sy*h);
        ctx.quadraticCurveTo(b.x*w, b.y*h, (b.x+c.x)/2*w, (b.y+c.y)/2*h);
        ctx.stroke();
      }
      const y1 = pts[pts.length-2], z = pts[pts.length-1];
      ctx.lineWidth = pw(z.p); ctx.beginPath(); ctx.moveTo((y1.x+z.x)/2*w, (y1.y+z.y)/2*h); ctx.lineTo(z.x*w, z.y*h); ctx.stroke();
      return;
    }
    // v2.89: smooth freehand — a curve through the midpoints between the
    // sampled points instead of straight segments, so fast strokes don't
    // come out as polygons (same data on the wire, just nicer painting)
    ctx.beginPath();
    ctx.moveTo(pts[0].x*w, pts[0].y*h);
    for(let i=1; i<pts.length-1; i++){
      ctx.quadraticCurveTo(pts[i].x*w, pts[i].y*h, (pts[i].x+pts[i+1].x)/2*w, (pts[i].y+pts[i+1].y)/2*h);
    }
    const lp = pts[pts.length-1];
    ctx.lineTo(lp.x*w, lp.y*h);
    ctx.stroke();
  }
  // v2.89: the "paper". Every finished stroke is painted ONCE into a
  // fixed-size offscreen canvas that is the same size on every device; the
  // screen just shows it scaled. So (1) a paint-bucket fill comes out
  // identical everywhere (it used to depend on each screen's resolution and
  // could leak through a hairline gap on one phone but not on another), and
  // (2) a new message no longer repaints — and re-fills — the whole drawing.
  const PAPER_RES = 1200;
  // v2.91: the paper canvas is a few pixels wider than the drawing; the
  // extra strip only ever holds plain paper colour. If it is ever anything
  // else, the browser has wiped the canvas (iOS turns it black) and the
  // whole drawing is repainted from the stroke list.
  const PAPER_GUARD = 4;
  function strokeSig(s){
    const p = s.points, a = p[0], z = p[p.length-1];
    return [s.t||'', s.color, s.sizeFrac, s.eraser?1:0, s.pr?1:0, p.length, a.x, a.y, z.x, z.y].join('|');
  }
  function makePainter(){ return { cv:null, ctx:null, sigs:[], dark:null }; }
  function painterReset(P){ P.sigs = []; P.dark = null; }
  function painterSync(P, strokes, bakeCount){
    if(!P.cv){
      P.cv = document.createElement('canvas');
      P.cv.width = PAPER_RES + PAPER_GUARD; P.cv.height = PAPER_RES;
      try{ P.ctx = P.cv.getContext('2d', { willReadFrequently:true }); }catch(e){ P.ctx = null; }
      if(!P.ctx) P.ctx = P.cv.getContext('2d');
    }
    if(!P.ctx) return false;
    let reset = P.dark !== darkMode;
    if(!reset && P.paperRGB){
      try{
        const g = P.ctx.getImageData(PAPER_RES + 2, 1, 1, 1).data;
        const pr = P.paperRGB;
        if(g[3] < 250 || Math.abs(g[0]-pr[0]) > 8 || Math.abs(g[1]-pr[1]) > 8 || Math.abs(g[2]-pr[2]) > 8){
          reset = true;
          try{ clog('C01', `a rajzlap háttérmemóriáját a böngésző törölte (${g[0]},${g[1]},${g[2]},${g[3]}) — újrarajzolva`); }catch(e){}
        }
      }catch(e){}
    }
    if(!reset){
      const lim = Math.min(P.sigs.length, bakeCount);
      let keep = 0;
      while(keep < lim && P.sigs[keep] === strokeSig(strokes[keep])) keep++;
      if(keep < P.sigs.length) reset = true;
    }
    if(reset){
      P.ctx.setTransform(1,0,0,1,0,0);
      P.ctx.globalCompositeOperation = 'source-over'; P.ctx.globalAlpha = 1;
      const pc = paperColor();
      P.ctx.fillStyle = pc; P.ctx.fillRect(0,0,PAPER_RES + PAPER_GUARD,PAPER_RES);
      P.paperRGB = [parseInt(pc.slice(1,3),16), parseInt(pc.slice(3,5),16), parseInt(pc.slice(5,7),16)];
      P.sigs = []; P.dark = darkMode;
      P.ctx.__limitW = PAPER_RES;               // the paint bucket stays out of the guard strip
      P.ctx.__paperRGB = P.paperRGB; P.ctx.__hasInk = false; P.ctx.__broken = false;
    }
    if(P.sigs.length < bakeCount){
      P.ctx.save();
      P.ctx.beginPath(); P.ctx.rect(0, 0, PAPER_RES, PAPER_RES); P.ctx.clip();   // no stroke reaches the guard strip
      for(let i = P.sigs.length; i < bakeCount; i++){
        drawStrokeOn(P.ctx, strokes[i], PAPER_RES, PAPER_RES);
        if(P.ctx.__broken) break;
        if(strokes[i] && strokes[i].t !== 'fill' && !strokes[i].eraser) P.ctx.__hasInk = true;
        P.sigs.push(strokeSig(strokes[i]));
      }
      P.ctx.restore();
      if(P.ctx.__broken){
        // v4.22: a fair new canvas (fresh memory) and repaint everything once
        P.ctx.__broken = false;
        const tries = (P.rebuilds || 0);
        try{ clog('C03', `kitöltés: a rajzlap nem olvasható vissza (iPhone memória) — ${tries < 2 ? 'újraépítés' : 'a kitöltés kimarad'}`); }catch(e){}
        if(tries < 2){
          P.rebuilds = tries + 1;
          releaseCanvas(P.cv); P.cv = null; P.ctx = null; painterReset(P);
          return painterSync(P, strokes, bakeCount);
        }
        // still broken: skip this fill rather than flooding the page
        P.sigs.push(strokeSig(strokes[P.sigs.length]));
        return painterSync(P, strokes, bakeCount);
      }
      P.rebuilds = 0;
    }
    return true;
  }
  function painterShow(P, ctx, w, h){
    try{ ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high'; }catch(e){}
    ctx.drawImage(P.cv, 0, 0, PAPER_RES, PAPER_RES, 0, 0, w, h);
  }
  const fdPainter = makePainter(), watchPainter = makePainter();
  function fdRedrawAll(){
    if(!fdCtx) return;
    try{ lastFdPaint = Date.now(); }catch(e){}
    clearFdCanvas();
    const { w, h } = fdPaperSize();
    if(painterSync(fdPainter, fdStrokes, fdStrokes.length)) painterShow(fdPainter, fdCtx, w, h);
    else fdStrokes.forEach(s=>drawStrokeOn(fdCtx, s, w, h));
    if(fdCurrentStroke) drawStrokeOn(fdCtx, fdCurrentStroke, w, h);
  }
  function fdCanvasPosNorm(e, withPressure){
    const rect = document.getElementById('fd-canvas').getBoundingClientRect();
    const w = rect.width || 1, h = rect.height || 1;
    const clamp01 = (v)=> Math.min(1, Math.max(0, v));
    // v3.07: 4 decimals (a tenth of a pixel on the biggest paper) — the full
    // 17-digit numbers made every point ~40% bigger on the wire for nothing
    const r4 = (v)=> Math.round(v * 10000) / 10000;
    const pos = { x: r4(clamp01((e.clientX-rect.left)/w)), y: r4(clamp01((e.clientY-rect.top)/h)) };
    // v3.05: a pen's pressure travels with the point (2 decimals is plenty)
    if(withPressure) pos.p = Math.round(clamp01(Number(e.pressure) || 0.5) * 100) / 100;
    return pos;
  }
  // v3.05: is this a drawing tablet / stylus pen, and is it the eraser end?
  function isPenEvent(e){ return e && e.pointerType === 'pen'; }
  function isPenEraser(e){ return isPenEvent(e) && (e.button === 5 || ((e.buttons || 0) & 32) === 32); }

  const fdCanvasEl = document.getElementById('fd-canvas');
  // Only the finger/pen that started a stroke keeps drawing it: a second
  // finger touching the screen used to silently throw away the stroke in
  // progress (and leave the first finger drawing nothing).
  let fdPointerId = null;
  // Points closer together than this add nothing visible but cost network
  // traffic and memory on every single re-send.
  const FD_MIN_POINT_DIST = 0.0035;
  // v2.55 tools + limits
  let fdTool = 'pen';            // pen | fill | line | circle | rect
  let fdShapeBase = null;        // canvas pixels under a shape being dragged
  let fdPointBudget = MAX_TOTAL_POINTS;
  let fdLimitWarned = false;     // "almost full" warning shown this round
  let fdToastTimer = null;
  function showDrawToast(text){
    const el = document.getElementById('fd-toast');
    if(!el) return;
    el.textContent = text;
    el.classList.remove('hidden');
    clearTimeout(fdToastTimer);
    fdToastTimer = setTimeout(()=>el.classList.add('hidden'), 3200);
  }
  function fdTotalPoints(){ return fdStrokes.reduce((n,s)=>n + (s.points ? s.points.length : 0), 0); }
  function fdLimitReachedText(){
    return '✋ Elérted a rajz méretkorlátját — a „Vissza” vagy a „Törlés” gombbal szabadíthatsz fel helyet.';
  }
  function setFdTool(tool){
    fdTool = tool;
    document.querySelectorAll('#fd-tools .fd-tool').forEach(b=>b.classList.toggle('active', b.dataset.tool === tool));
    if(tool !== 'pen' && fdEraser){
      fdEraser = false;
      const btn = document.getElementById('fd-btn-eraser');
      if(btn){ btn.style.background = ''; btn.style.color = ''; }
    }
  }
  function fdPushPoint(pos){
    const pts = fdCurrentStroke.points;
    if(pts.length >= fdPointBudget){
      if(!fdCurrentStroke._limitHit){ fdCurrentStroke._limitHit = true; showDrawToast(fdLimitReachedText()); }
      return false;
    }
    const last = pts[pts.length-1];
    if(last && Math.abs(pos.x-last.x) < FD_MIN_POINT_DIST && Math.abs(pos.y-last.y) < FD_MIN_POINT_DIST) return false;
    if(pts.length >= MAX_POINTS_PER_STROKE){ pts[pts.length-1] = pos; return true; }
    pts.push(pos);
    return true;
  }
  // =====================================================================
  // v3.08: input timing log for pens / drawing tablets. For the first
  // events after each pen-down it records how late each event reached the
  // page (the gap between when the device produced it and when the page
  // got it) and how long our own handling took. A big delivery gap means
  // the system (Windows Ink / the tablet driver) held the pen back; a big
  // handling time means it was the game. Written to the connection log.
  // =====================================================================
  const penDiag = { active:false, n:0, maxLate:0, maxLateType:'', maxWork:0, gaps:[], downAt:0, firstMoveAfter:-1, noButtonMoves:0, info:'' };
  function penDiagStart(e){
    if(e.pointerType !== 'pen' && e.pointerType !== 'mouse') return;
    Object.assign(penDiag, { active:true, n:0, maxLate:0, maxLateType:'', maxWork:0, gaps:[], downAt: performance.now(), firstMoveAfter:-1, noButtonMoves:0,
      info: `${e.pointerType} · nyomás ${Math.round((Number(e.pressure)||0)*100)/100} · gomb ${e.button}/${e.buttons} · dőlés ${e.tiltX||0}/${e.tiltY||0}` });
  }
  function penDiagEvent(e, workMs){
    if(!penDiag.active) return;
    const late = Math.max(0, performance.now() - e.timeStamp - workMs);
    if(late > penDiag.maxLate){ penDiag.maxLate = late; penDiag.maxLateType = e.type; }
    penDiag.maxWork = Math.max(penDiag.maxWork, workMs);
    if(e.type === 'pointermove'){
      if(penDiag.firstMoveAfter < 0) penDiag.firstMoveAfter = performance.now() - penDiag.downAt;
      if(e.buttons === 0) penDiag.noButtonMoves++;
    }
    penDiag.n++;
    if(e.type === 'pointerup' || e.type === 'pointercancel' || penDiag.n >= 60) penDiagEnd(e.type);
  }
  function penDiagEnd(how){
    if(!penDiag.active) return;
    penDiag.active = false;
    const slow = penDiag.maxLate > 400 || penDiag.maxWork > 200 || penDiag.firstMoveAfter > 1500;
    clog(slow ? 'P02' : 'P01', `toll: ${penDiag.info} · első mozgás ${penDiag.firstMoveAfter < 0 ? '—' : Math.round(penDiag.firstMoveAfter) + ' ms'} múlva · ` +
      `legnagyobb kézbesítési késés ${Math.round(penDiag.maxLate)} ms (${penDiag.maxLateType || '—'}) · leghosszabb saját feldolgozás ${Math.round(penDiag.maxWork)} ms · ` +
      `gomb nélküli mozgás ${penDiag.noButtonMoves} · ${penDiag.n} esemény · vége: ${how}`);
  }
  ['pointerdown','pointermove','pointerup','pointercancel'].forEach(type=>{
    // measured around the real handlers: the start on the way DOWN (document,
    // capture phase — before the paper's own handlers), the end on the way
    // back UP (document, bubble phase — after them)
    document.addEventListener(type, (e)=>{ if(e.target !== fdCanvasEl) return; e.__t0 = performance.now(); if(type === 'pointerdown') penDiagStart(e); }, true);
    document.addEventListener(type, (e)=>{ if(e.target !== fdCanvasEl) return; penDiagEvent(e, e.__t0 ? performance.now() - e.__t0 : 0); }, false);
  });
  fdCanvasEl.addEventListener('pointerdown', (e)=>{
    const penEraser = isPenEraser(e);
    // main button only — except the eraser end of a pen (Wacom reports it as button 5)
    if(e.button !== undefined && e.button !== 0 && !penEraser) return;
    if(fdDrawing){
      // v3.06: a NEW contact from the same pen/mouse while a stroke is still
      // open means its lift was never reported (seen with drawing tablets):
      // close the old stroke and start a new one — instead of ignoring this
      // touch and letting the next movement continue (and join) the old line.
      // A second finger on a touch screen still can't hijack a stroke.
      if(e.pointerType !== 'touch' || e.pointerId === fdPointerId) fdEndStroke();
      else return;
    }
    if(!fdCtx && !setupFdCanvas()) return;                  // no usable canvas
    // hard ceilings, keeps memory/traffic sane — and now they say so
    fdPointBudget = MAX_TOTAL_POINTS - fdTotalPoints();
    if(fdStrokes.length >= MAX_STROKES || fdPointBudget < 2){ showDrawToast(fdLimitReachedText()); return; }
    if(!fdLimitWarned && (fdStrokes.length >= MAX_STROKES - 60 || fdPointBudget < MAX_TOTAL_POINTS*0.1)){
      fdLimitWarned = true;
      showDrawToast('⚠️ Hamarosan megtelik a rajz — már csak kevés vonás fér rá.');
    }
    if(fdOneLine()){
      // v4.36: one single freehand line per drawing
      if(fdStrokes.length >= 1){ showDrawToast('➰ Egy vonal mód: csak egyetlen vonalat húzhatsz. A 🗑️ gombbal újrakezdheted.'); return; }
      if(fdTool !== 'pen') setFdTool('pen');
      if(fdEraser){ fdEraser = false; const eb = document.getElementById('fd-btn-eraser'); if(eb){ eb.style.background = ''; eb.style.color = ''; } }
    }
    noteDrawActivity();
    const { w, h } = fdPaperSize();
    const pos = fdCanvasPosNorm(e);
    if(fdTool === 'fill'){
      const st = { t:'fill', color: fdBrushColor, sizeFrac: 0.01, eraser:false, points:[pos] };
      fdStrokes.push(st); fdStrokeBorn.set(st, Date.now());
      fdAfterNewStroke();
      fdRedrawAll();                       // filled on the shared paper, like everyone else's
      fdStrokesDirty = true;
      sndClick();
      maybeFlushStrokes(true);
      return;
    }
    fdDrawing = true;
    fdPointerId = e.pointerId;
    if(fdTool === 'line' || fdTool === 'circle' || fdTool === 'rect'){
      fdShapeBase = null;                  // the cached paper makes the live preview cheap
      fdCurrentStroke = { t: fdTool, color: fdBrushColor, sizeFrac: fdBrushSize/w, eraser:false, points:[pos, pos] };
    } else {
      const pen = isPenEvent(e);
      // the pen's eraser end erases, whatever tool is chosen
      // (the eraser end is a bit bigger than the brush: it has to clear
      // pressure lines, which can be up to ~1.6× the brush size)
      fdCurrentStroke = { color: fdBrushColor, sizeFrac: (penEraser ? fdBrushSize*1.8 : fdBrushSize)/w, eraser: fdEraser || penEraser, points:[pen ? fdCanvasPosNorm(e, true) : pos] };
      if(pen && !penEraser) fdCurrentStroke.pr = 1;
    }
    fdStrokesDirty = true;
    try{ fdCanvasEl.setPointerCapture(e.pointerId); }catch(err){}
  });
  fdCanvasEl.addEventListener('pointermove', (e)=>{
    if(!fdDrawing || !fdCurrentStroke || !fdCtx) return;
    if(fdPointerId !== null && e.pointerId !== fdPointerId) return;
    // v3.06: the pen (or mouse button) is up — the lift event got lost. A
    // hovering pen must not keep drawing; this is where the stroke ends.
    if(e.pointerType !== 'touch' && e.buttons === 0){ fdEndStroke(); return; }
    if(fdCurrentStroke.t === 'line' || fdCurrentStroke.t === 'circle' || fdCurrentStroke.t === 'rect'){
      fdCurrentStroke.points[1] = fdCanvasPosNorm(e);
      noteDrawActivity();
      fdStrokesDirty = true;
      fdRedrawAll();                       // paper + the shape being dragged
      maybeFlushStrokes(false);
      return;
    }
    // v3.05: a pen (or a fast mouse) delivers many more positions than frames;
    // the browser keeps them in getCoalescedEvents() — use them all
    let evs = [e];
    try{ if(typeof e.getCoalescedEvents === 'function'){ const c = e.getCoalescedEvents(); if(c && c.length) evs = c; } }catch(err){}
    const withP = !!fdCurrentStroke.pr;
    const before = fdCurrentStroke.points.length;
    evs.forEach(ev=>{ fdPushPoint(fdCanvasPosNorm(ev, withP)); });
    const added = fdCurrentStroke.points.length - before;
    if(added <= 0) return;
    noteDrawActivity();
    fdStrokesDirty = true;
    const { w, h } = fdPaperSize();
    fdCtx.lineJoin='round'; fdCtx.lineCap='round';
    // v2.47 fix: this live, incremental preview used to paint the stroke's
    // raw colour directly, bypassing the dark-mode substitution that
    // drawStrokeOn/renderColorFor apply everywhere else — so a stroke drawn
    // live while already in dark mode came out as the literal near-black
    // hex (itself a dark grey) instead of the lighter grey substitute,
    // while the same stroke redrawn after switching modes went through
    // renderColorFor and got the (nicer, lighter) substitute. Routing the
    // live preview through the same two helpers keeps it identical either way.
    fdCtx.strokeStyle = fdCurrentStroke.eraser ? paperColor() : renderColorFor(fdCurrentStroke.color);
    fdCtx.lineWidth = Math.max(0.5, fdCurrentStroke.sizeFrac * w);
    // v2.89: the same midpoint curve drawStrokeOn paints, piece by piece
    // (v3.05: one piece per new point, with the pen's pressure as width)
    const pts = fdCurrentStroke.points;
    const baseW = Math.max(0.5, fdCurrentStroke.sizeFrac * w);
    for(let n = Math.max(3, pts.length - added + 1); n <= pts.length; n++){
      const a = pts[n-3], b = pts[n-2], c = pts[n-1];
      const sx = n === 3 ? a.x : (a.x+b.x)/2, sy = n === 3 ? a.y : (a.y+b.y)/2;
      if(withP) fdCtx.lineWidth = Math.max(0.5, baseW * penWidthFactor(b.p));
      fdCtx.beginPath();
      fdCtx.moveTo(sx*w, sy*h);
      fdCtx.quadraticCurveTo(b.x*w, b.y*h, (b.x+c.x)/2*w, (b.y+c.y)/2*h);
      fdCtx.stroke();
    }
    maybeFlushStrokes(false);
  });
  function fdEndStroke(e){
    if(e && fdPointerId !== null && e.pointerId !== undefined && e.pointerId !== fdPointerId) return;
    const finished = fdCurrentStroke;
    const added = !!(fdDrawing && finished && fdStrokes.length < MAX_STROKES);
    if(added){
      fdStrokes.push(finished); fdStrokeBorn.set(finished, Date.now());
      fdStrokesDirty = true;
      fdAfterNewStroke();
    }
    fdDrawing = false; fdCurrentStroke = null; fdShapeBase = null;
    if(fdResizePending) setTimeout(()=>{ try{ fdFollowFrame(); }catch(e){} }, 0);
    // the finished stroke goes onto the paper: from here on the drawer sees
    // exactly what the guessers see (a tap becomes its dot, too)
    if(added) fdRedrawAll();
    if(fdPointerId !== null){
      try{ fdCanvasEl.releasePointerCapture(fdPointerId); }catch(err){}
      fdPointerId = null;
    }
    maybeFlushStrokes(true);
  }
  fdCanvasEl.addEventListener('contextmenu', (e)=>e.preventDefault());
  fdCanvasEl.addEventListener('pointerup', fdEndStroke);
  fdCanvasEl.addEventListener('pointerleave', fdEndStroke);
  // Without these two, an interrupted touch (incoming call, gesture taken
  // over by the browser, rotation) left the canvas stuck in "drawing" mode.
  fdCanvasEl.addEventListener('pointercancel', fdEndStroke);
  fdCanvasEl.addEventListener('lostpointercapture', (e)=>{ if(fdDrawing) fdEndStroke(e); });

  // The whole drawing is re-sent on every flush (that is what keeps late
  // joiners, undo and clear working with one simple message). To stop long
  // drawings from flooding the connection, a flush only happens when
  // something actually changed, and the interval grows with the size of the
  // drawing. The message format is unchanged.
  let fdStrokesDirty = false;
  let fdLastPayloadPoints = 0;
  function fdFlushIntervalMs(){
    const n = fdLastPayloadPoints;
    return n > 12000 ? 700 : n > 6000 ? 450 : n > 2500 ? 280 : 150;
  }
  // v2.55: only what changed is sent. A delta message {k:'d', b, s} says
  // "keep your first b strokes, then append s" — the stroke still being
  // drawn is always the last one, and is simply replaced by the next delta.
  // A full copy {k:'f', s} goes out after undo/clear, to newcomers and
  // reconnecting players, and every few seconds as a safety keyframe.
  let fdSentFinal = 0;           // finished strokes every watcher already has
  let fdNeedFull = true;
  let fdLastFull = 0;
  const FD_KEYFRAME_MS = 6000;
  function fdResetStreamState(){ fdSentFinal = 0; fdNeedFull = true; fdLastFull = 0; fdLimitWarned = false; }
  function fdFullPayload(){ return { k:'f', s: fdCurrentStroke ? fdStrokes.concat([fdCurrentStroke]) : fdStrokes }; }
  function maybeFlushStrokes(force){
    if(!strokeAction) return;
    if(!force && !fdStrokesDirty) return;
    const now = Date.now();
    if(!force && now - fdLastFlush < fdFlushIntervalMs()) return;
    fdLastFlush = now;
    fdStrokesDirty = false;
    let payload;
    if(fdNeedFull || fdSentFinal > fdStrokes.length || now - fdLastFull > FD_KEYFRAME_MS){
      payload = fdFullPayload();
      fdNeedFull = false;
      fdLastFull = now;
    } else {
      const tail = fdStrokes.slice(fdSentFinal);
      if(fdCurrentStroke) tail.push(fdCurrentStroke);
      payload = { k:'d', b: fdSentFinal, s: tail };
    }
    fdSentFinal = fdStrokes.length;
    fdLastPayloadPoints = payload.s.reduce((n,s)=>n + (s.points ? s.points.length : 0), 0);
    try{ strokeAction.send(payload); }catch(e){}
  }

  const FD_SWATCHES = ['#222222','#8b5a2b','#e63946','#f4a300','#ffd166','#2fa84f','#2a9d8f','#457b9d','#7b2cbf','#f77fbe','#ffffff'];   // v2.81: + brown, v3.02: + green
  const fdSwatchesEl = document.getElementById('fd-swatches');
  function refreshSwatchColors(){
    Array.from(fdSwatchesEl.children).forEach((el,i)=>{ if(FD_SWATCHES[i]) el.style.background = renderColorFor(FD_SWATCHES[i]); });
  }
  FD_SWATCHES.forEach((c,i)=>{
    const sw = document.createElement('div');
    sw.className = 'swatch'+(i===0?' selected':'');
    sw.style.background = renderColorFor(c);
    sw.addEventListener('click', ()=>{
      sndClick(); fdBrushColor = c; fdEraser = false; noteDrawActivity();
      document.querySelectorAll('#fd-swatches .swatch').forEach(s=>s.classList.remove('selected'));
      sw.classList.add('selected');
    });
    fdSwatchesEl.appendChild(sw);
  });
  document.getElementById('fd-custom-color').addEventListener('input', (e)=>{
    fdBrushColor = e.target.value; fdEraser = false; noteDrawActivity();
    document.querySelectorAll('#fd-swatches .swatch').forEach(s=>s.classList.remove('selected'));
  });
  document.getElementById('fd-brush-size').addEventListener('input', (e)=>{ fdBrushSize = parseInt(e.target.value,10); noteDrawActivity(); });
  document.querySelectorAll('#fd-tools .fd-tool').forEach(btn=>{
    btn.addEventListener('click', ()=>{ sndClick(); noteDrawActivity(); setFdTool(btn.dataset.tool); });
  });
  document.getElementById('fd-btn-eraser').addEventListener('click', ()=>{
    sndClick(); setFdTool('pen'); fdEraser = !fdEraser; noteDrawActivity();
    const btn = document.getElementById('fd-btn-eraser');
    btn.style.background = fdEraser ? 'var(--yellow)' : ''; btn.style.color = fdEraser ? '#16302A' : '';
  });
  // v2.89: history. "Törlés" can be undone (the ↶ button brings the whole
  // drawing back), and anything undone can be redone (↷) until a new stroke.
  let fdRedo = [], fdClearedBackup = null;
  // v4.36: playful drawing modes — enforced on the drawer's device only, so
  // every other device (any version) simply shows what it is sent.
  const FADE_MS = 6000;
  const fdStrokeBorn = new WeakMap();
  let fdFadeArchive = [];
  let fdFadeTimer = null;
  function fdMode(){ return (practice || !settings) ? 'normal' : cleanDrawMode(settings.drawMode); }
  function fdOneLine(){ return fdMode() === 'oneline'; }
  function fdFadeSweep(){
    if(fdMode() !== 'fade' || fdDrawing || !fdStrokes.length) return;
    if(!currentRound || currentRound.drawerId !== selfId || processedResultRounds.has(roundKey(currentRound))) return;
    const now = Date.now();
    const keep = fdStrokes.filter(st=>now - (fdStrokeBorn.get(st) || now) < FADE_MS);
    if(keep.length === fdStrokes.length) return;
    fdStrokes.forEach(st=>{ if(!keep.includes(st) && fdFadeArchive.length < MAX_STROKES) fdFadeArchive.push(st); });
    fdStrokes = keep; fdRedo = []; fdClearedBackup = null;
    fdStrokesDirty = true; fdNeedFull = true;
    fdRedrawAll(); maybeFlushStrokes(true); updateFdHistoryButtons();
  }
  function fdStartModeTimers(){
    fdFadeArchive = [];
    clearInterval(fdFadeTimer); fdFadeTimer = null;
    document.body.classList.toggle('mode-oneline', fdOneLine());
    if(fdMode() === 'fade') fdFadeTimer = setInterval(()=>{ try{ fdFadeSweep(); }catch(e){} }, 400);
  }
  // at the end of a round the whole drawing comes back, so the reveal (and
  // the gallery) shows everything that was drawn
  function fdRestoreFaded(){
    clearInterval(fdFadeTimer); fdFadeTimer = null;
    if(!fdFadeArchive.length) return;
    fdStrokes = fdFadeArchive.concat(fdStrokes).slice(-MAX_STROKES);
    fdFadeArchive = [];
    fdStrokesDirty = true; fdNeedFull = true;
    try{ fdRedrawAll(); maybeFlushStrokes(true); }catch(e){}
  }
  function fdAfterNewStroke(){ fdRedo = []; fdClearedBackup = null; noteDrawingChanged(); requestAnimationFrame(updateFdHistoryButtons); }
  function fdResetHistory(){ fdRedo = []; fdClearedBackup = null; }
  function fdHistoryChanged(){
    noteDrawingChanged();
    fdStrokesDirty = true; fdNeedFull = true; noteDrawActivity(); fdRedrawAll(); maybeFlushStrokes(true); updateFdHistoryButtons();
  }
  function fdUndo(){
    if(fdDrawing) return;
    if(!fdStrokes.length && fdClearedBackup){
      fdStrokes = fdClearedBackup; fdClearedBackup = null;
      fdRedo.push({ clear:true });
      showDrawToast('↶ A rajz visszakerült.');
    } else if(fdStrokes.length){
      fdRedo.push({ stroke: fdStrokes.pop() });
    } else return;
    sndClick(); fdHistoryChanged();
  }
  function fdRedoStep(){
    if(fdDrawing || !fdRedo.length) return;
    const e = fdRedo.pop();
    if(e.clear){ fdClearedBackup = fdStrokes; fdStrokes = []; }
    else if(e.stroke){
      if(fdStrokes.length >= MAX_STROKES || fdTotalPoints() + e.stroke.points.length > MAX_TOTAL_POINTS){ showDrawToast(fdLimitReachedText()); fdRedo.push(e); return; }
      fdStrokes.push(e.stroke);
    }
    sndClick(); fdHistoryChanged();
  }
  function fdClearAll(){
    if(fdDrawing || !fdStrokes.length) return;
    fdClearedBackup = fdStrokes; fdStrokes = []; fdRedo = [];
    showDrawToast('🗑️ Törölve — a ↶ Vissza gombbal visszahozhatod.');
    sndClick(); fdHistoryChanged();
  }
  function updateFdHistoryButtons(){
    const u = document.getElementById('fd-btn-undo'), r = document.getElementById('fd-btn-redo');
    if(u) u.disabled = !(fdStrokes.length || fdClearedBackup);
    if(r) r.disabled = !fdRedo.length;
  }
  document.getElementById('fd-btn-undo').addEventListener('click', fdUndo);
  document.getElementById('fd-btn-redo').addEventListener('click', fdRedoStep);
  document.getElementById('fd-btn-clear').addEventListener('click', fdClearAll);
  // desktop: Ctrl/⌘+Z, Ctrl/⌘+Shift+Z and Ctrl+Y
  document.addEventListener('keydown', (e)=>{
    if(!(e.ctrlKey || e.metaKey) || e.altKey) return;
    if(document.getElementById('screen-fulldraw').classList.contains('hidden')) return;
    const t = e.target;
    if(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    const k = String(e.key || '').toLowerCase();
    if(k === 'z' && !e.shiftKey){ e.preventDefault(); fdUndo(); }
    else if((k === 'z' && e.shiftKey) || k === 'y'){ e.preventDefault(); fdRedoStep(); }
  });
  // live preview of the brush: its real size and colour next to the slider
  function updateSizeDot(){
    const dot = document.querySelector('#fd-size-dot i');
    if(!dot) return;
    const px = Math.max(2, Math.min(28, fdBrushSize));
    dot.style.width = dot.style.height = px + 'px';
    dot.style.background = fdEraser ? paperColor() : renderColorFor(fdBrushColor);
    dot.classList.toggle('eraser', !!fdEraser);
  }
  const fdToolbarEl = document.querySelector('#screen-fulldraw .fd-toolbar');
  if(fdToolbarEl){
    fdToolbarEl.addEventListener('click', ()=>requestAnimationFrame(()=>{ updateSizeDot(); updateFdHistoryButtons(); }));
    fdToolbarEl.addEventListener('input', ()=>requestAnimationFrame(updateSizeDot));
  }
  // v4.36: keep the screen awake during a game (a phone that dims while
  // somebody is thinking drops out of the round). Released outside a game.
  (function keepScreenAwake(){
    if(!('wakeLock' in navigator)) return;
    let lock = null, asking = false;
    const want = ()=> !!meta && !gameEnded && document.visibilityState === 'visible';
    async function sync(){
      if(want()){
        if(lock || asking) return;
        asking = true;
        try{ lock = await navigator.wakeLock.request('screen'); lock.addEventListener('release', ()=>{ lock = null; }); }catch(e){ lock = null; }
        asking = false;
      } else if(lock){ const l = lock; lock = null; try{ await l.release(); }catch(e){} }
    }
    setInterval(sync, 3000);
    document.addEventListener('visibilitychange', sync);
  })();
  // v4.36: practice alone — the real drawing screen with a random word and
  // the clock, but no room, no network, no points and no statistics.
  var practice = false;
  let practiceIdx = 0;
  function practiceNext(){
    if(!practice) return;
    stopTicker();
    const tiers = (settings && Array.isArray(settings.difficulties) && settings.difficulties.length) ? settings.difficulties : ['konnyu','kozepes'];
    let choices = [];
    try{ choices = pickWordChoices(tiers, revealedWords, 1); }catch(e){ choices = []; }
    if(!choices.length || !choices[0] || !choices[0].w){ revealedWords = []; try{ choices = pickWordChoices(tiers, revealedWords, 1); }catch(e){ choices = []; } }
    const c = choices[0];
    if(!c || !c.w){ stopPractice(); askInfo('A szavak még nem töltődtek be — próbáld újra pár másodperc múlva.'); return; }
    revealedWords.push(c.w);
    currentRound = { idx: practiceIdx++, drawerId: selfId, drawerName: myName || 'Te', word: c.w, tier: TIER_INFO[c.tier] ? c.tier : 'konnyu', phase:'drawing', roundStartAt: Date.now() };
    resetBrushDefaults();
    enterDrawingMine(currentRound.idx, currentRound);
    showChosenWordFlash(c.w, false);
  }
  function startPractice(){
    if(practice || room || meta) return;
    practice = true; practiceIdx = 0;
    settings = sanitizeSettings(Object.assign({}, settings, { teamMode:false, drawMode:'normal', teams:{}, customWords:[] }));
    const me = (myName || document.getElementById('home-name').value || 'Te').trim().slice(0, 16) || 'Te';
    meta = { settings, started:true, turnOrder:[selfId], playerNames:{ [selfId]: me } };
    scores = { [selfId]: 0 };
    activePlayerIds = new Set([selfId]);
    processedResultRounds = new Set(); revealedWords = []; gameEnded = false;
    document.body.classList.add('practice');
    practiceNext();
    setTimeout(()=>{ try{ showDrawToast('✏️ Gyakorló mód — új szó vagy kilépés: ☰ Menü'); }catch(e){} }, 2400);
  }
  function stopPractice(){
    if(!practice) return;
    practice = false;
    document.body.classList.remove('practice');
    stopTicker(); stopAfkWatch();
    clearInterval(fdFadeTimer); fdFadeTimer = null;
    meta = null; currentRound = null; scores = {}; activePlayerIds = new Set();
    document.getElementById('ingame-menu-overlay').classList.add('hidden');
    try{ document.getElementById('screen-fulldraw').classList.add('hidden'); }catch(e){}
    showOnly(['screen-home']);
  }
  async function practiceTimeUp(){
    stopTicker();
    try{ sndWrong(); }catch(e){}
    const again = await askConfirm(`⏰ Lejárt az idő! Ezt rajzoltad: „${currentRound ? currentRound.word : ''}”.\n\nJöhet egy új szó?`, { ok:'🎲 Új szó', cancel:'Kilépés' });
    if(!practice) return;
    if(again) practiceNext(); else stopPractice();
  }
  { const pb = document.getElementById('btn-practice'); if(pb) pb.addEventListener('click', ()=>{ sndClick(); startPractice(); }); }
  { const nb = document.getElementById('menu-btn-practice-next'); if(nb) nb.addEventListener('click', ()=>{ sndClick(); document.getElementById('ingame-menu-overlay').classList.add('hidden'); practiceNext(); }); }
  document.getElementById('btn-fd-giveup').addEventListener('click', ()=>{
    if(practice){ practiceNext(); return; }
    // guarded: this button is also reachable for a moment after the round
    // has already been decided, and currentRound can be null by then
    if(!currentRound || currentRound.drawerId !== selfId) return;
    if(processedResultRounds.has(roundKey(currentRound))) return;
    if(settings.guessMode === 'all'){ finishMultiRound('pass'); return; }
    finishRoundAsDrawer({ type:'pass' });
  });

  let hintRevealedCount = 0;
  // ---- AFK (inactivity) check while it's my turn to draw --------------
  // 30s with no drawing activity -> ask "are you still there?"; 30s more
  // with still no answer -> leave the room entirely, host or not (nobody
  // else can play while the pencil is stuck with someone who's gone quiet).
  const AFK_PROMPT_MS = 30000, AFK_KICK_MS = 60000;
  let lastDrawActivityAt = 0, afkPromptShown = false, afkCheckTimer = null;
  // v2.45: the drawer can tick "I'm done drawing this round" in the prompt,
  // which switches the check (prompt AND auto-leave) off for that one turn.
  // Keyed by roundKey, so the next turn is watched again as normal.
  let afkSkipRoundKey = null;
  function noteDrawActivity(){
    lastDrawActivityAt = Date.now();
    if(afkPromptShown){
      afkPromptShown = false;
      document.getElementById('afk-overlay').classList.add('hidden');
    }
  }
  function checkAfkStatus(){
    if(!currentRound || currentRound.drawerId !== selfId || currentRound.phase !== 'drawing' ||
       document.getElementById('screen-fulldraw').classList.contains('hidden')){
      stopAfkWatch();
      return;
    }
    if(afkSkipRoundKey === roundKey(currentRound)) return;
    // v2.68: a drawer who has already drawn something isn't holding anyone
    // up: the others can guess, and the round clock ends the turn anyway.
    // So the "still there?" check only runs while the canvas is empty.
    if(fdStrokes.length > 0){
      lastDrawActivityAt = Date.now();
      if(afkPromptShown){ afkPromptShown = false; document.getElementById('afk-overlay').classList.add('hidden'); }
      return;
    }
    const idle = Date.now() - lastDrawActivityAt;
    if(idle >= AFK_KICK_MS){
      handleAfkTimeout();
    } else if(idle >= AFK_PROMPT_MS && !afkPromptShown){
      afkPromptShown = true;
      document.getElementById('afk-done-check').checked = false;
      document.getElementById('afk-overlay').classList.remove('hidden');
    }
  }
  function startAfkWatch(){
    stopAfkWatch();
    noteDrawActivity();   // starting a turn always counts as "just active"
    afkCheckTimer = setInterval(checkAfkStatus, 1000);
  }
  function stopAfkWatch(){
    if(afkCheckTimer){ clearInterval(afkCheckTimer); afkCheckTimer = null; }
    afkPromptShown = false;
    document.getElementById('afk-overlay').classList.add('hidden');
  }
  function handleAfkTimeout(){
    stopAfkWatch();
    // A self-timeout, not a moderation action — it applies the same way
    // whether or not this device happens to be the room's host.
    leaveRoomAndGoHome();
  }
  document.getElementById('afk-done-check').addEventListener('change', (e)=>{
    // Ticking (or unticking) it is itself a sign of life: restart the clock
    // so the 60s auto-leave can't fire while the box is being read.
    lastDrawActivityAt = Date.now();
    afkSkipRoundKey = (e.target.checked && currentRound) ? roundKey(currentRound) : null;
  });
  document.getElementById('btn-afk-here').addEventListener('click', ()=>{
    sndClick();
    const cb = document.getElementById('afk-done-check');
    if(cb.checked && currentRound) afkSkipRoundKey = roundKey(currentRound);
    noteDrawActivity();
  });

  function startTicker(el, isDrawerSide){
    stopTicker();
    lastTickPlayed = null;
    hintRevealedCount = 0;
    hintSentInitial = false;
    hintOrder = null;
    if(!fdRoundStartAt) fdRoundStartAt = Date.now();   // never produce NaN on the clock
    // v4.31: the clock (with its ring) is drawn at once, not on the first tick —
    // the late ring made the top bar a few px taller after the canvas was sized
    try{ updateTimerEl(el, Math.max(0, Math.ceil(fdRoundTimeTotal - (Date.now()-fdRoundStartAt)/1000))); }catch(e){}
    localTickTimer = setInterval(()=>{
      if(!fdRoundStartAt || !currentRound){ stopTicker(); return; }
      const elapsed = (Date.now()-fdRoundStartAt)/1000;
      const remaining = Math.max(0, Math.ceil(fdRoundTimeTotal-elapsed));
      updateTimerEl(el, remaining);
      setUrgency(!isDrawerSide && !amSpectator ? remaining : 999, el);
      if(remaining<=10 && remaining>0 && remaining!==lastTickPlayed){ sndTick(remaining<=5); lastTickPlayed=remaining; if(remaining === 10 || remaining === 5) srAnnounce(`Még ${remaining} másodperc`); }
      if(isDrawerSide && settings.hintsEnabled && hintAction && currentRound && currentRound.word){
        const frac = elapsed / fdRoundTimeTotal;
        const wordLen = hintLetterIndexes(currentRound.word).length;
        // v2.92: nothing in the first half of the round. From the middle the
        // blanks (the length) appear with a first letter, then one more
        // letter at a time, spread evenly up to 90% of the time. Never more
        // than about half the word, and at most 4 letters — a hint, not the
        // answer.
        const maxHints = Math.max(0, Math.min(4, Math.floor((wordLen-1)/2)));
        const HINT_START = 0.5, HINT_END = 0.9;
        if(frac >= HINT_START){
          let targetHints = 0;
          if(maxHints > 0){
            const step = (HINT_END - HINT_START) / maxHints;
            targetHints = Math.min(maxHints, 1 + Math.floor((frac - HINT_START) / step));
          }
          if(!hintSentInitial || targetHints > hintRevealedCount){
            hintSentInitial = true;
            hintRevealedCount = Math.max(hintRevealedCount, targetHints);
            hintAction.send({ mask: computeHintMask(currentRound.word, hintRevealedCount) });
          }
        }
      }
      if(practice){ if(remaining <= 0) practiceTimeUp(); return; }
      if(isDrawerSide && remaining<=0 && currentRound && !processedResultRounds.has(roundKey(currentRound))){
        if(settings.guessMode === 'all') finishMultiRound('timeout');
        else finishRoundAsDrawer({ type:'timeout' });
      }
      // somebody may have left: the rest could all have found it already
      if(isDrawerSide) drawerCheckAllGuessed();
      // Safety net: the drawer normally ends the round the moment time is up. If
      // their end-of-round message never arrives (phone asleep, lost message),
      // don't let everybody else stare at 0 forever.
      if(!isDrawerSide && elapsed > fdRoundTimeTotal + 6 && currentRound && !processedResultRounds.has(roundKey(currentRound))){
        onRoundResolved({ type:'timeout' });
      }
    }, 250);
  }
  // v3.46: the last seconds are hard to miss for the guessers — a red pulsing
  // frame around the screen, a big countdown and a red clock
  let urgencyLevel = 0;
  function setUrgency(remaining, el){
    const lvl = remaining <= 0 || remaining > 15 ? 0 : (remaining <= 5 ? 2 : 1);
    const ov = document.getElementById('urgency-overlay');
    if(lvl){ document.getElementById('urgency-num').textContent = remaining; }
    if(lvl === urgencyLevel) return;
    urgencyLevel = lvl;
    document.body.classList.toggle('time-urgent', lvl >= 1);
    document.body.classList.toggle('time-critical', lvl === 2);
    if(ov) ov.classList.toggle('hidden', lvl === 0);
    if(lvl === 2){ try{ navigator.vibrate && navigator.vibrate([60, 60, 60]); }catch(e){} }
  }
  function stopTicker(){
    setUrgency(999);
    if(localTickTimer){ clearInterval(localTickTimer); localTickTimer=null; }
    document.querySelectorAll('.timebar').forEach(b=>{ b.classList.remove('on'); b.firstElementChild.style.width = '100%'; });
    stopAfkWatch();
  }
  // v2.71: the clock is a compact pill — a ring that empties, plus fixed-
  // width m:ss digits — and a thin bar along the top edge of the canvas
  // shows the same time running out where everyone is looking anyway.
  // Calm until 20 s, amber until 10 s, then red.
  const RING_C = 2 * Math.PI * 10;
  function updateTimerEl(el, sec){
    const total = Math.max(1, fdRoundTimeTotal || 1);
    const frac = Math.max(0, Math.min(1, sec / total));
    if(!el.querySelector('.tdig')){
      el.innerHTML = `<svg class="tring" viewBox="0 0 26 26" aria-hidden="true"><circle class="bg" cx="13" cy="13" r="10"/><circle class="fg" cx="13" cy="13" r="10" stroke-dasharray="${RING_C.toFixed(2)}"/></svg><span class="tdig"></span>`;
    }
    const m = Math.floor(sec/60), ss = sec%60;
    el.querySelector('.tdig').textContent = m + ':' + String(ss).padStart(2,'0');
    el.querySelector('.tring .fg').style.strokeDashoffset = (RING_C * (1 - frac)).toFixed(2);
    el.setAttribute('aria-label', `Hátralévő idő: ${sec} másodperc`);
    const warn = sec <= 10, mid = !warn && sec <= 20;
    el.classList.toggle('warn', warn);
    el.classList.toggle('mid', mid);
    const bar = document.getElementById(el.id === 'fd-timer' ? 'fd-timebar' : 'watch-timebar');
    if(bar){
      bar.classList.add('on');
      bar.classList.toggle('warn', warn);
      bar.classList.toggle('mid', mid);
      bar.firstElementChild.style.width = (frac * 100).toFixed(2) + '%';
    }
  }
  function showHint(mask){
    lastHintMask = mask;
    const chip = document.getElementById('watch-hint-chip');
    chip.textContent = mask;
    chip.classList.remove('hidden');
  }
  // v2.89: letters are revealed in a random order (not always from the
  // left), a space shows as a gap, a hyphen as itself, and the letter count
  // is written after the blanks.
  let hintSentInitial = false;
  let hintOrder = null;
  function hintLetterIndexes(word){
    const out = [];
    Array.from(String(word)).forEach((ch,i)=>{ if(!/[\s\-]/.test(ch)) out.push(i); });
    return out;
  }
  function computeHintMask(word, revealedCount){
    const chars = Array.from(String(word));
    const letters = hintLetterIndexes(word);
    if(!hintOrder || hintOrder.length !== letters.length){
      hintOrder = letters.slice();
      for(let i = hintOrder.length - 1; i > 0; i--){ const j = Math.floor(Math.random()*(i+1)); [hintOrder[i], hintOrder[j]] = [hintOrder[j], hintOrder[i]]; }
    }
    const shown = new Set(hintOrder.slice(0, revealedCount));
    const body = chars.map((ch,i)=> /\s/.test(ch) ? '\u2003' : (ch === '-' ? '-' : (shown.has(i) ? ch.toUpperCase() : '_'))).join(' ');
    return `${body}  (${letters.length})`;
  }

  // ---------------------------------------------------------------
  // WATCHER (guesser) FLOW
  // ---------------------------------------------------------------
  let watchCtx=null;

  let guessInputRoundKey = '';
  function enterWatching(idx, rd){
    if(!meta) return;
    // v3.26: while the next drawer is only choosing a word, a guesser who is
    // still reading the last result is not pulled away from it
    if(rd.phase !== 'drawing' && showingRoundEnd && !roundEndReleased && lastRoundRecap){
      holdOnRoundEnd(rd);
      return;
    }
    document.getElementById('roundend-hold').classList.add('hidden');
    showOnly(['screen-watch']);
    if(!myRoundHit || myRoundHit.key !== roundKey(rd)) resetMyRoundHit();
    // v3.14: a new round starts with an empty guess box — half-typed text
    // from the previous round (cut short by someone else's correct guess)
    // must not carry over. The same round shown again keeps it.
    if(roundKey(rd) !== guessInputRoundKey){
      guessInputRoundKey = roundKey(rd);
      const gi = document.getElementById('watch-guess-input');
      if(gi) gi.value = '';
    }
    document.getElementById('watch-round-indicator').textContent = roundLabel(idx);
    document.getElementById('watch-hint-chip').classList.add('hidden');
    lastHintMask = null;
    document.getElementById('watch-guess-feed').innerHTML = '';
    renderScoreboardWatch();

    if(rd.phase === 'drawing'){
      enterWatchingLive(idx, rd);
    } else {
      document.getElementById('watch-waiting').classList.remove('hidden');
      document.getElementById('watch-live').classList.add('hidden');
      document.getElementById('watch-waiting-text').textContent = `${rd.drawerName} most nézi meg a szavát... mindjárt kezdődik a rajzolás!`;
      document.getElementById('watch-timer').classList.add('hidden');
    }
  }
  let watchCanvasAspect = 900/500; // fallback until the drawer's real aspect ratio arrives

  function enterWatchingLive(idx, rd){
    clog('J02', `${idx+1}. kör — ${(rd && rd.drawerName) || '?'} rajzol · játékosok: ${[...activePlayerIds].length}`);
    document.getElementById('watch-waiting').classList.add('hidden');
    document.getElementById('watch-live').classList.remove('hidden');
    document.getElementById('watch-timer').classList.remove('hidden');
    const wcanvas = document.getElementById('watch-canvas');
    try{ const fc = document.getElementById('fd-canvas'); if(fc && IS_APPLE_WEBKIT) releaseCanvas(fc); }catch(e){}   // v4.21: not on screen now
    watchCtx = (wcanvas.getContext && wcanvas.getContext('2d')) || null;
    watchCanvasAspect = rd.canvasAspect || (900/500);
    fitWatchArea();
    watchRedraw([]);
    // the roster/top bar may still be settling — measure again a moment later
    laterInRoom(()=>{
      if(document.getElementById('screen-watch').classList.contains('hidden')) return;
      fitWatchArea(); watchRedraw(lastWatchStrokes);
    }, 350);
    // The drawer's roundStartAt comes from the DRAWER's clock; comparing it with
    // this device's clock made the countdown jump by however far the two
    // clocks differ. The round message just arrived, so "now" is the start.
    fdRoundStartAt = Date.now() - lateElapsedMs;   // a newcomer joins mid-round: the clock is already running
    lateElapsedMs = 0;
    fdRoundTimeTotal = settings.roundTime;
    startTicker(document.getElementById('watch-timer'), false);
    if(latestStrokes.length) markDrawingSeen(roundKey(rd));
    updateGuessLock();
  }

  // The drawing area is sized so that, on a phone, the canvas AND the guess
  // box fit in the visible screen together (no scrolling up and down). It can
  // only ever get SMALLER than the normal size, never bigger, so screens that
  // already fit look exactly as before. The height is measured once per
  // screen width, so the on-screen keyboard popping up doesn't shrink it.
  let lastWatchStrokes = [];
  let watchVpMax = 0, watchVpW = 0;
  // The canvas area's height used to be computed here pixel-by-pixel for a
  // stacked portrait layout. Every screen size is now covered by pure CSS
  // flex instead — a fixed, full-viewport panel with flex ratios on mobile
  // (any orientation), the existing side-by-side row layout on desktop —
  // so there is nothing left for this to calculate. Kept as a harmless
  // no-op rather than removed, since a couple of resize/orientation
  // handlers still call it.
  function fitWatchArea(){
    const canvas = document.getElementById('watch-canvas');
    canvas.parentElement.style.height = '';
  }

  // v3.01: the guesser's time bar runs along the top edge of the PAPER, like
  // the drawer's. It used to span the whole drawing area, so since the paper
  // became square it stuck out on both sides (and floated above the paper).
  let lastWatchBarKey = '';
  function placeWatchTimebar(container, canvas){
    const tb = document.getElementById('watch-timebar');
    if(!tb) return;
    const cr = container.getBoundingClientRect(), kr = canvas.getBoundingClientRect();
    if(!kr.width) return;
    const left = Math.round(kr.left - cr.left - container.clientLeft);
    const top = Math.round(kr.top - cr.top - container.clientTop);
    const key = left + ',' + top + ',' + Math.round(kr.width);
    if(key === lastWatchBarKey) return;
    lastWatchBarKey = key;
    tb.style.left = left + 'px'; tb.style.top = top + 'px';
    tb.style.width = Math.round(kr.width) + 'px'; tb.style.right = 'auto';
    tb.style.borderRadius = '3px 3px 0 0';
  }
  // v3.13: the visible paper repaints itself every 2.5 s while nothing new
  // arrives, so a canvas wiped by the browser (iOS turns it black) recovers
  // on its own instead of waiting for the next stroke
  let lastWatchPaint = 0;
  setInterval(()=>{
    try{
      if(document.hidden) return;
      if(!document.getElementById('screen-watch').classList.contains('hidden') && Date.now() - lastWatchPaint > 2500) watchRedraw(lastWatchStrokes);
      if(!document.getElementById('screen-fulldraw').classList.contains('hidden') && !fdDrawing && Date.now() - lastFdPaint > 2500){ lastFdPaint = Date.now(); fdRedrawAll(); }
    }catch(e){}
  }, 2500);
  let lastFdPaint = 0;
  let watchAreaObserved = false;
  // v4.30: incoming drawing messages are painted at most once per frame —
  // several can arrive between two frames (and each paint redraws the whole
  // picture and measures the layout), which made slower phones stutter.
  let watchRedrawQueued = false;
  function scheduleWatchRedraw(){
    if(watchRedrawQueued) return;
    watchRedrawQueued = true;
    const run = ()=>{
      watchRedrawQueued = false;
      if(watchCtx &&
         document.getElementById('screen-watch').classList.contains('hidden') === false &&
         document.getElementById('watch-live').classList.contains('hidden') === false){
        watchRedraw(latestStrokes);
      }
    };
    // a hidden tab gets no animation frames: the periodic repaint check catches up when it is back
    if(document.hidden || typeof requestAnimationFrame !== 'function') setTimeout(run, 0); else requestAnimationFrame(run);
  }
  function watchRedraw(strokes){
    lastWatchPaint = Date.now();
    if(!watchCtx) return;                        // the live view isn't up yet
    lastWatchStrokes = Array.isArray(strokes) ? strokes : [];
    const canvas = document.getElementById('watch-canvas');
    const container = canvas.parentElement; // .canvas-area — has a stable, viewport-capped height
    const style = getComputedStyle(container);
    const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
    const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
    const availW = Math.max(50, container.clientWidth - padX);
    const availH = Math.max(50, container.clientHeight - padY);
    const aspect = (Number.isFinite(watchCanvasAspect) && watchCanvasAspect > 0) ? watchCanvasAspect : (900/500);
    // v4.10: phones size the drawing area to the paper's own shape (CSS aspect-ratio)
    const arStr = aspect.toFixed(4);
    if(container.style.getPropertyValue('--paper-ar') !== arStr) container.style.setProperty('--paper-ar', arStr);
    if(!watchAreaObserved && window.ResizeObserver){
      watchAreaObserved = true;
      let lastSz = '';
      new ResizeObserver(()=>{
        const k = container.clientWidth + 'x' + container.clientHeight;
        if(k === lastSz) return; lastSz = k;
        requestAnimationFrame(()=>{ if(!document.getElementById('screen-watch').classList.contains('hidden')) watchRedraw(lastWatchStrokes); });
      }).observe(container);
    }
    let cssW = availW, cssH = cssW / aspect;
    if(cssH > availH){ cssH = availH; cssW = cssH * aspect; }
    cssW = Math.max(1, cssW); cssH = Math.max(1, cssH);
    canvas.style.width = cssW + 'px';
    canvas.style.height = cssH + 'px';
    placeWatchTimebar(container, canvas);
    const dpr = Math.min(CANVAS_DPR_MAX, Math.max(1, window.devicePixelRatio || 1));
    const wantW = Math.max(1, Math.round(cssW*dpr)), wantH = Math.max(1, Math.round(cssH*dpr));
    if(canvas.width !== wantW || canvas.height !== wantH){
      canvas.width = wantW; canvas.height = wantH;
      watchCtx.setTransform(dpr,0,0,dpr,0,0);
    }
    watchCtx.clearRect(0,0,cssW,cssH);
    watchCtx.fillStyle = paperColor(); watchCtx.fillRect(0,0,cssW,cssH);
    if(canvasLooksDead(watchCtx, 'watch')){ rescueCanvases('tippelői'); return; }   // v4.21
    // v2.89: finished strokes come from the cached paper; only the last one
    // (possibly still being drawn) is painted live on top. A fill is never
    // "in progress", so it always goes onto the paper.
    const n = lastWatchStrokes.length;
    const last = n ? lastWatchStrokes[n-1] : null;
    const bake = last && last.t === 'fill' ? n : Math.max(0, n-1);
    if(painterSync(watchPainter, lastWatchStrokes, bake)){
      painterShow(watchPainter, watchCtx, cssW, cssH);
      if(bake < n) drawStrokeOn(watchCtx, last, cssW, cssH);
    } else {
      lastWatchStrokes.forEach(s=>drawStrokeOn(watchCtx, s, cssW, cssH));
    }
  }

  // Avatar bubble: the player's colour + first letter, so a guess can be
  // matched to its sender at a glance (the name is always shown next to it too).
  function avatarHtml(peerId, name, extraClass){
    const raw = playerAvatars[peerId];
    const color = (typeof raw === 'string' && SAFE_COLOR_RE.test(raw)) ? raw : '#8c9a94';
    const initial = Array.from((name || '?').trim())[0] || '?';
    const em = avatarImg(color) || avatarEmoji(color);   // v4.18 / v4.62: the chosen avatar, if the colour is one of ours
    const st = acctState(peerId);   // v4.42: ✔ corner for registered, dashed ring for guests
    return `<span class="rav ${em ? 'rav-emoji ' : ''}${st ? 'acct-' + st + ' ' : ''}${extraClass||''}" style="--c:${color};"${st === 'guest' ? ' title="Vendég (nem regisztrált)"' : st === 'reg' ? ' title="Regisztrált játékos"' : ''}>${em || escapeHtml(initial)}</span>`;
  }
  function displayNameFor(peerId, fallback){
    return (meta && meta.playerNames[peerId]) || fallback || 'Valaki';
  }

  // v2.46: rosters with more players than fit in one row scroll themselves,
  // slowly, back and forth — nobody has to discover a horizontal swipe to
  // see who else is in the room. A manual touch/scroll pauses it briefly.
  const ROSTER_IDS = ['watch-roster', 'fd-roster'];
  const ROSTER_SPEED = 24;       // px/second
  const ROSTER_EDGE_PAUSE = 1100; // ms to dwell at each end before reversing
  const ROSTER_MANUAL_PAUSE = 2600; // ms of quiet after a manual touch before resuming
  const rosterAutoState = new Map();
  function initRosterAutoScroll(){
    ROSTER_IDS.forEach(id=>{
      const el = document.getElementById(id);
      if(!el) return;
      // pos is our own float accumulator — el.scrollLeft rounds to a whole
      // pixel, and at this crawl speed (well under 1px/frame) a delta that
      // small would round straight back to 0 every single frame and never
      // add up, so the real position lives here and only the rounded value
      // is written out to the element.
      rosterAutoState.set(id, { dir:1, pauseUntil:0, lastTs:0, pos:null });
      let resumeTimer = null;
      const onManual = ()=>{
        const st = rosterAutoState.get(id);
        if(st) st.pauseUntil = Infinity;
        if(resumeTimer) clearTimeout(resumeTimer);
        resumeTimer = setTimeout(()=>{
          const st2 = rosterAutoState.get(id);
          if(!st2) return;
          const max = el.scrollWidth - el.clientWidth;
          st2.pos = el.scrollLeft; // pick up wherever the manual swipe left it
          st2.dir = el.scrollLeft >= max - 2 ? -1 : 1;
          st2.pauseUntil = 0; st2.lastTs = 0;
        }, ROSTER_MANUAL_PAUSE);
      };
      el.addEventListener('pointerdown', onManual, { passive:true });
      el.addEventListener('wheel', onManual, { passive:true });
      el.addEventListener('touchstart', onManual, { passive:true });
    });
    requestAnimationFrame(rosterAutoTick);
  }
  function rosterAutoTick(ts){
    rosterAutoState.forEach((st, id)=>{
      const el = document.getElementById(id);
      if(!el || el.offsetParent === null){ st.lastTs = 0; st.pos = null; return; } // hidden screen
      const max = el.scrollWidth - el.clientWidth;
      if(max <= 2){ st.lastTs = 0; st.pos = null; return; } // everyone already fits — stay put
      if(st.pauseUntil === Infinity) return;              // paused by a manual touch
      if(st.pauseUntil){ if(ts < st.pauseUntil) return; st.pauseUntil = 0; st.lastTs = 0; }
      if(st.pos === null) st.pos = el.scrollLeft;
      if(!st.lastTs){ st.lastTs = ts; return; }
      const dt = (ts - st.lastTs) / 1000;
      st.lastTs = ts;
      let next = st.pos + st.dir * ROSTER_SPEED * dt;
      if(next >= max){ next = max; st.dir = -1; st.pauseUntil = ts + ROSTER_EDGE_PAUSE; }
      else if(next <= 0){ next = 0; st.dir = 1; st.pauseUntil = ts + ROSTER_EDGE_PAUSE; }
      st.pos = next;
      el.scrollLeft = Math.round(next);
    });
    requestAnimationFrame(rosterAutoTick);
  }
  initRosterAutoScroll();

  function renderRosters(){
    if(!meta) return;
    const ids = Object.keys(meta.playerNames).filter(id=>activePlayerIds.has(id));
    const drawerId = currentRound ? currentRound.drawerId : null;
    const html = ids.map(id=>{
      const name = meta.playerNames[id];
      const isMe = id === selfId, isDrawer = id === drawerId;
      const votable = !isMe && id !== roomHostId() && !isHost;
      const kickable = !isMe && isHost;
      const away = awayLabel(id);
      const tm = teamOf(id);
      return `<div class="rchip${tm >= 0 ? ' ' + TEAM_INFO[tm].cls : ''}${isMe?' me':''}${isDrawer?' drawer':''}${votable?' votable':''}${kickable?' kickable':''}${away?' away':''}" data-id="${escapeHtml(id)}" title="${escapeHtml(name)}${away?' — '+away:''}${isDrawer?' — most ő rajzol':''}${votable?' · koppints a kizárás megszavazásához':''}">
        ${avatarHtml(id, name)}
        <span class="rname">${escapeHtml(name)}</span>
        ${(gameStats.streak[id]||0) >= STREAK_SHOW ? `<span class="rstreak" title="${gameStats.streak[id]} jó tipp egymás után">🔥${gameStats.streak[id]}</span>` : ''}
        ${isMe ? '<span class="rtag">Te</span>' : ''}${isDrawer ? '<span class="rtag">✏️</span>' : ''}
        ${away ? `<span class="raway">💤 ${away}</span>` : ''}<span class="rscore">${scores[id]||0}</span>
      </div>`;
    }).join('');
    let teamHtml = '';
    if(teamsOn()){
      const ts = teamScores(), mine = teamOf(selfId);
      teamHtml = `<div class="team-score" title="Csapatpontszám: a tagok pontjainak összege"><span class="ts ts-a${mine === 0 ? ' mine' : ''}">🔴 ${ts[0]}</span><span class="ts-sep">:</span><span class="ts ts-b${mine === 1 ? ' mine' : ''}">${ts[1]} 🔵</span></div>`;
    }
    ['watch-roster','fd-roster'].forEach(rid=>{
      const el = document.getElementById(rid);
      if(el) el.innerHTML = teamHtml + html;
    });
  }
  ['watch-roster','fd-roster'].forEach(rid=>{
    const el = document.getElementById(rid);
    if(!el) return;
    el.addEventListener('click', (e)=>{
      const chip = e.target.closest && e.target.closest('.rchip.votable, .rchip.kickable');
      if(chip) playerActionMenu(chip.dataset.id);
    });
  });
  // v4.24: a short "−1" badge on the player's score chip
  function popRosterDelta(peerId, text){
    document.querySelectorAll('.rchip').forEach(el=>{
      if(el.dataset.id !== peerId) return;
      const b = document.createElement('span');
      b.className = 'rdelta'; b.textContent = text; b.setAttribute('aria-hidden', 'true');
      el.appendChild(b);
      setTimeout(()=>{ try{ b.remove(); }catch(e){} }, 1700);
    });
  }
  function pulseRosterChip(peerId){
    document.querySelectorAll('.rchip').forEach(el=>{
      if(el.dataset.id !== peerId) return;
      el.classList.remove('pulse');
      void el.offsetWidth; // restart the animation
      el.classList.add('pulse');
      setTimeout(()=>el.classList.remove('pulse'), 1200);
    });
  }

  function addWatchFeedEntry(peerId, name, text, correct, gid){
    const who = displayNameFor(peerId, name);
    const mine = peerId === selfId;
    const div = document.createElement('div');
    div.className = 'gentry' + (mine ? ' mine' : '') + (correct ? ' correct' : '');
    if(gid){ div.dataset.gid = gid; div.dataset.pid = peerId; }
    div.innerHTML = `${avatarHtml(peerId, who)}
      <div class="gbody" style="flex:1;min-width:0;">
        <div class="gname" style="display:flex;gap:6px;align-items:center;">${escapeHtml(who)}${mine ? ' (Te)' : ''}</div>
        <div class="gtext">${correct ? '✅ ' : ''}${escapeHtml(text)}${correct ? (text ? ' — eltalálta!' : 'kitalálta!') : ''}</div>
        <div class="greacts"></div>
      </div>${closeControlHtml(gid, peerId, correct)}`;
    if(gid) renderGuessReactions(gid, div);
    document.getElementById('watch-guess-feed').prepend(div);
    pulseRosterChip(peerId);
    if(!correct){ sndWrong(); flash('red'); if(mine) shakeEl(div); }
    else if(!mine && settings.guessMode === 'all') sndChatPing();
  }

  // Compact, quiet feed shown to the drawer in fullscreen mode — no sound or
  // flash here since that would be distracting while actively drawing.
  function addFdGuessFeedEntry(peerId, name, text, correct, gid){
    const who = displayNameFor(peerId, name);
    const feed = document.getElementById('fd-guess-feed');
    const div = document.createElement('div');
    div.className = 'fd-guess-line' + (correct ? ' correct' : '');
    if(gid){ div.dataset.gid = gid; div.dataset.pid = peerId; }
    div.innerHTML = `${avatarHtml(peerId, who, 'sm')}<b>${escapeHtml(who)}</b><span class="gt">${correct ? '✅ ' : ''}${escapeHtml(text || (correct ? 'kitalálta!' : ''))}</span><span class="greacts"></span>${closeControlHtml(gid, peerId, correct)}`;
    if(gid) renderGuessReactions(gid, div);
    feed.appendChild(div);
    const keep = (window.matchMedia && window.matchMedia('(min-width:860px)').matches) ? 40 : 4;
    while(feed.children.length > keep) feed.removeChild(feed.firstChild);
    feed.scrollTop = feed.scrollHeight;
    pulseRosterChip(peerId);
  }

  // Routes an incoming guess to whichever feed is relevant to my current role.
  // v2.54 "close!" marks. The drawer numbers every guess it relays (gid);
  // tapping "~ közel" on a guess tells everybody, and the guesser gets a
  // little nudge. Purely a hint: it gives no points and costs none.
  let guessSeq = 0;
  const closeMarked = new Set();
  function closeControlHtml(gid, peerId, correct){
    if(!gid || correct) return '';
    const iAmDrawer = currentRound && currentRound.drawerId === selfId;
    if(iAmDrawer && peerId !== selfId) return `<button class="close-btn" type="button" data-close-gid="${gid}" title="Jelöld meg, ha közel jár a megoldáshoz">közel?</button>`;
    return '';
  }
  function applyCloseMark(gid){
    // gids restart with every drawer, so the round is part of the key
    const key = (currentRound ? roundKey(currentRound) : '') + '#' + gid;
    if(closeMarked.has(key)) return;
    closeMarked.add(key);
    try{ const lg = currentRound && roundGuessLog[roundKey(currentRound)]; if(lg){ const g = lg.find(x=>x.gid === gid); if(g) g.close = true; } }catch(e){}
    let guesserId = null;
    document.querySelectorAll(`[data-gid="${gid}"]`).forEach(el=>{
      el.classList.add('close');
      guesserId = el.dataset.pid || guesserId;
      const btn = el.querySelector('.close-btn');
      if(btn) btn.remove();
      if(!el.querySelector('.close-tag')){
        const tag = document.createElement('span');
        tag.className = 'close-tag';
        tag.textContent = '🔥 közel!';
        (el.querySelector('.gname') || el).appendChild(tag);
      }
    });
    if(guesserId === selfId){
      const drawer = (currentRound && currentRound.drawerName) || 'A rajzoló';
      addSystemChatMessage(`🔥 ${drawer} szerint közel jársz a megoldáshoz!`);
      try{ playTone({freq:880,dur:0.12,type:'sine',vol:0.12,reverbAmt:0.15}); playTone({freq:1175,start:0.1,dur:0.16,type:'sine',vol:0.12,reverbAmt:0.15}); }catch(e){}
      try{ if(navigator.vibrate) navigator.vibrate(60); }catch(e){}
    }
  }
  document.addEventListener('click', (e)=>{
    const btn = e.target.closest && e.target.closest('[data-close-gid]');
    if(!btn) return;
    const gid = Number(btn.dataset.closeGid);
    if(!currentRound || currentRound.drawerId !== selfId || !gid) return;
    if(processedResultRounds.has(roundKey(currentRound))) return;
    applyCloseMark(gid);
    try{ if(closeMarkAction) closeMarkAction.send({ gid, r: roundKey(currentRound) }); }catch(err){}
  });

  // v3.31: every guess of a round is kept for the gallery
  const roundGuessLog = {};   // roundKey -> [{ name, text, correct, close, gid }]
  function logRoundGuess(name, text, correct, gid){
    if(!currentRound) return;
    const rk = roundKey(currentRound);
    const list = roundGuessLog[rk] || (roundGuessLog[rk] = []);
    if(gid && list.some(g=>g.gid === gid)){          // the same entry again (e.g. text arrives later)
      const g = list.find(x=>x.gid === gid); if(text && !g.text) g.text = text; if(correct) g.correct = true; return;
    }
    if(list.length < 80) list.push({ name, text: String(text || '').slice(0, 60), correct: !!correct, close:false, gid: gid || 0 });
  }
  // ---- v4.42: emoji reactions on a guess (long press on someone else's guess) ----
  const guessReactions = new Map();   // roundKey|gid -> Map(emoji -> Set(pid))
  const greactKey = gid => (currentRound ? roundKey(currentRound) : '') + '|' + gid;
  function guessEntriesFor(gid){ return [...document.querySelectorAll(`#watch-guess-feed [data-gid="${gid}"], #fd-guess-feed [data-gid="${gid}"]`)]; }
  function renderGuessReactions(gid, only){
    const m = guessReactions.get(greactKey(gid));
    const html = m ? [...m.entries()].map(([em, set])=>`<button type="button" class="greact-chip${set.has(selfId) ? ' mine' : ''}" data-emoji="${em}" title="${escapeHtml(chatReactionNames(set))}">${em} ${set.size}</button>`).join('') : '';
    (only ? [only] : guessEntriesFor(gid)).forEach(el=>{ const box = el.querySelector('.greacts'); if(box) box.innerHTML = html; });
  }
  function setGuessReaction(gid, emoji, pid, on){
    const k = greactKey(gid);
    if(guessReactions.size > 400) guessReactions.clear();
    let m = guessReactions.get(k); if(!m){ m = new Map(); guessReactions.set(k, m); }
    let set = m.get(emoji); if(!set){ set = new Set(); m.set(emoji, set); }
    if(on) set.add(pid); else set.delete(pid);
    if(!set.size) m.delete(emoji);
    renderGuessReactions(gid);
    // someone reacted to MY guess: a little pop
    if(on && pid !== selfId && guessEntriesFor(gid).some(el=>el.dataset.pid === selfId)){ try{ sndChatPing(); }catch(e){} }
  }
  function toggleMyGuessReaction(gid, emoji){
    if(!guessReactAction || !currentRound || !CHAT_QUICK_REACTIONS.includes(emoji)) return;
    const m = guessReactions.get(greactKey(gid));
    const has = !!(m && m.get(emoji) && m.get(emoji).has(selfId));
    const rl = myChatReactGuard.check('me');
    if(!rl.ok){ slowNote('chat', rl); return; }
    setGuessReaction(gid, emoji, selfId, !has);
    try{ guessReactAction.send({ gid, emoji, on: !has, r: roundKey(currentRound) }); }catch(e){}
  }
  function closeGuessReactRows(){ document.querySelectorAll('.greact-row').forEach(r=>r.remove()); }
  function openGuessReactRow(entry){
    const had = entry.querySelector('.greact-row');
    closeGuessReactRows();
    if(had) return;
    const row = document.createElement('div');
    row.className = 'greact-row';
    row.innerHTML = CHAT_QUICK_REACTIONS.map(em=>`<button type="button" data-emoji="${em}" aria-label="Reagálás: ${em}">${em}</button>`).join('');
    (entry.querySelector('.gbody') || entry).appendChild(row);
    try{ navigator.vibrate && navigator.vibrate(15); }catch(e){}
  }
  (function guessLongPress(){
    let timer = 0, startEl = null, sx = 0, sy = 0, fired = false;
    const target = e=>{ const el = e.target.closest && e.target.closest('#watch-guess-feed .gentry[data-gid], #fd-guess-feed .fd-guess-line[data-gid]'); return el && el.dataset.pid !== selfId ? el : null; };
    const cancel = ()=>{ clearTimeout(timer); timer = 0; if(startEl) startEl.classList.remove('greact-pressing'); startEl = null; };
    document.addEventListener('pointerdown', e=>{
      if(e.target.closest && e.target.closest('.greact-row, .greact-chip, button')) return;
      const el = target(e);
      if(!el){ if(!(e.target.closest && e.target.closest('.greact-row'))) closeGuessReactRows(); return; }
      fired = false; startEl = el; sx = e.clientX; sy = e.clientY;
      el.classList.add('greact-pressing');
      timer = setTimeout(()=>{ fired = true; const t = startEl; cancel(); if(t) openGuessReactRow(t); }, 450);
    }, true);
    document.addEventListener('pointermove', e=>{ if(timer && Math.hypot(e.clientX - sx, e.clientY - sy) > 10) cancel(); }, true);
    document.addEventListener('pointerup', cancel, true);
    document.addEventListener('pointercancel', cancel, true);
    document.addEventListener('contextmenu', e=>{ if(target(e) || fired){ e.preventDefault(); } }, true);
    document.addEventListener('click', e=>{
      const b = e.target.closest && e.target.closest('.greact-row button, .greact-chip');
      if(!b) return;
      const entry = b.closest('[data-gid]');
      if(!entry) return;
      e.preventDefault(); e.stopPropagation();
      if(b.closest('.greact-chip') && entry.dataset.pid === selfId && !b.classList.contains('mine')) return;
      toggleMyGuessReaction(clampNum(entry.dataset.gid, 1, 1e6, 0), b.dataset.emoji);
      closeGuessReactRows();
    }, true);
  })();

  function routeGuessEntry(peerId, name, text, correct, gid){
    name = cleanName(name);
    try{ logRoundGuess(name, text, correct, gid); }catch(e){}
    const iAmDrawingNow = currentRound && currentRound.drawerId === selfId &&
      !document.getElementById('screen-fulldraw').classList.contains('hidden');
    try{
      if(iAmDrawingNow) addFdGuessFeedEntry(peerId, name, text, correct, gid);
      else addWatchFeedEntry(peerId, name, text, correct, gid);
    }catch(e){
      // showing a guess must never be able to break the round itself
      try{ console.warn('[PIC-ASS-O] guess feed render failed:', e); }catch(err){}
    }
  }

  document.getElementById('btn-watch-guess').addEventListener('click', submitWatchGuess);
  document.getElementById('watch-guess-input').addEventListener('keydown', (e)=>{
    if(e.key === 'Enter') submitWatchGuess();
  });
  // v3.35: guessing opens only once the drawer has actually started drawing
  let drawingSeenKey = '';
  function markDrawingSeen(key){
    if(drawingSeenKey === key) return;
    drawingSeenKey = key;
    updateGuessLock();
  }
  function guessLocked(){
    if(amSpectator) return true;
    return !!currentRound && currentRound.drawerId !== selfId && drawingSeenKey !== roundKey(currentRound);
  }
  function updateGuessLock(){
    const input = document.getElementById('watch-guess-input');
    const btn = document.getElementById('btn-watch-guess');
    if(!input) return;
    if(myRoundHit && currentRound && myRoundHit.key === roundKey(currentRound)) return;   // "found it" state wins
    if(input.dataset.ph0 === undefined) input.dataset.ph0 = input.placeholder;
    const locked = guessLocked();
    input.disabled = locked;
    if(btn) btn.disabled = locked;
    input.placeholder = amSpectator ? '👀 Nézőként nem tippelhetsz' : (locked ? '⏳ Még nem rajzol…' : input.dataset.ph0);
  }
  // =====================================================================
  // v4.10: TIPPELÉS HANGGAL (Web Speech API — Chrome/Android, Safari/iOS 14.5+)
  // Egy koppintás bekapcsolja, és amíg be van kapcsolva, folyamatosan figyel:
  // minden kimondott szó külön tippként megy el, sorban, a rajzoló 250 ms-os
  // tippkorlátja szerint ütemezve (így a gyorsan egymás után mondott szavak
  // sem vesznek el). A felismerő másik olvasatai is mennek mellé ("alts"), így
  // ha a gép rosszul hallotta, de a második tippje jó, az is számít.
  // Ugyanaz a szó egy körben csak egyszer megy el.
  // =====================================================================
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  const voice = { on:false, rec:null, queue:[], sent:new Set(), roundKey:'', timer:null, restarts:0, lastSend:0 };
  function voiceBtn(){ return document.getElementById('btn-watch-voice'); }
  function voiceWords(str){
    return String(str || '').toLowerCase().split(/[\s.,!?;:„”"()\-–]+/u).map(w=>w.trim()).filter(w=>w.length >= 2).slice(0, 8);
  }
  function voiceCanGuess(){
    return !!currentRound && !!guessAction && !guessLocked() && currentRound.drawerId !== selfId &&
      !processedResultRounds.has(roundKey(currentRound)) && !(myRoundHit && myRoundHit.key === roundKey(currentRound)) &&
      !document.getElementById('screen-watch').classList.contains('hidden');
  }
  function voicePump(){
    if(!voice.queue.length) return;
    if(!voiceCanGuess()){ voice.queue = []; return; }
    const wait = 280 - (Date.now() - voice.lastSend);
    if(wait > 0){ clearTimeout(voice.pumpT); voice.pumpT = setTimeout(voicePump, wait); return; }
    const item = voice.queue.shift();
    if(!mySpokenGuessGuard.check(roundKey(currentRound), item.text).ok){   // v4.32: the recogniser repeats itself
      if(voice.queue.length){ clearTimeout(voice.pumpT); voice.pumpT = setTimeout(voicePump, 280); }
      return;
    }
    voice.lastSend = Date.now();
    try{ guessAction.send({ name:myName, text:item.text, alts:item.alts, v:1 }, { target: currentRound.drawerId }); }catch(e){}
    if(voice.queue.length){ clearTimeout(voice.pumpT); voice.pumpT = setTimeout(voicePump, 280); }
  }
  // Összetett szavak: a felismerő a „kalózágyú”-t gyakran „kalóz ágyú”-nak írja.
  // A játék szólistája (ez amúgy is minden eszközön ott van) alapján az
  // egybetartozó szavakat összevonja, így egy tippként, egybeírva megy el.
  let voiceBank = null, voiceBankSize = -1;
  function voiceBankKeys(){
    const list = Array.isArray(WORDS) ? WORDS : [];
    if(voiceBank && voiceBankSize === list.length) return voiceBank;
    voiceBank = new Set(list.map(x=>squash(x && x.w)).filter(k=>k.length >= 3));
    voiceBankSize = list.length;
    return voiceBank;
  }
  function voiceIsPrefixOfLonger(key){
    if(key.length < 2) return false;
    for(const k of voiceBankKeys()) if(k.length > key.length + 1 && k.startsWith(key)) return true;
    return false;
  }
  // tokens → tippek. finalAll=false: az utolsó szó (és ami összetett szó eleje
  // lehet) még várhat, hátha folytatódik.
  function voiceSegment(tokens, finalAll){
    const bank = voiceBankKeys(), out = [];
    let i = 0;
    while(i < tokens.length){
      let took = 0;
      for(let n = Math.min(3, tokens.length - i); n >= 2; n--){
        if(bank.has(squash(tokens.slice(i, i + n).join('')))){ took = n; break; }
      }
      if(took){
        const end = i + took;
        // pending: an even longer compound may still come
        if(!finalAll && end >= tokens.length && voiceIsPrefixOfLonger(squash(tokens.slice(i, end).join('')))) break;
        out.push({ text: tokens.slice(i, end).join(''), idx:i, n:took });
        i = end; continue;
      }
      const isLast = i === tokens.length - 1;
      if(!finalAll && isLast) break;                                         // still being spoken
      if(!finalAll && i === tokens.length - 2 && voiceIsPrefixOfLonger(squash(tokens[i]))) break;   // "kalóz" … wait for "ágyú"
      out.push({ text: tokens[i], idx:i, n:1 });
      i++;
    }
    return out;
  }
  function voiceEnqueueTokens(tokens, altTokenLists, finalAll){
    if(!currentRound || !tokens.length) return;
    const rk = roundKey(currentRound);
    if(voice.roundKey !== rk){ voice.roundKey = rk; voice.sent = new Set(); voice.queue = []; }
    voiceSegment(tokens, finalAll).forEach(seg=>{
      const key = squash(seg.text);
      if(!key || voice.sent.has(key)) return;
      voice.sent.add(key);
      const alts = [];
      const push = x=>{ const k = squash(x); if(k && k !== key && !alts.some(a=>squash(a) === k)) alts.push(x); };
      // the recogniser's other readings of the same spot
      altTokenLists.forEach(at=>{ const x = at.slice(seg.idx, seg.idx + seg.n).join(''); if(x) push(x); });
      // not in the word list, but maybe a compound anyway (e.g. a player's own word)
      if(seg.n === 1 && seg.idx + 1 < tokens.length) push(tokens[seg.idx] + tokens[seg.idx + 1]);
      if(seg.n === 1 && seg.idx > 0) push(tokens[seg.idx - 1] + tokens[seg.idx]);
      voice.queue.push({ text:seg.text, alts:alts.slice(0, 4) });
    });
    voicePump();
  }
  function voiceSetUi(){
    const b = voiceBtn(), input = document.getElementById('watch-guess-input');
    if(!b) return;
    b.classList.toggle('listening', voice.on);
    b.setAttribute('aria-pressed', voice.on ? 'true' : 'false');
    if(input && !input.disabled){
      if(input.dataset.ph0 === undefined) input.dataset.ph0 = input.placeholder;
      input.placeholder = voice.on ? '🎙️ Mondd ki a tippjeidet…' : input.dataset.ph0;
    }
  }
  function voiceNotice(msg){
    const input = document.getElementById('watch-guess-input');
    if(input && !input.disabled){
      input.placeholder = msg;
      setTimeout(()=>{ if(!voice.on && input.dataset.ph0 !== undefined && !input.disabled) input.placeholder = input.dataset.ph0; }, 6000);
    }
    try{ addSystemChatMessage(msg); }catch(e){}
  }
  function voiceStop(){
    voice.on = false;
    clearInterval(voice.timer); voice.timer = null;
    const r = voice.rec; voice.rec = null;
    if(r){ try{ r.onend = null; r.abort(); }catch(e){} }
    const input = document.getElementById('watch-guess-input');
    if(input && input.dataset.voiceInterim){ input.value = ''; delete input.dataset.voiceInterim; }
    voiceSetUi();
  }
  function voiceStartRec(){
    let r;
    try{ r = new SpeechRec(); }catch(e){ voiceStop(); return; }
    r.lang = 'hu-HU';
    r.continuous = true;
    r.interimResults = true;
    r.maxAlternatives = 4;
    r.onresult = (ev)=>{
      const input = document.getElementById('watch-guess-input');
      let interim = '';
      for(let i = ev.resultIndex; i < ev.results.length; i++){
        const res = ev.results[i];
        if(res.isFinal){
          const alts = [];
          for(let k = 1; k < res.length; k++) if(res[k] && res[k].transcript) alts.push(voiceWords(res[k].transcript));
          voiceEnqueueTokens(voiceWords(res[0].transcript), alts, true);
        } else interim += ' ' + res[0].transcript;
      }
      // v4.10: no waiting for the end of the sentence — the words already
      // spoken go out at once (only the last one, still being said, waits)
      clearTimeout(voice.stableT);
      const itoks = voiceWords(interim);
      if(itoks.length){
        voiceEnqueueTokens(itoks, [], false);
        // the last word stays the same for a moment: it is finished too
        voice.stableT = setTimeout(()=>{ if(voice.on) voiceEnqueueTokens(itoks, [], true); }, 700);
      }
      if(input){
        if(interim.trim()){ input.value = interim.trim(); input.dataset.voiceInterim = '1'; }
        else if(input.dataset.voiceInterim){ input.value = ''; delete input.dataset.voiceInterim; }
      }
      voice.restarts = 0;
    };
    r.onerror = (ev)=>{
      const err = ev && ev.error;
      if(err === 'not-allowed' || err === 'service-not-allowed'){
        voiceStop();
        voiceNotice('🎙️ A hangfelismeréshez engedélyezd a mikrofont (és iPhone-on a Diktálást a Beállításokban).');
      } else if(err === 'language-not-supported'){
        voiceStop(); voiceNotice('🎙️ Ez a böngésző nem ismeri fel a magyar beszédet.');
      }
      // "no-speech", "network", "aborted": onend restarts it
    };
    r.onend = ()=>{
      if(!voice.on || voice.rec !== r) return;
      // phones stop listening after a pause — start again while switched on
      if(++voice.restarts > 8){ voiceStop(); return; }
      setTimeout(()=>{ if(voice.on && voice.rec === r){ try{ r.start(); }catch(e){ voiceStop(); } } }, 150);
    };
    voice.rec = r;
    try{ r.start(); }catch(e){ voiceStop(); }
  }
  function voiceStart(){
    if(!SpeechRec || voice.on || !voiceCanGuess()) return;
    voice.on = true; voice.restarts = 0;
    voiceSetUi();
    voiceStartRec();
    // switches itself off when the round is over / I found it / screen changes
    voice.timer = setInterval(()=>{ if(!voiceCanGuess()) voiceStop(); }, 500);
  }
  (function(){
    const b = voiceBtn();
    if(!b || !SpeechRec) return;
    b.classList.remove('hidden');
    b.addEventListener('click', ()=>{ sndClick(); voice.on ? voiceStop() : voiceStart(); });
    // typing by hand while listening: the typed text wins, the interim text is not sent
    const input = document.getElementById('watch-guess-input');
    if(input) input.addEventListener('input', ()=>{ delete input.dataset.voiceInterim; });
  })();

  function submitWatchGuess(){
    const input = document.getElementById('watch-guess-input');
    if(guessLocked()) return;
    const text = input.value.trim().slice(0,80);
    if(!text || !currentRound || !guessAction) return;
    if(currentRound.drawerId === selfId) return;
    if(processedResultRounds.has(roundKey(currentRound))) return;   // the round is already decided
    if(myRoundHit && myRoundHit.key === roundKey(currentRound)) return;   // already found it
    const lim = myGuessGuard.check(roundKey(currentRound), text);   // v4.32: no flood, no repeats in a round
    if(!lim.ok){ slowNote('guess', lim); if(lim.reason === 'dup') input.value = ''; try{ shakeEl(input); }catch(e){} return; }
    input.value = '';
    // This device doesn't know the word. The guess goes to the drawer, who
    // checks it and shows it to everyone (me included) with the verdict.
    const rk = roundKey(currentRound);
    guessAction.send({ name:myName, text, r: rk }, { target: currentRound.drawerId });
    watchGuessDelivery(rk, text);
  }
  // v4.42: a guess that never comes back from the drawer used to vanish without a trace
  // (while the chat still worked) — and the repeat-guard then refused to send it again.
  // Now: no echo within a few seconds -> the text is given back, it may be sent again,
  // and the game state is asked for again (my copy probably has the wrong drawer).
  const pendingGuesses = new Map();   // normalized text -> { rk, text, timer }
  const guessNorm = t=>normalize(String(t || '')).replace(/\s+/g, ' ');
  function watchGuessDelivery(rk, text){
    const k = guessNorm(text);
    clearTimeout((pendingGuesses.get(k) || {}).timer);
    const timer = laterInRoom(()=>{
      pendingGuesses.delete(k);
      if(!currentRound || roundKey(currentRound) !== rk || processedResultRounds.has(rk)) return;
      myGuessGuard.forget(rk, text);
      guessUndelivered(text, 'A tipped nem ért el a rajzolóhoz');
    }, 4500);
    pendingGuesses.set(k, { rk, text, timer });
  }
  function guessDelivered(text){
    const k = guessNorm(text), p = pendingGuesses.get(k);
    if(p){ clearTimeout(p.timer); pendingGuesses.delete(k); }
  }
  let lastUndeliveredAt = 0;
  function guessUndelivered(text, why){
    const input = document.getElementById('watch-guess-input');
    if(input && !input.value.trim()) input.value = text;
    try{ addSystemChatMessage(`⚠️ ${why} — a játék újraszinkronizál, utána küldd el újra.`); }catch(e){}
    clog('K20', `tipp nem ért célba: ${why}`);
    if(Date.now() - lastUndeliveredAt > 8000){ lastUndeliveredAt = Date.now(); try{ requestResync('a tipp nem ért célba'); }catch(e){} }
  }

  // =====================================================================
  // Round resolution (shared by drawer & watcher)
  // =====================================================================
  // v4.27: per-game counters for streaks and badges. Every device fills them
  // from the same broadcast round results, so all screens agree.
  const GS_COUNT_KEYS = ['streak','bestStreak','firstHits','wrongs','hits'];
  function newGameStats(){ return { fastestGuess:null, drawerPoints:{}, streak:{}, bestStreak:{}, firstHits:{}, wrongs:{}, hits:{} }; }
  let gameStats = newGameStats();
  // v2.48 fair scoring. A correct guess is worth 50 base points plus a speed
  // bonus of up to 50, scaled to the round length (so a 60 s and a 120 s game
  // are scored on the same 50–100 range). The drawer gets EXACTLY the same
  // amount as the guesser: drawing slowly or badly on purpose now costs the
  // drawer just as much as it costs the guesser, and against everyone else
  // in the room it is a pure loss — sabotage can never pay off. (It used to
  // be a flat +20 for the drawer, whatever happened.)
  function roundPoints(elapsedSec){
    const total = Math.max(1, Number(settings && settings.roundTime) || 1);
    const remaining = Math.min(total, Math.max(0, total - (Number(elapsedSec) || 0)));
    return 50 + Math.round(50 * remaining / total);
  }
  // Only the drawer knows the word, so only the drawer ends a round — and the
  // end-of-round message is the moment the word is finally revealed to everyone.
  // v2.90: the moment of the drawer's last change to the drawing
  let fdLastModAt = null;
  function noteDrawingChanged(){ fdLastModAt = Date.now(); }
  function finishRoundAsDrawer(result){
    if(!currentRound || currentRound.drawerId !== selfId) return;
    if(processedResultRounds.has(roundKey(currentRound))) return;
    if(lockedWord && lockedWord.key === roundKey(currentRound) && lockedWord.w !== currentRound.word){
      clog('K18', `HIBA: a kör szava menet közben megváltozott (${lockedWord.w} → ${currentRound.word}) — a kiválasztott marad`);
      currentRound.word = lockedWord.w;
    }
    try{ fdRestoreFaded(); }catch(e){}
    result.word = currentRound.word;
    result.wrong = roundWrong.key === roundKey(currentRound) ? Object.assign({}, roundWrong.counts) : {};   // v4.14
    result.idx = currentRound.idx;   // v3.62: which drawing this result belongs to
    // v3.28: the other offered words, so no device offers them again (the round is over, nothing to give away)
    result.offered = (Array.isArray(currentRound.offeredWords) ? currentRound.offeredWords : (Array.isArray(currentRound.choices) ? currentRound.choices : []).map(c=>c && c.w)).filter(Boolean).slice(0, 12);
    if(result.type === 'correct' && currentRound.roundStartAt){
      // nothing drawn at all: the drawing "took" as long as the first guess
      result.drawMs = fdLastModAt ? Math.max(0, fdLastModAt - currentRound.roundStartAt) : (Number(result.elapsedMs) || 0);
    }
    resultAction.send(result);
    // v3.65: the drawer records the word as used, for every future game
    if(result.word && currentRound.tier !== 'sajat'){ markUsedEver(result.word); postUsedEver(result.word); }
    onRoundResolved(result);
  }
  // v2.90: who gets what for a round — worked out the same way on every
  // device from the checked result. Every guesser is scored on how fast
  // THEY found the word; the drawer on how fast they finished the drawing:
  // the moment of their last change (stroke, fill, undo, clear…). The
  // drawer only scores if at least one person found the word.
  // v4.14: wrong guesses — counted by the drawer, -5 points each, for
  // everyone who guessed wrong (found the word later or not). Only the
  // guesser causes this, so the drawer can't use it to sabotage anyone.
  function wrongGuessPenalty(){ const n = Number(settings && settings.wrongPenalty); return WRONG_PENALTY_OPTIONS.includes(n) ? n : 1; }
  let roundWrong = { key:'', counts:{} };
  // v4.20: the penalty is booked the moment the drawer rejects a guess, on
  // every device, once per guess (gid), never below 0
  const penalizedGuesses = new Set();
  function applyWrongGuessPenalty(pid, gid, rk){
    if(!pid || !gid || !meta || !meta.playerNames[pid]) return;
    const pen = wrongGuessPenalty();
    if(pen <= 0) return;
    if(currentRound && pid === currentRound.drawerId) return;
    const k = rk + '|' + gid;
    if(penalizedGuesses.has(k)) return;
    penalizedGuesses.add(k);
    if(penalizedGuesses.size > 3000) penalizedGuesses.clear();
    const before = scores[pid] || 0;
    scores[pid] = Math.max(0, before - pen);
    if(pid === selfId && scoreAction && scores[pid] !== before){ try{ scoreAction.send({ playerId:selfId, total:scores[selfId] }); }catch(e){} }
    try{ renderRosters(); }catch(e){}
    try{ popRosterDelta(pid, '−' + pen); }catch(e){}   // v4.24: shown next to the score, briefly
  }
  function roundPenalties(result){
    const w = (result && isPlainObject(result.wrong)) ? result.wrong : {};
    return Object.keys(w).map(pid=>({ pid, n: clampNum(w[pid], 0, 200, 0) }))
      .filter(x=>x.n > 0 && (!currentRound || x.pid !== currentRound.drawerId))
      .map(x=>({ pid:x.pid, n:x.n, pts: x.n * wrongGuessPenalty() }));
  }
  function roundAward(result){
    if(!result || result.type !== 'correct') return { guessers:[], drawerPts:0, penalties: roundPenalties(result) };
    const hits = Array.isArray(result.hits) && result.hits.length
      ? result.hits
      : [{ pid: result.correctPlayerId, ms: Number(result.elapsedMs) || 0 }];
    const authors = wordAuthors(result.word);
    const guessers = hits.filter(h=>h && h.pid).map(h=>({ pid:h.pid, ms:Number(h.ms)||0, pts: roundPoints((Number(h.ms)||0)/1000) }));
    let drawerPts = 0, drawMs = null;
    if(guessers.length){
      const dm = Number(result.drawMs);
      drawMs = Number.isFinite(dm) && dm >= 0 ? dm : guessers[0].ms;
      // v3.29: a word the drawer sent in themselves earns the drawer nothing
      drawerPts = (currentRound && authors.has(currentRound.drawerId)) ? 0 : roundPoints(drawMs / 1000);
    }
    return { guessers, drawerPts, drawMs, penalties: roundPenalties(result) };
  }
  // "Everyone can guess" mode, on the drawer's device: the round is over as
  // soon as every guesser still in the game has found the word.
  let roundHits = [];
  let ownWordDone = { key:'', ids:new Set() };   // v3.25: authors who found their own word this round
  function drawerCheckAllGuessed(){
    if(!currentRound || currentRound.drawerId !== selfId || !meta) return;
    if(settings.guessMode !== 'all'){
      // "first" mode: nothing to do unless everybody left is an author who already found it
      if(processedResultRounds.has(roundKey(currentRound))) return;
      const own = ownWordDone.key === roundKey(currentRound) ? ownWordDone.ids : new Set();
      const eligible = [...activePlayerIds].filter(id=>id !== selfId && meta.playerNames[id]);
      if(own.size && eligible.length && eligible.every(id=>own.has(id))) finishRoundAsDrawer({ type:'timeout' });
      return;
    }
    if(processedResultRounds.has(roundKey(currentRound))) return;
    const own = ownWordDone.key === roundKey(currentRound) ? ownWordDone.ids : new Set();
    if(!roundHits.length && !own.size) return;
    const eligible = [...activePlayerIds].filter(id=>id !== selfId && meta.playerNames[id]);
    const pending = eligible.filter(id=>!own.has(id));
    if(!pending.length){ finishMultiRound('all'); return; }    // only authors were left
    if(roundHits.length && pending.every(id=>roundHits.some(h=>h.pid === id))) finishMultiRound('all');
  }
  function finishMultiRound(kind){
    const eligible = meta ? [...activePlayerIds].filter(id=>id !== selfId && meta.playerNames[id]) : [];
    if(!roundHits.length){ finishRoundAsDrawer({ type: kind === 'pass' ? 'pass' : 'timeout' }); return; }
    const hits = roundHits.slice().sort((a,b)=>a.ms-b.ms);
    const first = hits[0];
    finishRoundAsDrawer({ type:'correct', hits,
      correctPlayerId:first.pid, correctPlayerName: displayNameFor(first.pid, ''),
      pointsForGuesser: roundPoints(first.ms/1000), elapsedMs: first.ms });
  }
  // A guesser who found the word in "everyone can guess" mode: no more
  // guessing, and the chat won't let the answer slip out either.
  let myRoundHit = null;
  function markMyRoundHit(text){
    if(!currentRound) return;
    myRoundHit = { key: roundKey(currentRound), text: squash(text) };
    const input = document.getElementById('watch-guess-input');
    if(input && input.dataset.ph0 === undefined) input.dataset.ph0 = input.placeholder;
    if(input){ input.value = ''; input.disabled = true; input.placeholder = '✅ Kitaláltad! Várd meg a többieket…'; }
    const btn = document.getElementById('btn-watch-guess');
    if(btn) btn.disabled = true;
    sndCorrect(); burstConfetti(60);
  }
  function resetMyRoundHit(){
    myRoundHit = null;
    const input = document.getElementById('watch-guess-input');
    if(input){ input.disabled = false; if(input.dataset.ph0 === undefined) input.dataset.ph0 = input.placeholder; input.placeholder = input.dataset.ph0; }
    const btn = document.getElementById('btn-watch-guess');
    if(btn) btn.disabled = false;
    updateGuessLock();
  }
  // v4.27: streaks (🔥) and the counters behind the end-of-game badges
  const STREAK_SHOW = 3;                 // from this many in a row the 🔥 appears
  const STREAK_ANNOUNCE = [3, 5, 7, 10];
  function trackStreaksAndBadges(result, award){
    if(!currentRound || !meta) return;
    const gs = gameStats, drawerId = currentRound.drawerId;
    const bump = (k, id, by)=>{ gs[k][id] = (gs[k][id]||0) + by; };
    roundPenalties(result).forEach(p=>{ if(meta.playerNames[p.pid]) bump('wrongs', p.pid, p.n); });
    if(result.type === 'pass') return;   // the drawer skipped: nobody's streak changes
    const hit = new Set(award.guessers.map(g=>g.pid));
    activePlayerIds.forEach(pid=>{
      if(pid === drawerId || !meta.playerNames[pid]) return;
      if(hit.has(pid)){
        bump('streak', pid, 1); bump('hits', pid, 1);
        if(gs.streak[pid] > (gs.bestStreak[pid]||0)) gs.bestStreak[pid] = gs.streak[pid];
        if(STREAK_ANNOUNCE.includes(gs.streak[pid])){
          try{ addSystemChatMessage(`🔥 ${meta.playerNames[pid]}: ${gs.streak[pid]} jó tipp egymás után!`); }catch(e){}
        }
      } else gs.streak[pid] = 0;
    });
    if(award.guessers.length) bump('firstHits', award.guessers[0].pid, 1);
    try{ renderRosters(); }catch(e){}
  }
  function onRoundResolved(result){
    if(!currentRound || !meta || !isPlainObject(result)) return;
    const key = roundKey(currentRound);
    if(processedResultRounds.has(key)) return;
    processedResultRounds.add(key);
    stopTicker();
    resetMyRoundHit();

    if(result.type === 'correct'){
      result.pointsForGuesser = Number(result.pointsForGuesser) || 0;
      result.elapsedMs = Number(result.elapsedMs) || 0;
    }
    const award = roundAward(result);
    result.award = award;
    if(result.type === 'correct' && award.guessers.length > 1){
      result.correctPlayerName = award.guessers.map(g=>displayNameFor(g.pid, '')).join(', ');
    }
    try{ captureGalleryItem(result); }catch(e){}
    if(result.word){
      result.word = String(result.word).slice(0,60);
      noteUsedWords([result.word]);
      // v4.11: the guessers report the drawn word too (the drawer already did, in finishRoundAsDrawer)
      if(currentRound.drawerId !== selfId && currentRound.tier !== 'sajat' && !amSpectator){ markUsedEver(result.word); postUsedEver(result.word); }
      if(!doneWords.includes(result.word)) doneWords.push(result.word);   // finished, public words
    }
    if(Array.isArray(result.offered)){
      noteUsedWords(result.offered);
    }
    let myDelta = 0;
    // (v4.20: wrong guesses were already booked one by one during the round)
    if(result.type === 'correct'){
      // v2.72: every device books the points of the guessers and the drawer
      // itself, from the verified result — nobody's self-reported total is
      // needed for that any more.
      const book = (pid, pts)=>{
        if(!pid || !pts) return;
        if(pid === selfId) myDelta += pts;
        else scores[pid] = (scores[pid]||0) + pts;
      };
      award.guessers.forEach(g=>book(g.pid, g.pts));
      book(currentRound.drawerId, award.drawerPts);
    }
    if(myDelta > 0){
      scores[selfId] = (scores[selfId]||0) + myDelta;
      if(scoreAction){ try{ scoreAction.send({ playerId:selfId, total:scores[selfId] }); }catch(e){} }
    }

    if(result.type === 'correct'){
      // Tracked identically on every device from the same broadcast result,
      // so everyone ends up with the same "fun stats" at game end without
      // any extra network messages.
      award.guessers.forEach(g=>{
        if(!gameStats.fastestGuess || g.ms < gameStats.fastestGuess.ms){
          gameStats.fastestGuess = { playerId: g.pid, ms: g.ms };
        }
      });
      gameStats.drawerPoints[currentRound.drawerId] = (gameStats.drawerPoints[currentRound.drawerId]||0) + award.drawerPts;
    }
    try{ trackStreaksAndBadges(result, award); }catch(e){}

    if(result.type === 'correct'){
      sndCorrect(); flash('green'); burstConfetti(120);
      const iGuessed = award.guessers.some(g=>g.pid === selfId), iDrew = currentRound.drawerId === selfId;
      // v2.85: no pop-up text here — the round-end screen already says it
      fireworkShow(iGuessed || iDrew ? 3 : 2, 300);
      if(iGuessed || iDrew) burstEmoji(['⭐','🎉','✨','🏅'], 14);
      award.guessers.map(g=>g.pid).concat([currentRound.drawerId]).forEach(pid=>setTimeout(()=>pulseRosterChip(pid), 300));
    }
    else { sndTimeout(); flash('red'); }

    renderRoundEnd(currentRound.idx, result);
    hostSyncTurnOrder();
  }

  // v2.55: every finished drawing is kept (on each device, from what it saw)
  // for the gallery at the end of the game.
  let galleryItems = [];
  function captureGalleryItem(result){
    const mine = currentRound.drawerId === selfId;
    const strokes = mine ? fdStrokes.slice() : latestStrokes.slice();
    if(!strokes.length) return;
    let aspect = mine ? currentRound.canvasAspect : watchCanvasAspect;
    aspect = clampNum(aspect, 0.4, 2.5, 900/500);
    let W = 900, H = Math.round(W / aspect);
    if(H > 1100){ H = 1100; W = Math.round(H * aspect); }
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d');
    if(!ctx) return;
    const prevDark = darkMode;
    darkMode = false;                 // the saved picture is always on light paper
    try{
      ctx.fillStyle = paperColor(); ctx.fillRect(0,0,W,H);
      strokes.forEach(st=>drawStrokeOn(ctx, st, W, H));
    } finally { darkMode = prevDark; }
    const galleryUrl = cv.toDataURL('image/jpeg', 0.9);
    releaseCanvas(cv);                // v3.13: iOS frees canvas memory only this way
    galleryItems.push({
      url: galleryUrl,
      w: W, h: H,
      word: String(result.word || (mine ? currentRound.word : '') || '?'),
      drawer: currentRound.drawerName || 'Valaki',
      guessedBy: result.type === 'correct' ? String(result.correctPlayerName || '') : '',
      guesses: (roundGuessLog[roundKey(currentRound)] || []).map(g=>({ name:g.name, text:g.text, correct:g.correct, close:g.close })),
      strokes   // v4.00: a visszajátszáshoz
    });
    if(galleryItems.length > 60) galleryItems.shift();
  }
  function galleryFileName(item, i){
    const safe = String(item.word).normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]+/gi,'-').replace(/^-|-$/g,'').toLowerCase();
    return `picasso-${String(i+1).padStart(2,'0')}-${safe || 'rajz'}.jpg`;
  }
  function downloadHref(href, filename){
    const a = document.createElement('a');
    a.href = href; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
  }
  function guessChipsHtml(list, max){
    list = Array.isArray(list) ? list : [];
    if(!list.length) return '<div class="gc-guesses gc-none">Nem volt tipp</div>';
    const shown = max ? list.slice(-max) : list;
    const more = list.length - shown.length;
    return `<div class="gc-guesses">${more > 0 ? `<span class="gchip more">+${more}</span>` : ''}${shown.map(g=>
      `<span class="gchip${g.correct ? ' ok' : (g.close ? ' near' : '')}" title="${escapeHtml(g.name)}"><b>${escapeHtml(g.name)}:</b> ${g.text ? escapeHtml(g.text) : (g.correct ? 'kitalálta' : '…')}${g.correct ? ' ✅' : (g.close ? ' 🔥' : '')}</span>`).join('')}</div>`;
  }
  function renderGallery(){
    const wrap = document.getElementById('gameend-gallery-wrap');
    const grid = document.getElementById('gameend-gallery');
    if(!galleryItems.length){ wrap.classList.add('hidden'); grid.innerHTML = ''; return; }
    grid.innerHTML = galleryItems.map((it,i)=>`<div class="gallery-card" data-i="${i}" title="Letöltés">
      <img src="${it.url}" alt="${escapeHtml(it.word)}">
      <div class="gc-word">${escapeHtml(it.word)}</div>
      <div class="gc-meta">✏️ ${escapeHtml(it.drawer)}${it.guessedBy ? ' · ✅ ' + escapeHtml(it.guessedBy) : ' · ⌛'}</div>
      ${guessChipsHtml(it.guesses, 6)}
    </div>`).join('');
    grid.querySelectorAll('.gallery-card').forEach(card=>{
      card.addEventListener('click', ()=>{
        const i = Number(card.dataset.i);
        if(galleryItems[i]) openGalleryLightbox(i);
      });
    });
    document.getElementById('btn-gallery-share').classList.toggle('hidden', !canShareImageFiles());
    // iPhone only opens the share sheet straight from a tap, with nothing
    // slow in between — so the collage is built now, ahead of time.
    galleryCollageBlob = null;
    buildGalleryCollage().then(b=>{ galleryCollageBlob = b; }).catch(()=>{});
    wrap.classList.remove('hidden');
  }
  // ---- v2.57: saving pictures that also works on iPhone -----------------
  // iOS ignores download links (and in a home-screen app they do nothing at
  // all), so there the share sheet is used: "Kép mentése" puts the picture
  // into Photos. A long-press on the big picture works as a backup.
  let galleryCollageBlob = null, galleryLbIndex = -1;
  const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  function canShareImageFiles(){
    try{
      return !!(navigator.share && navigator.canShare && window.File &&
        navigator.canShare({ files:[new File([new Blob([''],{type:'image/jpeg'})], 'x.jpg', {type:'image/jpeg'})] }));
    }catch(e){ return false; }
  }
  function dataUrlToBlob(url){
    const [head, b64] = String(url).split(',');
    const mime = (head.match(/data:([^;]+)/) || [,'image/jpeg'])[1];
    const bin = atob(b64 || '');
    const arr = new Uint8Array(bin.length);
    for(let i=0;i<bin.length;i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type:mime });
  }
  function shareBlob(blob, name, text){
    // called synchronously from the tap — no await before navigator.share
    const file = new File([blob], name, { type: blob.type || 'image/png' });
    return navigator.share({ files:[file], title:'PIC-ASS-O', text }).catch(()=>{});
  }
  // v4.00: rajz-visszajátszás — a vonalak abban a sorrendben rajzolódnak ki, ahogy a rajzoló húzta őket.
  // v4.10: valós sebesség körül (1× ≈ ahogy rajzolták), 0,5×–4× között állítható
  // lejátszás közben is; a kép pontosan a rajz arányában, torzítás nélkül.
  let replayRun = 0;
  let replaySpeed = 2;
  try{ const v = parseFloat(localStorage.getItem('picasso-replay-speed')); if([0.5,1,2,4].includes(v)) replaySpeed = v; }catch(e){}
  function syncSpeedUi(){
    document.querySelectorAll('#glb-speed button').forEach(b=>b.classList.toggle('active', parseFloat(b.dataset.sp) === replaySpeed));
  }
  document.querySelectorAll('#glb-speed button').forEach(b=>b.addEventListener('click', ()=>{
    sndClick(); replaySpeed = parseFloat(b.dataset.sp) || 2;
    try{ localStorage.setItem('picasso-replay-speed', String(replaySpeed)); }catch(e){}
    syncSpeedUi();
  }));
  syncSpeedUi();
  let replayBase = null;
  function stopReplay(){
    replayRun++;
    const cv = document.getElementById('glb-replay-canvas');
    if(cv){ cv.classList.add('hidden'); releaseCanvas(cv); }   // v4.21: free it on iOS
    if(replayBase){ releaseCanvas(replayBase); replayBase = null; }
    const img = document.getElementById('glb-img'); if(img) img.classList.remove('hidden');
    const b = document.getElementById('glb-replay'); if(b) b.textContent = '▶️ Visszajátszás';
    const sp = document.getElementById('glb-speed'); if(sp) sp.classList.add('hidden');
  }
  function startReplay(it){
    const run = ++replayRun;
    const cv = document.getElementById('glb-replay-canvas');
    const img = document.getElementById('glb-img');
    const W = it.w, H = it.h;
    // same on-screen box as the picture, keeping the drawing's own shape
    const r = img.getBoundingClientRect();
    let boxW = r.width || Math.min(window.innerWidth * 0.92, W), boxH = r.height || Math.min(window.innerHeight * 0.7, H);
    const scale = Math.min(boxW / W, boxH / H);
    cv.style.width = Math.round(W * scale) + 'px';
    cv.style.height = Math.round(H * scale) + 'px';
    cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d');
    if(!ctx) return;
    const base = document.createElement('canvas'); base.width = W; base.height = H;
    if(replayBase) releaseCanvas(replayBase); replayBase = base;
    const bctx = base.getContext('2d');
    const prevDark = darkMode;
    const paint = (fn)=>{ darkMode = false; try{ fn(); } finally { darkMode = prevDark; } };
    paint(()=>{ bctx.fillStyle = paperColor(); bctx.fillRect(0,0,W,H); });
    img.classList.add('hidden'); cv.classList.remove('hidden');
    document.getElementById('glb-replay').textContent = '⏹ Állj';
    document.getElementById('glb-speed').classList.remove('hidden');
    syncSpeedUi();
    const strokes = it.strokes || [];
    // 1× ≈ 60 points a second (one pointer event per screen frame — about how
    // it was drawn); shapes and fills count as a short beat of their own
    let si = 0, pi = 0, carry = 0, lastT = 0;
    const frame = (t)=>{
      if(run !== replayRun) return;
      const dt = lastT ? Math.min(100, t - lastT) : 16.7;
      lastT = t;
      carry += replaySpeed * 60 * dt / 1000;
      let budget = Math.floor(carry); carry -= budget;
      while(budget > 0 && si < strokes.length){
        const st = strokes[si];
        const n = (st && st.points && st.points.length) || 0;
        const whole = !n || st.t === 'fill' || st.t === 'line' || st.t === 'rect' || st.t === 'circle';
        if(whole){ budget -= 8; paint(()=>drawStrokeOn(bctx, st, W, H)); si++; pi = 0; continue; }
        if(pi + budget >= n){
          budget -= (n - pi);
          paint(()=>drawStrokeOn(bctx, st, W, H));
          si++; pi = 0;
        } else { pi += budget; budget = 0; }
      }
      ctx.drawImage(base, 0, 0);
      if(si < strokes.length && pi > 0){
        const st = strokes[si];
        paint(()=>drawStrokeOn(ctx, Object.assign({}, st, { points: st.points.slice(0, pi + 1) }), W, H));
      }
      if(si >= strokes.length){
        setTimeout(()=>{ if(run === replayRun){ releaseCanvas(base); stopReplay(); } }, 1500);
        return;
      }
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }
  document.getElementById('glb-replay').addEventListener('click', ()=>{
    sndClick();
    const it = galleryItems[galleryLbIndex];
    if(!it) return;
    const playing = !document.getElementById('glb-replay-canvas').classList.contains('hidden');
    if(playing){ stopReplay(); return; }
    startReplay(it);
  });
  function openGalleryLightbox(i){
    const it = galleryItems[i];
    if(!it) return;
    stopReplay();
    document.getElementById('glb-replay').classList.toggle('hidden', !(it.strokes && it.strokes.length));
    galleryLbIndex = i;
    document.getElementById('glb-img').src = it.url;
    document.getElementById('glb-img').alt = it.word;
    document.getElementById('glb-word').textContent = it.word;
    document.getElementById('glb-guesses').innerHTML = `<div class="glb-guess-title">Tippek (${(it.guesses || []).length})</div>` + guessChipsHtml(it.guesses, 0);
    const share = canShareImageFiles();
    document.getElementById('glb-share').classList.toggle('hidden', !share);
    // a download link is pointless on iPhone: hide it there when sharing works
    document.getElementById('glb-download').classList.toggle('hidden', IS_IOS && share);
    document.getElementById('glb-hint').textContent = IS_IOS
      ? (share ? 'Koppints a „Mentés / megosztás” gombra, majd válaszd a „Kép mentése” lehetőséget. Vagy tartsd nyomva a képet.'
               : 'Tartsd nyomva a képet, és válaszd a „Mentés a Fotókba” lehetőséget.')
      : '';
    document.getElementById('gallery-lightbox').classList.remove('hidden');
  }
  function closeGalleryLightbox(){
    stopReplay();
    document.getElementById('gallery-lightbox').classList.add('hidden');
    galleryLbIndex = -1;
  }
  document.getElementById('glb-close').addEventListener('click', ()=>{ sndClick(); closeGalleryLightbox(); });
  document.getElementById('gallery-lightbox').addEventListener('click', (e)=>{
    if(e.target.id === 'gallery-lightbox') closeGalleryLightbox();
  });
  document.getElementById('glb-share').addEventListener('click', ()=>{
    const it = galleryItems[galleryLbIndex];
    if(!it) return;
    shareBlob(dataUrlToBlob(it.url), galleryFileName(it, galleryLbIndex), `„${it.word}” — PIC-ASS-O 🎨`);
  });
  document.getElementById('glb-download').addEventListener('click', ()=>{
    const it = galleryItems[galleryLbIndex];
    if(it) downloadHref(it.url, galleryFileName(it, galleryLbIndex));
  });
  // All drawings on one picture, with the words and the artists under them.
  async function buildGalleryCollage(){
    const items = galleryItems.slice();
    const cols = items.length <= 4 ? 2 : 3;
    const cellW = 480, imgH = 360, capH = 64, pad = 20, headH = 80;
    const rows = Math.ceil(items.length / cols);
    const cv = document.createElement('canvas');
    cv.width = pad + cols*(cellW+pad);
    cv.height = headH + rows*(imgH+capH+pad) + pad;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#16302A'; ctx.fillRect(0,0,cv.width,cv.height);
    ctx.fillStyle = '#FFD166'; ctx.textAlign = 'center';
    ctx.font = "700 40px Kalam, cursive";
    const title = 'PIC-ASS-O' + (currentRoomName ? ' — ' + currentRoomName : '');
    ctx.fillText(title, cv.width/2, 54, cv.width - 2*pad);
    const imgs = await Promise.all(items.map(it=>new Promise(res=>{
      const im = new Image(); im.onload = ()=>res(im); im.onerror = ()=>res(null); im.src = it.url;
    })));
    items.forEach((it,i)=>{
      const x = pad + (i % cols)*(cellW+pad), y = headH + Math.floor(i/cols)*(imgH+capH+pad);
      ctx.fillStyle = '#FBF7EC'; ctx.fillRect(x, y, cellW, imgH);
      const im = imgs[i];
      if(im){
        const sc = Math.min(cellW/im.width, imgH/im.height);
        const dw = im.width*sc, dh = im.height*sc;
        ctx.drawImage(im, x + (cellW-dw)/2, y + (imgH-dh)/2, dw, dh);
      }
      ctx.fillStyle = '#FFD166'; ctx.font = "700 28px Kalam, cursive";
      ctx.fillText(it.word, x + cellW/2, y + imgH + 30, cellW - 10);
      ctx.fillStyle = '#BFD3C4'; ctx.font = "600 17px Nunito, sans-serif";
      ctx.fillText(`✏️ ${it.drawer}` + (it.guessedBy ? `  ·  ✅ ${it.guessedBy}` : '  ·  ⌛ nem találták ki'), x + cellW/2, y + imgH + 54, cellW - 10);
    });
    const out = await new Promise(res=>cv.toBlob(b=>res(b), 'image/png'));
    releaseCanvas(cv);
    return out;
  }
  document.getElementById('btn-gallery-download').addEventListener('click', async ()=>{
    if(!galleryItems.length) return;
    sndClick();
    // iPhone: a download does nothing useful, so hand the picture to the share sheet
    if(IS_IOS && canShareImageFiles() && galleryCollageBlob){
      shareBlob(galleryCollageBlob, 'picasso-galeria.png', 'A parti rajzai 🎨');
      return;
    }
    const blob = galleryCollageBlob || await buildGalleryCollage();
    if(!blob) return;
    const url = URL.createObjectURL(blob);
    downloadHref(url, 'picasso-galeria.png');
    setTimeout(()=>URL.revokeObjectURL(url), 10000);
  });
  document.getElementById('btn-gallery-share').addEventListener('click', async ()=>{
    if(!galleryItems.length) return;
    sndClick();
    if(galleryCollageBlob){ shareBlob(galleryCollageBlob, 'picasso-galeria.png', 'A parti rajzai 🎨'); return; }
    try{
      const blob = await buildGalleryCollage();
      if(!blob) return;
      galleryCollageBlob = blob;
      await shareBlob(blob, 'picasso-galeria.png', 'A parti rajzai 🎨');
    }catch(e){ /* cancelled or not supported */ }
  });

  function scoreRows(){
    if(!meta) return [];
    // v3.45: players who left are not listed during the game; on the final
    // scoreboard they stay (their points were real) but are marked
    const ids = Object.keys(meta.playerNames).filter(id=>activePlayerIds.has(id) || (gameEnded && (scores[id]||0) > 0));
    const rows = ids.map(id=>({ id, name: meta.playerNames[id] + (activePlayerIds.has(id) ? '' : ' (kilépett)'), score: scores[id]||0 }));
    rows.sort((a,b)=>b.score-a.score);
    return rows;
  }
  function renderScoreTable(tableId, rows){
    const top = rows.length ? rows[0].score : 0;
    let teamRows = '';
    if(teamsOn()){
      const ts = teamScores(), best = Math.max(ts[0], ts[1]);
      teamRows = [0, 1].sort((a,b)=>ts[b]-ts[a]).map(t=>
        `<tr class="team-row ${TEAM_INFO[t].cls}${ts[t] === best && best > 0 ? ' leader' : ''}"><td>${TEAM_INFO[t].emoji} ${TEAM_INFO[t].name} csapat</td><td>${ts[t]} pont</td></tr>`).join('');
    }
    document.getElementById(tableId).innerHTML = teamRows + rows.map(r=>{
      const tm = teamOf(r.id);
      return `<tr class="${r.score===top && top>0 && !teamRows ? 'leader':''}${tm >= 0 ? ' in-' + TEAM_INFO[tm].cls : ''}"><td>${tm >= 0 ? '<span class="team-dot" aria-hidden="true">' + TEAM_INFO[tm].emoji + '</span>' : ''}${nameDotHtml(r.id)}${escapeHtml(r.name)}</td><td>${r.score} pont</td></tr>`;
    }).join('');
  }
  function renderScoreboardWatch(){ renderRosters(); }

  // v3.26: the last result can be reopened, and guessers stay on it until
  // the next drawing really starts (or they tap "Tovább")
  let lastRoundRecap = null, roundEndReleased = false;
  function rememberRoundRecap(idx){
    const b = document.getElementById('roundend-banner'), w = document.getElementById('roundend-word');
    lastRoundRecap = { label: roundLabel(idx), cls: b.className, banner: b.innerHTML, word: w.innerHTML, report: reportableRound ? Object.assign({}, reportableRound) : null };
    const btn = document.getElementById('btn-last-round');
    if(btn) btn.classList.remove('hidden');
  }
  function openLastRoundRecap(){
    if(!lastRoundRecap) return;
    const body = document.getElementById('lastround-body');
    body.innerHTML = `<p class="center-note">${escapeHtml(lastRoundRecap.label)}</p><div class="${escapeHtml(lastRoundRecap.cls)}">${lastRoundRecap.banner}</div><div style="text-align:center;margin-top:8px;">${lastRoundRecap.word}</div><table class="scores" id="lastround-scores"></table>`;
    renderScoreTable('lastround-scores', scoreRows());
    // v3.60: the word can be marked (or the mark taken back) here too —
    // the round-end screen often moves on before you get to it
    if(lastRoundRecap.report){
      const box = document.createElement('div');
      box.className = 'recap-report';
      box.innerHTML = '<button type="button" class="ghost small" id="btn-report-word-recap"></button> <span id="report-status-recap" class="center-note"></span>';
      body.appendChild(box);
      document.getElementById('btn-report-word-recap').addEventListener('click', ()=>toggleWordFlag(lastRoundRecap.report));
      renderRecapReportUi();
    }
    document.getElementById('lastround-overlay').classList.remove('hidden');
    document.getElementById('lastround-close-btn').focus();
  }
  function holdOnRoundEnd(rd){
    const hold = document.getElementById('roundend-hold');
    document.getElementById('roundend-waiting-note').classList.add('hidden');
    document.getElementById('roundend-hold-text').textContent = `${rd.drawerName} már választja a következő szót. Nyugodtan nézd meg az eredményt, a rajzolás indulásakor automatikusan továbblépünk.`;
    hold.classList.remove('hidden');
  }
  function renderRoundEnd(idx, result){
    if(!meta || !currentRound) return;
    { // v4.49: a rajzoló elmentheti a rajzát a galériájába
      const mine = currentRound.drawerId === selfId && !!Account.user;
      if(mine) rememberDrawingForGallery(); else lastDrawingForGallery = null;
      const w = document.getElementById('gallery-save-wrap'); if(w) w.classList.toggle('hidden', !(mine && lastDrawingForGallery));
      const b = document.getElementById('btn-gallery-save'); if(b) b.disabled = false;
      const st = document.getElementById('gallery-save-status'); if(st) st.textContent = '';
    }
    showOnly(['screen-roundend']);
    showingRoundEnd = true;
    roundEndReleased = false;
    document.getElementById('roundend-hold').classList.add('hidden');
    const banner = document.getElementById('roundend-banner');
    const wordEl = document.getElementById('roundend-word');
    const shownWord = result.word || (currentRound.drawerId === selfId ? currentRound.word : '');
    if(result.type === 'correct'){
      const award = result.award || roundAward(result);
      const gs = award.guessers;
      const many = gs.length > 1;
      const iGuessed = gs.some(g=>g.pid === selfId);
      // v3.59: whose drawing it was is part of the headline, not small print
      const dn = currentRound.drawerName || 'a rajzoló';
      banner.textContent = iGuessed ? (many ? `🎉 Eltaláltad ${dn} rajzát (és még ${gs.length - 1} játékos)!` : `🎉 Eltaláltad ${dn} rajzát!`)
        : (currentRound.drawerId === selfId
            ? (many ? `🎨 ${gs.length} játékos kitalálta a rajzodat!` : `🎨 ${result.correctPlayerName} kitalálta a rajzodat!`)
            : (many ? `🎉 ${gs.length} játékos kitalálta ${dn} rajzát!` : `🎉 ${result.correctPlayerName} kitalálta ${dn} rajzát!`));
      banner.className = 'result-banner win';
      const drawSecs = Number.isFinite(award.drawMs) ? ` — ${Math.max(1, Math.round(award.drawMs/1000))} mp alatt rajzolta meg` : '';
      const drawerPart = `+${award.drawerPts} a rajzolónak (${escapeHtml(currentRound.drawerName)}${drawSecs})`;
      wordEl.innerHTML = many
        ? `A szó: <span class="word-reveal-final">${escapeHtml(shownWord)}</span> — ${gs.map(g=>`${escapeHtml(displayNameFor(g.pid, ''))} +${g.pts}`).join(', ')}; ${drawerPart}`
        : `A szó: <span class="word-reveal-final">${escapeHtml(shownWord)}</span> — +${gs.length ? gs[0].pts : 0} pont a tippelőnek, ${drawerPart}`;
    } else {
      const dn2 = currentRound.drawerId === selfId ? null : (currentRound.drawerName || 'A rajzoló');
      banner.textContent = result.type === 'pass'
        ? (dn2 ? `⏭️ ${dn2} passzolt!` : '⏭️ Passzoltál!')
        : (dn2 ? `⌛ Lejárt az idő — senki nem találta ki ${dn2} rajzát!` : '⌛ Lejárt az idő — senki nem találta ki a rajzodat!');
      banner.className = 'result-banner lose';
      wordEl.innerHTML = shownWord
        ? `A szó ez volt: <span class="word-reveal-final">${escapeHtml(shownWord)}</span> — senki sem kapott pontot.`
        : `A szót nem ismerjük (a rajzoló kapcsolata megszakadt) — senki sem kapott pontot.`;
    }
    renderScoreTable('roundend-scores', scoreRows());
    try{ recordRoundStats(result); }catch(e){}
    try{ if(shownWord) rememberRecentWord(shownWord); }catch(e){}
    try{ setupReportFor(roundKey(currentRound), shownWord, currentRound.tier); }catch(e){}
    rememberRoundRecap(idx);

    const nextIdx = idx+1;
    if(nextIdx >= meta.turnOrder.length){
      // guarded: leaving the room during this short pause used to throw
      laterInRoom(()=>{ if(meta) renderGameEnd(scoreRows()); }, 1600);
      return;
    }
    setupNextRoundControls(idx);
  }

  // Shows "Én jövök" to the player whose turn is next (with the 10 s
  // auto-press), or a waiting note to everybody else. Also called again if
  // the scheduled next drawer leaves while the round-end screen is showing.
  function setupNextRoundControls(idx){
    const nextIdx = idx+1;
    if(!meta || nextIdx >= meta.turnOrder.length) return;
    const nextDrawerId = meta.turnOrder[nextIdx];
    const nextDrawerName = meta.playerNames[nextDrawerId];
    const mineBtn = document.getElementById('btn-next-round-mine');
    const waitNote = document.getElementById('roundend-waiting-note');
    if(nextDrawerId === selfId){
      mineBtn.classList.remove('hidden');
      waitNote.classList.add('hidden');
      mineBtn.onclick = ()=>{
        if(!meta || nextIdx >= meta.turnOrder.length) return;
        // hide it straight away: two quick taps used to start two rounds
        disarmAutoPress(mineBtn);
        mineBtn.classList.add('hidden');
        sndWhoosh();
        startRoundAsDrawer(nextIdx);
      };
      armAutoPress(mineBtn);
    } else {
      document.getElementById('roundend-hold').classList.add('hidden');
      disarmAutoPress(mineBtn);
      mineBtn.classList.add('hidden');
      waitNote.classList.remove('hidden');
      document.getElementById('roundend-next-name').textContent = nextDrawerName;
    }
  }

  // v3.18: personal, device-local statistics (never sent anywhere)
  const STATS_KEY = 'picasso-stats';
  let statsRecordedThisGame = false;
  function loadPersonalStats(){
    try{ const v = JSON.parse(localStorage.getItem(STATS_KEY) || 'null'); if(isPlainObject(v)) return v; }catch(e){}
    return { games:0, wins:0, points:0, best:0 };
  }
  function savePersonalStats(st){
    // v4.51: új trófea? — a régi és az új állapot összevetése, és értesítés játék közben
    try{
      const before = achievementsOf(loadPersonalStats()).ids, after = achievementsOf(st);
      after.list.filter(a=>a.done && !before.has(a.id)).forEach(a=>queueTrophyToast(a));
    }catch(e){}
    // v3.66: remember when this device started collecting statistics
    if(!st.since){ const known = [st.bestAt, st.lastPlayed].map(Number).filter(x=>x > 0); st.since = known.length ? Math.min(...known) : Date.now(); }
    try{ localStorage.setItem(STATS_KEY, JSON.stringify(st)); }catch(e){}
  }
  const N = v=>Number(v)||0;
  function recordPersonalStats(rows){
    if(statsRecordedThisGame || !rows.some(r=>r.id === selfId)) return;
    statsRecordedThisGame = true;
    flushPlayTime();
    const st = loadPersonalStats();
    const me = rows.find(r=>r.id === selfId);
    const place = 1 + rows.filter(r=>r.score > me.score).length;
    st.games = N(st.games) + 1;
    if(rows.length > 1 && place === 1 && me.score > 0) st.wins = N(st.wins) + 1;
    if(rows.length > 2 && place <= 3) st.podium = N(st.podium) + 1;
    st.points = N(st.points) + me.score;
    if(me.score >= N(st.best)){ st.best = me.score; st.bestAt = Date.now(); st.bestPlayers = rows.length; }
    st.biggestRoom = Math.max(N(st.biggestRoom), rows.length);
    // v4.27: badges earned and the longest streak
    try{
      st.badges = isPlainObject(st.badges) ? st.badges : {};
      computeAwards().forEach(a=>{ if(a.ids.includes(selfId)) st.badges[a.key] = N(st.badges[a.key]) + 1; });
      st.bestStreak = Math.max(N(st.bestStreak), N(gameStats.bestStreak[selfId]));
    }catch(e){}
    // v3.52: who you play with most (by name — ids change every game)
    st.mates = isPlainObject(st.mates) ? st.mates : {};
    rows.forEach(r=>{ if(r.id === selfId) return; const n = String(r.name||'').replace(/ \(kilépett\)$/,'').slice(0,16); if(n) st.mates[n] = N(st.mates[n]) + 1; });
    const keep = Object.entries(st.mates).sort((a,b)=>b[1]-a[1]).slice(0, 40); st.mates = Object.fromEntries(keep);
    savePersonalStats(st);
    renderHomeStats();
  }
  // v3.52: time spent in games — counted while a game is running, saved
  // every 15 s so a closed tab loses at most that much
  let playTickAt = 0;
  function flushPlayTime(){
    const now = Date.now();
    if(playTickAt && meta && !gameEnded && room){
      const d = Math.min(now - playTickAt, 60000);
      if(d > 0){ const st = loadPersonalStats(); st.playMs = N(st.playMs) + d; st.lastPlayed = now; savePersonalStats(st); }
    }
    playTickAt = (meta && !gameEnded && room) ? now : 0;
  }
  setInterval(flushPlayTime, 15000);
  window.addEventListener('pagehide', flushPlayTime);
  // v3.52: what happened in each drawing, for the statistics page
  const statsRoundsDone = new Set();
  function recordRoundStats(result){
    if(!currentRound || !meta) return;
    const key = roundKey(currentRound);
    if(statsRoundsDone.has(key)) return;
    statsRoundsDone.add(key);
    const st = loadPersonalStats();
    const word = String(result.word || (currentRound.drawerId === selfId ? currentRound.word : '') || '').slice(0, 60);
    const tier = currentRound.tier;
    if(currentRound.drawerId === selfId){
      st.drawn = N(st.drawn) + 1;
      if(tier === 'konnyu' || tier === 'kozepes' || tier === 'nehez'){ st.tiers = isPlainObject(st.tiers) ? st.tiers : {}; st.tiers[tier] = N(st.tiers[tier]) + 1; }
      if(result.type === 'correct'){
        const award = result.award || roundAward(result);
        st.drawnHit = N(st.drawnHit) + 1;
        st.drawPts = N(st.drawPts) + N(award.drawerPts);
        const ms = N(award.drawMs);
        if(word && ms > 0 && (!st.easiest || ms < N(st.easiest.ms))) st.easiest = { w: word, ms };
        if(word && ms > 0 && (!st.hardestHit || ms > N(st.hardestHit.ms))) st.hardestHit = { w: word, ms };
      } else if(result.type === 'pass'){
        st.passes = N(st.passes) + 1;
      } else {
        st.drawnMiss = N(st.drawnMiss) + 1;
        if(word){ st.missed = (Array.isArray(st.missed) ? st.missed : []).filter(x=>x !== word); st.missed.unshift(word); st.missed = st.missed.slice(0, 5); }
      }
    } else if(activePlayerIds.has(selfId) && !amSpectator){
      st.guessRounds = N(st.guessRounds) + 1;
      const award = result.type === 'correct' ? (result.award || roundAward(result)) : null;
      const mine = award && award.guessers.find(g=>g.pid === selfId);
      if(mine){
        st.guessHit = N(st.guessHit) + 1;
        st.guessPts = N(st.guessPts) + N(mine.pts);
        st.guessMsSum = N(st.guessMsSum) + N(mine.ms);
        if(word && mine.ms > 0 && (!st.fastest || mine.ms < N(st.fastest.ms))) st.fastest = { w: word, ms: mine.ms };
        if(award.guessers[0] && award.guessers[0].pid === selfId) st.firstHits = N(st.firstHits) + 1;
      }
    }
    savePersonalStats(st);
  }
  function fmtDuration(ms){
    const min = Math.round(N(ms) / 60000);
    if(min < 1) return 'kevesebb mint 1 perc';
    if(min < 60) return `${min} perc`;
    const h = Math.floor(min / 60), m = min % 60;
    return m ? `${h} óra ${m} perc` : `${h} óra`;
  }
  const fmtSec = ms=> `${(N(ms)/1000).toFixed(N(ms) < 10000 ? 1 : 0).replace('.', ',')} mp`;
  const pct = (a, b)=> b ? Math.round(100 * a / b) + '%' : '—';
  function renderStatsPage(){
    const st = loadPersonalStats();
    if(!st.since && (N(st.games) || N(st.drawn) || N(st.playMs))) savePersonalStats(st);
    const sinceEl = document.getElementById('stats-since');
    if(sinceEl) sinceEl.textContent = st.since ? `Gyűjtés kezdete: ${new Date(st.since).toLocaleDateString('hu-HU', { year:'numeric', month:'long', day:'numeric' })}` : '';
    const body = document.getElementById('stats-body');
    if(!N(st.games) && !N(st.drawn) && !N(st.guessRounds) && !N(st.playMs)){
      body.innerHTML = '<p class="center-note">Még nincs statisztikád ezen az eszközön. Játssz egy kört, és itt látod majd az eredményeidet! 🎨</p>';
      return;
    }
    const card = (ico, val, lbl, sub)=>`<div class="stat-card"><div class="stat-ico" aria-hidden="true">${ico}</div><div class="stat-val">${val}</div><div class="stat-lbl">${lbl}</div>${sub?`<div class="stat-sub">${sub}</div>`:''}</div>`;
    const sec = (t, inner)=>`<h3 class="stat-sec">${t}</h3><div class="stat-grid">${inner}</div>`;
    const avgGuess = N(st.guessHit) ? fmtSec(N(st.guessMsSum) / N(st.guessHit)) : '—';
    const avgPts = N(st.games) ? Math.round(N(st.points) / N(st.games)) : 0;
    const mates = Object.entries(isPlainObject(st.mates) ? st.mates : {}).sort((a,b)=>b[1]-a[1]).slice(0, 3);
    const tiers = isPlainObject(st.tiers) ? st.tiers : {};
    const tierTxt = ['konnyu','kozepes','nehez'].filter(t=>N(tiers[t])).map(t=>`${TIER_INFO[t].label}: ${N(tiers[t])}`).join(' · ');
    body.innerHTML =
      sec('🏆 Összesítés',
        card('⏱️', fmtDuration(st.playMs), 'játékidő', st.lastPlayed ? 'utoljára: ' + new Date(st.lastPlayed).toLocaleDateString('hu-HU') : '') +
        card('🎮', N(st.games), 'lejátszott játék', N(st.biggestRoom) ? `legnagyobb társaság: ${N(st.biggestRoom)} fő` : '') +
        card('🥇', N(st.wins), 'győzelem', `győzelmi arány: ${pct(N(st.wins), N(st.games))}` + (N(st.podium) ? ` · dobogó: ${N(st.podium)}×` : '')) +
        card('⭐', N(st.points), 'összes pont', `átlag: ${avgPts} pont / játék`) +
        card('🚀', N(st.best), 'legjobb eredmény', st.bestAt ? new Date(st.bestAt).toLocaleDateString('hu-HU') + (N(st.bestPlayers) ? ` · ${N(st.bestPlayers)} játékossal` : '') : '')
      ) +
      sec('🎨 Rajzolóként',
        card('✏️', N(st.drawn), 'rajz', tierTxt) +
        card('✅', pct(N(st.drawnHit), N(st.drawn)), 'kitalált rajzok', `${N(st.drawnHit)} / ${N(st.drawn)}` + (N(st.passes) ? ` · passz: ${N(st.passes)}` : '')) +
        card('💎', N(st.drawPts), 'pont rajzolásért', '') +
        card('⚡', st.easiest ? escapeHtml(st.easiest.w) : '—', 'legkönnyebben kitalált szavad', st.easiest ? `${fmtSec(st.easiest.ms)} alatt kitalálták` : '') +
        card('🐢', st.hardestHit ? escapeHtml(st.hardestHit.w) : '—', 'legtovább tartott', st.hardestHit ? `${fmtSec(st.hardestHit.ms)} kellett hozzá` : '') +
        card('🤷', (Array.isArray(st.missed) && st.missed.length) ? escapeHtml(st.missed[0]) : '—', 'senki nem találta ki', (Array.isArray(st.missed) && st.missed.length > 1) ? 'előtte: ' + st.missed.slice(1, 4).map(escapeHtml).join(', ') : '')
      ) +
      sec('🔍 Tippelőként',
        card('🎯', pct(N(st.guessHit), N(st.guessRounds)), 'eltalált rajzok', `${N(st.guessHit)} / ${N(st.guessRounds)}`) +
        card('🥇', N(st.firstHits), 'elsőként kitalálva', '') +
        card('⚡', st.fastest ? fmtSec(st.fastest.ms) : '—', 'leggyorsabb tipped', st.fastest ? escapeHtml(st.fastest.w) : '') +
        card('⏳', avgGuess, 'átlagos tippidő', '') +
        card('💎', N(st.guessPts), 'pont tippelésért', '')
      ) +
      ((N(st.bestStreak) >= STREAK_SHOW || Object.keys(isPlainObject(st.badges) ? st.badges : {}).length) ? sec('🏅 Jelvényeid',
        card('🔥', N(st.bestStreak), 'leghosszabb sorozatod', 'jó tipp egymás után egy játékban') +
        [['fast','⚡','Leggyorsabb tippelő'],['draw','🎨','Legjobb rajzoló'],['streak','🔥','Leghosszabb sorozat'],['first','🥇','Villámkezű'],['flawless','🎯','Hibátlan tippelő'],['brave','🤪','Legbátrabb tippelő']]
          .filter(b=>N((st.badges||{})[b[0]])).map(b=>card(b[1], N(st.badges[b[0]]) + '×', b[2], '')).join('')) : '') +
      (mates.length ? sec('👯 Akikkel a legtöbbet játszol', mates.map(([n, c], i)=>card(['🥇','🥈','🥉'][i], escapeHtml(n), `${c} közös játék`, '')).join('')) : '');
  }
  // v3.67: on a big screen the window is as wide as it needs to be and
  // scaled so the whole page fits — no scrolling
  function fitStatsBox(){
    const box = document.querySelector('#stats-overlay .stats-box');
    if(!box) return;
    box.style.zoom = ''; box.style.width = ''; box.style.maxWidth = '';
    if(!document.body.classList.contains('fit-frame')) return;
    const W = window.innerWidth, H = window.innerHeight;
    let z = Math.min(1.25, parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ui-z')) || 1);
    for(let k = 0; k < 4; k++){
      box.style.zoom = z.toFixed(3);
      // v4.57: üres statisztikánál keskeny ablak; telefonnál kisebbre nem kicsinyítünk (inkább görgethető)
      const empty = !document.querySelector('#stats-body .stat-grid');
      box.style.width = Math.floor(Math.min(empty ? 720 : 1400, (W - 60) / z)) + 'px';
      const h = box.getBoundingClientRect().height;
      if(h <= H - 40) break;
      z = Math.max(0.9, z * (H - 40) / h);
    }
  }
  window.addEventListener('resize', ()=>{ if(!document.getElementById('stats-overlay').classList.contains('hidden')) fitStatsBox(); });
  // v4.49 / v4.51: szint és trófeák a Statisztikáim tetején
  function paintStatsLevel(){
    try{
      const body = document.getElementById('stats-body'); if(!body) return;
      const st = loadPersonalStats();
      const L = levelOf(st), A = achievementsOf(st);
      const div = document.createElement('div');
      div.className = 'pf-level stats-level';
      const groups = [['d','💎 Gyémánt'],['g','🥇 Arany'],['s','🥈 Ezüst'],['b','🥉 Bronz']];
      div.innerHTML = `<b>Szint ${L.level} · ${escapeHtml(levelTitle(L.level))}</b> <span class="pf-sub">${L.xp} XP — a következő szintig ${L.next - L.xp}</span><div class="pf-bar"><i style="width:${L.pct}%"></i></div>
        <details class="trophy-list"><summary>🏆 Trófeák: <b>${A.count}/${A.total}</b> · ${A.points} pont — mutasd mindet</summary>
        ${groups.map(([t, label])=>`<p class="pf-sub" style="margin:8px 0 4px">${label}</p><div class="pf-badges">${A.list.filter(a=>a.tier === t).map(a=>`<span class="pf-badge t-${a.tier}${a.done ? '' : ' locked'}" title="${escapeHtml(a.desc)}${!a.done && a.n ? ` (${Math.floor(a.prog)}/${a.n})` : ''}">${a.em} ${escapeHtml(a.name)}${!a.done && a.n ? ` <small>${Math.floor(a.prog)}/${a.n}</small>` : ''}</span>`).join('')}</div>`).join('')}
        <p style="text-align:center;margin:8px 0 0"><button type="button" class="ghost small" id="stats-trophy-board">🏆 Trófea-ranglista</button></p></details>`;
      body.prepend(div);
      const tb = document.getElementById('stats-trophy-board'); if(tb) tb.addEventListener('click', ()=>openTrophyBoard());
    }catch(e){}
  }
  // v4.51: trófea-értesítés játék közben (egymás után, legfeljebb 3, a többi összevonva)
  const trophyQueue = []; let trophyBusy = false;
  function queueTrophyToast(a){ trophyQueue.push(a); if(!trophyBusy) nextTrophyToast(); }
  function nextTrophyToast(){
    if(!trophyQueue.length){ trophyBusy = false; return; }
    trophyBusy = true;
    let items = [trophyQueue.shift()];
    if(trophyQueue.length >= 3){ items = items.concat(trophyQueue.splice(0)); }
    const box = document.createElement('div');
    box.className = 'trophy-toast t-' + items[0].tier; box.setAttribute('role', 'status');
    const t = document.createElement('div');
    if(items.length === 1){
      const a = items[0];
      t.innerHTML = `<span class="tt-em">${a.em}</span><span><b>🏆 Új trófea: ${escapeHtml(a.name)}</b><small>${escapeHtml(a.desc)} · ${TIERS[a.tier].em} ${TIERS[a.tier].name}, +${TIERS[a.tier].pts} pont</small></span>`;
    } else {
      t.innerHTML = `<span class="tt-em">🏆</span><span><b>${items.length} új trófea!</b><small>${items.map(a=>a.em + ' ' + escapeHtml(a.name)).join(' · ')}</small></span>`;
    }
    box.appendChild(t); document.body.appendChild(box);
    try{ sndChatPing(); setTimeout(()=>{ try{ sndChatPing(); }catch(e){} }, 160); }catch(e){}
    try{ navigator.vibrate && navigator.vibrate([30, 40, 30]); }catch(e){}
    try{ if(room) addSystemChatMessage(items.length === 1 ? `🏆 Új trófeát szereztél: ${items[0].em} ${items[0].name}` : `🏆 ${items.length} új trófeát szereztél!`); }catch(e){}
    setTimeout(()=>{ box.classList.add('out'); setTimeout(()=>{ box.remove(); nextTrophyToast(); }, 350); }, 3800);
  }
  function openStats(){
    flushPlayTime();
    if(Account.user) Account.syncStats();   // v4.40: a többi eszközön szerzett eredmények is látszódjanak
    renderStatsPage(); paintStatsLevel();
    document.getElementById('stats-overlay').classList.remove('hidden');
    fitStatsBox();
    document.getElementById('stats-close-btn').focus();
  }
  document.getElementById('btn-open-stats').addEventListener('click', ()=>{ sndClick(); openStats(); });
  document.getElementById('menu-btn-stats').addEventListener('click', ()=>{ sndClick(); document.getElementById('ingame-menu-overlay').classList.add('hidden'); openStats(); });
  document.getElementById('home-stats').addEventListener('click', ()=>{ sndClick(); openStats(); });
  document.getElementById('stats-close-btn').addEventListener('click', ()=>document.getElementById('stats-overlay').classList.add('hidden'));
  document.getElementById('stats-overlay').addEventListener('click', e=>{ if(e.target.id === 'stats-overlay') e.target.classList.add('hidden'); });
  document.addEventListener('keydown', e=>{ if(e.key === 'Escape') document.getElementById('stats-overlay').classList.add('hidden'); });
  document.getElementById('stats-reset-btn').addEventListener('click', async ()=>{
    if(!(await askConfirm(Account.user ? 'Biztosan nullázod a fiókod statisztikáját? Minden eszközödön eltűnik, és nem vonható vissza.' : 'Biztosan nullázod a statisztikádat ezen az eszközön? Ez nem vonható vissza.', { ok:'Nullázom' }))) return;
    try{ localStorage.removeItem(STATS_KEY); }catch(e){}
    savePersonalStats(loadPersonalStats());   // a fresh start date
    if(Account.user){ try{ await Account.resetStats(); }catch(e){} }
    renderStatsPage(); renderHomeStats(); fitStatsBox();
  });
  function renderHomeStats(){
    const el = document.getElementById('home-stats');
    if(!el) return;
    const st = loadPersonalStats();
    if(!st.games){ el.classList.add('hidden'); return; }
    el.textContent = `📊 ${Account.user ? 'A fiókodban' : 'Ezen az eszközön'} eddig ${st.games} játék, ${st.wins} győzelem, legjobb eredményed ${st.best} pont.` + (N(st.playMs) ? ` Játékidő: ${fmtDuration(st.playMs)}.` : '');
    el.classList.remove('hidden');
  }
  renderHomeStats();
  // v4.40: fiók — belépés, névigazoló jegy, statisztika- és beállítás-szinkron
  SRV.onError = (m)=>{
    if(m && m.e === 'banned'){ showLockout(); return; }
    if(m && m.e === 'regonly'){ try{ if(room) leaveRoomAndGoHome(); }catch(e){} document.getElementById('home-warning').textContent = 'Ebbe a szobába csak regisztrált játékosok léphetnek be. Lépj be a fiókodba, és próbáld újra.'; return; }
    if(!m || m.e !== 'name-taken') return;
    // a szerver nem engedte át a bemutatkozásunkat: ez a név egy regisztrált játékosé
    try{ if(room) leaveRoomAndGoHome(); }catch(e){}
    document.getElementById('home-warning').textContent = 'Ez a név egy regisztrált játékosé. Lépj be a fiókoddal, vagy válassz másik nevet.';
  };
  Account.init({ selfId, hooks: {
    click: ()=>{ try{ sndClick(); }catch(e){} },
    onTicket: (tk)=>{ try{ SRV.setAuth(tk); }catch(e){} },
    tokenHash: ()=>SRV.tokenHash(),
    openProfile: n=>openProfile(n),
    onUserChange: ()=>{ try{ paintCreateAcctOpts(); paintWordlists(); }catch(e){} },
    inRoom: ()=>!!room,
    onStats: ()=>{ try{ renderHomeStats(); if(!document.getElementById('stats-overlay').classList.contains('hidden')){ renderStatsPage(); paintStatsLevel(); fitStatsBox(); } }catch(e){} },
    onSubCount: (n)=>{ try{ showSubCount(n); }catch(e){} }
  } });
  Account.onChange(()=>{ try{ renderHomeStats(); }catch(e){} try{ paintCreateAcctOpts(); paintWordlists(); }catch(e){} });
  // v4.49: a szerver is betartja a „csak regisztráltak” beállítást
  setInterval(()=>{ if(isHost && room && SRV.up && roomRegOnly) SRV.send({ t:'rflags', regOnly:true }); }, 5000);
  function paintCreateAcctOpts(){
    const u = Account.user;
    const box = document.getElementById('create-acct-opts'); if(!box) return;
    box.classList.toggle('hidden', !u);
    const wrap = document.getElementById('opt-owncode-wrap');
    if(wrap){ wrap.classList.toggle('hidden', !(u && u.roomCode)); document.getElementById('opt-owncode-code').textContent = (u && u.roomCode) || ''; if(u && u.roomCode && !wrap.dataset.init){ wrap.dataset.init = '1'; document.getElementById('opt-owncode').checked = true; } }
  }
  // ---- v4.49: saját szólisták a fiókban (a váróban) ----
  function paintWordlists(){
    const row = document.getElementById('wordlist-row'), sel = document.getElementById('wordlist-select');
    if(!row || !sel) return;
    const u = Account.user;
    row.classList.toggle('hidden', !u);
    if(!u) return;
    const prev = sel.value;
    sel.textContent = '';
    (u.wordlists || []).forEach((l, i)=>{ const o = document.createElement('option'); o.value = String(i); o.textContent = `${l.name} (${l.words.length} szó)`; sel.appendChild(o); });
    const o = document.createElement('option'); o.value = 'new'; o.textContent = '➕ Új lista'; sel.appendChild(o);
    if([...sel.options].some(x=>x.value === prev)) sel.value = prev;
  }
  document.getElementById('wordlist-load').addEventListener('click', ()=>{
    sndClick();
    const u = Account.user, sel = document.getElementById('wordlist-select');
    const l = u && u.wordlists && u.wordlists[Number(sel.value)];
    if(!l || !l.words.length){ askInfo('Válassz egy listát (vagy előbb ments bele szavakat).'); return; }
    const pick = l.words.slice().sort(()=>Math.random() - 0.5).slice(0, MAX_WORDS_PER_PLAYER);   // a listából véletlenszerűen, legfeljebb a szobában engedett számú
    const el = document.getElementById('lobby-words-input');
    el.value = pick.join('\n');
    el.dispatchEvent(new Event('input', { bubbles:true }));
    addSystemChatMessage(`📝 ${pick.length} szó betöltve a(z) „${l.name}” listádból.`);
  });
  document.getElementById('wordlist-save').addEventListener('click', async ()=>{
    sndClick();
    const u = Account.user; if(!u) return;
    const words = cleanCustomWords(document.getElementById('lobby-words-input').value);
    if(!words.length){ askInfo('Előbb írj be néhány szót a mezőbe.'); return; }
    const sel = document.getElementById('wordlist-select');
    const lists = (u.wordlists || []).map(l=>({ name: l.name, words: l.words.slice() }));
    let i = Number(sel.value);
    if(sel.value === 'new' || !lists[i]){
      if(lists.length >= 10){ askInfo('Legfeljebb 10 listád lehet.'); return; }
      let name = ''; try{ name = (prompt('Mi legyen a lista neve?', `Lista ${lists.length + 1}`) || '').trim(); }catch(e){ name = `Lista ${lists.length + 1}`; }
      if(!name) return;
      lists.push({ name: name.slice(0, 30), words: [] }); i = lists.length - 1;
    }
    const have = new Set(lists[i].words.map(w=>w.toLowerCase()));
    words.forEach(w=>{ if(!have.has(w.toLowerCase())){ lists[i].words.push(w); have.add(w.toLowerCase()); } });
    lists[i].words = lists[i].words.slice(0, 300);
    if(await Account.saveWordlists(lists)){ paintWordlists(); sel.value = String(i); addSystemChatMessage(`💾 Elmentve a(z) „${lists[i].name}” listádba (${lists[i].words.length} szó).`); }
    else askInfo('Nem sikerült menteni.');
  });
  // v4.50: belépett játékosnál a jegy (és a szerver felé az igazolás) megvárása, legfeljebb 4 mp-ig
  async function ensureAccountTicket(){
    try{
      await Promise.race([Account.ready, new Promise(r=>setTimeout(r, 3000))]);
      if(!Account.user) return;
      if(!Account.ticket) await Promise.race([Account.fetchTicket(), new Promise(r=>setTimeout(r, 4000))]);
      if(Account.ticket) SRV.setAuth(Account.ticket);
      await new Promise(r=>setTimeout(r, 150));   // az igazolás érjen a szerverre a belépés előtt
    }catch(e){}
  }
  // ---- v4.50: a regisztráció előnyei a vendégeknek ----
  const REG_PROMO_KEY = 'picasso-regpromo-closed';
  function paintRegPromo(){
    const box = document.getElementById('reg-promo'); if(!box) return;
    let closedAt = 0; try{ closedAt = Number(localStorage.getItem(REG_PROMO_KEY)) || 0; }catch(e){}
    const show = !Account.user && !Account.accountsOff && Date.now() - closedAt > 14 * 86400000;   // bezárva 14 napig nem jön elő
    box.classList.toggle('hidden', !show);
  }
  document.getElementById('reg-promo-close').addEventListener('click', ()=>{
    try{ localStorage.setItem(REG_PROMO_KEY, String(Date.now())); }catch(e){}
    document.getElementById('reg-promo').classList.add('hidden');
  });
  document.getElementById('reg-promo-btn').addEventListener('click', ()=>{ try{ sndClick(); }catch(e){} Account.open('register'); });
  function paintRegNudge(rows){
    const el = document.getElementById('reg-nudge'); if(!el) return;
    if(Account.user || Account.accountsOff || amSpectator){ el.classList.add('hidden'); return; }
    const me = (rows || []).find(r=>r.id === selfId);
    const won = me && rows.length > 1 && me.score === rows[0].score && me.score > 0;
    document.getElementById('reg-nudge-text').textContent = won
      ? 'Szép győzelem! Regisztrált játékosként ez felkerülne a közös ranglistára, és a havi szezonban 🏆 jelvényt is szerezhetnél.'
      : 'Regisztrálj, és az eredményeid felkerülnek a közös ranglistára, a statisztikád pedig minden eszközödön megmarad.';
    el.classList.remove('hidden');
  }
  document.getElementById('reg-nudge-btn').addEventListener('click', ()=>{ try{ sndClick(); }catch(e){} Account.open('register'); });
  Account.ready.then(paintRegPromo);
  Account.onChange(()=>{ try{ paintRegPromo(); if(Account.user) document.getElementById('reg-nudge').classList.add('hidden'); }catch(e){} });

  // ---- v4.49: profil ----
  initProfile({ serverBase: SRV.enabled ? SRV.base : '', account: Account, avatarEmoji: c=>{ try{ return avatarEmoji(c); }catch(e){ return ''; } }, avatarImg: c=>{ try{ return avatarImg(c); }catch(e){ return ''; } },
    onFollow: (on, name, pid)=>Account.follow(on, name, pid) });
  document.addEventListener('click', e=>{
    const b = e.target.closest && e.target.closest('.acct-badge.clickable[data-pname]');
    if(!b) return;
    e.preventDefault(); e.stopPropagation();
    try{ sndClick(); }catch(err){}
    openProfile(b.dataset.pname);
  }, true);
  // ---- v4.49: rajz mentése a galériába (a rajzolónak, a kör végén) ----
  let lastDrawingForGallery = null;
  function rememberDrawingForGallery(){
    try{
      const cv = document.getElementById('fd-canvas');
      if(!cv || !cv.width || !currentRound || currentRound.drawerId !== selfId) return;
      const W = Math.min(720, cv.width), H = Math.round(cv.height * W / cv.width);
      const out = document.createElement('canvas'); out.width = W; out.height = H;
      const g = out.getContext('2d'); g.fillStyle = '#ffffff'; g.fillRect(0, 0, W, H); g.drawImage(cv, 0, 0, W, H);
      let q = 0.82, img = out.toDataURL('image/webp', q);
      if(!/^data:image\/webp/.test(img)) img = out.toDataURL('image/jpeg', q);
      while(img.length > 200000 && q > 0.3){ q -= 0.15; img = out.toDataURL(/webp/.test(img) ? 'image/webp' : 'image/jpeg', q); }
      lastDrawingForGallery = { img, word: String(currentRound.word || '').slice(0, 40) };
    }catch(e){ lastDrawingForGallery = null; }
  }
  document.getElementById('btn-gallery-save').addEventListener('click', async ()=>{
    const st = document.getElementById('gallery-save-status'), b = document.getElementById('btn-gallery-save');
    if(!lastDrawingForGallery) return;
    b.disabled = true; st.textContent = 'Mentés…';
    const r = await Account.galleryAdd(lastDrawingForGallery.img, lastDrawingForGallery.word);
    st.textContent = r.ok ? (r.full ? '✅ Elmentve (a legrégebbi rajz kikerült, max. 50).' : '✅ Elmentve a galériádba!') : '⚠️ ' + r.error;
    if(!r.ok) b.disabled = false;
  });
  Account.ready.then(()=>{ try{ renderRosters(); }catch(e){} try{ if(!document.getElementById('screen-lobby').classList.contains('hidden')) renderLobbyPlayers(); }catch(e){} });
  // v4.00: közös ranglista a játékszerveren (csak ha a szerver elérhető)
  function renderRanglistaLink(){
    const wrap = document.getElementById('home-ranglista-wrap');
    if(!wrap) return;
    if(!SRV.everUp){ wrap.classList.add('hidden'); return; }
    document.getElementById('home-ranglista').href = SRV.base + '/ranglista';
    wrap.classList.remove('hidden');
  }
  renderRanglistaLink();
  // v4.29: the server may come up a moment after the page loads — show the link then
  window.addEventListener('picasso-srv-up', renderRanglistaLink);
  // v4.29: the leaderboard opens inside the game (theme-aware) instead of the server's own page
  (function setupRankDialog(){
    const ov = document.getElementById('rank-overlay');
    const body = document.getElementById('rank-body');
    let reqId = 0;
    const close = ()=>ov.classList.add('hidden');
    async function load(days){
      const my = ++reqId;
      body.innerHTML = '<p class="rank-empty">Betöltés…</p>';
      try{
        const ctrl = new AbortController(); const t = setTimeout(()=>ctrl.abort(), 8000);
        const r = await fetch(SRV.base + '/api/ranglista?napok=' + days, { cache:'no-store', signal:ctrl.signal });
        clearTimeout(t);
        if(!r.ok) throw new Error(r.status);
        const rows = await r.json();
        if(my !== reqId) return;
        if(!Array.isArray(rows) || !rows.length){
          // v4.65: üres ranglista helyett a saját eredményed látszik, hogy ne legyen üres az ablak
          const st = loadPersonalStats(), g = Number(st.games) || 0;
          if(g > 0){
            const nm = String((Account.user && Account.user.name) || myName || 'Te').slice(0, 24);
            const avg = Math.round((Number(st.points) || 0) / g);
            body.innerHTML = '<p class="rank-empty">Ebben az időszakban még nem fejeződött be legalább kétfős játék, ezért a közös lista üres. Addig itt a te eredményed:</p>'
              + '<table class="rank-table"><thead><tr><th class="rank-n">#</th><th>Név</th><th>Győzelem</th><th>Játék</th><th>Átlag</th><th class="hide-s">Legjobb</th></tr></thead><tbody>'
              + `<tr class="podium p1"><td class="rank-n">⭐</td><td>${escapeHtml(nm)}</td><td>${Number(st.wins) || 0}</td><td>${g}</td><td>${avg}</td><td class="hide-s">${Number(st.best) || 0}</td></tr></tbody></table>`;
          } else {
            body.innerHTML = '<p class="rank-empty">Még nincs befejezett játék ebben az időszakban. Hívj meg valakit egy szobába, és az első befejezett kétfős játék után itt jelenik meg a neved. ✏️</p>';
          }
          return;
        }
        const medal = i => i===0?'🥇':i===1?'🥈':i===2?'🥉':String(i+1);
        const n = v => Number.isFinite(Number(v)) ? Number(v) : 0;
        body.innerHTML = '<table class="rank-table"><thead><tr><th class="rank-n">#</th><th>Név</th><th><span class="full">Győzelem</span><span class="abbr" aria-hidden="true">Győz.</span></th><th>Játék</th><th>Átlag</th><th class="hide-s">Legjobb</th></tr></thead><tbody>'
          + rows.slice(0, 200).map((e,i)=>`<tr${i<3?` class="podium p${i+1}"`:''}><td class="rank-n">${medal(i)}</td><td>${escapeHtml(String(e.name||'').slice(0,24))}</td><td>${n(e.wins)}</td><td>${n(e.games)}</td><td>${n(e.avg)}</td><td class="hide-s">${n(e.best)}</td></tr>`).join('')
          + '</tbody></table>';
      }catch(e){
        if(my !== reqId) return;
        body.innerHTML = '<p class="rank-empty">Most nem sikerült betölteni a ranglistát. Próbáld újra kicsit később.</p>';
      }
    }
    ov.querySelectorAll('.rank-tabs .pill').forEach(btn=>btn.addEventListener('click', ()=>{
      sndClick();
      ov.querySelectorAll('.rank-tabs .pill').forEach(b=>b.classList.toggle('active', b===btn));
      load(Number(btn.dataset.days) || 0);
    }));
    document.getElementById('home-ranglista').addEventListener('click', (e)=>{
      e.preventDefault(); sndClick();
      ov.querySelectorAll('.rank-tabs .pill').forEach((b,i)=>b.classList.toggle('active', i===0));
      ov.classList.remove('hidden');
      document.getElementById('rank-close-btn').focus();
      load(0);
    });
    document.getElementById('rank-close-btn').addEventListener('click', close);
    ov.addEventListener('click', e=>{ if(e.target === ov) close(); });
    document.addEventListener('keydown', e=>{ if(e.key === 'Escape' && !ov.classList.contains('hidden')) close(); });
  })();
  (function setupPrivacyDialog(){
    const ov = document.getElementById('privacy-overlay');
    const close = ()=>ov.classList.add('hidden');
    document.getElementById('btn-open-privacy').addEventListener('click', ()=>{ sndClick(); document.getElementById('privacy-status').textContent = ''; ov.classList.remove('hidden'); document.getElementById('privacy-close-btn').focus(); });
    document.getElementById('privacy-close-btn').addEventListener('click', close);
    ov.addEventListener('click', e=>{ if(e.target === ov) close(); });
    document.addEventListener('keydown', e=>{ if(e.key === 'Escape' && !ov.classList.contains('hidden')) close(); });
    document.getElementById('privacy-clear-btn').addEventListener('click', async ()=>{
      if(!(await askConfirm('Törlöd a becenevedet, a beállításaidat, a statisztikádat, a saját szavaidat és a kapcsolódási naplót erről az eszközről?', { ok:'Törlöm' }))) return;
      try{ Object.keys(localStorage).filter(k=>k.startsWith('picasso-')).forEach(k=>localStorage.removeItem(k)); }catch(e){}
      try{ Object.keys(sessionStorage).filter(k=>k.startsWith('picasso-')).forEach(k=>sessionStorage.removeItem(k)); }catch(e){}
      connLog = [];
      renderHomeStats();
      document.getElementById('privacy-status').textContent = 'Kész. Újratöltés után tiszta lappal indul a játék.';
    });
  })();
  function renderGameEnd(rows, quiet){
    clog('J03', 'játék vége');
    gameEnded = true;
    // A late joiner seeing an already-finished game (quiet render) must not
    // wipe votes other players have already cast for a real game end.
    if(!quiet) rematchYesVotes = new Set();
    if(!quiet || !rematchDeadline) startRematchCountdown();
    showOnly(['screen-gameend']);
    paintRegNudge(rows);
    const topScore = rows.length ? rows[0].score : 0;
    const winners = rows.filter(r=>r.score===topScore);
    let teamWin = -2;   // -2: no teams, -1: draw, 0/1: the winning team
    if(teamsOn()){ const ts = teamScores(); teamWin = ts[0] === ts[1] ? -1 : (ts[0] > ts[1] ? 0 : 1); }
    document.getElementById('gameend-winner').textContent = teamWin >= 0
      ? `Győztes: ${TEAM_INFO[teamWin].emoji} ${TEAM_INFO[teamWin].name} csapat 🏆`
      : teamWin === -1 ? 'Döntetlen a két csapat között 🏆'
      : winners.length>1
      ? 'Döntetlen: '+winners.map(w=>w.name).join(' és ')+' 🏆'
      : 'Győztes: '+(winners[0]?winners[0].name:'—')+' 🏆';
    renderScoreTable('gameend-scores', rows);
    if(!quiet) recordPersonalStats(rows);
    // v4.00: közös ranglista a szerveren. v4.11: MINDEN játékos elküldi, és a
    // szerver csak akkor rögzíti, ha többen ugyanazt az eredményt küldték be
    // (egy játékos egyedül nem tud kitalált eredményt felvinni)
    if(!quiet && !amSpectator && SRV.up && room && room.viaServer && rows.length >= 2){
      SRV.send({ t:'result', rows: rows.map(r=>({ name: String(r.name || '').slice(0,40), score: Math.round(Number(r.score) || 0) })) });
    }
    renderGameStatsAwards();
    renderGallery();
    refreshRematchUI();
    if(quiet) return;   // someone who joins after the end doesn't get the fanfare
    sndFanfare();
    // v2.95: spread out over time instead of everything at once
    burstConfetti(90,-20); setTimeout(()=>burstConfetti(90,-20),900);
    const iWon = teamWin >= 0 ? teamOf(selfId) === teamWin : winners.some(w=>w.id === selfId);
    fireworkShow(iWon ? 6 : 4, 450);
    if(iWon) setTimeout(()=>burstEmoji(['🏆','👑','⭐','🥇'], 10), 400);
  }

  // =====================================================================
  // Rematch — continue in the same room with the same players, instead of
  // tearing everything down and forcing a brand new room/code.
  // =====================================================================
  let rematchMode = false;
  // peerIds that voted "yes" to another game — a "no" just leaves the room,
  // so there is nothing to track for that case. Reset whenever a fresh
  // game-end screen appears or a new game actually starts.
  let rematchYesVotes = new Set();
  // v2.64: 30 s to vote on a rematch. Whoever hasn't said yes by then is
  // out: their own device leaves the room, and everyone else counts only
  // the "yes" voters, so a silent or vanished player can't block the room.
  const REMATCH_VOTE_MS = 30000;
  let rematchDeadline = 0;
  let rematchTicker = null;
  function rematchExpired(){ return !!rematchDeadline && Date.now() >= rematchDeadline; }
  function startRematchCountdown(){
    rematchDeadline = Date.now() + REMATCH_VOTE_MS;
    clearInterval(rematchTicker);
    rematchTicker = setInterval(()=>{
      if(!gameEnded || !room){ clearInterval(rematchTicker); rematchTicker = null; return; }
      if(rematchExpired()){
        clearInterval(rematchTicker); rematchTicker = null;
        if(!rematchYesVotes.has(selfId)){
          leaveRoomAndGoHome();
          try{ askInfo('⏰ Lejárt a szavazási idő, ezért kiléptél a szobából.'); }catch(e){}
          return;
        }
      }
      refreshRematchUI();
    }, 1000);
  }

  // Keeps every rematch-related control in step with who is *actually* still
  // in the room. Called at game end and again whenever someone leaves, so the
  // "new game with the same players" buttons can't be used with nobody left.
  // Puts the "create room" screen back to its normal (non-rematch) look. The
  // same screen doubles as the rematch settings screen, and its rematch-only
  // bits (the red "everybody left" warning, the hidden sections) used to be
  // left behind when the room was abandoned, showing up again on the next
  // brand-new room.
  function resetCreateScreen(){
    rematchMode = false;
    rematchYesVotes = new Set();
    document.getElementById('room-name-section').classList.remove('hidden');
    document.getElementById('room-visibility-section').classList.remove('hidden');
    document.getElementById('maxplayers-section').classList.remove('hidden');
    document.getElementById('btn-create-room').classList.remove('hidden');
    document.getElementById('btn-rematch-start').classList.add('hidden');
    const warn = document.getElementById('rematch-warning');
    warn.textContent = '';
    warn.classList.add('hidden');
    document.getElementById('link-back-from-create').textContent = '← Vissza';
  }

  // Drives the vote-to-continue UI on the game-end screen: two buttons
  // ("yes" / "no") for every player, host included. "No" leaves right away.
  // Once everyone still in the room has said "yes", the host gets the
  // button to actually pick settings and start; everyone else just waits.
  // v3.31: a clearly visible vote panel — who said yes, how long is left
  function renderVoteStatus(allYes, expired, yesCount, total, secsLeft){
    const box = document.getElementById('vote-status');
    box.classList.remove('hidden');
    box.classList.toggle('done', allYes);
    box.classList.toggle('urgent', !allYes && secsLeft <= 10);
    document.getElementById('vote-count').textContent = allYes ? `✅ ${yesCount}/${total} igen — mehet!` : `🗳️ ${yesCount}/${total} igen`;
    document.getElementById('vote-secs').textContent = allYes ? '' : `⏱ ${secsLeft} mp`;
    const pct = allYes ? 100 : Math.max(0, Math.min(100, secsLeft / (REMATCH_VOTE_MS/1000) * 100));
    document.getElementById('vote-bar-fill').style.width = pct + '%';
    const ids = Object.keys(meta.playerNames).filter(id=>activePlayerIds.has(id) && (!expired || rematchYesVotes.has(id)));
    document.getElementById('vote-chips').innerHTML = ids.map(id=>{
      const yes = rematchYesVotes.has(id);
      return `<span class="vchip${yes ? ' yes' : ''}">${yes ? '✅' : '⏳'} ${escapeHtml(meta.playerNames[id] || 'Valaki')}${id === selfId ? ' (te)' : ''}</span>`;
    }).join('');
  }
  function refreshRematchUI(){
    if(!meta) return;
    const expired = rematchExpired();
    const secsLeft = Math.max(0, Math.ceil((rematchDeadline - Date.now())/1000));
    // after the deadline only the "yes" voters are still in the game
    const stillHere = Object.keys(meta.playerNames).filter(id=>activePlayerIds.has(id) && (!expired || rematchYesVotes.has(id))).length;
    const canRematch = stillHere >= 2;
    const restartBtn = document.getElementById('btn-restart');
    const aloneNote = document.getElementById('gameend-alone-note');
    const waitNote = document.getElementById('gameend-waiting-note');
    const voteWrap = document.getElementById('rematch-vote-buttons');
    const startBtn = document.getElementById('btn-rematch-start');
    const warn = document.getElementById('rematch-warning');
    const hostGone = !!hostPeerId && !activePlayerIds.has(hostPeerId);

    const question = document.getElementById('rematch-question');
    const leaveWrap = document.getElementById('leave-to-home-wrap');
    if(!canRematch || hostGone){
      // v3.09: nobody can play in this room any more — take it off the list
      if(isHost) withdrawMyRoom();
      // v2.82: no rematch possible → no rematch question either
      question.classList.add('hidden');
      leaveWrap.classList.remove('hidden');
      voteWrap.classList.add('hidden');
      waitNote.classList.add('hidden');
      restartBtn.classList.add('hidden');
      const [aTitle, aIco, aText] = hostGone
        ? ['A szobanyitó kilépett', '🚪', 'Ebben a szobában már nem indulhat új parti. Lépj ki, és nyissatok egy újat — a többiek a kezdőképernyőn megtalálják.']
        : (expired
          ? ['Senki nem szavazott igennel', '⏰', 'Lejárt a szavazási idő, és rajtad kívül senki nem kért új partit. Lépj ki, és hozz létre egy új szobát!']
          : ['Már csak te maradtál', '🪑', 'A többiek kiléptek, így nincs kivel új partit indítani. Lépj ki, és hozz létre egy új szobát!']);
      aloneNote.textContent = aText;
      document.getElementById('gameend-alone-title').textContent = aTitle;
      document.querySelector('#gameend-alone-card .alone-ico').textContent = aIco;
      document.getElementById('gameend-alone-card').classList.remove('hidden');
      leaveWrap.classList.add('as-primary');
      if(!canRematch && rematchMode){
        // this warning lives on the rematch settings screen: only show it there
        warn.textContent = 'Időközben mindenki más kilépett a szobából — nincs kivel folytatni. Lépj vissza, vagy hozz létre egy új szobát.';
        warn.classList.remove('hidden');
      } else {
        warn.textContent = '';
        warn.classList.add('hidden');
      }
      startBtn.disabled = true;
      document.getElementById('vote-status').classList.add('hidden');
      return;
    }
    document.getElementById('gameend-alone-card').classList.add('hidden');
    leaveWrap.classList.remove('as-primary');
    warn.classList.add('hidden');
    startBtn.disabled = false;

    // A vote from someone who has since left no longer counts.
    const yesCount = [...rematchYesVotes].filter(id=>activePlayerIds.has(id)).length;
    const allYes = expired || yesCount >= stillHere;
    const iVoted = rematchYesVotes.has(selfId);

    voteWrap.classList.toggle('hidden', iVoted || allYes);
    // v2.82: the question only while it can still be answered; the extra
    // "leave" link only when the "Nem, kilépek" button isn't already there
    question.classList.toggle('hidden', iVoted || allYes);
    leaveWrap.classList.toggle('hidden', !(iVoted || allYes));
    renderVoteStatus(allYes, expired, yesCount, stillHere, secsLeft);
    waitNote.classList.remove('hidden');
    waitNote.textContent = allYes
      ? (isHost ? '✅ Mindenki igent mondott — indítsd az új partit!' : '✅ Mindenki igent mondott — várd meg, míg a szobanyitó elindítja az új partit!')
      : (iVoted ? `⏳ Igent mondtál — várunk a többiekre (${yesCount}/${stillHere}) · még ${secsLeft} mp` : `${yesCount}/${stillHere} játékos mondott eddig igent · még ${secsLeft} mp a szavazásra`);
    restartBtn.classList.toggle('hidden', !(isHost && allYes));
  }

  document.getElementById('btn-rematch-yes').addEventListener('click', ()=>{
    sndClick();
    rematchYesVotes.add(selfId);
    try{ if(rematchVoteAction) rematchVoteAction.send({ vote:'yes' }); }catch(e){}
    refreshRematchUI();
  });
  document.getElementById('btn-rematch-no').addEventListener('click', ()=>{
    // "No" isn't a vote to broadcast — leaving IS the answer, and everyone
    // else already learns about it the same way they learn about any exit.
    leaveRoomAndGoHome();
  });

  function leaveRoomAndGoHome(){
    if(practice){ stopPractice(); return; }
    try{ sessionStorage.removeItem(REJOIN_KEY); }catch(e){}   // v4.33: a deliberate leave (or a kick) is not offered back
    try{ flushPlayTime(); }catch(e){}
    if(isHost) withdrawMyRoom();
    // Everything that could still fire for the room being left is
    // invalidated in one go (delayed handoffs, a pending game-end screen, a
    // recorder that is still finishing, re-sends).
    roomGeneration++;
    accountNames.clear(); nameApproved.clear(); namePending.clear(); accountUids.clear(); kickRequests.clear(); sentKickReqs.clear();
    document.querySelectorAll('.kickreq-toast').forEach(el=>el.remove());
    verifiedPeers.clear(); pendingVerify.clear(); noTokenSince.clear(); kickedPeers.clear(); banHostKey = ''; banToken = ''; localKickedDevs.clear();
    for(const k of Object.keys(peerDev)) delete peerDev[k];
    // Tell the others we're leaving on purpose so they update right away
    // (otherwise they'd only notice after the disconnect grace period).
    // The actual leave is delayed a moment so the message gets out first.
    stopTicker();
    stopAfkWatch();
    document.getElementById('ingame-menu-overlay').classList.add('hidden');
    stopRecording(true);
    ['btn-prep-reveal','btn-prep-start','btn-next-round-mine'].forEach(id=>disarmAutoPress(document.getElementById(id)));
    document.getElementById('chat-messages').innerHTML = '';
    resetChatState();
    typingPeers.clear(); renderTypingIndicator();
    chatUnread = 0; updateChatBadge();
    iAmTyping = false;
    clearTimeout(typingStopTimer);
    const leavingRoom = room;
    try{ if(byeAction && leavingRoom) byeAction.send({}); }catch(e){}
    // deliberately NOT generation-guarded: this must always run
    setTimeout(()=>{ try{ if(leavingRoom && typeof leavingRoom.leave === 'function') leavingRoom.leave(); }catch(e){} }, 300);
    room = null;
    clearRoomActions();
    gameEnded = false; statsRecordedThisGame = false;
    hostPeerId = null;
    meta = null;
    currentRound = null;
    lateJoinApplied = false;
    pendingLateSnapshot = null;
    latestStrokes = []; lastHintMask = null; lateElapsedMs = 0;
    lastWatchStrokes = [];
    watchCtx = null;
    fdCtx = null;
    fdStrokes = []; fdCurrentStroke = null; fdDrawing = false; fdPointerId = null; fdStrokesDirty = false;
    scores = {};
    activePlayerIds = new Set();
    processedResultRounds = new Set();
    showingRoundEnd = false;
    revealedWords = []; doneWords = []; offeredKeySet = new Set();
    gameStats = newGameStats();
    galleryItems = [];
    hintRevealedCount = 0;
    joinOrderIds = [];
    lobbyPlayers = {};
    spectators = {}; amSpectator = false; document.body.classList.remove('is-spectator');
    awayPeers.clear();
    rematchYesVotes = new Set();
    rematchDeadline = 0; clearInterval(rematchTicker); rematchTicker = null;
    roomCode = '';
    currentRoomName = '';
    isHost = false;
    resetCreateScreen();
    document.getElementById('handoff-notice').classList.add('hidden');
    document.getElementById('lobby-notify').classList.add('hidden');
    document.getElementById('chat-toggle-btn').classList.add('hidden');
    document.getElementById('chat-panel').classList.add('hidden');
    document.getElementById('reaction-toggle-btn').classList.add('hidden');
    document.getElementById('reaction-picker').classList.add('hidden');
    document.getElementById('chat-unread-badge').classList.add('hidden');
    showOnly(['screen-home']);
  }

  document.getElementById('btn-restart').addEventListener('click', ()=>{
    sndClick();
    rematchMode = true;
    document.getElementById('room-name-section').classList.add('hidden');
    document.getElementById('room-visibility-section').classList.add('hidden');
    document.getElementById('maxplayers-section').classList.add('hidden');
    document.getElementById('btn-create-room').classList.add('hidden');
    document.getElementById('btn-rematch-start').classList.remove('hidden');
    document.getElementById('rematch-warning').classList.add('hidden');
    document.getElementById('link-back-from-create').textContent = '← Vissza az eredményhez';
    showOnly(['screen-create']);
    refreshRematchUI();
  });

  document.getElementById('btn-rematch-start').addEventListener('click', ()=>{
    if(!isHost || !meta || !settingsAction) return;
    // only those who voted yes carry over (non-voters are out after 30 s)
    const ids = Object.keys(meta.playerNames).filter(id=>activePlayerIds.has(id) && rematchYesVotes.has(id));
    const warn = document.getElementById('rematch-warning');
    if(ids.length < 2){
      sndWrong();
      warn.textContent = 'Már csak te maradtál a szobában — nincs kivel folytatni. Lépj vissza, vagy hozz létre egy új szobát.';
      warn.classList.remove('hidden');
      return;
    }
    warn.classList.add('hidden');
    sndWhoosh();
    settings.teams = settings.teamMode ? dealTeams(ids, id=>meta.playerNames[id]) : {};
    const turnOrder = buildTurnOrder(ids);
    // Only the players who are still here carry over — anyone who left in the
    // meantime must not come back as a "ghost" player.
    const playerNames = {}; ids.forEach(id=>{ playerNames[id] = meta.playerNames[id]; });
    // v3.25: the words of those who stay (authors keep their own ids)
    // v3.56: …but not the ones already drawn in the game that just ended —
    // those used to come back in every rematch (and were always offered,
    // since an own word is always among the choices)
    const drawnKeys = new Set((revealedWords || []).map(squash));
    settings.customWords = (Array.isArray(settings.customWords) ? settings.customWords : [])
      .map(e=>isPlainObject(e) ? { w:e.w, by:(e.by || []).filter(id=>ids.includes(id)) } : null)
      .filter(e=>e && e.by.length && !drawnKeys.has(squash(e.w)));
    const payload = { settings, started:true, turnOrder, playerNames };
    settingsAction.send(payload);
    applyMeta(payload);
  });

  document.getElementById('link-back-from-create').addEventListener('click', (e)=>{
    e.preventDefault();
    sndClick();
    if(rematchMode){
      resetCreateScreen();
      showOnly(['screen-gameend']);
    } else {
      showOnly(['screen-home']);
    }
  });
  document.getElementById('link-back-from-join').addEventListener('click', (e)=>{
    e.preventDefault();
    sndClick();
    setJoinScreenMode(null);
    showOnly(['screen-home']);
  });
  document.getElementById('link-leave-lobby').addEventListener('click', (e)=>{
    e.preventDefault();
    sndClick();
    leaveRoomAndGoHome();
  });
  // Shared "leave the room" control, available throughout active gameplay
  // (watch screen, drawing screen, round-end) — not just the lobby/gameend
  // screens — so there's always a way out mid-game.
  document.querySelectorAll('.leave-game-link').forEach(el=>{
    el.addEventListener('click', async (e)=>{
      e.preventDefault();
      if(!(await askConfirm('Biztosan elhagyod a szobát? Ez megszakítja a játékot számodra.', { ok:'Kilépek' }))) return;
      sndClick();
      leaveRoomAndGoHome();
    });
  });
  document.getElementById('btn-copy-invite').addEventListener('click', async ()=>{
    sndClick();
    const btn = document.getElementById('btn-copy-invite');
    const baseUrl = `${location.origin}${location.pathname}`;
    const text = roomIsPublic
      ? `Gyere, csatlakozz a(z) "${currentRoomName}" nevű PIC-ASS-O szobához!\nNyisd meg: ${baseUrl}\nA nyilvános szobák listájában keresd a(z) "${currentRoomName}" nevű szobát — kód nem kell hozzá.`
      : `Gyere, csatlakozz a(z) "${currentRoomName}" PIC-ASS-O partihoz!\n${baseUrl}?join=${roomCode}`;
    try{
      await navigator.clipboard.writeText(text);
      const original = btn.textContent;
      btn.textContent = '✅ Link másolva!';
      setTimeout(()=>{ btn.textContent = original; }, 1800);
    }catch(e){
      alert(text);
    }
  });
  document.getElementById('link-leave-to-home').addEventListener('click', (e)=>{
    e.preventDefault();
    sndClick();
    leaveRoomAndGoHome();
  });



  // =====================================================================
  // Theme / skin picker
  // =====================================================================
  function loadSavedTheme(){
    try{ return localStorage.getItem('picasso-theme') || 'graphite'; }catch(e){ return 'graphite'; }
  }
  function applyTheme(themeName){
    if(themeName === 'forest') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', themeName);
    // v3.51: the phone's status bar matches the theme (white on a white board)
    try{
      requestAnimationFrame(()=>{
        const c = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
        const m = document.querySelector('meta[name="theme-color"]'); if(m && c) m.setAttribute('content', c);
      });
    }catch(e){}
    document.querySelectorAll('.theme-swatch-btn').forEach(b=>{
      b.classList.toggle('active', b.dataset.theme === themeName);
    });
  }
  applyTheme(loadSavedTheme());
  document.getElementById('theme-toggle-btn').addEventListener('click', (e)=>{
    e.stopPropagation();
    sndClick();
    document.getElementById('theme-picker').classList.toggle('hidden');
  });
  document.querySelectorAll('.theme-swatch-btn').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      sndClick();
      const themeName = btn.dataset.theme;
      applyTheme(themeName);
      // v4.29: picking a light theme only makes sense with dark mode off
      try{ if((themeName === 'whiteboard' || themeName === 'cream') && darkMode) toggleDarkMode(); }catch(e){}
      try{ localStorage.setItem('picasso-theme', themeName); }catch(e){}
      document.getElementById('theme-picker').classList.add('hidden');
    });
  });
  document.addEventListener('click', (e)=>{
    const picker = document.getElementById('theme-picker');
    if(!picker.classList.contains('hidden') && !picker.contains(e.target) && e.target.id !== 'theme-toggle-btn'){
      picker.classList.add('hidden');
    }
  });

  // =====================================================================
  // In-game menu — the "Menü" button on the drawing/watching top bar.
  // Bundles Passz (drawer only), the dark-canvas toggle, sound toggles and
  // leaving the room, so the top bar itself can stay to one compact row.
  // =====================================================================
  function updateMenuButtonsState(){
    document.getElementById('menu-btn-darkmode').textContent =
      darkMode ? '☀️ Sötét mód: BE' : '🌙 Sötét mód: KI';
    const homeBtn = document.getElementById('darkmode-toggle-btn');
    if(homeBtn) homeBtn.textContent = darkMode ? '☀️' : '🌙';
  }
  function applyDarkMode(){
    document.documentElement.classList.toggle('dark-mode', darkMode);
    refreshSwatchColors();
    if(!document.getElementById('screen-fulldraw').classList.contains('hidden')) fdRedrawAll();
    if(!document.getElementById('screen-watch').classList.contains('hidden')) watchRedraw(lastWatchStrokes);
    updateMenuButtonsState();
  }
  function toggleDarkMode(){
    darkMode = !darkMode;
    try{ localStorage.setItem('picasso-dark-mode', darkMode ? '1' : '0'); }catch(e){}
    applyDarkMode();
  }
  document.getElementById('darkmode-toggle-btn').addEventListener('click', ()=>{ sndClick(); toggleDarkMode(); });
  // var (not let): showOnly() reads it at start-up, before this line runs
  var settingsOnlyMenu = false;
  function openSettingsMenu(){
    settingsOnlyMenu = true;
    { const nb = document.getElementById('menu-btn-practice-next'); if(nb) nb.classList.add('hidden'); }
    document.getElementById('btn-fd-giveup').classList.add('hidden');
    document.getElementById('menu-btn-leave').classList.add('hidden');
    updateMenuButtonsState();
    renderVolumeControls();
    sndClick();
    document.getElementById('ingame-menu-overlay').classList.remove('hidden');
  }
  document.getElementById('settings-fab').addEventListener('click', openSettingsMenu);
  function openIngameMenu(){
    settingsOnlyMenu = false;
    { const nb = document.getElementById('menu-btn-practice-next'); if(nb) nb.classList.toggle('hidden', !practice); }
    document.getElementById('menu-btn-leave').classList.remove('hidden');
    const isDrawing = !document.getElementById('screen-fulldraw').classList.contains('hidden')
      && currentRound && currentRound.drawerId === selfId
      && !processedResultRounds.has(roundKey(currentRound));
    // v2.55: the pass button is gone — the drawer chooses from three words instead
    document.getElementById('btn-fd-giveup').classList.add('hidden');
    updateMenuButtonsState();
    sndClick();
    document.getElementById('ingame-menu-overlay').classList.remove('hidden');
  }
  function closeIngameMenu(){
    settingsOnlyMenu = false;
    document.getElementById('ingame-menu-overlay').classList.add('hidden');
  }
  document.querySelectorAll('.menu-open-btn').forEach(btn=>btn.addEventListener('click', openIngameMenu));
  document.getElementById('menu-close-btn').addEventListener('click', ()=>{ sndClick(); closeIngameMenu(); });
  document.getElementById('ingame-menu-overlay').addEventListener('click', (e)=>{
    if(e.target.id === 'ingame-menu-overlay') closeIngameMenu();
  });
  document.getElementById('btn-fd-giveup').addEventListener('click', closeIngameMenu);
  document.getElementById('menu-btn-darkmode').addEventListener('click', ()=>{
    sndClick();
    toggleDarkMode();
  });
  applyDarkMode();

  // =====================================================================
  // Version history / release notes — every change to the game gets a new
  // entry here. Click the version number in the footer to browse it.
  // =====================================================================
  try{ ['picasso-solo','picasso-qd-cfg','picasso-qd-dtype'].forEach(k=>localStorage.removeItem(k)); }catch(e){}   // v3.80: leftovers of the removed single-player mode
  // v4.30: the release notes live in js/changelog.js and are loaded only when opened
  // (keep APP_VERSION equal to its first entry — tests/rules.test.mjs checks it)

  // =====================================================================
  // Feedback — sent to a Netlify Forms form ("picasso-feedback"). The hidden
  // form near the end of the HTML is what makes Netlify create it at deploy
  // time; nothing is stored in this page, and the entries are only readable
  // by the site owner (Netlify dashboard, or the admin panel with a token).
  // =====================================================================
  const FEEDBACK_FORM = 'picasso-feedback';
  const FEEDBACK_TYPES = {
    bug:      { label:'🐞 Hiba' },
    feature:  { label:'💡 Funkciókérés' },
    feedback: { label:'👍 Vélemény' },
    other:    { label:'✏️ Egyéb' }
  };
  let feedbackType = 'bug';
  let feedbackSending = false;
  let feedbackLastSentAt = 0;

  function feedbackStatus(text, ok){
    const el = document.getElementById('feedback-status');
    el.textContent = text;
    el.classList.toggle('fb-ok', !!ok);
  }
  function openFeedback(){
    sndClick();
    const nameEl = document.getElementById('feedback-name');
    if(!nameEl.value.trim()){
      const homeName = document.getElementById('home-name');
      nameEl.value = (myName || (homeName && homeName.value) || '').trim().slice(0,40);
    }
    feedbackStatus('', false);
    document.getElementById('feedback-overlay').classList.remove('hidden');
    setTimeout(()=>{ try{ document.getElementById('feedback-message').focus(); }catch(e){} }, 60);
  }
  function closeFeedback(){
    document.getElementById('feedback-overlay').classList.add('hidden');
  }
  document.getElementById('btn-open-feedback').addEventListener('click', openFeedback);
  document.getElementById('feedback-close-btn').addEventListener('click', ()=>{ sndClick(); closeFeedback(); });
  document.querySelectorAll('#feedback-type-row .pill').forEach(btn=>{
    btn.addEventListener('click', ()=>{
      sndClick();
      feedbackType = btn.dataset.ftype;
      document.querySelectorAll('#feedback-type-row .pill').forEach(b=>b.classList.toggle('active', b===btn));
    });
  });
  document.getElementById('feedback-message').addEventListener('input', (e)=>{
    document.getElementById('feedback-count').textContent = e.target.value.length;
  });

  function feedbackDeviceInfo(){
    const parts = [
      `PIC-ASS-O v${APP_VERSION}`,
      navigator.userAgent,
      `ablak ${window.innerWidth}x${window.innerHeight} @${window.devicePixelRatio || 1}x`,
      `téma ${document.documentElement.getAttribute('data-theme') || 'forest'}`
    ];
    return parts.join(' | ').slice(0,400);
  }

  async function sendFeedback(){
    if(feedbackSending) return;
    const msgEl = document.getElementById('feedback-message');
    const message = msgEl.value.trim();
    if(message.length < 5){ feedbackStatus('Írj legalább néhány szót, hogy értsük, miről van szó.', false); msgEl.focus(); return; }
    const wait = 20000 - (Date.now() - feedbackLastSentAt);
    if(wait > 0){ feedbackStatus(`Az előző visszajelzésedet épp most küldted — kérlek várj még ${Math.ceil(wait/1000)} másodpercet.`, false); return; }
    feedbackSending = true;
    const btn = document.getElementById('feedback-send-btn');
    btn.disabled = true;
    feedbackStatus('Küldés…', true);
    const body = new URLSearchParams({
      'form-name': FEEDBACK_FORM,
      'bot-field': '',
      type: feedbackType,
      message,
      name: document.getElementById('feedback-name').value.trim().slice(0,40),
      contact: document.getElementById('feedback-contact').value.trim().slice(0,80),
      version: 'v' + APP_VERSION,
      device: document.getElementById('feedback-include-device').checked ? feedbackDeviceInfo() : ''
    }).toString();
    try{
      const post = (url)=>fetch(url, {
        method: 'POST',
        headers: { 'Content-Type':'application/x-www-form-urlencoded' },
        body
      });
      let res = await post('/');
      // A deployment inside a subdirectory answers 404/405 on "/" — try the
      // page's own path before giving up.
      if((res.status === 404 || res.status === 405) && location.pathname !== '/'){
        res = await post(location.pathname);
      }
      if(!res.ok) throw new Error('HTTP ' + res.status);
      feedbackLastSentAt = Date.now();
      msgEl.value = '';
      document.getElementById('feedback-count').textContent = '0';
      feedbackStatus('Köszönjük! A visszajelzésed megérkezett. 🎉', true);
      sndCorrect();
      setTimeout(()=>{ if(!document.getElementById('feedback-overlay').classList.contains('hidden')) closeFeedback(); }, 1800);
    }catch(e){
      // the text stays in the box, so nothing is lost
      feedbackStatus('Most nem sikerült elküldeni (' + (e && e.message ? e.message : 'hálózati hiba') + '). Az üzeneted itt maradt — próbáld meg újra egy kicsit később. Ha nem a Netlify-ra kitelepített oldalt használod, ez a funkció nem érhető el.', false);
    }finally{
      feedbackSending = false;
      btn.disabled = false;
    }
  }
  document.getElementById('feedback-send-btn').addEventListener('click', sendFeedback);

  // ---- admin: read the feedback through the Netlify API ----
  function adminFbStatus(text, kind){
    const el = document.getElementById('admin-fb-status');
    el.textContent = text;
    el.style.color = kind === 'ok' ? 'var(--green)' : (kind === 'info' ? 'var(--chalk-dim)' : 'var(--red)');
  }
  // v3.44: Netlify no longer answers the account-wide /forms list (HTTP 404),
  // so the forms are looked up through the site this page is served from.
  let netlifySiteCache = null;
  async function netlifyFindForms(formName, token){
    if(!netlifySiteCache || netlifySiteCache.token !== token){
      const sites = [];
      for(let page = 1; page <= 5; page++){
        const b = await netlifyApi(`/sites?filter=all&per_page=100&page=${page}`, token);
        if(!Array.isArray(b) || !b.length) break;
        sites.push(...b);
        if(b.length < 100) break;
      }
      const host = location.hostname.toLowerCase();
      const hostOf = u=>{ try{ return new URL(u).hostname.toLowerCase(); }catch(e){ return String(u||'').toLowerCase(); } };
      const matches = site=>[site.url, site.ssl_url, site.admin_url && null, site.custom_domain, ...(site.domain_aliases||[])]
        .filter(Boolean).map(hostOf).some(h=>h === host || (site.name && host === site.name.toLowerCase() + '.netlify.app') || host.endsWith('--' + h));
      const here = sites.filter(matches);
      netlifySiteCache = { token, ordered: here.concat(sites.filter(x=>!here.includes(x))) };
    }
    for(const site of netlifySiteCache.ordered.slice(0, 25)){
      let forms = [];
      try{ forms = await netlifyApi(`/sites/${encodeURIComponent(site.id)}/forms`, token); }catch(e){ continue; }
      const f = (Array.isArray(forms) ? forms : []).filter(x=>x && x.name === formName);
      if(f.length) return f;
    }
    return [];
  }
  async function netlifyApi(path, token, opts){
    // v4.19: through the server, which holds the Netlify token
    const res = await adminCall({ action:'nf', method: (opts && opts.method) || 'GET', path });
    if(res.status === 503){ const j = await res.json().catch(()=>({})); throw new Error(j.error || 'A szerveren nincs beállítva a Netlify token.'); }
    if(res.status === 403) throw new Error('A tokennek nincs joga ehhez (403).');
    if(!res.ok) throw new Error('A Netlify hibát jelzett (HTTP ' + res.status + ').');
    return res.status === 204 ? null : res.json();
  }
  function formatFbDate(iso){
    const d = new Date(iso);
    if(isNaN(d.getTime())) return '';
    return d.toLocaleString('hu-HU', { year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit' });
  }
  function renderAdminFeedback(items, token){
    const list = document.getElementById('admin-fb-list');
    document.getElementById('admin-fb-count').textContent = items.length ? `(${items.length})` : '';
    if(items.length === 0){
      list.innerHTML = '<p class="center-note">Még nem érkezett visszajelzés.</p>';
      return;
    }
    list.innerHTML = items.map(it=>{
      const d = it.data || {};
      const t = FEEDBACK_TYPES[d.type] ? d.type : 'other';
      const who = [d.name, d.contact].filter(Boolean).map(x=>escapeHtml(x)).join(' · ');
      return `<div class="fb-item t-${t}" data-id="${escapeHtml(it.id)}">
        <div class="fb-head">
          <span class="fb-type">${FEEDBACK_TYPES[t].label}</span>
          <span>${escapeHtml(formatFbDate(it.created_at))}</span>
          <span>${who}</span>
          <span class="fb-spacer"></span>
          <button class="ghost small fb-del" title="Törlés">🗑️</button>
        </div>
        <div class="fb-msg">${escapeHtml(d.message || it.body || '')}</div>
        <div class="fb-meta">${escapeHtml(d.version || '')}${d.device ? ' · ' + escapeHtml(d.device) : ''}</div>
      </div>`;
    }).join('');
    list.querySelectorAll('.fb-del').forEach(btn=>{
      btn.addEventListener('click', async ()=>{
        const item = btn.closest('.fb-item');
        if(!confirm('Biztosan törlöd ezt a visszajelzést? (A Netlify-ból is törlődik.)')) return;
        try{
          await netlifyApi('/submissions/' + encodeURIComponent(item.dataset.id), token, { method:'DELETE' });
          item.remove();
          const left = list.querySelectorAll('.fb-item').length;
          document.getElementById('admin-fb-count').textContent = left ? `(${left})` : '';
          if(left === 0) list.innerHTML = '<p class="center-note">Nincs több visszajelzés.</p>';
        }catch(e){ adminFbStatus('Nem sikerült törölni: ' + e.message, 'err'); }
      });
    });
  }
  async function loadAdminFeedback(){
    const token = adminSessionToken();
    if(!token){ adminFbStatus('Ehhez a szerveres belépés kell — töltsd be az oldalt a Netlify-ról, és lépj be újra.', 'err'); return; }
    adminTokenSet('netlify', token);
    const btn = document.getElementById('admin-fb-load');
    btn.disabled = true;
    adminFbStatus('Betöltés…', 'info');
    try{
      const mine = await netlifyFindForms(FEEDBACK_FORM, token);
      if(mine.length === 0){
        adminFbStatus('Nem találom a "' + FEEDBACK_FORM + '" űrlapot a Netlify fiókodban. Töltsd fel újra az oldalt Netlify-ra, és küldj egy próba-visszajelzést; a Netlify-nál a Forms (űrlapfelismerés) legyen bekapcsolva.', 'err');
        document.getElementById('admin-fb-list').innerHTML = '';
        return;
      }
      // more than one site with this form: prefer the one this page is served from
      mine.sort((a,b)=>{
        const ha = String(a.url || '').includes(location.hostname) ? 1 : 0;
        const hb = String(b.url || '').includes(location.hostname) ? 1 : 0;
        return (hb - ha) || String(b.last_submission_at || '').localeCompare(String(a.last_submission_at || ''));
      });
      const form = mine[0];
      let all = [];
      for(let page=1; page<=5; page++){
        const batch = await netlifyApi(`/forms/${encodeURIComponent(form.id)}/submissions?per_page=100&page=${page}`, token);
        if(!Array.isArray(batch) || batch.length === 0) break;
        all = all.concat(batch);
        if(batch.length < 100) break;
      }
      all.sort((a,b)=> String(b.created_at || '').localeCompare(String(a.created_at || '')));
      renderAdminFeedback(all, token);
      adminFbStatus(all.length ? `${all.length} visszajelzés betöltve.` : '', 'ok');
    }catch(e){
      const network = (e instanceof TypeError);
      adminFbStatus(network
        ? 'A böngésző nem érte el a Netlify-t (hálózati hiba, vagy a Netlify nem engedi a közvetlen olvasást). A visszajelzéseket ettől még megtalálod: app.netlify.com → az oldalad → Forms → ' + FEEDBACK_FORM + '.'
        : e.message, 'err');
    }finally{
      btn.disabled = false;
    }
  }
  document.getElementById('admin-fb-load').addEventListener('click', loadAdminFeedback);
  // =====================================================================
  // v3.27: reporting a broken / meaningless word at the end of a round.
  // One tap marks it; the report goes out once at least half of the players
  // in the game marked the same word. Only one device sends it (the marker
  // with the smallest id), so it arrives once. Own (custom) words are not
  // reportable — they are not in the shared list.
  // =====================================================================
  const WORDREPORT_FORM = 'picasso-wordreport';
  let wflagAction = null;
  const wordFlags = {};          // roundKey|word -> { word, tier, ids:Set, sent:bool } — this game only
  let reportableRound = null;    // { rk, word, tier } of the result on screen
  // v3.36: at least 2 marks (so with 2 players both have to mark it), and with
  // more players at least half of them
  function flagThreshold(){ const n = Math.max(2, activePlayerIds.size); return Math.max(2, Math.ceil(n / 2)); }
  function renderReportUi(){
    const box = document.getElementById('roundend-report');
    if(!reportableRound){ box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    const f = wordFlags[reportableRound.rk] || { ids:new Set(), sent:false };
    const mine = f.ids.has(selfId), need = flagThreshold();
    const btn = document.getElementById('btn-report-word');
    btn.setAttribute('aria-pressed', mine ? 'true' : 'false');
    btn.textContent = f.sent ? '🚩 Elküldve' : (mine ? '↩️ Jelölés visszavonása' : '🚩 Hibás vagy értelmetlen szó');
    btn.disabled = !!f.sent;
    document.getElementById('report-status').textContent = f.sent
      ? '📨 Elküldve az adminnak (ezt már nem lehet visszavonni). Köszönjük!'
      : (mine ? `Megjelölted · ${f.ids.size} / ${need} jelölés — még visszavonhatod` : `${f.ids.size} / ${need} jelölés`);
    try{ renderRecapReportUi(); }catch(e){}
  }
  function setupReportFor(rk, word, tier){
    // v3.61: the key also contains the word, and the marks are cleared at
    // every new game — "0:<same drawer>" repeats in every game, and an old
    // mark showed up as "Megjelölted" on a word you never marked
    if(word) rk = rk + '|' + squash(word);
    reportableRound = (word && tier !== 'sajat') ? { rk, word: String(word).slice(0,60), tier } : null;
    if(reportableRound && (!wordFlags[rk] || squash(wordFlags[rk].word) !== squash(reportableRound.word))) wordFlags[rk] = { word: reportableRound.word, tier, ids:new Set(), sent:false };
    renderReportUi();
  }
  async function submitWordReport(f){
    const body = new URLSearchParams({ 'form-name': WORDREPORT_FORM, 'bot-field':'', word: f.word, tier: f.tier,
      votes: String(f.ids.size), players: String(activePlayerIds.size), version: 'v' + APP_VERSION }).toString();
    const post = url=>fetch(url, { method:'POST', headers:{ 'Content-Type':'application/x-www-form-urlencoded' }, body });
    try{
      let res = await post('/');
      if((res.status === 404 || res.status === 405) && location.pathname !== '/') res = await post(location.pathname);
      clog('W01', `szóbejelentés elküldve: ${f.word} (HTTP ${res.status})`);
    }catch(e){ clog('W02', 'szóbejelentés nem ment el: ' + (e && e.message)); }
  }
  async function holdWordGlobally(f){
    try{
      // v4.12: through the game server, which counts the votes of the room itself
      if(!(SRV.up && room && room.viaServer)){ clog('W03', `szó csak ezen az eszközön felfüggesztve (nem szerveres szoba): ${f.word}`); return; }
      SRV.send({ t:'wordrep', k:'block', w: String(f.word).slice(0,60) });
      clog('W03', `szó felfüggesztésének jelzése elküldve a szervernek: ${f.word}`);
    }catch(e){ clog('W04', 'a szó felfüggesztése nem ment el: ' + (e && e.message)); }
  }
  async function releaseHeldWord(word, token){
    const r = await fetch(WORDBLOCK_URL, { method:'POST', headers:{ 'Content-Type':'application/json', 'x-admin-session': token },
      body: JSON.stringify({ action:'release', word }) });
    if(!r.ok) throw new Error('A felfüggesztés feloldása nem sikerült (HTTP ' + r.status + ').');
    heldWordKeys.delete(squash(word));
  }
  function checkWordFlag(rk){
    const f = wordFlags[rk];
    if(!f || f.sent || f.ids.size < flagThreshold()) return;
    f.sent = true;
    heldWordKeys.add(squash(f.word));   // never offered again on this device, right away
    const sender = [...f.ids].sort()[0];
    if(sender === selfId) submitWordReport(f);
    // v4.11: every player who marked the word sends their OWN vote; the server
    // counts different devices instead of believing a vote count
    if(f.ids.has(selfId)) holdWordGlobally(f);
    if(reportableRound && reportableRound.rk === rk) renderReportUi();
  }
  function applyWordFlag(rk, word, on, pid){
    const f = wordFlags[rk];
    if(!f || squash(f.word) !== squash(word)) return;   // only the word this device saw
    if(f.sent) return;
    if(on) f.ids.add(pid); else f.ids.delete(pid);
    if(reportableRound && reportableRound.rk === rk) renderReportUi();
    try{ renderRecapReportUi(); }catch(e){}
    checkWordFlag(rk);
  }
  function toggleWordFlag(rr){
    if(!rr) return;
    const { rk, word } = rr;
    if(!wordFlags[rk]) wordFlags[rk] = { word, tier: rr.tier, ids:new Set(), sent:false };
    if(wordFlags[rk].sent){ renderReportUi(); renderRecapReportUi(); return; }
    const on = !wordFlags[rk].ids.has(selfId);
    sndClick();
    if(wflagAction){ try{ wflagAction.send({ r: rk, w: word, on }); }catch(e){} }
    applyWordFlag(rk, word, on, selfId);
    renderRecapReportUi();
  }
  function renderRecapReportUi(){
    const btn = document.getElementById('btn-report-word-recap');
    if(!btn || !lastRoundRecap || !lastRoundRecap.report) return;
    const f = wordFlags[lastRoundRecap.report.rk] || { ids:new Set(), sent:false };
    const mine = f.ids.has(selfId);
    btn.setAttribute('aria-pressed', mine ? 'true' : 'false');
    btn.textContent = f.sent ? '🚩 Elküldve' : (mine ? '↩️ Jelölés visszavonása' : '🚩 Hibás vagy értelmetlen szó');
    btn.disabled = !!f.sent;
    document.getElementById('report-status-recap').textContent = f.sent ? 'Már elküldve az adminnak — ezt nem lehet visszavonni.' : `${f.ids.size} / ${flagThreshold()} jelölés`;
  }
  document.getElementById('btn-report-word').addEventListener('click', ()=>toggleWordFlag(reportableRound));
  function handleWflagMessage(data, peerId){
    if(!isPlainObject(data) || !meta || !meta.playerNames[peerId]) return;
    const rk = cleanText(data.r, 40), w = cleanText(data.w, 60);
    if(!rk || !w) return;
    applyWordFlag(rk, w, data.on === true, peerId);
  }

  // ---- admin: the reported words ----
  async function adminUsedEverRefresh(){
    try{
      const r = await fetch(WORDUSED_URL, { cache:'no-store' }); const d = r.ok ? await r.json() : null;
      const total = WORDS.length;
      document.getElementById('admin-ue-count').textContent = d ? `(${d.n || 0} / ${total})` : '(nem elérhető)';
    }catch(e){ document.getElementById('admin-ue-count').textContent = '(nem elérhető)'; }
  }
  document.getElementById('admin-ue-reset').addEventListener('click', async ()=>{
    const st = document.getElementById('admin-ue-status');
    const token = adminSessionToken();
    if(!token){ st.textContent = 'Ehhez a szerveres belépés kell — lépj be újra.'; st.style.color = 'var(--red)'; return; }
    if(!confirm('Biztosan nullázod a már lerajzolt szavak listáját? Ezután minden szó újra előkerülhet.')) return;
    try{
      const r = await fetch(WORDUSED_URL, { method:'POST', headers:{ 'Content-Type':'application/json', 'x-admin-session': token }, body: JSON.stringify({ action:'reset' }) });
      if(!r.ok) throw new Error('HTTP ' + r.status);
      usedEverKeys.clear();
      st.textContent = 'Nullázva — minden szó újra friss.'; st.style.color = 'var(--green)';
    }catch(e){ st.textContent = 'Nem sikerült: ' + e.message; st.style.color = 'var(--red)'; }
    adminUsedEverRefresh();
  });
  function adminWrStatus(text, kind){
    const el = document.getElementById('admin-wr-status');
    el.textContent = text;
    el.style.color = kind === 'ok' ? 'var(--green)' : (kind === 'info' ? 'var(--chalk-dim)' : 'var(--red)');
  }
  async function loadFormSubmissions(formName, token){
    const mine = await netlifyFindForms(formName, token);
    if(!mine.length) return null;
    mine.sort((a,b)=>{
      const ha = String(a.url || '').includes(location.hostname) ? 1 : 0, hb = String(b.url || '').includes(location.hostname) ? 1 : 0;
      return (hb - ha) || String(b.last_submission_at || '').localeCompare(String(a.last_submission_at || ''));
    });
    let all = [];
    for(let page=1; page<=5; page++){
      const batch = await netlifyApi(`/forms/${encodeURIComponent(mine[0].id)}/submissions?per_page=100&page=${page}`, token);
      if(!Array.isArray(batch) || !batch.length) break;
      all = all.concat(batch);
      if(batch.length < 100) break;
    }
    return all;
  }
  let adminWrGroups = [];
  function renderAdminWordReports(token){
    const list = document.getElementById('admin-wr-list');
    document.getElementById('admin-wr-count').textContent = adminWrGroups.length ? `(${adminWrGroups.length})` : '';
    if(!adminWrGroups.length){ list.innerHTML = '<p class="center-note">Nincs bejelentett szó.</p>'; return; }
    list.innerHTML = adminWrGroups.map((g, i)=>{
      const inList = WORDS.some(it=>squash(it.w) === squash(g.word));
      const tierLabel = (TIER_INFO[g.tier] || {}).label || g.tier || '?';
      return `<div class="wr-item" data-i="${i}">
        <span class="wr-word">${escapeHtml(g.word)}</span>
        <span class="wr-meta">${escapeHtml(tierLabel)} · ${g.reports} bejelentés · legutóbb ${escapeHtml(formatFbDate(g.last))}${inList ? '' : ' · már nincs a listában'}</span>
        <button class="ghost small" data-wr="edit" ${inList ? '' : 'disabled'}>✏️ Javítás</button>
        <button class="ghost small" data-wr="del" ${inList ? '' : 'disabled'}>🗑️ Törlés</button>
        <button class="ghost small" data-wr="keep">✓ Marad</button>
      </div>`;
    }).join('');
    list.onclick = async (e)=>{
      const b = e.target.closest('[data-wr]');
      if(!b) return;
      const g = adminWrGroups[Number(b.closest('.wr-item').dataset.i)];
      if(!g) return;
      const act = b.dataset.wr, k = squash(g.word);
      if(act === 'edit'){
        const nw = (prompt(`Mire javítsam ezt a szót: „${g.word}”?`, g.word) || '').trim().slice(0, 60);
        if(!nw || nw === g.word) return;
        WORDS = WORDS.map(it=> squash(it.w) === k ? { w: nw, tier: it.tier } : it);
      } else if(act === 'del'){
        if(!confirm(`Törlöd a(z) „${g.word}” szót a szólistából?`)) return;
        WORDS = WORDS.filter(it=> squash(it.w) !== k);
      }
      try{ for(const id of g.ids) await netlifyApi('/submissions/' + encodeURIComponent(id), token, { method:'DELETE' }); }
      catch(err){ adminWrStatus('A bejelentést nem sikerült törölni a Netlify-ból: ' + err.message, 'err'); }
      // v3.36: reviewed — the word (or its fixed version) may come up again
      try{ await releaseHeldWord(g.word, token); }catch(err){ adminWrStatus(err.message, 'err'); }
      if(act !== 'keep'){
        ['konnyu','kozepes','nehez'].forEach(t=>{ try{ renderAdminList(t); }catch(err){} });
        try{ renderAdminHealth(); }catch(err){}
        try{ updateAdminDirty(); }catch(err){}
        adminWrStatus('Módosítva a szólistában. Ne felejtsd el: ☁️ Mentés élesben.', 'ok');
      } else adminWrStatus(`„${g.word}” marad, a bejelentés törölve.`, 'ok');
      adminWrGroups = adminWrGroups.filter(x=>x !== g);
      renderAdminWordReports(token);
    };
  }
  document.getElementById('admin-wr-load').addEventListener('click', async ()=>{
    const token = adminSessionToken();
    if(!token){ adminWrStatus('Ehhez a szerveres belépés kell — lépj be újra.', 'err'); return; }
    adminTokenSet('netlify', token);
    const btn = document.getElementById('admin-wr-load'); btn.disabled = true;
    adminWrStatus('Betöltés…', 'info');
    try{
      const all = await loadFormSubmissions(WORDREPORT_FORM, token);
      if(all === null){ adminWrStatus('Még nem érkezett szóbejelentés (vagy a Netlify még nem ismeri az űrlapot — ez az első bejelentéssel létrejön).', 'info'); adminWrGroups = []; renderAdminWordReports(token); return; }
      const by = new Map();
      all.forEach(it=>{
        const d = it.data || {}, w = String(d.word || '').trim().slice(0,60);
        if(!w) return;
        const k = squash(w);
        const g = by.get(k) || { word:w, tier:String(d.tier || ''), reports:0, last:'', ids:[] };
        g.reports++; g.ids.push(it.id);
        if(String(it.created_at || '') > g.last) g.last = String(it.created_at || '');
        by.set(k, g);
      });
      adminWrGroups = [...by.values()].sort((a,b)=> b.reports - a.reports || b.last.localeCompare(a.last));
      renderAdminWordReports(token);
      adminWrStatus(adminWrGroups.length ? `${adminWrGroups.length} bejelentett szó.` : '', 'ok');
    }catch(e){
      adminWrStatus((e instanceof TypeError) ? 'A böngésző nem érte el a Netlify-t. A bejelentéseket az app.netlify.com → Forms → ' + WORDREPORT_FORM + ' alatt is megtalálod.' : e.message, 'err');
    }finally{ btn.disabled = false; }
  });



  // ---- v4.32: admin — suspicious behaviour log ----
  const REPORT_URL = '/.netlify/functions/report';
  const SUS_KIND_TEXT = {
    'chat-flood':'💬 túl sok chatüzenet', 'chat-dup':'🔁 ugyanaz az üzenet újra és újra', 'voice-flood':'🎤 túl sok hangüzenet',
    'guess-flood':'✍️ túl sok tipp', 'react-flood':'😀 túl sok gyorsreakció', 'chatreact-flood':'👍 túl sok reakció a chatre',
    'forged':'🕵️ szabálytalan / más nevében küldött üzenet', 'fast-guess':'⚡ gyanúsan gyors helyes tipp',
    'spoiler':'🤫 megfejtés a chatben', 'bad-data':'📦 hibás / túl nagy adat'
  };
  function adminSusStatus(text, kind){
    const el = document.getElementById('admin-sus-status'); if(!el) return;
    el.style.color = kind === 'err' ? 'var(--red)' : kind === 'ok' ? 'var(--green)' : 'var(--chalk-dim)';
    el.textContent = text;
  }
  async function adminSusCall(payload){
    if(!adminSession) throw new Error('Lépj be újra az admin oldalra.');
    const r = await fetch(REPORT_URL, { method:'POST', headers:{ 'Content-Type':'application/json', 'x-admin-session': adminSession }, body: JSON.stringify(payload) });
    const j = await r.json().catch(()=>({}));
    if(!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    return j;
  }
  async function loadAdminSuspects(){
    adminSusStatus('Betöltés…');
    try{
      const j = await adminSusCall({ action:'list' });
      const items = Array.isArray(j.items) ? j.items : [];
      document.getElementById('admin-sus-count').textContent = items.length ? `(${items.length})` : '';
      const fmt = ts => new Date(ts).toLocaleString('hu-HU', { month:'short', day:'numeric', hour:'2-digit', minute:'2-digit' });
      document.getElementById('admin-sus-list').innerHTML = items.length ? items.map(it=>`
        <div class="admin-note" style="margin:8px 0;padding:10px 12px;text-align:left;">
          <div style="display:flex;gap:8px;align-items:baseline;flex-wrap:wrap;">
            <b style="color:var(--chalk);">${escapeHtml(it.subject)}</b>
            <span>${escapeHtml(SUS_KIND_TEXT[it.kind] || it.kind)}</span>
            ${it.count > 1 ? `<span style="color:var(--yellow);">×${Number(it.count) || 1}</span>` : ''}
            <button class="ghost small admin-sus-del" data-id="${escapeHtml(it.id)}" style="margin-left:auto;" aria-label="Bejegyzés törlése">✕</button>
          </div>
          <div style="font-size:.85rem;color:var(--chalk-dim);margin-top:3px;">
            ${escapeHtml(fmt(it.at))}${it.last && it.last !== it.at ? ' – ' + escapeHtml(fmt(it.last)) : ''}
            · szoba: ${escapeHtml(it.roomName || '')} ${it.room ? '(' + escapeHtml(it.room) + ')' : ''}
            ${it.detail ? ' · ' + escapeHtml(it.detail) : ''}
            · jelezte: ${escapeHtml((it.reporters || []).join(', '))}
            ${it.subjectDev ? ' · eszköz: ' + escapeHtml(String(it.subjectDev).slice(0, 8)) + '…' : ''}
          </div>
        </div>`).join('') : '<p class="center-note">Nincs gyanús eset. 🎉</p>';
      document.querySelectorAll('.admin-sus-del').forEach(b=>b.addEventListener('click', async ()=>{
        try{ await adminSusCall({ action:'delete', id: b.dataset.id }); loadAdminSuspects(); }catch(e){ adminSusStatus(e.message, 'err'); }
      }));
      adminSusStatus('', 'ok');
    }catch(e){ adminSusStatus(e instanceof TypeError ? 'A szerver nem érhető el.' : e.message, 'err'); }
  }
  document.getElementById('admin-sus-load').addEventListener('click', ()=>{ sndClick(); loadAdminSuspects(); });
  document.getElementById('admin-sus-clear').addEventListener('click', async ()=>{
    if(!confirm('Minden gyanús esetet törölsz a naplóból?')) return;
    try{ await adminSusCall({ action:'clear' }); loadAdminSuspects(); }catch(e){ adminSusStatus(e.message, 'err'); }
  });
  document.getElementById('admin-tabbtn-gyanus').addEventListener('click', ()=>{ if(adminSession) loadAdminSuspects(); });
  // ---- v4.44: kirúgási napló és végleges kitiltás ----
  async function adminBanCall(payload){
    if(!adminSession) throw new Error('Lépj be újra az admin oldalra.');
    const r = await fetch(BAN_URL, { method:'POST', headers:{ 'Content-Type':'application/json', 'x-admin-session': adminSession }, body: JSON.stringify(payload) });
    const j = await r.json().catch(()=>({}));
    if(!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
    return j;
  }
  function adminKickStatus(text, kind){
    const el = document.getElementById('admin-kick-status'); if(!el) return;
    el.style.color = kind === 'err' ? 'var(--red)' : kind === 'ok' ? 'var(--green)' : 'var(--chalk-dim)';
    el.textContent = text;
  }
  async function loadAdminKicks(){
    adminKickStatus('Betöltés…');
    try{
      const j = await adminBanCall({ action:'kicklog' });
      const fmt = ts => new Date(ts).toLocaleString('hu-HU', { month:'short', day:'numeric', hour:'2-digit', minute:'2-digit' });
      const short = d => escapeHtml(String(d || '').slice(0, 8)) + '…';
      const devs = Array.isArray(j.devs) ? j.devs : [];
      document.getElementById('admin-kick-devs').innerHTML = devs.length ? devs.slice(0, 100).map(d=>`
        <div class="admin-note" style="margin:6px 0;padding:8px 12px;text-align:left;${d.hosts >= 3 ? 'border-color:var(--red);' : ''}">
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            <b style="color:var(--chalk);">${escapeHtml(d.names.join(', ') || '?')}</b>
            <span>${d.n}× kirúgva · ${d.hosts} különböző szobanyitó · ${d.rooms} szoba${d.account ? ' · 👤 fiókos' : ''}</span>
            ${d.perm ? '<span style="color:var(--red);font-weight:800;">VÉGLEG KITILTVA</span>' : d.weekBan ? '<span style="color:var(--yellow);">heti tiltás</span>' : ''}
            <span style="margin-left:auto;font-size:.8rem;color:var(--chalk-dim);">eszköz: ${short(d.dev)} · utoljára ${escapeHtml(fmt(d.last))}</span>
            ${d.perm ? `<button class="ghost small admin-unban" data-dev="${escapeHtml(d.dev)}">Feloldás</button>` : `<button class="small admin-permban" data-dev="${escapeHtml(d.dev)}" data-names="${escapeHtml(d.names.join(', '))}" style="background:var(--red);">Végleges kitiltás</button>`}
          </div>
        </div>`).join('') : '<p class="center-note">Még nem volt kirúgás. 🎉</p>';
      const perms = Array.isArray(j.perms) ? j.perms : [];
      document.getElementById('admin-kick-perms').innerHTML = perms.length ? perms.map(p=>`
        <div class="admin-note" style="margin:6px 0;padding:8px 12px;text-align:left;display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <b>${escapeHtml((p.names || []).join(', ') || '?')}</b><span style="color:var(--chalk-dim);">${escapeHtml(fmt(p.at))}${p.note ? ' · ' + escapeHtml(p.note) : ''} · eszköz: ${short(p.dev)}</span>
          <button class="ghost small admin-unban" data-dev="${escapeHtml(p.dev)}" style="margin-left:auto;">Feloldás</button>
        </div>`).join('') : '<p class="center-note">Senki.</p>';
      const items = Array.isArray(j.items) ? j.items : [];
      document.getElementById('admin-kick-log').innerHTML = items.length ? '<div style="font-size:.85rem;line-height:1.6;text-align:left;">' + items.slice(0, 200).map(x=>
        `${escapeHtml(fmt(x.at))} · <b>${escapeHtml(x.name || '?')}</b> — ${x.how === 'vote' ? '🗳️ szavazással' : '👑 a szobanyitó (' + escapeHtml(x.host || '?') + ')'} · „${escapeHtml(x.roomName || '')}” (${escapeHtml(x.room || '')})${x.reports ? ` · 🚩 ${x.reports} jelzés` : ''}${x.account ? ' · 👤' : ''} · ${short(x.dev)}`).join('<br>') + '</div>' : '';
      document.querySelectorAll('.admin-permban').forEach(b=>b.addEventListener('click', async ()=>{
        if(!(await askConfirm(`Végleg kitiltod az egész játékból: ${b.dataset.names || 'ezt az eszközt'}?\n\nAz eszköz, a hozzá látott IP-címek és a fiókja (ha van) többé nem léphet be. Később feloldható.`, { ok:'Kitiltom' }))) return;
        try{ const r = await adminBanCall({ action:'permban', dev: b.dataset.dev, note: 'admin' }); adminKickStatus(r.server ? '✅ Kitiltva (a játékszerveren is).' : '✅ Kitiltva — a játékszervert most nem értük el, ott a következő próbálkozásig nem él.', r.server ? 'ok' : 'err'); loadAdminKicks(); }
        catch(e){ adminKickStatus(e.message, 'err'); }
      }));
      document.querySelectorAll('.admin-unban').forEach(b=>b.addEventListener('click', async ()=>{
        if(!(await askConfirm('Feloldod a végleges kitiltást?', { ok:'Feloldom' }))) return;
        try{ await adminBanCall({ action:'unban', dev: b.dataset.dev }); adminKickStatus('Feloldva.', 'ok'); loadAdminKicks(); }catch(e){ adminKickStatus(e.message, 'err'); }
      }));
      if(!document.getElementById('admin-kick-status').style.color.includes('green')) adminKickStatus('');
    }catch(e){ adminKickStatus(e instanceof TypeError ? 'A szerver nem érhető el.' : e.message, 'err'); }
  }
  document.getElementById('admin-kick-load').addEventListener('click', ()=>{ sndClick(); loadAdminKicks(); });
  document.getElementById('admin-tabbtn-kirugasok').addEventListener('click', ()=>{ if(adminSession) loadAdminKicks(); });

  // ---- v4.66: játéknapló — az összes befejezett játék, a vendégekkel együtt ----
  const GAMELOG_URL = '/.netlify/functions/gamelog';
  let gameLogData = null;
  function adminGamesStatus(text, kind){
    const el = document.getElementById('admin-games-status'); if(!el) return;
    el.style.color = kind === 'err' ? 'var(--red)' : kind === 'ok' ? 'var(--green)' : 'var(--chalk-dim)';
    el.textContent = text;
  }
  function renderAdminGames(){
    const j = gameLogData; if(!j) return;
    const q = String(document.getElementById('admin-games-filter').value || '').trim().toLowerCase();
    const items = (j.items || []).filter(g => !q || g.players.some(p => String(p.name || '').toLowerCase().includes(q)));
    const day = ts => new Date(ts).toLocaleDateString('hu-HU', { timeZone:'Europe/Budapest', year:'numeric', month:'long', day:'numeric', weekday:'long' });
    const hm = ts => new Date(ts).toLocaleTimeString('hu-HU', { timeZone:'Europe/Budapest', hour:'2-digit', minute:'2-digit' });
    const dur = g => { const m = g.start ? Math.round((g.at - g.start) / 60000) : 0; return m > 0 && m < 600 ? ` · ${m} perc` : ''; };
    // játékosonként összesítve (becenév szerint; a név nélküli régi vendégsorok kimaradnak)
    const by = new Map();
    for(const g of items){
      const top = Math.max(...g.players.map(p => p.score));
      for(const p of g.players){
        if(!p.name) continue;
        const k = p.name.toLowerCase();
        const e = by.get(k) || { name: p.name, games: 0, wins: 0, first: g.at, last: g.at, reg: false };
        e.games++; if(p.score === top && top > 0) e.wins++; e.first = Math.min(e.first, g.at); e.last = Math.max(e.last, g.at); if(p.reg) e.reg = true;
        by.set(k, e);
      }
    }
    const fd = ts => new Date(ts).toLocaleDateString('hu-HU', { timeZone:'Europe/Budapest', month:'short', day:'numeric' });
    const people = [...by.values()].sort((a, b) => b.games - a.games || b.last - a.last);
    document.getElementById('admin-games-people').innerHTML = people.length
      ? '<div style="font-size:.88rem;line-height:1.7;text-align:left;">' + people.slice(0, 200).map(e =>
        `${e.reg ? '👤' : '👻'} <b>${escapeHtml(e.name)}</b> — ${e.games} játék, ${e.wins} győzelem · ${escapeHtml(fd(e.first))}${e.first !== e.last ? ' – ' + escapeHtml(fd(e.last)) : ''}`).join('<br>') + '</div>'
      : '<p class="center-note">Nincs találat.</p>';
    let lastDay = '', html = '';
    for(const g of items.slice(0, 500)){
      const d = day(g.at);
      if(d !== lastDay){ html += `<h5 style="margin:12px 0 4px;color:var(--chalk-dim);">${escapeHtml(d)}</h5>`; lastDay = d; }
      const top = Math.max(...g.players.map(p => p.score));
      const rows = [...g.players].sort((a, b) => b.score - a.score).map(p => {
        const nm = p.name ? escapeHtml(p.name) : '<i style="opacity:.6">név nélküli vendég</i>';
        return `${p.reg ? '👤' : '👻'} ${nm} <b>${Number(p.score) || 0}</b>${p.score === top && top > 0 ? ' 🏆' : ''}`;
      }).join(' · ');
      html += `<div class="admin-note" style="margin:4px 0;padding:6px 10px;text-align:left;font-size:.88rem;"><span style="color:var(--chalk-dim);">${escapeHtml(hm(g.at))} vége${escapeHtml(dur(g))}</span> — ${rows}</div>`;
    }
    document.getElementById('admin-games-list').innerHTML = html || '<p class="center-note">Nincs találat.</p>';
    adminGamesStatus(`${items.length} játék${q ? ' (szűrve)' : ''}. 👤 regisztrált, 👻 vendég. A napló a játékszerveren ${j.keepDays} napig marad${j.logSince ? '; a névvel való naplózás ' + new Date(j.logSince).toLocaleDateString('hu-HU', { timeZone:'Europe/Budapest' }) + ' óta tart' : ''}.`, 'ok');
  }
  async function loadAdminGames(){
    adminGamesStatus('Betöltés…');
    try{
      if(!adminSession) throw new Error('Lépj be újra az admin oldalra.');
      const r = await fetch(GAMELOG_URL, { method:'POST', headers:{ 'Content-Type':'application/json', 'x-admin-session': adminSession }, body:'{}' });
      const j = await r.json().catch(()=>({}));
      if(!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
      gameLogData = j; renderAdminGames();
    }catch(e){ adminGamesStatus(e instanceof TypeError ? 'A szerver nem érhető el.' : e.message, 'err'); }
  }
  document.getElementById('admin-games-load').addEventListener('click', ()=>{ sndClick(); loadAdminGames(); });
  document.getElementById('admin-games-filter').addEventListener('input', renderAdminGames);
  document.getElementById('admin-tabbtn-jatekok').addEventListener('click', ()=>{ if(adminSession) loadAdminGames(); });

  async function renderChangelog(){
    const currentVersion = APP_VERSION;
    const list = document.getElementById('changelog-list');
    let CHANGELOG;
    try{ ({ CHANGELOG } = await import('./changelog.js')); }
    catch(e){ list.innerHTML = '<p class="center-note">A kiadási napló most nem tölthető be. Próbáld újra kicsit később.</p>'; return; }
    list.innerHTML = CHANGELOG.map(entry => `
      <div class="changelog-entry">
        <div class="changelog-version${entry.version===currentVersion ? ' current' : ''}">v${entry.version}</div>
        <ul>${entry.changes.map(c=>`<li>${c}</li>`).join('')}</ul>
      </div>
    `).join('');
  }
  document.getElementById('app-version').addEventListener('click', ()=>{
    sndClick();
    document.getElementById('changelog-list').innerHTML = '<p class="center-note">Betöltés…</p>';
    document.getElementById('changelog-overlay').classList.remove('hidden');
    renderChangelog();
  });
  document.getElementById('changelog-close-btn').addEventListener('click', ()=>{
    document.getElementById('changelog-overlay').classList.add('hidden');
  });
  document.getElementById('app-version').textContent = `PIC-ASS-O · v${APP_VERSION}`;

  // v4.33: keep the current room in this tab's memory (see REJOIN_KEY), and ask
  // before the page is left in the middle of a game (Back button, reload,
  // closing the tab) — a phone's back gesture used to end the game silently
  setInterval(()=>{
    try{ if(room && roomCode) sessionStorage.setItem(REJOIN_KEY, JSON.stringify({ code: roomCode, at: Date.now() })); }catch(e){}
  }, 3000);
  window.addEventListener('beforeunload', (e)=>{
    if(room && meta && !gameEnded){ e.preventDefault(); e.returnValue = ''; }
  });
  // v4.41: the phone's Back button / back gesture. On a phone the chat is a
  // full-screen panel, and "back" from it used to leave the page — the player
  // dropped out of the game, and the others saw them as reloaded. While in a
  // room, one extra history entry catches Back: it closes the chat (or any
  // open panel) first, and only asks about leaving when nothing is open.
  let backGuard = false;
  setInterval(()=>{
    if(room && !backGuard){ try{ history.pushState({ picassoGuard:1 }, ''); backGuard = true; }catch(e){} }
  }, 800);
  window.addEventListener('popstate', async ()=>{
    if(!backGuard) return;
    backGuard = false;
    if(!room) return;
    const rearm = ()=>{ try{ history.pushState({ picassoGuard:1 }, ''); backGuard = true; }catch(e){} };
    const chat = document.getElementById('chat-panel');
    if(chat && !chat.classList.contains('hidden')){ chat.classList.add('hidden'); rearm(); return; }
    const picker = document.getElementById('reaction-picker');
    if(picker && !picker.classList.contains('hidden')){ picker.classList.add('hidden'); rearm(); return; }
    const ov = ['ingame-menu-overlay','stats-overlay','privacy-overlay','account-overlay','feedback-overlay'].map(id=>document.getElementById(id)).find(el=>el && !el.classList.contains('hidden'));
    if(ov){ ov.classList.add('hidden'); rearm(); return; }
    rearm();
    const playing = meta && !gameEnded;
    if(await askConfirm(playing ? 'Biztosan kilépsz a játékból? A többiek nélküled folytatják.' : 'Biztosan kilépsz a szobából?', { ok:'Kilépek' })){
      try{ leaveRoomAndGoHome(); }catch(e){}
    }
  });
  // Called from the page-level 'pagehide' hook: closing the tab must not
  // leave the microphone running or a dead room advertised in the list.
  window.__picassoCleanup = function(ev){
    // v3.53: only a page that is really going away says "closing" — a page
    // only put aside (back/forward cache, app switch) stays in the game
    try{ if(!(ev && ev.persisted)) window.__picassoPresence && window.__picassoPresence('closing'); }catch(e){}
    try{ stopRecording(true); }catch(e){}
    try{ if(isHost) withdrawMyRoom(); }catch(e){}
    // v3.04: tell the room right away that this page is going (a reload
    // comes back with a new id — see hostReplaceReloadedPlayer)
    try{ if(roomPresenceKey && !(ev && ev.persisted)) dirqPublish({ t:'gone', k: roomPresenceKey }); }catch(e){}
  };

  // v2.82: long word on the drawer's bar → slow back-and-forth scroll
  function fitFdWord(){
    const el = document.getElementById('fd-word-text');
    const inner = el && el.querySelector('.fdw-inner');
    if(!inner) return;
    const over = inner.scrollWidth - el.clientWidth;
    if(over > 2){
      el.style.setProperty('--fdw-shift', -(over + 6) + 'px');
      el.style.setProperty('--fdw-dur', Math.max(2.5, (over + 6) / 30).toFixed(1) + 's');
      el.classList.add('scrolling');
    } else el.classList.remove('scrolling');
  }
  let watchResizeTimer = null;
  function handleViewportChange(){
    try{ fitFdWord(); }catch(e){}
    if(!document.getElementById('screen-fulldraw').classList.contains('hidden')){
      // the drawing itself is stored in relative (0–1) coordinates, so a
      // resize or rotation only needs a re-measure and a repaint
      if(setupFdCanvas()) fdRedrawAll();
    }
    if(!document.getElementById('screen-watch').classList.contains('hidden')){
      clearTimeout(watchResizeTimer);
      watchResizeTimer = setTimeout(()=>{ fitWatchArea(); watchRedraw(lastWatchStrokes); }, 150);
    }
  }
  window.addEventListener('resize', handleViewportChange);
  // v2.91: the drawing frame can change size without any window resize
  // (fonts arriving, the word bar or roster settling, an in-app browser's
  // toolbar sliding away). Follow it, so the paper always uses all the room.
  let fdResizePending = false;
  function fdFollowFrame(){
    if(document.getElementById('screen-fulldraw').classList.contains('hidden')) return;
    if(fdDrawing){ fdResizePending = true; return; }       // never mid-stroke
    fdResizePending = false;
    const want = fdCanvasSize();
    if(Math.abs(want.w - fdPaperW) < 2 && Math.abs(want.h - fdPaperH) < 2) return;
    if(setupFdCanvas()) fdRedrawAll();
  }
  if(typeof ResizeObserver === 'function'){
    let roRaf = 0;
    new ResizeObserver(()=>{ cancelAnimationFrame(roRaf); roRaf = requestAnimationFrame(fdFollowFrame); })
      .observe(document.getElementById('fd-canvas-wrap'));
  }
  setInterval(()=>{ if(fdResizePending && !fdDrawing) fdFollowFrame(); }, 300);
  // v2.91: iOS may throw away (blacken) canvas memory while the page is in
  // the background — e.g. a quick switch to the Messenger chat. Coming back,
  // everything is repainted from the stroke list, which is never lost.
  // v3.13: was a stored paper wiped? (checked before repainting, for the log)
  function painterWiped(P){
    try{
      if(!P || !P.ctx || !P.paperRGB) return false;
      const g = P.ctx.getImageData(PAPER_RES + 2, 1, 1, 1).data, pr = P.paperRGB;
      return g[3] < 250 || Math.abs(g[0]-pr[0]) > 8 || Math.abs(g[1]-pr[1]) > 8 || Math.abs(g[2]-pr[2]) > 8;
    }catch(e){ return false; }
  }
  function repaintAfterReturn(){
    try{
      const w = [painterWiped(fdPainter) ? 'rajzolói' : '', painterWiped(watchPainter) ? 'tippelői' : ''].filter(Boolean);
      if(w.length) clog('C01', `visszatéréskor: a ${w.join(' és ')} rajzlap háttérmemóriáját a böngésző törölte — újrarajzolva`);
    }catch(e){}
    try{ painterReset(fdPainter); painterReset(watchPainter); }catch(e){}
    try{ if(!document.getElementById('screen-fulldraw').classList.contains('hidden') && setupFdCanvas()) fdRedrawAll(); }catch(e){}
    try{ if(!document.getElementById('screen-watch').classList.contains('hidden')) watchRedraw(lastWatchStrokes); }catch(e){}
  }
  document.addEventListener('visibilitychange', ()=>{ if(document.visibilityState === 'visible') setTimeout(repaintAfterReturn, 60); });
  window.addEventListener('pageshow', ()=>setTimeout(repaintAfterReturn, 60));
  window.addEventListener('focus', ()=>setTimeout(repaintAfterReturn, 60));
  ['fd-canvas','watch-canvas'].forEach(id=>{
    const c = document.getElementById(id);
    if(c) c.addEventListener('contextrestored', ()=>setTimeout(repaintAfterReturn, 0));
  });
  // no pinch-zoom inside the game screens on iOS either (it ignores the
  // viewport's user-scalable=no)
  document.addEventListener('gesturestart', (e)=>{
    const fd = document.getElementById('screen-fulldraw'), wt = document.getElementById('screen-watch');
    if((fd && !fd.classList.contains('hidden')) || (wt && !wt.classList.contains('hidden'))) e.preventDefault();
  }, { passive:false });

  // v2.69: phones — keep the game screens inside the VISIBLE viewport (the
  // keyboard shrinks it on iOS without resizing the page), and park the
  // chat / reaction buttons in the header row instead of over the canvas.
  const phonePortrait = window.matchMedia('(max-width:859px) and (orientation:portrait)');
  // v2.81: iOS ignores overflow:hidden for a swipe that starts on a fixed
  // element, so stray swipes on the drawing screen are also stopped here
  // (the canvas, the guess list and sliders/inputs keep their own touches).
  document.getElementById('screen-fulldraw').addEventListener('touchmove', (e)=>{
    const t = e.target;
    if(t && t.closest && (t.closest('#fd-canvas') || t.closest('.fd-guess-feed') || t.closest('input'))) return;
    if(e.cancelable) e.preventDefault();
  }, { passive:false });
  const phoneLandscape = window.matchMedia('(orientation:landscape) and (max-height:500px)');
  let vvTimer = null;
  function syncVisualViewport(){
    const vv = window.visualViewport; if(!vv) return;
    const root = document.documentElement.style;
    root.setProperty('--vvh', Math.round(vv.height) + 'px');
    root.setProperty('--vvtop', Math.round(vv.offsetTop) + 'px');
    document.body.classList.toggle('kb-open', vv.height < window.innerHeight * 0.78);
    clearTimeout(vvTimer);
    vvTimer = setTimeout(()=>{ handleViewportChange(); placeGameFabs(); }, 120);
  }
  function placeGameFabs(){
    let on = false;
    if(phonePortrait.matches || phoneLandscape.matches){
      const fd = document.getElementById('screen-fulldraw');
      const wt = document.getElementById('screen-watch');
      const scr = !fd.classList.contains('hidden') ? fd : (!wt.classList.contains('hidden') ? wt : null);
      const btn = scr && scr.querySelector('.menu-open-btn');
      if(btn){
        const r = btn.getBoundingClientRect();
        if(r.height > 0){
          document.documentElement.style.setProperty('--fab-top', Math.round(r.top + r.height/2 - 20) + 'px');
          on = true;
        }
      }
    }
    if(document.body.classList.contains('fabs-top') !== on) document.body.classList.toggle('fabs-top', on);
  }
  if(window.visualViewport){
    window.visualViewport.addEventListener('resize', syncVisualViewport);
    window.visualViewport.addEventListener('scroll', syncVisualViewport);
    syncVisualViewport();
  }
  setInterval(placeGameFabs, 400);
  // Phones often fire only one of these two when the screen is rotated.
  window.addEventListener('orientationchange', ()=>{ setTimeout(handleViewportChange, 250); });

})();

// v2.72: three-step "how it works" card on the first visit (skippable,
// reopenable with the ❓ button on the home screen).
(function tutorial(){
  const KEY = 'picasso-tutorial-seen';
  const steps = [
    { e:'📨', t:'1. Hívd meg a többieket', x:'Hozz létre egy szobát, aztán oszd meg a kódot, a meghívó linket — a többiek egy koppintással bent is vannak. Nyilvános szobát a listából kód nélkül is el lehet érni.' },
    { e:'🎨', t:'2. Rajzolj!', x:'Ha rád kerül a sor, választasz egy szót, és lerajzolod. Szavakat, betűket ne írj — a lényeg a rajz! Minél hamarabb kitalálják, annál több pontot kapsz te is.' },
    { e:'💡', t:'3. Tippelj!', x:'Amikor más rajzol, írd be a tippjeidet. Minél gyorsabban találod el, annál több a pont. A végén a legtöbb pontot gyűjtő nyer — és a rajzokat meg is tarthatjátok a galériában.' }
  ];
  const ov = document.getElementById('tutorial-overlay');
  const dots = [...document.querySelectorAll('#tut-dots span')];
  const next = document.getElementById('tut-next');
  let i = 0;
  function render(){
    const st = steps[i];
    document.getElementById('tut-emoji').textContent = st.e;
    document.getElementById('tut-title').textContent = st.t;
    document.getElementById('tut-text').textContent = st.x;
    dots.forEach((d,k)=>d.classList.toggle('on', k === i));
    next.textContent = i === steps.length-1 ? 'Kezdjük! 🚀' : 'Tovább ➜';
  }
  function open(){ i = 0; render(); ov.classList.remove('hidden'); next.focus(); }
  function close(){ ov.classList.add('hidden'); try{ localStorage.setItem(KEY, '1'); }catch(e){} }
  next.addEventListener('click', ()=>{ if(i < steps.length-1){ i++; render(); } else close(); });
  document.getElementById('tut-skip').addEventListener('click', close);
  document.getElementById('btn-open-tutorial').addEventListener('click', open);
  document.addEventListener('keydown', e=>{ if(e.key === 'Escape' && !ov.classList.contains('hidden')) close(); });
  let seen = false;
  try{ seen = localStorage.getItem(KEY) === '1'; }catch(e){}
  if(seen || location.hash === '#admin') return;
  function showWhenFree(){
    if(!document.getElementById('bw-modal').classList.contains('hidden')){
      document.addEventListener('picasso-bw-closed', ()=>setTimeout(open, 250), { once:true });
    } else open();
  }
  setTimeout(showWhenFree, 700);
})();

// =====================================================================
// v4.30: room setup — the less often changed settings sit in a collapsible
// box; its header shows the current values, so nothing is hidden unawares.
// =====================================================================
(function setupAdvancedBox(){
  const box = document.getElementById('setup-advanced');
  const toggle = document.getElementById('setup-advanced-toggle');
  const sum = document.getElementById('setup-advanced-summary');
  if(!box || !toggle || !sum) return;
  const KEY = 'picasso-setup-advanced-open';
  const setOpen = (open)=>{
    box.classList.toggle('collapsed', !open);
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  };
  try{ setOpen(localStorage.getItem(KEY) === '1'); }catch(e){ setOpen(false); }
  toggle.addEventListener('click', ()=>{
    const open = box.classList.contains('collapsed');
    setOpen(open);
    try{ localStorage.setItem(KEY, open ? '1' : '0'); }catch(e){}
  });
  const activeText = (rowId)=>{
    const row = document.getElementById(rowId);
    if(!row) return [];
    return [...row.querySelectorAll('.pill.active')].map(b=>b.textContent.replace(/[^\p{L}\p{N} :]/gu, '').trim()).filter(Boolean);
  };
  function refresh(){
    const parts = [];
    const tiers = activeText('difficulty-row');
    if(tiers.length) parts.push(tiers.join(' + '));
    const rounds = document.querySelector('#rounds-row .pill.active');
    if(rounds){
      if(rounds.dataset.rounds === 'custom'){ const v = Number((document.getElementById('rounds-custom-input') || {}).value) || 0; if(v) parts.push(v + ' kör'); }
      else parts.push(rounds.textContent.trim());
    }
    const time = activeText('time-row')[0]; if(time) parts.push(time);
    const ch = activeText('choices-row')[0]; if(ch) parts.push(ch + ' szóból választ');
    const mp = document.querySelector('#maxplayers-row .pill.active');
    if(mp && mp.dataset.maxplayers !== '0') parts.push('max. ' + mp.textContent.trim());
    { const tmode = document.querySelector('#teammode-row .pill.active'); if(tmode && tmode.dataset.teammode === 'on') parts.push('csapatmód'); }
    { const dmode = document.querySelector('#drawmode-row .pill.active'); if(dmode && dmode.dataset.drawmode !== 'normal') parts.push(dmode.textContent.replace(/[^\p{L}\p{N} ]/gu, '').trim().toLowerCase()); }
    sum.textContent = parts.join(' · ');
  }
  // the pills are switched by the game's own code too (e.g. a rematch fills
  // in the previous settings), so the summary follows every class change
  new MutationObserver(refresh).observe(box, { subtree:true, attributes:true, attributeFilter:['class'] });
  box.addEventListener('input', refresh);
  refresh();
})();
