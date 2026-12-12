import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  serverTimestamp,
  setDoc,
  updateDoc,
  type FieldValue,
  type Firestore,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import {
  CAR_CATALOG,
  getDefaultCustomization,
  getDefaultUpgrades,
  RANK_INFO,
  RANK_ORDER,
} from '../data/cars';
import {
  computeSaveIntegrityDigest,
  sanitizeCleanText,
  sanitizeHttpsUrl,
  securityClient,
  type SecurityIncident,
} from '../engine/antiCheat';
import type {
  CareerRankId,
  PlayerSaveData,
  QuestId,
  RegionId,
} from '../types/game';

const app = initializeApp(firebaseConfig);

function createFirestoreClient(): Firestore {
  try {
    return initializeFirestore(
      app,
      {
        experimentalForceLongPolling: true,
        ignoreUndefinedProperties: true,
      },
      firebaseConfig.firestoreDatabaseId,
    );
  } catch {
    return getFirestore(app, firebaseConfig.firestoreDatabaseId);
  }
}

export const db = createFirestoreClient();
export const auth = getAuth(app);

const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection(): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return;
  }
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.includes('the client is offline') ||
        error.message.includes('unavailable'))
    ) {
      console.warn('Firestore connection check deferred (offline or unavailable).');
    }
  }
}

if (typeof window !== 'undefined') {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    window.addEventListener('online', () => {
      void testConnection();
    }, { once: true });
  } else {
    void testConnection();
  }
}

const inFlightAccountSync = new Map<string, Promise<void>>();

export async function syncPrivateAccountDoc(user: User): Promise<void> {
  const existingPromise = inFlightAccountSync.get(user.uid);
  if (existingPromise) {
    return existingPromise;
  }

  const run = (async () => {
    const path = `users/${user.uid}/private/account`;
    const ref = doc(db, 'users', user.uid, 'private', 'account');
    let exists = false;
    let existingData: Record<string, unknown> | null = null;
    try {
      const snap = await getDoc(ref);
      exists = snap.exists();
      existingData = exists ? (snap.data() as Record<string, unknown>) : null;
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, path);
    }

    const email = (user.email ?? '').slice(0, 320);
    const displayName = sanitizeCleanText(user.displayName, 120, 'Driver');
    const photoURL = sanitizeHttpsUrl(user.photoURL);

    const hasValidCreatedAt =
      existingData !== null &&
      typeof existingData.createdAt === 'object' &&
      existingData.createdAt !== null &&
      'toMillis' in existingData.createdAt;
    const hasValidUid =
      typeof existingData?.uid === 'string' && existingData.uid === user.uid;
    const isLegacyAccount =
      !exists ||
      !hasValidCreatedAt ||
      !hasValidUid ||
      Object.keys(existingData ?? {}).some(
        (k) =>
          ![
            'uid',
            'email',
            'displayName',
            'photoURL',
            'createdAt',
            'updatedAt',
          ].includes(k),
      );

    try {
      if (isLegacyAccount) {
        await setDoc(ref, {
          uid: user.uid,
          email,
          displayName,
          photoURL,
          createdAt: hasValidCreatedAt ? existingData?.createdAt : serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        await updateDoc(ref, {
          email,
          displayName,
          photoURL,
          updatedAt: serverTimestamp(),
        });
      }
    } catch (error) {
      handleFirestoreError(
        error,
        exists ? OperationType.UPDATE : OperationType.CREATE,
        path,
      );
    }
  })().finally(() => {
    inFlightAccountSync.delete(user.uid);
  });

  inFlightAccountSync.set(user.uid, run);
  return run;
}

export async function signInWithGoogle(): Promise<User> {
  const cred = await signInWithPopup(auth, googleProvider);
  return cred.user;
}

export async function signOutGoogle(): Promise<void> {
  await signOut(auth);
}

function clampBounded(n: unknown, min: number, max: number, fallback = 0): number {
  return typeof n === 'number' && Number.isFinite(n)
    ? Math.max(min, Math.min(max, n))
    : fallback;
}

function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefined(item)) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = stripUndefined(v);
      }
    }
    return out as T;
  }
  return value;
}

function computeVerifiedRank(xp: number, rep: number): CareerRankId {
  let achieved: CareerRankId = 'rookie';
  for (const r of RANK_ORDER) {
    const info = RANK_INFO[r];
    if (xp >= info.minXp && rep >= info.minRep) {
      achieved = r;
    }
  }
  return achieved;
}

function buildCareerSavePayload(
  uid: string,
  save: PlayerSaveData,
  serverIntegrityHash?: string | null,
): Omit<PlayerSaveData, 'driverAge'> & {
  uid: string;
  driverAge: number | null;
} {
  const validCarIds = new Set(CAR_CATALOG.map((c) => c.id));
  const ownedEntries = Object.entries(save.ownedCars ?? {})
    .filter(([k, v]) => validCarIds.has(k) && Boolean(v))
    .slice(0, 25);
  const boundedOwnedCars: Record<string, PlayerSaveData['ownedCars'][string]> =
    {};
  for (const [k, v] of ownedEntries) {
    if (v) boundedOwnedCars[k] = stripUndefined(v);
  }
  if (Object.keys(boundedOwnedCars).length === 0) {
    const starter = CAR_CATALOG[0];
    boundedOwnedCars[starter.id] = {
      carId: starter.id,
      customization: getDefaultCustomization(starter),
      upgrades: getDefaultUpgrades(),
      mileageKm: 0,
      dirtLevel: 0,
    };
  }

  const fallbackCarId = Object.keys(boundedOwnedCars)[0] || 'mclaren_760s';
  const activeCarId = boundedOwnedCars[save.activeCarId]
    ? save.activeCarId
    : fallbackCarId;

  const xp = clampBounded(save.xp, 0, 5_000_000, 0);
  const reputation = clampBounded(save.reputation, 0, 2_500_000, 0);
  const validRank = computeVerifiedRank(xp, reputation);
  const cleanAge =
    typeof save.driverAge === 'number' && Number.isFinite(save.driverAge)
      ? Math.max(6, Math.min(120, Math.round(save.driverAge)))
      : null;

  const money = clampBounded(save.money, 0, 50_000_000, 0);
  const fumaShards = clampBounded(save.fumaShards, 0, 50_000, 0);
  const totalFumaShardsCollected = Math.max(
    fumaShards,
    clampBounded(save.totalFumaShardsCollected, 0, 50_000, 0),
  );
  const totalCashEarned = clampBounded(save.totalCashEarned, 0, 50_000_000, 0);
  const racesCompleted = Math.floor(clampBounded(save.stats?.racesCompleted, 0, 500_000, 0));
  const racesWon = Math.min(
    racesCompleted,
    Math.floor(clampBounded(save.stats?.racesWon, 0, 500_000, 0)),
  );
  const rawDate = save.dailyLogin?.lastClaimDate;
  const cleanClaimDate =
    typeof rawDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
      ? rawDate
      : null;

  const toStringList = <T extends string = string>(arr: unknown, max: number): T[] =>
    Array.isArray(arr)
      ? arr.filter((x): x is T => typeof x === 'string').slice(0, max)
      : [];

  const unlockedRegions = toStringList<RegionId>(save.unlockedRegions, 10);

  return {
    uid,
    driverName: sanitizeCleanText(save.driverName, 18, 'FUMA_RACER'),
    driverAge: cleanAge,
    onboarded: Boolean(save.onboarded),
    money,
    fumaShards,
    totalFumaShardsCollected,
    totalCashEarned,
    bestNoBrakeDriftSec: clampBounded(save.bestNoBrakeDriftSec, 0, 7200, 0),
    bestContinuousPlaySec: clampBounded(save.bestContinuousPlaySec, 0, 172800, 0),
    claimedQuests: toStringList<QuestId>(save.claimedQuests, 20),
    dailyLogin: {
      lastClaimDate: cleanClaimDate,
      streakDay: Math.round(clampBounded(save.dailyLogin?.streakDay, 0, 7, 0)),
    },
    xp,
    reputation,
    rank: validRank,
    activeCarId,
    ownedCars: boundedOwnedCars,
    completedEvents: toStringList(save.completedEvents, 100),
    unlockedRegions: unlockedRegions.length > 0 ? unlockedRegions : ['sunset_coast'],
    achievements: toStringList(save.achievements, 64),
    stats: {
      racesCompleted,
      racesWon,
      totalDistanceKm: clampBounded(save.stats?.totalDistanceKm, 0, 1_000_000, 0),
      topSpeedKmh: clampBounded(save.stats?.topSpeedKmh, 0, 620, 0),
      totalDriftScore: clampBounded(save.stats?.totalDriftScore, 0, 100_000_000, 0),
    },
    recentResults: Array.isArray(save.recentResults)
      ? stripUndefined(
          save.recentResults
            .filter(
              (item) =>
                item !== null && typeof item === 'object' && !Array.isArray(item),
            )
            .slice(0, 20),
        )
      : [],
    leaderboard: Array.isArray(save.leaderboard)
      ? stripUndefined(
          save.leaderboard
            .filter(
              (item) =>
                item !== null && typeof item === 'object' && !Array.isArray(item),
            )
            .slice(0, 30),
        )
      : [],
    settings:
      save.settings !== null &&
      typeof save.settings === 'object' &&
      !Array.isArray(save.settings)
        ? stripUndefined(save.settings)
        : ({} as PlayerSaveData['settings']),
    integrityHash: (
      serverIntegrityHash ||
      save.integrityHash ||
      computeSaveIntegrityDigest(save)
    ).slice(0, 128),
  };
}

const REQUIRED_CAREER_KEYS = [
  'uid',
  'driverName',
  'onboarded',
  'money',
  'fumaShards',
  'totalFumaShardsCollected',
  'totalCashEarned',
  'bestNoBrakeDriftSec',
  'bestContinuousPlaySec',
  'claimedQuests',
  'dailyLogin',
  'xp',
  'reputation',
  'rank',
  'activeCarId',
  'ownedCars',
  'completedEvents',
  'unlockedRegions',
  'achievements',
  'stats',
  'recentResults',
  'leaderboard',
  'settings',
  'createdAt',
  'updatedAt',
];

const ALLOWED_CAREER_KEYS = new Set([
  ...REQUIRED_CAREER_KEYS,
  'driverAge',
  'integrityHash',
]);

export async function loadCloudCareerSave(
  uid: string,
): Promise<Partial<PlayerSaveData> | null> {
  const path = `users/${uid}/saves/career`;
  const ref = doc(db, 'users', uid, 'saves', 'career');
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) return null;
    const raw = snap.data() as Record<string, unknown>;
    const { uid: _u, createdAt: _c, updatedAt: _up, ...rest } = raw;
    void _u;
    void _c;
    void _up;
    return {
      ...(rest as unknown as Partial<PlayerSaveData>),
      driverAge: typeof raw.driverAge === 'number' ? raw.driverAge : undefined,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function saveCloudCareerSave(
  uid: string,
  save: PlayerSaveData,
): Promise<void> {
  const path = `users/${uid}/saves/career`;
  const ref = doc(db, 'users', uid, 'saves', 'career');

  let exists = false;
  let existingData: Record<string, unknown> | null = null;
  try {
    const snap = await getDoc(ref);
    exists = snap.exists();
    existingData = exists ? (snap.data() as Record<string, unknown>) : null;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }

  let serverSig: string | null = null;
  try {
    const token = await auth.currentUser?.getIdToken().catch(() => null);
    serverSig = await securityClient.requestServerSaveSignature(save, token);
  } catch {
    serverSig = null;
  }

  const payload = buildCareerSavePayload(uid, save, serverSig);
  const hasValidCreatedAt =
    existingData !== null &&
    typeof existingData.createdAt === 'object' &&
    existingData.createdAt !== null &&
    'toMillis' in existingData.createdAt;
  const existingKeys = existingData ? Object.keys(existingData) : [];
  const hasUnknownKeys = existingKeys.some((k) => !ALLOWED_CAREER_KEYS.has(k));
  const needsFullOverwrite =
    !exists ||
    !hasValidCreatedAt ||
    existingData?.uid !== uid ||
    hasUnknownKeys;

  try {
    if (needsFullOverwrite) {
      const fullDocPayload: Record<string, unknown | FieldValue> = {
        ...payload,
        createdAt: hasValidCreatedAt ? existingData?.createdAt : serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      await setDoc(ref, fullDocPayload);
    } else {
      const { uid: _omitUid, ...mutableFields } = payload;
      void _omitUid;
      const updateDocPayload: Record<string, unknown | FieldValue> = {
        ...mutableFields,
        updatedAt: serverTimestamp(),
      };
      await updateDoc(ref, updateDocPayload);
    }
  } catch (error) {
    const missingFromPayload = REQUIRED_CAREER_KEYS.filter(
      (k) => k !== 'createdAt' && k !== 'updatedAt' && !(k in payload),
    );
    const diag = [
      `op=${needsFullOverwrite ? 'setDoc' : 'updateDoc'}`,
      `exists=${exists}`,
      `validCreated=${hasValidCreatedAt}`,
      `uidMatch=${existingData?.uid === uid}`,
      `unknownKeys=${existingKeys.filter((k) => !ALLOWED_CAREER_KEYS.has(k)).join(',') || 'none'}`,
      `missingPayload=${missingFromPayload.join(',') || 'none'}`,
      `activeInOwned=${Boolean(payload.ownedCars?.[payload.activeCarId])}`,
      `cars=${Object.keys(payload.ownedCars).length}`,
      `regions=${payload.unlockedRegions.length}`,
      `rank=${payload.rank}`,
      `xp=${payload.xp}`,
      `rep=${payload.reputation}`,
      `races=${payload.stats.racesWon}/${payload.stats.racesCompleted}`,
      `exOnboard=${String(existingData?.onboarded)}`,
      `exMoney=${String(existingData?.money)}->${payload.money}`,
      `exShards=${String(existingData?.fumaShards)}->${payload.fumaShards}`,
      `exXp=${String(existingData?.xp)}->${payload.xp}`,
    ].join(';');
    const baseMsg = error instanceof Error ? error.message : String(error);
    handleFirestoreError(
      new Error(`${baseMsg} [${diag}]`),
      exists ? OperationType.UPDATE : OperationType.CREATE,
      path,
    );
  }
}

export async function deleteCloudCareerSave(uid: string): Promise<void> {
  const path = `users/${uid}/saves/career`;
  const ref = doc(db, 'users', uid, 'saves', 'career');
  try {
    await deleteDoc(ref);
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function recordSecurityAuditEvent(
  uid: string,
  incident: SecurityIncident,
): Promise<void> {
  const eventId = `sec_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const path = `users/${uid}/security/${eventId}`;
  const ref = doc(db, 'users', uid, 'security', eventId);
  try {
    await setDoc(ref, {
      uid,
      code: incident.code,
      severity: incident.severity,
      summary: sanitizeCleanText(incident.summary, 180, 'Security protection triggered.'),
      strikes: Math.max(1, Math.min(1000, Math.round(incident.strikes))),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}
