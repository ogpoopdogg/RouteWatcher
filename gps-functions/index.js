/**
 * E&C GPS — GPS integrations (PAJ)
 *
 * pollNow            HTTPS endpoint the dispatch page calls while it is open and awake.
 *                    Polls PAJ and writes the positions to RTDB. (FleetHunt polling and the
 *                    fleetHuntHistory function were removed 2027-01-02: no van uses FleetHunt.)
 *                    Nothing runs on a timer, so an idle or closed page costs nothing.
 *                    A shared cooldown means several open pages still make one upstream call.
 *                    Requires a signed-in, allowed dispatcher (Firebase ID token).
 *
 * pajApi             HTTPS endpoint for the dispatch page.
 *                    ?action=history&deviceId=..&dateStart=..&dateEnd=..  (any allowed dispatcher)
 *                    ?action=devices                                     (admin only)
 *                    PAJ email/password/token never leave the server.
 *
 * driverAlerts       Runs every minute. Only does anything while at least one driver alert
 *                    (made in the Android app by an account in alerts.js ALERT_EMAILS, only
 *                    justin@ec.com) is switched on: then it fetches fresh PAJ
 *                    positions (sharing pollNow's cooldown), and when a van is inside an
 *                    alert's distance or drive time it sends a phone notification to the
 *                    person who made the alert and switches the alert off. See alerts.js.
 */

const { onRequest } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { defineSecret } = require('firebase-functions/params');
const logger = require('firebase-functions/logger');
const admin = require('firebase-admin');

admin.initializeApp();

const PAJ_EMAIL = defineSecret('PAJ_EMAIL');
const PAJ_PASSWORD = defineSecret('PAJ_PASSWORD');

const PAJ_BASE = 'https://connect.paj-gps.de/api/v1';
const DRIVERS_PATH = 'developer/dispatch_dashboard/drivers';
const ALLOWED_USERS_PATH = 'developer/dispatch_dashboard/allowed_users';
const ALLOWED_ORIGIN = 'https://app.eandccourier.ca';

// Shortest gap between real upstream polls, no matter how many dispatch pages ask.
const PAJ_MIN_GAP_MS = 4 * 1000;             // PAJ trackers report every few seconds
const POLL_STATE_PATH = 'developer/dispatch_dashboard/poll_state';

// Must match the dispatch page (index.html: EC_ADMIN_EMAILS / EC_DEFAULT_ALLOWED_USERS)
const ADMIN_EMAILS = ['justin@ec.com', 'desirae@ec.com', 'celeste@ec.com'];
const DEFAULT_ALLOWED_USERS = {
  gil: 'gil@ec.com',
  desirae: 'desirae@ec.com',
  justin: 'justin@ec.com',
  celeste: 'celeste@ec.com'
};

// ---------------------------------------------------------------------------
// Shared: CORS + "is this a signed-in, allowed dispatcher?"
// ---------------------------------------------------------------------------

function setCors(res) {
  res.set('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
  res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.set('Vary', 'Origin');
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * Verifies the Firebase ID token in "Authorization: Bearer <token>" and checks
 * the email against the same rules as the dispatch page's login gate.
 * Resolves { email, isAdmin } or throws HttpError(401/403).
 */
async function requireDispatcher(req) {
  const header = req.get('Authorization') || '';
  const match = header.match(/^Bearer (.+)$/);
  if (!match) throw new HttpError(401, 'Sign-in required');

  let decoded;
  try {
    decoded = await admin.auth().verifyIdToken(match[1]);
  } catch (e) {
    throw new HttpError(401, 'Sign-in expired or invalid');
  }

  const email = String(decoded.email || '').trim().toLowerCase();
  if (!email.endsWith('@ec.com')) throw new HttpError(403, 'Not allowed');
  if (ADMIN_EMAILS.includes(email)) return { email, isAdmin: true };

  const snap = await admin.database().ref(ALLOWED_USERS_PATH).once('value');
  const list = snap.val() || DEFAULT_ALLOWED_USERS;
  const allowed = Object.values(list).some(
    (v) => String(v || '').trim().toLowerCase() === email
  );
  if (!allowed) throw new HttpError(403, 'Not allowed');
  return { email, isAdmin: false };
}

// ---------------------------------------------------------------------------
// PAJ helpers (token cached in this instance's memory only)
// ---------------------------------------------------------------------------

let pajTokenCache = null;

async function pajLogin() {
  const res = await fetch(`${PAJ_BASE}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: PAJ_EMAIL.value(),
      password: PAJ_PASSWORD.value()
    })
  });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch (e) {
    body = null;
  }
  // Same token locations the browser code used: data.success.token || data.token
  const token = body && ((body.success && body.success.token) || body.token);
  if (!token) throw new Error(`PAJ login failed (HTTP ${res.status})`); // never log credentials
  pajTokenCache = token;
  return token;
}

/** Calls PAJ with the cached token; on 401/403 logs in again once and retries. */
async function pajRequest(path, options = {}, retried = false) {
  const token = pajTokenCache || (await pajLogin());
  const res = await fetch(`${PAJ_BASE}${path}`, {
    ...options,
    headers: { ...(options.headers || {}), Authorization: `Bearer ${token}` }
  });
  if ((res.status === 401 || res.status === 403) && !retried) {
    pajTokenCache = null;
    return pajRequest(path, options, true);
  }
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch (e) {
    body = null;
  }
  return { ok: res.ok, status: res.status, body, text };
}

const same = (a, b) => (a === undefined ? null : a) === (b === undefined ? null : b);

// ---------------------------------------------------------------------------
// 3. PAJ poll (called by pollNow)
// ---------------------------------------------------------------------------

let pajPointFieldsLogged = false;

/** One PAJ poll: same parsing the dispatch page used in fetchAllDevicePositions. */
// The van list (device numbers) is read from the database at most once a minute per server, not on every poll: the
// drivers node holds every saved point too, and it used to be downloaded up to ~15 times a minute while any map was
// open (Justin, 2027-01-02: save calls). What this server writes is copied into the kept list, so "only write what
// changed" still compares with the newest values. A new van or a changed device number is picked up within a minute.
const DRIVERS_KEEP_MS = 60 * 1000;
let driversKept = null; // { at, drivers }
async function readDrivers(db) {
  if (driversKept && Date.now() - driversKept.at < DRIVERS_KEEP_MS) return driversKept.drivers;
  const snap = await db.ref(DRIVERS_PATH).once('value');
  driversKept = { at: Date.now(), drivers: snap.val() || {} };
  return driversKept.drivers;
}

async function pollPajOnce() {
  const db = admin.database();
  const drivers = await readDrivers(db);

  const targets = Object.entries(drivers).filter(
    ([, d]) =>
      d &&
      d.provider !== 'fleethunt' &&
      d.deviceId &&
      /^\d+$/.test(String(d.deviceId).trim())
  );
  if (targets.length === 0) return;

  const deviceIds = targets.map(([, d]) => parseInt(String(d.deviceId).trim(), 10));
  const r = await pajRequest('/getAllDeviceStatus', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ devicesId: deviceIds })
  });

  if (!r.ok || !r.body || !r.body.success || typeof r.body.success !== 'object') {
    logger.warn(`pollPaj: HTTP ${r.status} body=${String(r.text || '').slice(0, 200)}`);
    return;
  }

  const now = Date.now();
  const batch = {};
  for (const [deviceIdStr, deviceData] of Object.entries(r.body.success)) {
    const devId = parseInt(deviceIdStr, 10);
    if (!devId || !deviceData) continue;

    // First driver with this device ID (same rule as the page used)
    const target = targets.find(([, d]) => String(d.deviceId).trim() === String(devId));
    if (!target) continue;
    const [driverKey, drv] = target;

    const deviceStatus = deviceData.deviceStatus || {};
    const lastPoint = deviceData.lastPoint || null;

    const next = {};
    if (deviceStatus.connection_status !== undefined) {
      next.connectionStatus = Number(deviceStatus.connection_status);
    }
    next.hasAlarm = !!(
      deviceStatus.movementAlarm ||
      deviceStatus.tiltAlarm ||
      deviceStatus.removeAlarm ||
      deviceStatus.sosAlarm
    );
    next.odometer = deviceStatus.totalDistance || deviceStatus.odometer || 0;

    if (lastPoint && lastPoint.lat !== undefined && lastPoint.lng !== undefined) {
      const lat = Number(lastPoint.lat);
      const lng = Number(lastPoint.lng);
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        const tsSec = Number(lastPoint.dateunix);
        const updatedAt = Number.isFinite(tsSec) && tsSec > 0 ? tsSec * 1000 : now;
        next.lastLocation = { lat, lng, updatedAt };
        const battery = lastPoint.battery ?? lastPoint.battery_level ?? null;
        next.battery = battery === null ? null : Number(battery);
        next.heading = lastPoint.direction ?? null;
        // Speed in km/h (PAJ track points carry a whole-number "speed"). Only saved when PAJ sends it.
        const speed = Number(lastPoint.speed);
        if (lastPoint.speed !== undefined && lastPoint.speed !== null && lastPoint.speed !== '' && Number.isFinite(speed)) {
          next.speed = Math.max(0, Math.round(speed));
        }
      }
      // Once per server start: which fields PAJ's lastPoint has (shows in the logs whether speed is there)
      if (!pajPointFieldsLogged) {
        pajPointFieldsLogged = true;
        logger.info(`pollPaj: lastPoint fields: ${Object.keys(lastPoint).join(', ')}`);
      }
    }

    // Only write fields that changed (every write re-sends the drivers node to every open page)
    const prevLoc = drv.lastLocation || {};
    for (const [field, value] of Object.entries(next)) {
      let changed;
      if (field === 'lastLocation') {
        changed = !(same(prevLoc.lat, value.lat) && same(prevLoc.lng, value.lng) && same(prevLoc.updatedAt, value.updatedAt));
      } else {
        changed = !same(drv[field], value);
      }
      if (changed) batch[`${driverKey}/${field}`] = value;
    }
  }

  // The kept list can be up to a minute old: before writing, check that each van written to is still there with the
  // same device number (a few bytes each), so a van deleted or changed in Settings is never written back
  const keys = [...new Set(Object.keys(batch).map((p) => p.split('/')[0]))];
  if (keys.length > 0) {
    const now2 = await Promise.all(keys.map((k) => db.ref(`${DRIVERS_PATH}/${k}/deviceId`).once('value').then((x) => x.val())));
    keys.forEach((k, i) => {
      const kept = drivers[k] && drivers[k].deviceId;
      if (String(now2[i] ?? '').trim() === String(kept ?? '').trim()) return;
      driversKept = null; // read the whole list again next time
      for (const p of Object.keys(batch)) if (p.split('/')[0] === k) delete batch[p];
    });
  }

  if (Object.keys(batch).length > 0) {
    await db.ref(DRIVERS_PATH).update(batch);
    for (const [path, value] of Object.entries(batch)) {
      const [driverKey, field] = path.split('/');
      if (drivers[driverKey] && typeof drivers[driverKey] === 'object') drivers[driverKey][field] = value;
    }
  }
}

// ---------------------------------------------------------------------------
// 3b. On-demand poll, called by the dispatch page while it is open and awake
// ---------------------------------------------------------------------------

/**
 * Claims the right to poll one provider. Only the caller that wins the slot makes
 * the upstream call, so several open dispatch pages share a single poll.
 * Returns true if this caller should poll.
 */
async function claimPollSlot(provider, minGapMs) {
  const now = Date.now();
  const res = await admin
    .database()
    .ref(`${POLL_STATE_PATH}/${provider}`)
    .transaction((last) => {
      if (typeof last === 'number' && now - last < minGapMs) return undefined; // someone just polled
      return now;
    });
  return !!(res && res.committed);
}

exports.pollNow = onRequest(
  {
    timeoutSeconds: 60,
    memory: '256MiB',
    cpu: 'gcf_gen1', // fractional CPU (about 0.167 vCPU at 256 MB) instead of the default 1 vCPU
    maxInstances: 3, // a ceiling on cost if anything ever calls this in a loop
    minInstances: 1, // one copy kept ready: no cold start before the first fresh dots (about $3 a month, Firebase's figure)
    secrets: [PAJ_EMAIL, PAJ_PASSWORD],
    cors: false
  },
  async (req, res) => {
    setCors(res);

    if (req.method === 'OPTIONS') {
      res.status(204).send('');
      return;
    }

    try {
      await requireDispatcher(req);
    } catch (err) {
      res.status(err.status || 401).json({ error: err.message || 'Sign-in required' });
      return;
    }

    // 'polled' = this call fetched, 'recent' = another page just did, 'failed' = see logs
    const out = { paj: 'recent' };
    try {
      if (await claimPollSlot('paj', PAJ_MIN_GAP_MS)) {
        await pollPajOnce();
        out.paj = 'polled';
      }
    } catch (err) {
      out.paj = 'failed';
      logger.error('pollNow: PAJ poll failed', err);
    }

    res.status(200).json(out);
  }
);

// ---------------------------------------------------------------------------
// 4. PAJ proxy for the dispatch page
// ---------------------------------------------------------------------------

const PAJ_MAX_RANGE_SEC = 31 * 24 * 60 * 60; // one request covers at most 31 days

// Histories shared for a minute: when several screens (Driver/Vehicle Logs on 2 to 4 computers, Show Track) ask for the
// same van and time, PAJ is asked once. A request whose end is up to 60 s past what was read (a live "until now" track)
// is answered from it too, so it is at most a minute behind, like the log's own once-a-minute look.
const HISTORY_SHARE_MS = 60 * 1000;
const HISTORY_SHARE_MAX = 12;
let historyShared = []; // { deviceId, start, end, at, points }
function sharedHistory(deviceId, startSec, endSec) {
  const now = Date.now();
  historyShared = historyShared.filter((c) => now - c.at <= HISTORY_SHARE_MS);
  const c = historyShared.find((x) => x.deviceId === deviceId && x.start <= startSec &&
    (x.end >= endSec || (endSec - x.end <= 60 && x.end >= Math.floor(x.at / 1000) - 5)));
  if (!c) return null;
  return c.points.filter((p) => {
    const t = Number(p && p.dateunix);
    return !Number.isFinite(t) || (t >= startSec && t <= endSec);
  });
}
function shareHistory(deviceId, startSec, endSec, points) {
  historyShared.push({ deviceId, start: startSec, end: Math.min(endSec, Math.floor(Date.now() / 1000)), at: Date.now(), points });
  if (historyShared.length > HISTORY_SHARE_MAX) historyShared = historyShared.slice(-HISTORY_SHARE_MAX);
}

exports.pajApi = onRequest(
  {
    timeoutSeconds: 60,
    memory: '512MiB', // room for the shared histories below
    cpu: 'gcf_gen1', // about a third of a CPU at 512 MB instead of the default full CPU (like pollNow)
    maxInstances: 5, // a ceiling on cost if a screen ever asks in a loop (2026-12-31: ~3,000 calls in 40 s)
    secrets: [PAJ_EMAIL, PAJ_PASSWORD],
    cors: false
  },
  async (req, res) => {
    setCors(res);

    if (req.method === 'OPTIONS') {
      res.status(204).send('');
      return;
    }
    if (req.method !== 'GET') {
      res.status(405).json({ error: 'GET only' });
      return;
    }

    let who;
    try {
      who = await requireDispatcher(req);
    } catch (err) {
      res.status(err.status || 401).json({ error: err.message || 'Sign-in required' });
      return;
    }

    const action = String(req.query.action || '');

    try {
      if (action === 'history') {
        const deviceId = String(req.query.deviceId || '').trim();
        const startSec = parseInt(req.query.dateStart, 10);
        const endSec = parseInt(req.query.dateEnd, 10);
        if (!/^\d+$/.test(deviceId) || !Number.isFinite(startSec) || !Number.isFinite(endSec)) {
          res.status(400).json({ error: 'deviceId (digits), dateStart and dateEnd are required' });
          return;
        }
        if (endSec <= startSec) {
          res.status(400).json({ error: 'dateEnd must be after dateStart' });
          return;
        }
        if (endSec - startSec > PAJ_MAX_RANGE_SEC) {
          res.status(400).json({ error: 'Date range too long (max 31 days)' });
          return;
        }

        const shared = sharedHistory(deviceId, startSec, endSec);
        if (shared) {
          res.status(200).json({ success: shared, shared: true });
          return;
        }

        const r = await pajRequest(
          `/trackerdata/${deviceId}/date_range?dateStart=${startSec}&dateEnd=${endSec}&wifi=1&gps=1`,
          { method: 'GET' }
        );
        if (!r.ok || !r.body) {
          logger.warn(`pajApi history: device ${deviceId} HTTP ${r.status} body=${String(r.text || '').slice(0, 200)}`);
          res.status(502).json({ error: `PAJ request failed (HTTP ${r.status})` });
          return;
        }
        // Same shape the page already reads: { success: [ { lat, lng, dateunix, direction, ... } ] }
        const points = Array.isArray(r.body.success) ? r.body.success : [];
        shareHistory(deviceId, startSec, endSec, points);
        res.status(200).json({ success: points });
        return;
      }

      if (action === 'devices') {
        if (!who.isAdmin) {
          res.status(403).json({ error: 'Only the admin accounts can list PAJ devices' });
          return;
        }
        const r = await pajRequest('/device', { method: 'GET' });
        if (!r.ok || !r.body) {
          res.status(502).json({ error: `PAJ request failed (HTTP ${r.status})` });
          return;
        }
        // Same fallbacks the page used: success || data || body
        const raw = r.body.success || r.body.data || r.body;
        const list = Array.isArray(raw) ? raw : [];
        const devices = list.map((d, i) => ({
          id: d.id || d.deviceId || d.imei || null,
          name: d.name || d.deviceName || `Device ${i + 1}`
        }));
        res.status(200).json({ success: devices });
        return;
      }

      res.status(400).json({ error: 'Unknown action' });
    } catch (err) {
      logger.error(`pajApi: ${action} failed`, err);
      res.status(500).json({ error: 'Internal error' });
    }
  }
);

// ---------------------------------------------------------------------------
// 5. Driver alerts (Android app): "Sheldon is 48 km from Shop"
// ---------------------------------------------------------------------------

const AL = require('./alerts');
const ALERTS_PATH = 'developer/dispatch_dashboard/proximity_alerts';
const PUSH_TOKENS_PATH = 'developer/dispatch_dashboard/push_tokens'; // /{uid}/{tokenKey} = { token, at }
const NICKNAMES_PATH = 'developer/dispatch_dashboard/driver_nicknames';
// Fresh positions for alerts: at most one PAJ poll per this gap from here (an open dispatch page polls more often anyway)
const ALERT_POLL_GAP_MS = 30 * 1000;
const PROJECT_ID = 'eandccourier-36fcc';

/** Drive time in minutes from the van to the point (Google Routes API, no traffic = the Essentials price), or null. */
async function driveMinutes(from, to) {
  // Called as this project's service account (no API key to store); the call is billed to this project
  const tok = await admin.credential.applicationDefault().getAccessToken();
  const r = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${tok.access_token}`,
      'X-Goog-User-Project': PROJECT_ID,
      'X-Goog-FieldMask': 'routes.duration,routes.distanceMeters'
    },
    body: JSON.stringify({
      origin: { location: { latLng: { latitude: from.lat, longitude: from.lng } } },
      destination: { location: { latLng: { latitude: to.lat, longitude: to.lng } } },
      travelMode: 'DRIVE',
      routingPreference: 'TRAFFIC_UNAWARE'
    })
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`Routes HTTP ${r.status}: ${text.slice(0, 300)}`);
  const body = JSON.parse(text);
  const route = body && Array.isArray(body.routes) ? body.routes[0] : null;
  return route ? AL.durationToMin(route.duration) : null;
}

/** Sends one alert's notification to every phone the person signed in to the app on. Returns how many got it. */
async function sendAlert(db, alertId, alert, msg) {
  const snap = await db.ref(`${PUSH_TOKENS_PATH}/${alert.uid}`).once('value');
  const rows = Object.entries(snap.val() || {}).filter(([, v]) => v && typeof v.token === 'string');
  if (rows.length === 0) return 0;
  const res = await admin.messaging().sendEachForMulticast({
    tokens: rows.map(([, v]) => v.token),
    notification: { title: msg.title, body: msg.body },
    data: { alertId, driverId: alert.driverId },
    android: {
      priority: 'high',
      notification: { channelId: 'driver_alerts', icon: 'ic_stat_alert', color: '#E9E400', tag: `alert-${alertId}`, defaultSound: true }
    }
  });
  // Phones that uninstalled the app or were reset: forget their tokens
  const gone = {};
  res.responses.forEach((r, i) => {
    const code = r.error && r.error.code;
    if (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token') {
      gone[rows[i][0]] = null;
    }
  });
  if (Object.keys(gone).length) await db.ref(`${PUSH_TOKENS_PATH}/${alert.uid}`).update(gone);
  return res.successCount;
}

exports.driverAlerts = onSchedule(
  {
    schedule: 'every 1 minutes',
    region: 'us-central1',
    timeoutSeconds: 50,
    memory: '256MiB',
    cpu: 'gcf_gen1', // fractional CPU, like pollNow
    maxInstances: 1,
    retryCount: 0, // the next minute's run is the retry
    secrets: [PAJ_EMAIL, PAJ_PASSWORD]
  },
  async () => {
    const db = admin.database();
    const all = (await db.ref(ALERTS_PATH).once('value')).val() || {};
    let live = Object.entries(all)
      .map(([id, a]) => [id, AL.validAlert(a), a])
      .filter(([, a]) => a);
    if (live.length === 0) return; // nothing switched on: one small read, nothing else

    // Only alerts made by an allowed account (alerts.js ALERT_EMAILS); any other account's are left alone
    const allowed = {};
    await Promise.all(
      [...new Set(live.map(([, a]) => a.uid))].map(async (uid) => {
        try {
          allowed[uid] = AL.alertsAllowedFor((await admin.auth().getUser(uid)).email);
        } catch (err) {
          allowed[uid] = false; // deleted account or lookup failed
        }
      })
    );
    live = live.filter(([, a]) => allowed[a.uid]);
    if (live.length === 0) return;

    // Fresh positions even when every dispatch screen is closed (pollNow only runs while one is open)
    try {
      if (await claimPollSlot('paj', ALERT_POLL_GAP_MS)) await pollPajOnce();
    } catch (err) {
      logger.error('driverAlerts: PAJ poll failed (checking with the last known positions)', err);
    }

    const now = Date.now();
    const driverIds = [...new Set(live.map(([, a]) => a.driverId))];
    const info = {};
    await Promise.all(
      driverIds.map(async (id) => {
        const [loc, name, nick] = await Promise.all([
          db.ref(`${DRIVERS_PATH}/${id}/lastLocation`).once('value').then((s) => s.val()),
          db.ref(`${DRIVERS_PATH}/${id}/name`).once('value').then((s) => s.val()),
          db.ref(`${NICKNAMES_PATH}/${id}`).once('value').then((s) => s.val())
        ]);
        info[id] = { loc, name: AL.driverName(nick, { name }) };
      })
    );

    for (const [id, alert, raw] of live) {
      const { loc, name } = info[alert.driverId] || {};
      const d = AL.decide({ ...alert, lastRouteAt: raw.lastRouteAt }, loc, now);
      const upd = { lastCheckAt: now };
      if (d.km != null) upd.lastKm = Math.round(d.km * 10) / 10;
      let fire = d.fire;
      let min = null;
      if (d.askRoute) {
        upd.lastRouteAt = now;
        try {
          min = await driveMinutes({ lat: Number(loc.lat), lng: Number(loc.lng) }, alert);
          if (min != null) {
            upd.lastMin = Math.round(min);
            upd.lastError = null;
            fire = min <= alert.value;
          }
        } catch (err) {
          upd.lastError = 'Drive time check failed';
          logger.error(`driverAlerts: drive time failed for ${id}`, err);
        }
      }
      if (fire) {
        const msg = AL.message(alert, name, d.km, min, now);
        let sent = 0;
        try {
          sent = await sendAlert(db, id, alert, msg);
        } catch (err) {
          logger.error(`driverAlerts: sending ${id} failed`, err);
        }
        Object.assign(upd, { on: false, firedAt: now, firedTitle: msg.title, sentTo: sent });
        logger.info('driverAlerts: fired', { id, title: msg.title, sentTo: sent });
      }
      // Not .update: on an alert deleted meanwhile, that would bring part of it back.
      // null in, null out: the first try may run before the alert is loaded, and is then retried with it.
      await db.ref(`${ALERTS_PATH}/${id}`).transaction((cur) => (cur === null ? null : { ...cur, ...upd }));
    }
  }
);
