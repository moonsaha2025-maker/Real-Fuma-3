import { getEffectiveCarStats } from '../data/cars';
import { WORLD_HALF_SIZE } from '../data/track';
import type {
  CarBaseSpec,
  CarUpgrades,
  PlayerSaveData,
  RaceEvent,
} from '../types/game';
import type { VehiclePhysicsState } from './physics';

export type SecurityViolationCode =
  | 'SPEED_HACK'
  | 'TELEPORT_ANOMALY'
  | 'TIME_DILATION'
  | 'RACE_SHORTCUT'
  | 'SAVE_TAMPER'
  | 'OOB_ANOMALY';

export interface SecurityIncident {
  code: SecurityViolationCode;
  severity: 'low' | 'medium' | 'high';
  summary: string;
  strikes: number;
  timestampMs: number;
}

const SAVE_ENVELOPE_VERSION = 2;
const DIGEST_PEPPER = 'RF3::SHIELD::9A7C::PENINSULA::V2';

export function sanitizeHttpsUrl(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().slice(0, 512);
  if (!trimmed) return '';
  return /^https:\/\/[^\s<>"']+$/i.test(trimmed) ? trimmed : '';
}

export function sanitizeCleanText(
  raw: string | null | undefined,
  maxLen: number,
  fallback: string,
): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw
    .replace(/[\u0000-\u001F\u007F<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
  return cleaned || fallback;
}

function fnv1aMix(input: string, seedA = 0x811c9dc5, seedB = 0x9e3779b9): string {
  let h1 = seedA >>> 0;
  let h2 = seedB >>> 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + ((i * 131) & 0xff);
    h2 = Math.imul(h2 ^ (h2 >>> 13), 0x85ebca6b) >>> 0;
  }
  h1 ^= h2 >>> 7;
  h2 ^= h1 >>> 11;
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export function computeSaveIntegrityDigest(save: PlayerSaveData): string {
  const carIds = Object.keys(save.ownedCars ?? {}).sort();
  let upgradeSig = 0;
  for (const id of carIds) {
    const u = save.ownedCars[id]?.upgrades;
    if (u) {
      upgradeSig += u.engine + u.turbo + u.tires + u.suspension + u.brakes + u.nitro;
    }
  }
  const canonical = [
    DIGEST_PEPPER,
    save.driverName,
    Boolean(save.onboarded),
    Math.round(save.money),
    Math.round(save.fumaShards),
    Math.round(save.totalFumaShardsCollected),
    Math.round(save.totalCashEarned),
    Math.round(save.xp),
    Math.round(save.reputation),
    save.rank,
    save.activeCarId,
    carIds.join(','),
    upgradeSig,
  ].join('|');

  const partA = fnv1aMix(canonical, 0x811c9dc5, 0x9e3779b9);
  const partB = fnv1aMix(`${canonical}|REV`, 0x45d9f3b, 0x27d4eb2f);
  return `rf2_${partA}${partB}`;
}

export interface SealedSaveEnvelope {
  v: number;
  payload: PlayerSaveData;
  sig: string;
}

export function sealLocalSaveEnvelope(save: PlayerSaveData): string {
  const sig = computeSaveIntegrityDigest(save);
  const env: SealedSaveEnvelope = {
    v: SAVE_ENVELOPE_VERSION,
    payload: { ...save, integrityHash: sig },
    sig,
  };
  return JSON.stringify(env);
}

export function unsealLocalSaveEnvelope(raw: string): {
  parsed: Partial<PlayerSaveData> | null;
  tampered: boolean;
} {
  try {
    const obj = JSON.parse(raw) as unknown;
    if (!obj || typeof obj !== 'object') {
      return { parsed: null, tampered: false };
    }
    const rec = obj as Record<string, unknown>;
    if (rec.v === SAVE_ENVELOPE_VERSION && rec.payload && typeof rec.payload === 'object') {
      const candidate = rec.payload as PlayerSaveData;
      const expected = computeSaveIntegrityDigest(candidate);
      if (rec.sig !== expected) {
        return { parsed: null, tampered: true };
      }
      return { parsed: candidate, tampered: false };
    }
    // Legacy unsealed pre-security save: allow one-time migration & seal on next write
    return { parsed: rec as Partial<PlayerSaveData>, tampered: false };
  } catch {
    return { parsed: null, tampered: false };
  }
}

export class AntiCheatMonitor {
  private lastSafeX = 0;
  private lastSafeY = 0;
  private lastSafeZ = 0;
  private hasSafeAnchor = false;
  private authorizedWarpCount = 1;
  private onlineWarpFlag = false;

  private simAccumSec = 0;
  private wallAccumSec = 0;
  private lastWallMs = 0;
  private timeDilationHits = 0;
  private speedStrikes = 0;
  private totalStrikes = 0;

  private raceStartWallMs = 0;
  private raceCheckpointsVisited = new Set<number>();
  private raceIntegrityValid = true;
  private lastIncidentByCode = new Map<SecurityViolationCode, number>();

  private onIncident?: (incident: SecurityIncident) => void;

  constructor(onIncident?: (incident: SecurityIncident) => void) {
    this.onIncident = onIncident;
  }

  public setIncidentHandler(handler: (incident: SecurityIncident) => void): void {
    this.onIncident = handler;
  }

  public authorizeTransition(
    _reason: 'spawn' | 'fast_travel' | 'reset_road' | 'race_start',
  ): void {
    this.authorizedWarpCount = 2;
    this.onlineWarpFlag = true;
    this.hasSafeAnchor = false;
    this.simAccumSec = 0;
    this.wallAccumSec = 0;
    this.lastWallMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
  }

  public consumeOnlineWarpFlag(): boolean {
    const val = this.onlineWarpFlag;
    this.onlineWarpFlag = false;
    return val;
  }

  public beginRace(_event: RaceEvent): void {
    this.raceStartWallMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.raceCheckpointsVisited.clear();
    this.raceIntegrityValid = true;
  }

  public recordRaceCheckpoint(idx: number): void {
    if (idx === 0) {
      this.raceCheckpointsVisited.clear();
    }
    this.raceCheckpointsVisited.add(idx);
  }

  public validateRaceCompletion(
    event: RaceEvent,
    timeSec: number,
    driftScore: number,
    topSpeedKmh: number,
    spec: CarBaseSpec,
    upgrades: CarUpgrades,
  ): { verified: boolean; reason?: SecurityViolationCode } {
    const wallNow = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const wallSec = this.raceStartWallMs > 0 ? (wallNow - this.raceStartWallMs) / 1000 : timeSec;
    const minSecPerLap = event.mode === 'sprint' || event.mode === 'drift' ? 12 : 22;
    const minTotalSec = minSecPerLap * event.laps;

    const eff = getEffectiveCarStats(spec, upgrades);
    const maxPlausibleTopKmh = Math.round(eff.topSpeedKmh * eff.nitroPowerMult + 45);

    if (!this.raceIntegrityValid || timeSec < minTotalSec || wallSec < minTotalSec * 0.72) {
      this.recordIncident('RACE_SHORTCUT', 'high', 'Anomalous race completion timing or checkpoint path.');
      return { verified: false, reason: 'RACE_SHORTCUT' };
    }
    if (this.raceCheckpointsVisited.size < Math.min(3, event.checkpointsS.length)) {
      this.recordIncident('RACE_SHORTCUT', 'high', 'Incomplete race checkpoint sequence.');
      return { verified: false, reason: 'RACE_SHORTCUT' };
    }
    if (topSpeedKmh > maxPlausibleTopKmh || driftScore > 350000) {
      this.recordIncident('SPEED_HACK', 'high', 'Telemetry exceeded physical vehicle envelope.');
      return { verified: false, reason: 'SPEED_HACK' };
    }
    return { verified: true };
  }

  public stepMonitor(params: {
    dt: number;
    physics: VehiclePhysicsState;
    spec: CarBaseSpec;
    upgrades: CarUpgrades;
  }): void {
    const { dt, physics, spec, upgrades } = params;
    const nowWall = typeof performance !== 'undefined' ? performance.now() : Date.now();

    // 1. Clock / Time-Dilation Check (detects speed-hack clock multipliers)
    if (this.lastWallMs > 0) {
      const wallDelta = (nowWall - this.lastWallMs) / 1000;
      if (wallDelta > 0.001 && wallDelta < 0.35) {
        this.simAccumSec += dt;
        this.wallAccumSec += wallDelta;
        if (this.wallAccumSec >= 2.5) {
          const ratio = this.simAccumSec / this.wallAccumSec;
          if (ratio > 1.48) {
            this.timeDilationHits += 1;
            if (this.timeDilationHits >= 2) {
              this.raceIntegrityValid = false;
              this.recordIncident(
                'TIME_DILATION',
                'medium',
                `Simulation clock skew detected (${ratio.toFixed(2)}x).`,
              );
            }
          } else {
            this.timeDilationHits = Math.max(0, this.timeDilationHits - 1);
          }
          this.simAccumSec = 0;
          this.wallAccumSec = 0;
        }
      } else {
        this.simAccumSec = 0;
        this.wallAccumSec = 0;
      }
    }
    this.lastWallMs = nowWall;

    // 2. NaN & Coordinate Bounds Enforcement
    const maxBound = WORLD_HALF_SIZE + 12;
    if (
      !Number.isFinite(physics.x) ||
      !Number.isFinite(physics.y) ||
      !Number.isFinite(physics.z) ||
      !Number.isFinite(physics.vx) ||
      !Number.isFinite(physics.vz)
    ) {
      if (this.hasSafeAnchor) {
        physics.x = this.lastSafeX;
        physics.y = this.lastSafeY;
        physics.z = this.lastSafeZ;
      }
      physics.vx = 0;
      physics.vy = 0;
      physics.vz = 0;
      physics.speedKmh = 0;
      this.recordIncident('OOB_ANOMALY', 'medium', 'Invalid physics state corrected.');
      return;
    }

    if (
      Math.abs(physics.x) > maxBound ||
      Math.abs(physics.z) > maxBound ||
      physics.y < -18 ||
      physics.y > 205
    ) {
      physics.x = Math.max(-maxBound, Math.min(maxBound, physics.x));
      physics.z = Math.max(-maxBound, Math.min(maxBound, physics.z));
      physics.y = Math.max(-12, Math.min(180, physics.y));
      physics.vx *= 0.4;
      physics.vz *= 0.4;
      this.recordIncident('OOB_ANOMALY', 'low', 'Vehicle clamped inside playable peninsula bounds.');
    }

    // 3. Speed Envelope Verification & Clamping
    const eff = getEffectiveCarStats(spec, upgrades);
    const maxAllowedKmh = eff.topSpeedKmh * eff.nitroPowerMult + 42;
    const maxAllowedMs = maxAllowedKmh / 3.6;
    const horizSpeedMs = Math.hypot(physics.vx, physics.vz);

    if (physics.speedKmh > maxAllowedKmh + 8 || horizSpeedMs > maxAllowedMs + 4) {
      const scale = horizSpeedMs > 0.01 ? maxAllowedMs / horizSpeedMs : 0;
      physics.vx *= scale;
      physics.vz *= scale;
      physics.forwardSpeedMs = Math.min(physics.forwardSpeedMs, maxAllowedMs);
      physics.speedKmh = Math.min(physics.speedKmh, maxAllowedKmh);
      this.speedStrikes += 1;
      if (this.speedStrikes >= 4) {
        this.raceIntegrityValid = false;
        this.recordIncident(
          'SPEED_HACK',
          'high',
          `Vehicle speed exceeded ${Math.round(maxAllowedKmh)} km/h physical limit.`,
        );
        this.speedStrikes = 0;
      }
    } else {
      this.speedStrikes = Math.max(0, this.speedStrikes - 0.15);
    }

    // 4. Anti-Teleport Displacement Guard
    if (this.authorizedWarpCount > 0) {
      this.authorizedWarpCount -= 1;
      this.lastSafeX = physics.x;
      this.lastSafeY = physics.y;
      this.lastSafeZ = physics.z;
      this.hasSafeAnchor = true;
      return;
    }

    if (this.hasSafeAnchor) {
      const dx = physics.x - this.lastSafeX;
      const dz = physics.z - this.lastSafeZ;
      const dist = Math.hypot(dx, dz);
      const maxStepDist = maxAllowedMs * Math.max(dt, 0.016) + 22;
      if (dist > maxStepDist) {
        physics.x = this.lastSafeX;
        physics.y = this.lastSafeY;
        physics.z = this.lastSafeZ;
        physics.vx = 0;
        physics.vy = 0;
        physics.vz = 0;
        physics.speedKmh = 0;
        this.raceIntegrityValid = false;
        this.recordIncident(
          'TELEPORT_ANOMALY',
          'high',
          `Unauthorized spatial jump (${Math.round(dist)}m) rolled back.`,
        );
        return;
      }
    }

    this.lastSafeX = physics.x;
    this.lastSafeY = physics.y;
    this.lastSafeZ = physics.z;
    this.hasSafeAnchor = true;
  }

  public getTotalStrikes(): number {
    return this.totalStrikes;
  }

  private recordIncident(
    code: SecurityViolationCode,
    severity: SecurityIncident['severity'],
    summary: string,
  ): void {
    const now = Date.now();
    const last = this.lastIncidentByCode.get(code) ?? 0;
    if (now - last < 15000) return;
    this.lastIncidentByCode.set(code, now);
    this.totalStrikes += 1;
    this.onIncident?.({
      code,
      severity,
      summary,
      strikes: this.totalStrikes,
      timestampMs: now,
    });
  }
}

class SecurityClientBridge {
  private sessionId = '';
  private sessionHasToken = false;
  private sessionInitPromise: Promise<void> | null = null;
  private lastTelemetryVerifyMs = 0;

  public async ensureSession(idToken?: string | null): Promise<string> {
    const hasToken = Boolean(idToken);
    if (this.sessionId && (!hasToken || this.sessionHasToken)) {
      return this.sessionId;
    }
    if (this.sessionInitPromise) {
      await this.sessionInitPromise;
      if (this.sessionId && (!hasToken || this.sessionHasToken)) {
        return this.sessionId;
      }
    }
    this.sessionInitPromise = (async () => {
      try {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
        };
        if (idToken) {
          headers.Authorization = `Bearer ${idToken}`;
        }
        const resp = await fetch('/api/security/session', {
          method: 'POST',
          headers,
          body: '{}',
        });
        if (resp.ok) {
          const data = (await resp.json()) as { ok?: boolean; sessionId?: string };
          if (data.ok && data.sessionId) {
            this.sessionId = data.sessionId;
            this.sessionHasToken = hasToken;
          }
        }
      } catch {
        // Standalone/offline fallback remains protected locally
      } finally {
        this.sessionInitPromise = null;
      }
    })();
    await this.sessionInitPromise;
    return this.sessionId;
  }

  public async verifyTelemetryPulse(params: {
    idToken?: string | null;
    carId: string;
    upgrades: CarUpgrades;
    x: number;
    y: number;
    z: number;
    vx: number;
    vz: number;
    speedKmh: number;
    dtMs: number;
    distMovedM: number;
    authorizedWarp: boolean;
  }): Promise<{ ok: boolean; verdict?: string; strikes?: number }> {
    const now = Date.now();
    if (now - this.lastTelemetryVerifyMs < 2500) {
      return { ok: true };
    }
    this.lastTelemetryVerifyMs = now;
    try {
      const sessionId = await this.ensureSession(params.idToken);
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (params.idToken) {
        headers.Authorization = `Bearer ${params.idToken}`;
      }
      const resp = await fetch('/api/security/verify-telemetry', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          sessionId,
          carId: params.carId,
          upgrades: params.upgrades,
          x: params.x,
          y: params.y,
          z: params.z,
          vx: params.vx,
          vz: params.vz,
          speedKmh: params.speedKmh,
          dtMs: params.dtMs,
          distMovedM: params.distMovedM,
          authorizedWarp: params.authorizedWarp,
        }),
      });
      if (!resp.ok) return { ok: true };
      return (await resp.json()) as {
        ok: boolean;
        verdict?: string;
        strikes?: number;
      };
    } catch {
      return { ok: true };
    }
  }

  public async verifyRaceWithServer(params: {
    idToken?: string | null;
    eventId: string;
    carId: string;
    upgrades: CarUpgrades;
    timeSec: number;
    driftScore: number;
    topSpeedKmh: number;
    checkpointsCompleted: boolean;
  }): Promise<{ verified: boolean; reason?: string }> {
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (params.idToken) {
        headers.Authorization = `Bearer ${params.idToken}`;
      }
      const resp = await fetch('/api/security/verify-race', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          eventId: params.eventId,
          carId: params.carId,
          upgrades: params.upgrades,
          timeSec: params.timeSec,
          driftScore: params.driftScore,
          topSpeedKmh: params.topSpeedKmh,
          checkpointsCompleted: params.checkpointsCompleted,
        }),
      });
      if (!resp.ok) return { verified: true };
      const data = (await resp.json()) as { verified?: boolean; reason?: string };
      return {
        verified: data.verified !== false,
        reason: data.reason,
      };
    } catch {
      return { verified: true };
    }
  }

  public async requestServerSaveSignature(
    save: PlayerSaveData,
    idToken?: string | null,
  ): Promise<string | null> {
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (idToken) {
        headers.Authorization = `Bearer ${idToken}`;
      }
      const resp = await fetch('/api/security/sign-save', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          money: save.money,
          fumaShards: save.fumaShards,
          xp: save.xp,
          reputation: save.reputation,
          rank: save.rank,
          activeCarId: save.activeCarId,
        }),
      });
      if (!resp.ok) return null;
      const data = (await resp.json()) as { ok?: boolean; integrityHash?: string };
      return data.ok && data.integrityHash ? data.integrityHash : null;
    } catch {
      return null;
    }
  }
}

export const securityClient = new SecurityClientBridge();
