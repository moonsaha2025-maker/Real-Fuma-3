import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, {
  type NextFunction,
  type Request,
  type Response,
} from 'express';

type CareerRankId = 'rookie' | 'street' | 'pro' | 'elite' | 'legend';

interface CarUpgrades {
  engine: number;
  turbo: number;
  tires: number;
  suspension: number;
  brakes: number;
  nitro: number;
}

const RANK_ORDER: CareerRankId[] = ['rookie', 'street', 'pro', 'elite', 'legend'];
const RANK_INFO: Record<CareerRankId, { minXp: number; minRep: number }> = {
  rookie: { minXp: 0, minRep: 0 },
  street: { minXp: 1200, minRep: 400 },
  pro: { minXp: 4000, minRep: 1400 },
  elite: { minXp: 9500, minRep: 3200 },
  legend: { minXp: 20000, minRep: 7500 },
};

const CAR_BASE_TOP_SPEED_KMH: Record<string, number> = {
  mclaren_760s: 342,
  toyota_supra_mk5: 274,
  nissan_gtr_r35: 315,
  porsche_911_gt3: 312,
  ferrari_f9_corsa: 356,
  koenigsegg_valkyrie_jesk: 455,
};

function getMaxPlausibleCarSpeedKmh(carId: string, upgrades: CarUpgrades): number {
  const baseTop = CAR_BASE_TOP_SPEED_KMH[carId] ?? 342;
  const topWithParts = baseTop + upgrades.engine * 12 + upgrades.turbo * 14;
  const nitroMult = 1.32 + upgrades.nitro * 0.08;
  return Math.round(topWithParts * nitroMult + 42);
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface FirebaseAppletConfig {
  projectId?: string;
}

function loadFirebaseProjectId(): string {
  try {
    const raw = fs.readFileSync(
      path.join(__dirname, 'firebase-applet-config.json'),
      'utf8',
    );
    const parsed = JSON.parse(raw) as FirebaseAppletConfig;
    return parsed.projectId || '';
  } catch {
    return '';
  }
}

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';
const FIREBASE_PROJECT_ID = loadFirebaseProjectId();
const WORLD_BOUND = 960;
const DEFAULT_LAUNCH_AT_ISO = '2026-12-16T00:00:00.000Z';
const LAUNCH_AT_ISO = (process.env.LAUNCH_AT_ISO || DEFAULT_LAUNCH_AT_ISO).trim();
const parsedLaunchAtMs = Date.parse(LAUNCH_AT_ISO);
const LAUNCH_AT_MS = Number.isFinite(parsedLaunchAtMs)
  ? parsedLaunchAtMs
  : Date.parse(DEFAULT_LAUNCH_AT_ISO);

// Ephemeral CSPRNG fallback guarantees zero hardcoded secret literals
const RUNTIME_HMAC_SECRET =
  process.env.ANTICHEAT_HMAC_SECRET && process.env.ANTICHEAT_HMAC_SECRET.length >= 16
    ? process.env.ANTICHEAT_HMAC_SECRET
    : crypto.randomBytes(32).toString('hex');

const CANONICAL_EVENTS: Record<
  string,
  {
    laps: number;
    minSecPerLap: number;
    maxCash: number;
    maxXp: number;
    maxRep: number;
    maxDrift: number;
  }
> = {
  evt_coastal_gp: { laps: 2, minSecPerLap: 24, maxCash: 45000, maxXp: 1200, maxRep: 600, maxDrift: 250000 },
  evt_canyon_drift: { laps: 1, minSecPerLap: 14, maxCash: 35000, maxXp: 1000, maxRep: 500, maxDrift: 350000 },
  evt_alpine_time_trial: { laps: 1, minSecPerLap: 24, maxCash: 55000, maxXp: 1500, maxRep: 750, maxDrift: 250000 },
  evt_fujimi_sprint: { laps: 1, minSecPerLap: 14, maxCash: 60000, maxXp: 1600, maxRep: 800, maxDrift: 250000 },
  evt_midnight_rival: { laps: 2, minSecPerLap: 24, maxCash: 95000, maxXp: 2800, maxRep: 1400, maxDrift: 300000 },
};

// Sliding-window rate limiter state (bounded size to prevent memory exhaustion)
const rateBuckets = new Map<string, { hits: number[]; blockedUntil: number }>();

function checkRateLimit(
  key: string,
  maxHits: number,
  windowMs: number,
): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  if (rateBuckets.size > 4000) {
    for (const [k, b] of rateBuckets.entries()) {
      if (b.blockedUntil < now && (b.hits.length === 0 || now - b.hits[b.hits.length - 1] > windowMs)) {
        rateBuckets.delete(k);
      }
      if (rateBuckets.size <= 2500) break;
    }
  }

  let bucket = rateBuckets.get(key);
  if (!bucket) {
    bucket = { hits: [], blockedUntil: 0 };
    rateBuckets.set(key, bucket);
  }

  if (bucket.blockedUntil > now) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((bucket.blockedUntil - now) / 1000)),
    };
  }

  bucket.hits = bucket.hits.filter((t) => now - t < windowMs);
  if (bucket.hits.length >= maxHits) {
    bucket.blockedUntil = now + Math.min(30000, Math.ceil(windowMs / 2));
    return {
      allowed: false,
      retryAfterSec: Math.ceil((bucket.blockedUntil - now) / 1000),
    };
  }

  bucket.hits.push(now);
  return { allowed: true, retryAfterSec: 0 };
}

// Per-session anti-cheat state
interface SecuritySessionRecord {
  sessionId: string;
  uid: string | null;
  nonce: string;
  issuedAt: number;
  lastTelemetryAt: number;
  strikes: number;
}

const sessionStore = new Map<string, SecuritySessionRecord>();

function signHmac(payload: string): string {
  return crypto
    .createHmac('sha256', RUNTIME_HMAC_SECRET)
    .update(payload)
    .digest('hex');
}

function stripDangerousKeys(input: unknown, depth = 0): unknown {
  if (depth > 8) return null;
  if (Array.isArray(input)) {
    return input.slice(0, 128).map((item) => stripDangerousKeys(item, depth + 1));
  }
  if (input !== null && typeof input === 'object') {
    const clean: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(input as Record<string, unknown>)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        continue;
      }
      clean[key] = stripDangerousKeys(val, depth + 1);
    }
    return clean;
  }
  return input;
}

// Google Public Cert Cache for cryptographic Firebase Auth JWT verification
interface CertCache {
  certs: Record<string, string>;
  expiresAt: number;
}
let googleCertCache: CertCache = { certs: {}, expiresAt: 0 };

async function fetchGooglePublicCerts(): Promise<Record<string, string>> {
  const now = Date.now();
  if (now < googleCertCache.expiresAt && Object.keys(googleCertCache.certs).length > 0) {
    return googleCertCache.certs;
  }
  const resp = await fetch(
    'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com',
  );
  if (!resp.ok) {
    throw new Error('Failed to retrieve Google public keys.');
  }
  const certs = (await resp.json()) as Record<string, string>;
  const cacheControl = resp.headers.get('cache-control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const maxAgeSec = maxAgeMatch ? Math.min(21600, Math.max(300, Number(maxAgeMatch[1]))) : 3600;
  googleCertCache = { certs, expiresAt: now + maxAgeSec * 1000 };
  return certs;
}

function decodeBase64Url(segment: string): Buffer {
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(padded, 'base64');
}

interface VerifiedTokenClaims {
  uid: string;
  email: string | null;
  emailVerified: boolean;
}

async function verifyFirebaseIdToken(
  token: string,
): Promise<VerifiedTokenClaims | null> {
  if (!FIREBASE_PROJECT_ID) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  try {
    const header = JSON.parse(decodeBase64Url(parts[0]).toString('utf8')) as {
      alg?: string;
      kid?: string;
    };
    const payload = JSON.parse(decodeBase64Url(parts[1]).toString('utf8')) as {
      aud?: string;
      iss?: string;
      sub?: string;
      exp?: number;
      iat?: number;
      email?: string;
      email_verified?: boolean;
    };

    if (header.alg !== 'RS256' || !header.kid) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      payload.aud !== FIREBASE_PROJECT_ID ||
      payload.iss !== `https://securetoken.google.com/${FIREBASE_PROJECT_ID}` ||
      typeof payload.sub !== 'string' ||
      payload.sub.length < 1 ||
      payload.sub.length > 128 ||
      typeof payload.exp !== 'number' ||
      payload.exp <= nowSec - 30 ||
      typeof payload.iat !== 'number' ||
      payload.iat > nowSec + 120
    ) {
      return null;
    }

    const certs = await fetchGooglePublicCerts();
    const cert = certs[header.kid];
    if (!cert) return null;

    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${parts[0]}.${parts[1]}`);
    verifier.end();
    const valid = verifier.verify(cert, decodeBase64Url(parts[2]));
    if (!valid) return null;

    return {
      uid: payload.sub,
      email: typeof payload.email === 'string' ? payload.email : null,
      emailVerified: Boolean(payload.email_verified),
    };
  } catch {
    return null;
  }
}

function normalizeUpgrades(raw: unknown): CarUpgrades {
  const u = (raw && typeof raw === 'object' ? raw : {}) as Partial<CarUpgrades>;
  const clampTier = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(3, Math.floor(v))) : 0;
  return {
    engine: clampTier(u.engine),
    turbo: clampTier(u.turbo),
    tires: clampTier(u.tires),
    suspension: clampTier(u.suspension),
    brakes: clampTier(u.brakes),
    nitro: clampTier(u.nitro),
  };
}

function isRankConsistent(rank: CareerRankId, xp: number, rep: number): boolean {
  const info = RANK_INFO[rank];
  if (!info) return false;
  return xp >= info.minXp && rep >= info.minRep;
}

function getClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length > 0) {
    return fwd.split(',')[0].trim();
  }
  return req.ip || 'unknown';
}

function isOriginPermitted(req: Request): boolean {
  const origin = req.headers.origin;
  const secFetch = req.headers['sec-fetch-site'];
  if (secFetch === 'cross-site' && origin) {
    // Allow configured APP_URL or localhost or trusted hosting origin
    const appUrl = process.env.APP_URL;
    if (appUrl && origin.startsWith(appUrl)) return true;
  }
  if (!origin) return true;
  const host = req.headers.host;
  try {
    const u = new URL(origin);
    if (host && u.host === host) return true;
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') return true;
    if (process.env.APP_URL && origin === new URL(process.env.APP_URL).origin) {
      return true;
    }
    if (u.hostname.endsWith('.run.app') || u.hostname.endsWith('.web.app')) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function buildLaunchStatusPayload() {
  const serverNowMs = Date.now();
  const isLaunched = serverNowMs >= LAUNCH_AT_MS;
  const remainingMs = Math.max(0, LAUNCH_AT_MS - serverNowMs);

  return {
    ok: true,
    serverNowMs,
    launchAtMs: LAUNCH_AT_MS,
    launchAtIso: new Date(LAUNCH_AT_MS).toISOString(),
    remainingMs,
    isLaunched,
    canPlay: isLaunched,
  };
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Global security headers middleware (Google OAuth popup & WebGL/Three.js compatible)
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    res.setHeader(
      'Permissions-Policy',
      'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    );
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://apis.google.com https://www.gstatic.com",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' data: https://fonts.gstatic.com",
        "img-src 'self' data: blob: https://*.googleusercontent.com https://lh3.googleusercontent.com https:",
        "connect-src 'self' https: wss:",
        "worker-src 'self' blob:",
        "frame-src 'self' https://*.firebaseapp.com https://accounts.google.com",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        'frame-ancestors *',
      ].join('; '),
    );
    if (IS_PROD) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  app.use('/api', express.json({ limit: '64kb' }));

  // Sanitize payloads + enforce rate limits + origin guard on /api/security/*
  app.use('/api/security', async (req: Request, res: Response, next: NextFunction) => {
    const ip = getClientIp(req);
    const limitCheck = checkRateLimit(`api:${ip}`, 90, 60000);
    if (!limitCheck.allowed) {
      res.setHeader('Retry-After', String(limitCheck.retryAfterSec));
      res.status(429).json({ ok: false, error: 'Rate limit exceeded. Slow down.' });
      return;
    }

    if (req.method !== 'GET' && !isOriginPermitted(req)) {
      res.status(403).json({ ok: false, error: 'Blocked cross-origin request.' });
      return;
    }

    if (req.body && typeof req.body === 'object') {
      req.body = stripDangerousKeys(req.body);
    }

    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      const verified = await verifyFirebaseIdToken(token);
      if (!verified) {
        res.status(401).json({ ok: false, error: 'Invalid or expired authentication token.' });
        return;
      }
      res.locals.verifiedAuth = verified;
    }

    next();
  });

  app.get('/api/launch/status', (req: Request, res: Response) => {
    const ip = getClientIp(req);
    const limitCheck = checkRateLimit(`launch-status:${ip}`, 120, 60000);
    if (!limitCheck.allowed) {
      res.setHeader('Retry-After', String(limitCheck.retryAfterSec));
      res.status(429).json({ ok: false, error: 'Rate limit exceeded. Slow down.' });
      return;
    }

    res.setHeader('Cache-Control', 'no-store');
    res.json(buildLaunchStatusPayload());
  });

  app.get('/api/security/status', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      protected: true,
      antiCheatActive: true,
      timestamp: Date.now(),
    });
  });

  app.post('/api/security/session', (req: Request, res: Response) => {
    const verified = res.locals.verifiedAuth as VerifiedTokenClaims | undefined;
    const sessionId = crypto.randomUUID();
    const nonce = crypto.randomBytes(16).toString('hex');
    const issuedAt = Date.now();
    const expiresAt = issuedAt + 4 * 60 * 60 * 1000;

    if (sessionStore.size > 5000) {
      for (const [id, rec] of sessionStore.entries()) {
        if (issuedAt - rec.issuedAt > 4 * 60 * 60 * 1000) {
          sessionStore.delete(id);
        }
        if (sessionStore.size <= 3000) break;
      }
    }

    sessionStore.set(sessionId, {
      sessionId,
      uid: verified?.uid ?? null,
      nonce,
      issuedAt,
      lastTelemetryAt: issuedAt,
      strikes: 0,
    });

    const sig = signHmac(`${sessionId}:${nonce}:${issuedAt}:${verified?.uid ?? 'guest'}`);
    res.json({
      ok: true,
      sessionId,
      nonce,
      issuedAt,
      expiresAt,
      sig,
    });
  });

  app.post('/api/security/verify-telemetry', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
    const session = sessionStore.get(sessionId);
    const carId = typeof body.carId === 'string' ? body.carId : 'mclaren_760s';
    if (!Object.prototype.hasOwnProperty.call(CAR_BASE_TOP_SPEED_KMH, carId)) {
      res.status(400).json({ ok: false, error: 'Unknown vehicle specification.' });
      return;
    }

    const upgrades = normalizeUpgrades(body.upgrades);
    const maxPhysicalKmh = getMaxPlausibleCarSpeedKmh(carId, upgrades);
    const maxPhysicalMs = maxPhysicalKmh / 3.6;

    const x = typeof body.x === 'number' ? body.x : NaN;
    const y = typeof body.y === 'number' ? body.y : NaN;
    const z = typeof body.z === 'number' ? body.z : NaN;
    const vx = typeof body.vx === 'number' ? body.vx : 0;
    const vz = typeof body.vz === 'number' ? body.vz : 0;
    const speedKmh = typeof body.speedKmh === 'number' ? body.speedKmh : 0;
    const dtMs = typeof body.dtMs === 'number' ? Math.max(50, Math.min(30000, body.dtMs)) : 500;
    const distMovedM = typeof body.distMovedM === 'number' ? Math.max(0, body.distMovedM) : 0;
    const authorizedWarp = Boolean(body.authorizedWarp);

    const violations: string[] = [];
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(z) ||
      Math.abs(x) > WORLD_BOUND ||
      Math.abs(z) > WORLD_BOUND ||
      y < -25 ||
      y > 220
    ) {
      violations.push('OOB_ANOMALY');
    }

    const horizSpeedMs = Math.hypot(vx, vz);
    if (speedKmh < 0 || speedKmh > maxPhysicalKmh || horizSpeedMs > maxPhysicalMs + 8) {
      violations.push('SPEED_HACK');
    }

    const maxAllowedDist = maxPhysicalMs * (dtMs / 1000) + 28;
    if (!authorizedWarp && distMovedM > maxAllowedDist) {
      violations.push('TELEPORT_ANOMALY');
    }

    if (session) {
      session.lastTelemetryAt = Date.now();
      if (violations.length > 0) {
        session.strikes += violations.length;
      }
    }

    const strikes = session?.strikes ?? violations.length;
    const verdict = violations.length === 0 ? 'clean' : strikes >= 3 ? 'flagged' : 'corrected';
    const sig = signHmac(`${sessionId}:${verdict}:${strikes}:${Math.round(speedKmh)}`);

    res.json({
      ok: violations.length === 0,
      violations,
      strikes,
      maxAllowedSpeedKmh: maxPhysicalKmh,
      verdict,
      sig,
    });
  });

  app.post('/api/security/verify-race', (req: Request, res: Response) => {
    if (Date.now() < LAUNCH_AT_MS) {
      res.status(403).json({
        ok: false,
        verified: false,
        reason: 'PRE_LAUNCH_LOCKED',
        error: 'Gameplay is locked until December 16, 2026.',
      });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const eventId = typeof body.eventId === 'string' ? body.eventId : '';
    const specRule = CANONICAL_EVENTS[eventId];
    if (!specRule) {
      res.status(400).json({ ok: false, error: 'Invalid race event identifier.' });
      return;
    }

    const carId = typeof body.carId === 'string' ? body.carId : 'mclaren_760s';
    if (!Object.prototype.hasOwnProperty.call(CAR_BASE_TOP_SPEED_KMH, carId)) {
      res.status(400).json({ ok: false, error: 'Invalid vehicle specification.' });
      return;
    }

    const upgrades = normalizeUpgrades(body.upgrades);
    const maxPlausibleTopKmh = getMaxPlausibleCarSpeedKmh(carId, upgrades) + 3;
    const timeSec = typeof body.timeSec === 'number' ? body.timeSec : 0;
    const driftScore = typeof body.driftScore === 'number' ? body.driftScore : 0;
    const topSpeedKmh = typeof body.topSpeedKmh === 'number' ? body.topSpeedKmh : 0;
    const checkpointsOk = body.checkpointsCompleted !== false;

    const minTotalSec = specRule.minSecPerLap * specRule.laps;
    let verified = true;
    let reason = 'verified';

    if (!Number.isFinite(timeSec) || timeSec < minTotalSec) {
      verified = false;
      reason = 'RACE_SHORTCUT';
    } else if (!checkpointsOk) {
      verified = false;
      reason = 'RACE_SHORTCUT';
    } else if (topSpeedKmh > maxPlausibleTopKmh || topSpeedKmh < 0) {
      verified = false;
      reason = 'SPEED_HACK';
    } else if (driftScore < 0 || driftScore > specRule.maxDrift) {
      verified = false;
      reason = 'RACE_SHORTCUT';
    }

    const sig = signHmac(`${eventId}:${carId}:${verified}:${Math.round(timeSec * 10)}`);
    res.json({
      ok: true,
      verified,
      reason,
      maxCash: specRule.maxCash,
      maxXp: specRule.maxXp,
      maxRep: specRule.maxRep,
      sig,
    });
  });

  app.post('/api/security/sign-save', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const verified = res.locals.verifiedAuth as VerifiedTokenClaims | undefined;

    const money = typeof body.money === 'number' ? body.money : -1;
    const fumaShards = typeof body.fumaShards === 'number' ? body.fumaShards : -1;
    const xp = typeof body.xp === 'number' ? body.xp : -1;
    const reputation = typeof body.reputation === 'number' ? body.reputation : -1;
    const rank = typeof body.rank === 'string' ? body.rank : '';
    const activeCarId = typeof body.activeCarId === 'string' ? body.activeCarId : '';

    if (
      !Number.isFinite(money) ||
      money < 0 ||
      money > 50_000_000 ||
      !Number.isFinite(fumaShards) ||
      fumaShards < 0 ||
      fumaShards > 50_000 ||
      !Number.isFinite(xp) ||
      xp < 0 ||
      xp > 5_000_000 ||
      !Number.isFinite(reputation) ||
      reputation < 0 ||
      reputation > 2_500_000 ||
      !RANK_ORDER.includes(rank as CareerRankId) ||
      !isRankConsistent(rank as CareerRankId, xp, reputation) ||
      !Object.prototype.hasOwnProperty.call(CAR_BASE_TOP_SPEED_KMH, activeCarId)
    ) {
      res.status(400).json({ ok: false, error: 'Career state failed server integrity checks.' });
      return;
    }

    const signedAt = Date.now();
    const subject = verified?.uid ?? 'local';
    const digest = signHmac(
      `${subject}:${Math.round(money)}:${Math.round(fumaShards)}:${Math.round(xp)}:${Math.round(reputation)}:${rank}:${activeCarId}`,
    );

    res.json({
      ok: true,
      integrityHash: `rf2_${digest.slice(0, 48)}`,
      signedAt,
    });
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(
      express.static(distDir, {
        index: false,
        maxAge: '1h',
      }),
    );
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`REAL FUMA secure server listening on http://0.0.0.0:${PORT}`);
  });
}

void startServer();
