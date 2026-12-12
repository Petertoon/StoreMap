// Delivery by Lokaal - server
// Instant price by class (minimum + mileage), requests, Wix payment hand-off,
// business sign-in, driver page, dispatch/admin.

const express = require('express');
const { Pool } = require('pg');
const crypto = require('crypto');
const path = require('path');

const PORT = process.env.PORT || 3000;
const SESSION_SECRET = process.env.SESSION_SECRET || 'change-this-secret';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const PAYMENT_SECRET = process.env.PAYMENT_SECRET || '';
const GOOGLE_MAPS_KEY = process.env.GOOGLE_MAPS_KEY || '';
const PAY_PAGE_URL = (process.env.PAY_PAGE_URL || '').trim();
const CONTACT_PHONE = process.env.CONTACT_PHONE || '';
// Text alerts to drivers (optional) - Twilio. Without these, everything works except the texts.
const TWILIO_ACCOUNT_SID = (process.env.TWILIO_ACCOUNT_SID || '').trim();
const TWILIO_AUTH_TOKEN = (process.env.TWILIO_AUTH_TOKEN || '').trim();
const TWILIO_FROM = (process.env.TWILIO_FROM || '').trim(); // +14325551234, or a Messaging Service SID (MG...)
const PUBLIC_URL = (process.env.PUBLIC_URL || '').trim().replace(/\/$/, ''); // e.g. https://lokaal-delivery.onrender.com

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false,
});
const q = (text, params) => pool.query(text, params);

const app = express();
app.use(express.json({ limit: '200kb' }));

// ---------- helpers ----------
const VEHICLE_RANK = { car: 1, pickup: 2, truck_trailer: 3 };
const VEHICLE_LABEL = { car: 'Any car', pickup: 'Pickup truck', truck_trailer: 'Truck & trailer' };
const DRIVER_TYPES = ['own', 'contractor', 'staff'];
const r1 = (n) => Math.round(n * 10) / 10;
const r2 = (n) => Math.round(n * 100) / 100;
const str = (v, max = 300) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const optNum = (v) => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function hashCode(code) {
  return crypto.createHash('sha256').update(SESSION_SECRET + ':' + String(code).trim().toUpperCase()).digest('hex');
}
function newCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let c = '';
  for (let i = 0; i < 7; i++) c += chars[crypto.randomInt(chars.length)];
  return c;
}
function signToken(payload) {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + 1000 * 60 * 60 * 24 * 30 })).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  return body + '.' + sig;
}
function readToken(req, role) {
  const h = req.headers.authorization || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : '';
  const [body, sig] = t.split('.');
  if (!body || !sig) return null;
  const good = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  if (!safeEqual(sig, good)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (p.exp < Date.now() || p.role !== role) return null;
    return p;
  } catch { return null; }
}
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  console.error(e);
  res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong. Please try again.' });
});
const fail = (status, message) => Object.assign(new Error(message), { status });

function adminAuth(req, res, next) {
  if (!ADMIN_PASSWORD) return res.status(503).send('Set ADMIN_PASSWORD in Render to use the admin.');
  const h = req.headers.authorization || '';
  const pass = h.startsWith('Basic ') ? Buffer.from(h.slice(6), 'base64').toString().split(':').slice(1).join(':') : '';
  if (pass && safeEqual(pass, ADMIN_PASSWORD)) return next();
  res.set('WWW-Authenticate', 'Basic realm="Lokaal Delivery Admin"');
  res.status(401).send('Admin password required.');
}

// ---------- database ----------
async function initDb() {
  await q(`
    CREATE TABLE IF NOT EXISTS towns (
      id SERIAL PRIMARY KEY, name TEXT NOT NULL, region TEXT DEFAULT '',
      base_address TEXT DEFAULT '', active BOOLEAN DEFAULT TRUE);
    CREATE TABLE IF NOT EXISTS classes (
      id SERIAL PRIMARY KEY, name TEXT NOT NULL, description TEXT DEFAULT '',
      vehicle TEXT DEFAULT 'car', min_charge DOUBLE PRECISION DEFAULT 0,
      per_mile DOUBLE PRECISION DEFAULT 0, max_instant_miles DOUBLE PRECISION DEFAULT 0,
      include_deadhead BOOLEAN DEFAULT FALSE, extras JSONB DEFAULT '[]',
      active BOOLEAN DEFAULT TRUE, sort INT DEFAULT 0);
    CREATE TABLE IF NOT EXISTS businesses (
      id SERIAL PRIMARY KEY, name TEXT NOT NULL, town_id INT REFERENCES towns(id),
      address TEXT DEFAULT '', phone TEXT DEFAULT '', code_hash TEXT, active BOOLEAN DEFAULT TRUE);
    CREATE TABLE IF NOT EXISTS drivers (
      id SERIAL PRIMARY KEY, name TEXT NOT NULL, phone TEXT DEFAULT '',
      type TEXT DEFAULT 'own', vehicle TEXT DEFAULT 'car', town_id INT REFERENCES towns(id),
      business_id INT REFERENCES businesses(id), code_hash TEXT, active BOOLEAN DEFAULT TRUE);
    CREATE TABLE IF NOT EXISTS jobs (
      id SERIAL PRIMARY KEY, token TEXT NOT NULL,
      town_id INT REFERENCES towns(id), class_id INT REFERENCES classes(id), class_name TEXT,
      business_id INT REFERENCES businesses(id),
      pickup_address TEXT, pickup_name TEXT, pickup_phone TEXT,
      dropoff_address TEXT, dropoff_name TEXT, dropoff_phone TEXT, notes TEXT DEFAULT '',
      trip_miles DOUBLE PRECISION, deadhead_miles DOUBLE PRECISION, priced_miles DOUBLE PRECISION,
      extras JSONB DEFAULT '[]', price DOUBLE PRECISION,
      status TEXT NOT NULL, driver_id INT REFERENCES drivers(id), payment_id TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW(),
      paid_at TIMESTAMPTZ, picked_up_at TIMESTAMPTZ, delivered_at TIMESTAMPTZ);
    CREATE INDEX IF NOT EXISTS jobs_status_idx ON jobs(status);
    -- Map pins (added in v1.1)
    ALTER TABLE jobs ADD COLUMN IF NOT EXISTS pickup_lat DOUBLE PRECISION;
    ALTER TABLE jobs ADD COLUMN IF NOT EXISTS pickup_lng DOUBLE PRECISION;
    ALTER TABLE jobs ADD COLUMN IF NOT EXISTS dropoff_lat DOUBLE PRECISION;
    ALTER TABLE jobs ADD COLUMN IF NOT EXISTS dropoff_lng DOUBLE PRECISION;
    ALTER TABLE towns ADD COLUMN IF NOT EXISTS center_lat DOUBLE PRECISION;
    ALTER TABLE towns ADD COLUMN IF NOT EXISTS center_lng DOUBLE PRECISION;
    -- Delivery on/off per town (v1.3): a paused town stays in the list but can't take new requests
    ALTER TABLE towns ADD COLUMN IF NOT EXISTS paused BOOLEAN DEFAULT FALSE;
    ALTER TABLE towns ADD COLUMN IF NOT EXISTS pause_message TEXT DEFAULT '';
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value JSONB);
    -- Text alerts for new jobs (v1.4)
    ALTER TABLE drivers ADD COLUMN IF NOT EXISTS sms_alerts BOOLEAN DEFAULT TRUE;
    -- Drive with Lokaal applications (v1.5)
    CREATE TABLE IF NOT EXISTS driver_applications (
      id SERIAL PRIMARY KEY, name TEXT, phone TEXT, email TEXT, town_id INT, town_other TEXT,
      vehicle TEXT, vehicle_desc TEXT, availability TEXT, about TEXT, ok_license BOOLEAN, ok_insurance BOOLEAN,
      ok_age BOOLEAN, status TEXT DEFAULT 'new', driver_id INT, created_at TIMESTAMPTZ DEFAULT NOW(), decided_at TIMESTAMPTZ);
  `);

  const towns = await q('SELECT COUNT(*)::int AS n FROM towns');
  if (towns.rows[0].n === 0) {
    await q(`INSERT INTO towns (name, region, base_address, center_lat, center_lng)
             VALUES ('Seminole', '432', 'Seminole, TX', 32.7190, -102.6449)`);
  }
  await q(`UPDATE towns SET center_lat=32.7190, center_lng=-102.6449 WHERE name='Seminole' AND center_lat IS NULL`);
  const classes = await q('SELECT COUNT(*)::int AS n FROM classes');
  if (classes.rows[0].n === 0) {
    // Starting rates are placeholders - change them in Admin > Classes & rates.
    const seed = [
      ['Food', 'Restaurant and grocery orders, kept hot or cold', 'car', 8, 1.5, 15, false, [], 1],
      ['Small package', 'Boxes, bags, parts, documents', 'car', 10, 1.5, 40, false, [], 2],
      ['Large item', 'Furniture, appliances, feed - needs a pickup', 'pickup', 35, 2.25, 60, true, [{ name: 'Loading help', price: 25 }], 3],
      ['Truck & trailer', 'Equipment, panels, big loads', 'truck_trailer', 75, 3, 100, true, [{ name: 'Loading help', price: 25 }, { name: 'Wait time (30 min)', price: 30 }], 4],
    ];
    for (const s of seed) {
      await q(`INSERT INTO classes (name, description, vehicle, min_charge, per_mile, max_instant_miles, include_deadhead, extras, sort)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [s[0], s[1], s[2], s[3], s[4], s[5], s[6], JSON.stringify(s[7]), s[8]]);
    }
  }
}

// ---------- delivery on/off ----------
// "Pause everything" switch (bad weather, no drivers) - kept in the settings table
async function pauseAll() {
  const r = (await q("SELECT value FROM settings WHERE key='pause_all'")).rows[0];
  return r && r.value && r.value.on ? { on: true, message: r.value.message || '' } : { on: false, message: '' };
}
const DEFAULT_PAUSE_MSG = 'Delivery is paused here right now. Please check back soon.';
// null = taking requests; otherwise the message to show
async function closedMessage(town) {
  const all = await pauseAll();
  if (all.on) return all.message || 'Delivery is paused right now. Please check back soon.';
  if (town.paused) return town.pause_message || DEFAULT_PAUSE_MSG;
  return null;
}

// ---------- text alerts to drivers (Twilio) ----------
const smsReady = () => !!(TWILIO_ACCOUNT_SID && TWILIO_AUTH_TOKEN && TWILIO_FROM);
function e164(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  if (d.length === 10) return '+1' + d;
  if (d.length === 11 && d[0] === '1') return '+' + d;
  return null;
}
async function sendText(to, body) {
  const num = e164(to);
  if (!smsReady() || !num) return { ok: false, error: !num ? 'no valid phone number' : 'texting not set up' };
  const form = new URLSearchParams({ To: num, Body: body });
  form.set(TWILIO_FROM.startsWith('MG') ? 'MessagingServiceSid' : 'From', TWILIO_FROM);
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(TWILIO_ACCOUNT_SID + ':' + TWILIO_AUTH_TOKEN).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { console.warn('Text to', num.slice(0, -4) + '****', 'failed:', d.message || r.status); return { ok: false, error: d.message || 'HTTP ' + r.status }; }
  return { ok: true };
}
const baseUrl = (req) => PUBLIC_URL || (req ? `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}` : '');
// Text every driver who could take this job (their town, a big enough vehicle, texts turned on)
async function alertDrivers(jobId, req) {
  if (!smsReady()) return;
  try {
    const j = (await q(`SELECT j.*, c.vehicle, t.name AS town_name FROM jobs j JOIN classes c ON c.id=j.class_id
                        LEFT JOIN towns t ON t.id=j.town_id WHERE j.id=$1`, [jobId])).rows[0];
    if (!j || j.status !== 'open' || j.driver_id) return;
    const need = VEHICLE_RANK[j.vehicle] || 1;
    const drivers = (await q(`SELECT * FROM drivers WHERE active AND sms_alerts AND town_id=$1`, [j.town_id])).rows
      .filter((d) => (VEHICLE_RANK[d.vehicle] || 1) >= need && (d.type !== 'staff' || d.business_id === j.business_id));
    const body = `Lokaal Delivery: new ${j.class_name} job #${j.id}${j.town_name ? ' in ' + j.town_name : ''}`
      + `${j.price != null ? ', ' + money(j.price) : ''}, ${j.trip_miles} mi. First to take it gets it: ${baseUrl(req)}/driver.html`;
    for (const d of drivers) await sendText(d.phone, body);
  } catch (e) { console.warn('Driver alerts failed', e.message); }
}
const money = (n) => '$' + Number(n || 0).toFixed(2);

// ---------- simple per-phone-network limit for public forms ----------
const hitLog = new Map();
function tooMany(kind, req, max, minutes) {
  const k = kind + '|' + (req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
  const now = Date.now(), list = (hitLog.get(k) || []).filter((t) => t > now - minutes * 60000);
  list.push(now); hitLog.set(k, list);
  return list.length > max;
}

// ---------- mileage & pricing ----------
// A place is either { address } or { lat, lng } (a dropped map pin).
const waypoint = (p) => (p.lat != null
  ? { location: { latLng: { latitude: p.lat, longitude: p.lng } } }
  : { address: p.address });
const latLng = (loc) => (loc && loc.latLng ? { lat: loc.latLng.latitude, lng: loc.latLng.longitude } : null);

async function drivingRoute(from, to) {
  if (!GOOGLE_MAPS_KEY) throw fail(503, 'Instant pricing is not set up yet (missing Google Maps key).');
  // Google Routes API (replaces the older Distance Matrix API)
  const r = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': GOOGLE_MAPS_KEY,
      'X-Goog-FieldMask': 'routes.distanceMeters,routes.legs.startLocation,routes.legs.endLocation',
    },
    body: JSON.stringify({ origin: waypoint(from), destination: waypoint(to), travelMode: 'DRIVE', units: 'IMPERIAL' }),
  });
  const d = await r.json().catch(() => ({}));
  const route = d.routes && d.routes[0];
  if (!r.ok || !route || !route.distanceMeters) {
    console.warn('Distance lookup failed', r.status, JSON.stringify(d.error || d).slice(0, 300));
    if (r.status === 403 || r.status === 401) throw fail(503, 'Instant pricing is not set up correctly (Google key or Routes API).');
    throw fail(400, 'We could not find a driving route between those places. Check the addresses or move the pins closer to a road.');
  }
  const leg = route.legs && route.legs[0];
  return { miles: route.distanceMeters / 1609.344, start: latLng(leg && leg.startLocation), end: latLng(leg && leg.endLocation) };
}

function readPlace(body, prefix, label) {
  const lat = Number(body[prefix + 'Lat']);
  const lng = Number(body[prefix + 'Lng']);
  const hasPin = body[prefix + 'Lat'] != null && body[prefix + 'Lat'] !== '' && Number.isFinite(lat) && Number.isFinite(lng)
    && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
  let address = str(body[prefix + 'Address']);
  if (hasPin) {
    if (!address) address = `Map pin (${lat.toFixed(5)}, ${lng.toFixed(5)})`;
    return { lat, lng, address };
  }
  if (address.length < 5) throw fail(400, `Enter the ${label} address or drop a pin on the map.`);
  return { lat: null, lng: null, address };
}

async function buildQuote(body) {
  const townId = parseInt(body.townId, 10);
  const classId = parseInt(body.classId, 10);
  if (!townId || !classId) throw fail(400, 'Choose a town and a delivery class.');
  const pickupPlace = readPlace(body, 'pickup', 'pickup');
  const dropoffPlace = readPlace(body, 'dropoff', 'drop-off');

  const town = (await q('SELECT * FROM towns WHERE id=$1 AND active', [townId])).rows[0];
  const cls = (await q('SELECT * FROM classes WHERE id=$1 AND active', [classId])).rows[0];
  if (!town || !cls) throw fail(400, 'That town or class is not available.');
  const closed = await closedMessage(town);
  if (closed) throw fail(409, closed);

  const route = await drivingRoute(pickupPlace, dropoffPlace);
  const trip = route.miles;
  // Keep exact spots for the map: the pin if dropped, otherwise where Google placed the address
  const pickupPt = pickupPlace.lat != null ? pickupPlace : (route.start || {});
  const dropoffPt = dropoffPlace.lat != null ? dropoffPlace : (route.end || {});
  let deadhead = 0;
  if (cls.include_deadhead && town.base_address) {
    deadhead = (await drivingRoute({ address: town.base_address }, pickupPlace)).miles;
  }
  const pickup = pickupPlace.address;
  const dropoff = dropoffPlace.address;

  const pricedMiles = r1(trip + deadhead);
  const wanted = Array.isArray(body.extras) ? body.extras.map(String) : [];
  const extras = (cls.extras || []).filter((e) => wanted.includes(e.name));
  const extrasTotal = r2(extras.reduce((s, e) => s + num(e.price), 0));
  const mileageCharge = r2(pricedMiles * cls.per_mile);
  const usedMinimum = mileageCharge < cls.min_charge;
  const callForPrice = cls.max_instant_miles > 0 && pricedMiles > cls.max_instant_miles;
  const total = callForPrice ? null : r2(Math.max(cls.min_charge, mileageCharge) + extrasTotal);

  return {
    town, cls, pickup, dropoff, pickupPt, dropoffPt,
    quote: {
      className: cls.name, tripMiles: r1(trip), deadheadMiles: r1(deadhead), pricedMiles,
      minimum: cls.min_charge, perMile: cls.per_mile, mileageCharge, usedMinimum,
      extras, extrasTotal, total, callForPrice, maxInstantMiles: cls.max_instant_miles,
      contactPhone: CONTACT_PHONE,
    },
  };
}

const payUrl = (job) => (PAY_PAGE_URL && job.status === 'awaiting_payment'
  ? `${PAY_PAGE_URL}${PAY_PAGE_URL.includes('?') ? '&' : '?'}job=${job.id}&t=${job.token}` : null);
const trackUrl = (job) => `/track.html?job=${job.id}&t=${job.token}`;

// ---------- public API ----------
app.get('/api/health', (req, res) => res.json({ ok: true }));

app.get('/api/options', wrap(async (req, res) => {
  const all = await pauseAll();
  const towns = (await q('SELECT id, name, region, center_lat, center_lng, paused, pause_message FROM towns WHERE active ORDER BY name')).rows
    .map((t) => ({ ...t, open: !all.on && !t.paused,
      closedMessage: all.on ? (all.message || 'Delivery is paused right now. Please check back soon.') : (t.paused ? (t.pause_message || DEFAULT_PAUSE_MSG) : '') }));
  const classes = (await q(`SELECT id, name, description, vehicle, min_charge, per_mile, extras
                            FROM classes WHERE active ORDER BY sort, id`)).rows
    .map((c) => ({ ...c, vehicleLabel: VEHICLE_LABEL[c.vehicle] || c.vehicle }));
  res.json({ towns, classes, contactPhone: CONTACT_PHONE });
}));

// "Drive with Lokaal" - anyone can apply; you approve in Admin > Applicants
app.post('/api/driver-applications', wrap(async (req, res) => {
  if (tooMany('apply', req, 3, 60)) throw fail(429, 'Too many applications from this phone. Try again later.');
  const b = req.body || {};
  const name = str(b.name, 120), phone = String(b.phone || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  if (!name) throw fail(400, 'Enter your name.');
  if (phone.length !== 10) throw fail(400, 'Enter a 10-digit phone number.');
  const townId = parseInt(b.town_id, 10) || null, townOther = str(b.town_other, 80);
  if (!townId && !townOther) throw fail(400, 'Pick the town you would drive in.');
  if (!VEHICLE_RANK[b.vehicle]) throw fail(400, 'Pick your vehicle.');
  if (!(b.ok_license && b.ok_insurance && b.ok_age)) throw fail(400, 'Please confirm the three requirements.');
  const dup = await q(`SELECT id FROM driver_applications WHERE phone=$1 AND status='new'`, [phone]);
  if (dup.rowCount) throw fail(409, 'We already have your application. We\'ll be in touch soon.');
  await q(`INSERT INTO driver_applications (name, phone, email, town_id, town_other, vehicle, vehicle_desc, availability, about, ok_license, ok_insurance, ok_age)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true,true,true)`,
    [name, phone, str(b.email, 120), townId, townId ? '' : townOther, b.vehicle, str(b.vehicle_desc, 120), str(b.availability, 200), str(b.about, 600)]);
  // let the owner know (if texting is set up and CONTACT_PHONE is set)
  if (CONTACT_PHONE) sendText(CONTACT_PHONE, `Lokaal Delivery: new driver application from ${name}. See Admin > Applicants.`).catch(() => {});
  res.json({ ok: true });
}));

// Which towns are taking deliveries - read by the Lokaal app to show or hide its "Get it delivered" buttons
app.get('/api/service', wrap(async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Cache-Control', 'public, max-age=60');
  const all = await pauseAll();
  const towns = (await q('SELECT name, region, paused FROM towns WHERE active ORDER BY name')).rows;
  res.json({ pausedAll: all.on, towns: towns.map((t) => ({ name: t.name, region: t.region, on: !all.on && !t.paused })) });
}));

app.post('/api/quote', wrap(async (req, res) => {
  const { quote } = await buildQuote(req.body);
  res.json(quote);
}));

app.post('/api/requests', wrap(async (req, res) => {
  const b = req.body;
  const biz = readToken(req, 'business');
  const { town, cls, pickup, dropoff, pickupPt, dropoffPt, quote } = await buildQuote(b);
  const pickupName = str(b.pickupName, 120), pickupPhone = str(b.pickupPhone, 40);
  const dropoffName = str(b.dropoffName, 120), dropoffPhone = str(b.dropoffPhone, 40);
  if (!pickupName || !pickupPhone || !dropoffName || !dropoffPhone) {
    throw fail(400, 'Enter a name and phone number for both pickup and drop-off.');
  }
  const status = quote.callForPrice ? 'quote_needed' : 'awaiting_payment';
  const token = crypto.randomBytes(12).toString('hex');
  const job = (await q(`
    INSERT INTO jobs (token, town_id, class_id, class_name, business_id,
      pickup_address, pickup_name, pickup_phone, dropoff_address, dropoff_name, dropoff_phone, notes,
      trip_miles, deadhead_miles, priced_miles, extras, price, status,
      pickup_lat, pickup_lng, dropoff_lat, dropoff_lng)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) RETURNING *`,
  [token, town.id, cls.id, cls.name, biz ? biz.id : null,
    pickup, pickupName, pickupPhone, dropoff, dropoffName, dropoffPhone, str(b.notes, 1000),
    quote.tripMiles, quote.deadheadMiles, quote.pricedMiles, JSON.stringify(quote.extras), quote.total, status,
    pickupPt.lat ?? null, pickupPt.lng ?? null, dropoffPt.lat ?? null, dropoffPt.lng ?? null])).rows[0];
  res.json({ id: job.id, status: job.status, total: job.price, payUrl: payUrl(job), trackUrl: trackUrl(job) });
}));

app.get('/api/track/:id', wrap(async (req, res) => {
  const job = (await q(`SELECT j.*, d.name AS driver_name FROM jobs j LEFT JOIN drivers d ON d.id=j.driver_id WHERE j.id=$1`,
    [parseInt(req.params.id, 10) || 0])).rows[0];
  if (!job || !safeEqual(job.token, str(req.query.t, 64))) throw fail(404, 'Delivery not found.');
  res.json({
    id: job.id, status: job.status, className: job.class_name, total: job.price,
    pickupAddress: job.pickup_address, dropoffAddress: job.dropoff_address,
    driver: job.driver_name ? job.driver_name.split(' ')[0] : null,
    createdAt: job.created_at, pickedUpAt: job.picked_up_at, deliveredAt: job.delivered_at,
    payUrl: payUrl(job), contactPhone: CONTACT_PHONE,
  });
}));

// ---------- Wix payment hand-off (called by the Velo code on Lokaalhome1.com) ----------
function checkPaymentSecret(req) {
  if (!PAYMENT_SECRET || !safeEqual(str(req.body.secret || req.query.secret, 200), PAYMENT_SECRET)) {
    throw fail(403, 'Not allowed.');
  }
}
app.post('/api/pay-info', wrap(async (req, res) => {
  checkPaymentSecret(req);
  const job = (await q('SELECT * FROM jobs WHERE id=$1', [parseInt(req.body.jobId, 10) || 0])).rows[0];
  if (!job || !safeEqual(job.token, str(req.body.token, 64))) throw fail(404, 'Delivery not found.');
  if (job.status !== 'awaiting_payment') throw fail(409, 'This delivery is not waiting for payment.');
  res.json({ id: job.id, amount: job.price, description: `Delivery by Lokaal #${job.id} - ${job.class_name}`, trackPath: trackUrl(job) });
}));
app.post('/api/payments/link', wrap(async (req, res) => {
  checkPaymentSecret(req);
  const r = await q(`UPDATE jobs SET payment_id=$1, updated_at=NOW() WHERE id=$2 AND token=$3 AND status='awaiting_payment' RETURNING id`,
    [str(req.body.paymentId, 100), parseInt(req.body.jobId, 10) || 0, str(req.body.token, 64)]);
  if (!r.rowCount) throw fail(404, 'Delivery not found.');
  res.json({ ok: true });
}));
app.post('/api/payments/confirm', wrap(async (req, res) => {
  checkPaymentSecret(req);
  const pid = str(req.body.paymentId, 100);
  if (!pid) throw fail(400, 'Missing payment id.');
  const r = await q(`UPDATE jobs SET status='open', paid_at=NOW(), updated_at=NOW()
                     WHERE payment_id=$1 AND status='awaiting_payment' RETURNING id`, [pid]);
  res.json({ ok: true, updated: r.rowCount });
  r.rows.forEach((row) => alertDrivers(row.id, req)); // texts go out after Wix has its answer
}));

// ---------- business ----------
app.post('/api/business/login', wrap(async (req, res) => {
  const code = str(req.body.code, 20);
  const biz = code && (await q('SELECT * FROM businesses WHERE code_hash=$1 AND active', [hashCode(code)])).rows[0];
  if (!biz) throw fail(401, 'That business code was not recognized.');
  res.json({ token: signToken({ role: 'business', id: biz.id }), business: { id: biz.id, name: biz.name, address: biz.address, phone: biz.phone, townId: biz.town_id } });
}));
app.get('/api/business/jobs', wrap(async (req, res) => {
  const t = readToken(req, 'business');
  if (!t) throw fail(401, 'Please sign in again.');
  const rows = (await q(`SELECT id, token, status, class_name, dropoff_name, dropoff_address, price, created_at
                         FROM jobs WHERE business_id=$1 ORDER BY id DESC LIMIT 50`, [t.id])).rows;
  res.json(rows.map((j) => ({ ...j, payUrl: payUrl(j), trackUrl: trackUrl(j), token: undefined })));
}));

// ---------- drivers ----------
async function currentDriver(req) {
  const t = readToken(req, 'driver');
  if (!t) throw fail(401, 'Please sign in again.');
  const d = (await q('SELECT * FROM drivers WHERE id=$1 AND active', [t.id])).rows[0];
  if (!d) throw fail(401, 'Please sign in again.');
  return d;
}
function eligibleSql(alias = 'j') {
  // $1 = driver town, $2 = driver vehicle rank, $3 = driver type, $4 = driver business
  return `${alias}.town_id = $1
    AND (CASE c.vehicle WHEN 'car' THEN 1 WHEN 'pickup' THEN 2 WHEN 'truck_trailer' THEN 3 ELSE 1 END) <= $2
    AND ($3 <> 'staff' OR ${alias}.business_id = $4)`;
}
const driverParams = (d) => [d.town_id, VEHICLE_RANK[d.vehicle] || 1, d.type, d.business_id];
const driverJob = (j) => ({
  id: j.id, status: j.status, className: j.class_name, price: j.price, notes: j.notes,
  pickupAddress: j.pickup_address, pickupName: j.pickup_name, pickupPhone: j.pickup_phone,
  dropoffAddress: j.dropoff_address, dropoffName: j.dropoff_name, dropoffPhone: j.dropoff_phone,
  tripMiles: j.trip_miles, extras: j.extras, createdAt: j.created_at,
  pickupLat: j.pickup_lat, pickupLng: j.pickup_lng, dropoffLat: j.dropoff_lat, dropoffLng: j.dropoff_lng,
});

app.post('/api/driver/login', wrap(async (req, res) => {
  const code = str(req.body.code, 20);
  const d = code && (await q('SELECT * FROM drivers WHERE code_hash=$1 AND active', [hashCode(code)])).rows[0];
  if (!d) throw fail(401, 'That driver code was not recognized.');
  res.json({ token: signToken({ role: 'driver', id: d.id }), driver: { name: d.name, vehicle: VEHICLE_LABEL[d.vehicle] } });
}));
app.get('/api/driver/jobs', wrap(async (req, res) => {
  const d = await currentDriver(req);
  const mine = (await q(`SELECT * FROM jobs WHERE driver_id=$1 AND status IN ('assigned','picked_up') ORDER BY id`, [d.id])).rows;
  const available = (await q(`SELECT j.* FROM jobs j JOIN classes c ON c.id=j.class_id
                              WHERE j.status='open' AND j.driver_id IS NULL AND ${eligibleSql()} ORDER BY j.id`, driverParams(d))).rows;
  res.json({ driver: { name: d.name, vehicle: VEHICLE_LABEL[d.vehicle] }, mine: mine.map(driverJob), available: available.map(driverJob) });
}));
app.post('/api/driver/jobs/:id/claim', wrap(async (req, res) => {
  const d = await currentDriver(req);
  const r = await q(`UPDATE jobs j SET driver_id=$5, status='assigned', updated_at=NOW()
                     FROM classes c WHERE c.id=j.class_id AND j.id=$6 AND j.status='open' AND j.driver_id IS NULL
                     AND ${eligibleSql()} RETURNING j.id`, [...driverParams(d), d.id, parseInt(req.params.id, 10) || 0]);
  if (!r.rowCount) throw fail(409, 'That job was already taken or is not available to you.');
  res.json({ ok: true });
}));
app.post('/api/driver/jobs/:id/status', wrap(async (req, res) => {
  const d = await currentDriver(req);
  const next = req.body.status;
  const from = { picked_up: 'assigned', delivered: 'picked_up' }[next];
  if (!from) throw fail(400, 'Unknown status.');
  const stamp = next === 'picked_up' ? 'picked_up_at' : 'delivered_at';
  const r = await q(`UPDATE jobs SET status=$1, ${stamp}=NOW(), updated_at=NOW()
                     WHERE id=$2 AND driver_id=$3 AND status=$4 RETURNING id`, [next, parseInt(req.params.id, 10) || 0, d.id, from]);
  if (!r.rowCount) throw fail(409, 'That job could not be updated. Refresh and try again.');
  res.json({ ok: true });
}));

// ---------- admin / dispatch ----------
const admin = express.Router();
admin.use(adminAuth);

admin.get('/summary', wrap(async (req, res) => {
  const towns = (await q('SELECT * FROM towns ORDER BY name')).rows;
  const classes = (await q('SELECT * FROM classes ORDER BY sort, id')).rows;
  const businesses = (await q('SELECT id, name, town_id, address, phone, active FROM businesses ORDER BY name')).rows;
  const drivers = (await q('SELECT id, name, phone, type, vehicle, town_id, business_id, active, sms_alerts FROM drivers ORDER BY name')).rows;
  res.json({ towns, classes, businesses, drivers, payPageSet: !!PAY_PAGE_URL, mapsSet: !!GOOGLE_MAPS_KEY, smsSet: smsReady(),
    newApplicants: Number((await q(`SELECT COUNT(*) FROM driver_applications WHERE status='new'`)).rows[0].count), pauseAll: await pauseAll() });
}));

// On / Off switches: one town, or everything at once
admin.post('/towns/:id/service', wrap(async (req, res) => {
  const on = req.body.on !== false;
  const r = await q('UPDATE towns SET paused=$1, pause_message=COALESCE($2, pause_message) WHERE id=$3 RETURNING id',
    [!on, req.body.message == null ? null : str(req.body.message, 200), parseInt(req.params.id, 10) || 0]);
  if (!r.rowCount) throw fail(404, 'Town not found.');
  res.json({ ok: true });
}));
admin.post('/pause-all', wrap(async (req, res) => {
  const value = { on: !!req.body.on, message: str(req.body.message, 200) };
  await q(`INSERT INTO settings (key, value) VALUES ('pause_all', $1) ON CONFLICT (key) DO UPDATE SET value=$1`, [JSON.stringify(value)]);
  res.json({ ok: true });
}));

admin.get('/jobs', wrap(async (req, res) => {
  const active = req.query.view !== 'done';
  const rows = (await q(`SELECT j.*, d.name AS driver_name, b.name AS business_name, t.name AS town_name, c.vehicle
      FROM jobs j LEFT JOIN drivers d ON d.id=j.driver_id LEFT JOIN businesses b ON b.id=j.business_id
      LEFT JOIN towns t ON t.id=j.town_id LEFT JOIN classes c ON c.id=j.class_id
      WHERE ${active ? `j.status NOT IN ('delivered','cancelled')` : `j.status IN ('delivered','cancelled')`}
      ORDER BY j.id ${active ? 'ASC' : 'DESC'} LIMIT 200`)).rows;
  res.json(rows.map((j) => ({ ...j, payUrl: payUrl(j), trackUrl: trackUrl(j) })));
}));

admin.post('/jobs/:id/assign', wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10) || 0;
  const driverId = req.body.driverId ? parseInt(req.body.driverId, 10) : null;
  if (driverId) {
    await q(`UPDATE jobs SET driver_id=$1, status=CASE WHEN status='open' THEN 'assigned' ELSE status END, updated_at=NOW()
             WHERE id=$2 AND status IN ('open','assigned')`, [driverId, id]);
  } else {
    const r = await q(`UPDATE jobs SET driver_id=NULL, status='open', updated_at=NOW() WHERE id=$1 AND status='assigned' RETURNING id`, [id]);
    if (r.rowCount) alertDrivers(id, req);
  }
  res.json({ ok: true });
}));
admin.post('/jobs/:id/status', wrap(async (req, res) => {
  const allowed = ['open', 'assigned', 'picked_up', 'delivered', 'cancelled'];
  const s = req.body.status;
  if (!allowed.includes(s)) throw fail(400, 'Unknown status.');
  const extra = s === 'picked_up' ? ', picked_up_at=NOW()' : s === 'delivered' ? ', delivered_at=NOW()' : s === 'open' ? ', paid_at=COALESCE(paid_at, NOW())' : '';
  const id = parseInt(req.params.id, 10) || 0;
  const before = (await q('SELECT status FROM jobs WHERE id=$1', [id])).rows[0];
  await q(`UPDATE jobs SET status=$1, updated_at=NOW()${extra} WHERE id=$2`, [s, id]);
  if (s === 'open' && before && before.status !== 'open') alertDrivers(id, req);
  res.json({ ok: true });
}));
admin.post('/jobs/:id/price', wrap(async (req, res) => {
  const price = r2(num(req.body.price, -1));
  if (!(price > 0)) throw fail(400, 'Enter a price above zero.');
  const r = await q(`UPDATE jobs SET price=$1, status='awaiting_payment', updated_at=NOW()
                     WHERE id=$2 AND status IN ('quote_needed','awaiting_payment') RETURNING *`, [price, parseInt(req.params.id, 10) || 0]);
  if (!r.rowCount) throw fail(409, 'Price can only be set before the job is paid.');
  res.json({ ok: true, payUrl: payUrl(r.rows[0]) });
}));

function classFields(b) {
  const extras = (Array.isArray(b.extras) ? b.extras : [])
    .map((e) => ({ name: str(e.name, 60), price: r2(num(e.price)) })).filter((e) => e.name);
  return [str(b.name, 60) || 'Unnamed', str(b.description, 200), VEHICLE_RANK[b.vehicle] ? b.vehicle : 'car',
    num(b.min_charge), num(b.per_mile), num(b.max_instant_miles), !!b.include_deadhead,
    JSON.stringify(extras), b.active !== false, parseInt(b.sort, 10) || 0];
}
admin.post('/classes', wrap(async (req, res) => {
  await q(`INSERT INTO classes (name, description, vehicle, min_charge, per_mile, max_instant_miles, include_deadhead, extras, active, sort)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, classFields(req.body));
  res.json({ ok: true });
}));
admin.put('/classes/:id', wrap(async (req, res) => {
  await q(`UPDATE classes SET name=$1, description=$2, vehicle=$3, min_charge=$4, per_mile=$5, max_instant_miles=$6,
           include_deadhead=$7, extras=$8, active=$9, sort=$10 WHERE id=$11`, [...classFields(req.body), parseInt(req.params.id, 10) || 0]);
  res.json({ ok: true });
}));

admin.post('/towns', wrap(async (req, res) => {
  const b = req.body;
  await q('INSERT INTO towns (name, region, base_address, center_lat, center_lng) VALUES ($1,$2,$3,$4,$5)',
    [str(b.name, 80), str(b.region, 20), str(b.base_address), optNum(b.center_lat), optNum(b.center_lng)]);
  res.json({ ok: true });
}));
admin.put('/towns/:id', wrap(async (req, res) => {
  const b = req.body;
  await q('UPDATE towns SET name=$1, region=$2, base_address=$3, active=$4, center_lat=$5, center_lng=$6 WHERE id=$7',
    [str(b.name, 80), str(b.region, 20), str(b.base_address), b.active !== false, optNum(b.center_lat), optNum(b.center_lng),
      parseInt(req.params.id, 10) || 0]);
  res.json({ ok: true });
}));

admin.post('/businesses', wrap(async (req, res) => {
  const b = req.body; const code = newCode();
  await q('INSERT INTO businesses (name, town_id, address, phone, code_hash) VALUES ($1,$2,$3,$4,$5)',
    [str(b.name, 120), parseInt(b.town_id, 10) || null, str(b.address), str(b.phone, 40), hashCode(code)]);
  res.json({ ok: true, code });
}));
admin.put('/businesses/:id', wrap(async (req, res) => {
  const b = req.body;
  await q('UPDATE businesses SET name=$1, town_id=$2, address=$3, phone=$4, active=$5 WHERE id=$6',
    [str(b.name, 120), parseInt(b.town_id, 10) || null, str(b.address), str(b.phone, 40), b.active !== false, parseInt(req.params.id, 10) || 0]);
  res.json({ ok: true });
}));

admin.post('/drivers', wrap(async (req, res) => {
  const b = req.body; const code = newCode();
  await q('INSERT INTO drivers (name, phone, type, vehicle, town_id, business_id, code_hash, sms_alerts) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [str(b.name, 120), str(b.phone, 40), DRIVER_TYPES.includes(b.type) ? b.type : 'own',
      VEHICLE_RANK[b.vehicle] ? b.vehicle : 'car', parseInt(b.town_id, 10) || null,
      b.type === 'staff' ? parseInt(b.business_id, 10) || null : null, hashCode(code), b.sms_alerts !== false]);
  res.json({ ok: true, code });
}));
admin.put('/drivers/:id', wrap(async (req, res) => {
  const b = req.body;
  await q('UPDATE drivers SET name=$1, phone=$2, type=$3, vehicle=$4, town_id=$5, business_id=$6, active=$7, sms_alerts=$8 WHERE id=$9',
    [str(b.name, 120), str(b.phone, 40), DRIVER_TYPES.includes(b.type) ? b.type : 'own',
      VEHICLE_RANK[b.vehicle] ? b.vehicle : 'car', parseInt(b.town_id, 10) || null,
      b.type === 'staff' ? parseInt(b.business_id, 10) || null : null, b.active !== false, b.sms_alerts !== false,
      parseInt(req.params.id, 10) || 0]);
  res.json({ ok: true });
}));
// Applicants: list, approve (makes the driver + a sign-in code, texts it if texting is set up), decline
admin.get('/applications', wrap(async (req, res) => {
  const rows = (await q(`SELECT a.*, t.name AS town_name FROM driver_applications a LEFT JOIN towns t ON t.id=a.town_id
                         ORDER BY (a.status='new') DESC, a.created_at DESC LIMIT 200`)).rows;
  res.json({ applications: rows });
}));
admin.post('/applications/:id/approve', wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10) || 0;
  const a = (await q(`SELECT * FROM driver_applications WHERE id=$1`, [id])).rows[0];
  if (!a) throw fail(404, 'Application not found.');
  if (a.status !== 'new') throw fail(409, 'This application was already ' + a.status + '.');
  const b = req.body || {};
  const townId = parseInt(b.town_id, 10) || a.town_id;
  if (!townId) throw fail(400, 'Pick which town they drive in (add the town in the Towns tab first if it is new).');
  const code = newCode();
  const d = await q(`INSERT INTO drivers (name, phone, type, vehicle, town_id, code_hash, sms_alerts) VALUES ($1,$2,$3,$4,$5,$6,true) RETURNING id`,
    [a.name, a.phone, DRIVER_TYPES.includes(b.type) ? b.type : 'contractor', VEHICLE_RANK[b.vehicle] ? b.vehicle : a.vehicle, townId, hashCode(code)]);
  await q(`UPDATE driver_applications SET status='approved', driver_id=$1, decided_at=NOW() WHERE id=$2`, [d.rows[0].id, id]);
  let texted = false;
  if (b.textCode !== false) {
    const r = await sendText(a.phone, `Welcome to Lokaal Delivery, ${a.name.split(' ')[0]}! Your driver code is ${code}. Sign in here: ${baseUrl(req)}/driver.html`);
    texted = r.ok;
  }
  res.json({ ok: true, code, texted });
}));
admin.post('/applications/:id/decline', wrap(async (req, res) => {
  await q(`UPDATE driver_applications SET status='declined', decided_at=NOW() WHERE id=$1 AND status='new'`, [parseInt(req.params.id, 10) || 0]);
  res.json({ ok: true });
}));

admin.post('/drivers/:id/test-text', wrap(async (req, res) => {
  if (!smsReady()) throw fail(503, 'Texting is not set up yet: add TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM in Render.');
  const d = (await q('SELECT * FROM drivers WHERE id=$1', [parseInt(req.params.id, 10) || 0])).rows[0];
  if (!d) throw fail(404, 'Driver not found.');
  const r = await sendText(d.phone, `Lokaal Delivery test: new job alerts will come to this phone. Driver page: ${baseUrl(req)}/driver.html`);
  if (!r.ok) throw fail(400, 'The text did not go: ' + r.error);
  res.json({ ok: true });
}));

// New sign-in code for a business or driver (old code stops working)
admin.post('/:kind(businesses|drivers)/:id/new-code', wrap(async (req, res) => {
  const code = newCode();
  await q(`UPDATE ${req.params.kind} SET code_hash=$1 WHERE id=$2`, [hashCode(code), parseInt(req.params.id, 10) || 0]);
  res.json({ ok: true, code });
}));

app.use('/api/admin', admin);

// ---------- pages ----------
// Admin page lives in private/ (password protected). Never put admin files in public/.
app.get('/admin', adminAuth, (req, res) => res.sendFile(path.join(__dirname, 'private', 'admin.html')));
app.use(express.static(path.join(__dirname, 'public')));

initDb()
  .then(() => app.listen(PORT, () => console.log('Delivery by Lokaal running on port ' + PORT)))
  .catch((e) => { console.error('Database setup failed', e); process.exit(1); });
