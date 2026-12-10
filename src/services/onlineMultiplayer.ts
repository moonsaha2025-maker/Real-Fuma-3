import type { User } from 'firebase/auth';
import {
  arrayUnion,
  collection,
  deleteDoc,
  doc,
  getDoc,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
} from 'firebase/firestore';
import { getCarSpec, RANK_ORDER } from '../data/cars';
import { sanitizeCleanText, sanitizeHttpsUrl } from '../engine/antiCheat';
import type {
  CarCustomization,
  OnlinePlayerState,
  OnlineRoom,
  PlayerSaveData,
  RegionId,
  TimeOfDay,
  WeatherType,
} from '../types/game';
import { auth, db, handleFirestoreError, OperationType } from './firebase';

const VALID_REGIONS: readonly RegionId[] = [
  'sunset_coast',
  'palm_canyon',
  'alpine_pass',
  'fujimi_bay',
];
const VALID_WEATHERS: readonly WeatherType[] = [
  'sunny',
  'cloudy',
  'rain',
  'heavy_rain',
  'thunderstorm',
  'fog',
];
const VALID_TIMES: readonly TimeOfDay[] = ['sunrise', 'day', 'sunset', 'night'];
const VALID_FINISHES: readonly CarCustomization['paintFinish'][] = [
  'gloss',
  'metallic',
  'matte',
];
const VALID_SPOILERS: readonly CarCustomization['spoiler'][] = [
  'none',
  'lip',
  'gt_wing',
  'swan_neck',
];
const VALID_BODYKITS: readonly CarCustomization['bodyKit'][] = [
  'stock',
  'street',
  'widebody_gt',
];

function clamp(v: number, min: number, max: number, fallback = 0): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, v));
}

function timestampToMs(ts: unknown): number {
  if (ts instanceof Timestamp) {
    return ts.toMillis();
  }
  if (
    ts !== null &&
    typeof ts === 'object' &&
    'toMillis' in ts &&
    typeof (ts as { toMillis: () => number }).toMillis === 'function'
  ) {
    return (ts as { toMillis: () => number }).toMillis();
  }
  return Date.now();
}

export function normalizeRoomCode(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 24);
}

export function generateRoomCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let suffix = '';
  for (let i = 0; i < 4; i++) {
    suffix += chars[Math.floor(Math.random() * chars.length)];
  }
  return `FM${suffix}`;
}

export function getGooglePublicIdentity(
  user: User,
  driverName: string,
): {
  googleDisplayName: string;
  googlePhotoURL: string;
  cleanDriverName: string;
} {
  const fallbackFromEmail = user.email ? user.email.split('@')[0] : 'Google Driver';
  const googleDisplayName = sanitizeCleanText(
    user.displayName || fallbackFromEmail || 'Google Driver',
    80,
    'Google Driver',
  );
  const googlePhotoURL = sanitizeHttpsUrl(user.photoURL);
  const cleanDriverName = sanitizeCleanText(
    driverName || googleDisplayName || 'FUMA_RACER',
    18,
    'FUMA_RACER',
  );

  return { googleDisplayName, googlePhotoURL, cleanDriverName };
}

function mapDocToRoom(data: Record<string, unknown>, id: string): OnlineRoom {
  const regionId = VALID_REGIONS.includes(data.regionId as RegionId)
    ? (data.regionId as RegionId)
    : 'sunset_coast';
  const weather = VALID_WEATHERS.includes(data.weather as WeatherType)
    ? (data.weather as WeatherType)
    : 'sunny';
  const timeOfDay = VALID_TIMES.includes(data.timeOfDay as TimeOfDay)
    ? (data.timeOfDay as TimeOfDay)
    : 'day';
  const status =
    data.status === 'active' || data.status === 'closed' ? data.status : 'open';
  const bannedUids = Array.isArray(data.bannedUids)
    ? data.bannedUids.filter((u): u is string => typeof u === 'string').slice(0, 32)
    : [];

  return {
    roomId: typeof data.roomId === 'string' ? data.roomId : id,
    name: sanitizeCleanText(
      typeof data.name === 'string' ? data.name : 'Highway Cruise',
      40,
      'Highway Cruise',
    ),
    hostUid: typeof data.hostUid === 'string' ? data.hostUid : '',
    hostDisplayName: sanitizeCleanText(
      typeof data.hostDisplayName === 'string'
        ? data.hostDisplayName
        : 'Google Driver',
      80,
      'Google Driver',
    ),
    hostPhotoURL: sanitizeHttpsUrl(
      typeof data.hostPhotoURL === 'string' ? data.hostPhotoURL : '',
    ),
    isPublic: Boolean(data.isPublic),
    status,
    regionId,
    weather,
    timeOfDay,
    maxPlayers:
      typeof data.maxPlayers === 'number' && Number.isFinite(data.maxPlayers)
        ? data.maxPlayers
        : 8,
    bannedUids,
    createdAtMs: timestampToMs(data.createdAt),
    updatedAtMs: timestampToMs(data.updatedAt),
  };
}

function mapDocToPlayer(
  data: Record<string, unknown>,
  docId: string,
): OnlinePlayerState {
  const rawCarId = typeof data.carId === 'string' ? data.carId : 'mclaren_760s';
  const spec = getCarSpec(rawCarId);
  const rawColor = typeof data.paintColor === 'string' ? data.paintColor : '';
  const paintColor = /^#[0-9a-fA-F]{6}$/.test(rawColor)
    ? rawColor
    : spec.defaultColor;

  return {
    uid: typeof data.uid === 'string' ? data.uid : docId,
    roomId: typeof data.roomId === 'string' ? data.roomId : '',
    googleDisplayName: sanitizeCleanText(
      typeof data.googleDisplayName === 'string'
        ? data.googleDisplayName
        : 'Google Driver',
      80,
      'Google Driver',
    ),
    googlePhotoURL: sanitizeHttpsUrl(
      typeof data.googlePhotoURL === 'string' ? data.googlePhotoURL : '',
    ),
    driverName: sanitizeCleanText(
      typeof data.driverName === 'string' ? data.driverName : 'FUMA_RACER',
      18,
      'FUMA_RACER',
    ),
    rank: RANK_ORDER.includes(data.rank as PlayerSaveData['rank'])
      ? (data.rank as PlayerSaveData['rank'])
      : 'rookie',
    carId: spec.id,
    paintColor,
    paintFinish: VALID_FINISHES.includes(
      data.paintFinish as CarCustomization['paintFinish'],
    )
      ? (data.paintFinish as CarCustomization['paintFinish'])
      : 'metallic',
    spoiler: VALID_SPOILERS.includes(data.spoiler as CarCustomization['spoiler'])
      ? (data.spoiler as CarCustomization['spoiler'])
      : 'none',
    bodyKit: VALID_BODYKITS.includes(data.bodyKit as CarCustomization['bodyKit'])
      ? (data.bodyKit as CarCustomization['bodyKit'])
      : 'stock',
    x: clamp(typeof data.x === 'number' ? data.x : 0, -960, 960, 0),
    y: clamp(typeof data.y === 'number' ? data.y : 0, -25, 220, 0),
    z: clamp(typeof data.z === 'number' ? data.z : 0, -960, 960, 0),
    heading: clamp(typeof data.heading === 'number' ? data.heading : 0, -100, 100, 0),
    vx: clamp(typeof data.vx === 'number' ? data.vx : 0, -165, 165, 0),
    vz: clamp(typeof data.vz === 'number' ? data.vz : 0, -165, 165, 0),
    speedKmh: clamp(typeof data.speedKmh === 'number' ? data.speedKmh : 0, 0, 560, 0),
    steerAngle: clamp(typeof data.steerAngle === 'number' ? data.steerAngle : 0, -2, 2, 0),
    braking: Boolean(data.braking),
    nitroActive: Boolean(data.nitroActive),
    headlightsOn: Boolean(data.headlightsOn),
    s: clamp(typeof data.s === 'number' ? data.s : 0, 0, 1, 0),
    warpAllowed: Boolean(data.warpAllowed),
    updatedAtMs: timestampToMs(data.updatedAt),
  };
}

export function subscribePublicRooms(
  onRooms: (rooms: OnlineRoom[]) => void,
  onError?: (err: unknown) => void,
): () => void {
  const path = 'online_rooms';
  const q = query(
    collection(db, path),
    where('isPublic', '==', true),
    where('status', 'in', ['open', 'active']),
    limit(20),
  );

  return onSnapshot(
    q,
    (snap) => {
      const now = Date.now();
      const fourHoursMs = 4 * 60 * 60 * 1000;
      const list = snap.docs
        .map((d) => mapDocToRoom(d.data() as Record<string, unknown>, d.id))
        .filter((r) => now - r.updatedAtMs < fourHoursMs)
        .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
      onRooms(list);
    },
    (error) => {
      onError?.(error);
      handleFirestoreError(error, OperationType.LIST, path);
    },
  );
}

export function subscribeRoom(
  roomId: string,
  onRoom: (room: OnlineRoom | null) => void,
  onError?: (err: unknown) => void,
): () => void {
  const cleanId = normalizeRoomCode(roomId);
  const path = `online_rooms/${cleanId}`;
  return onSnapshot(
    doc(db, 'online_rooms', cleanId),
    (snap) => {
      if (!snap.exists()) {
        onRoom(null);
        return;
      }
      onRoom(mapDocToRoom(snap.data() as Record<string, unknown>, snap.id));
    },
    (error) => {
      onError?.(error);
      handleFirestoreError(error, OperationType.GET, path);
    },
  );
}

export function subscribeRoomPlayers(
  roomId: string,
  onPlayers: (players: OnlinePlayerState[]) => void,
  onError?: (err: unknown) => void,
): () => void {
  const cleanId = normalizeRoomCode(roomId);
  const path = `online_rooms/${cleanId}/players`;
  const q = query(
    collection(db, 'online_rooms', cleanId, 'players'),
    where('roomId', '==', cleanId),
    limit(16),
  );

  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs.map((d) =>
        mapDocToPlayer(d.data() as Record<string, unknown>, d.id),
      );
      onPlayers(list);
    },
    (error) => {
      onError?.(error);
      handleFirestoreError(error, OperationType.LIST, path);
    },
  );
}

export async function findOnlineRoom(roomId: string): Promise<OnlineRoom | null> {
  const cleanId = normalizeRoomCode(roomId);
  if (cleanId.length < 4) return null;
  const path = `online_rooms/${cleanId}`;
  try {
    const snap = await getDoc(doc(db, 'online_rooms', cleanId));
    if (!snap.exists()) return null;
    const room = mapDocToRoom(snap.data() as Record<string, unknown>, snap.id);
    if (room.status === 'closed') return null;
    return room;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function createOnlineRoom(params: {
  name: string;
  isPublic: boolean;
  regionId: RegionId;
  weather: WeatherType;
  timeOfDay: TimeOfDay;
  maxPlayers?: number;
}): Promise<OnlineRoom> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Google sign-in is required for Online Mode.');
  }

  const roomId = generateRoomCode();
  const path = `online_rooms/${roomId}`;
  const { googleDisplayName, googlePhotoURL } = getGooglePublicIdentity(
    user,
    user.displayName || 'Driver',
  );

  const cleanName =
    params.name.trim().slice(0, 40) || `${googleDisplayName}'s Session`;
  const regionId = VALID_REGIONS.includes(params.regionId)
    ? params.regionId
    : 'sunset_coast';
  const weather = VALID_WEATHERS.includes(params.weather)
    ? params.weather
    : 'sunny';
  const timeOfDay = VALID_TIMES.includes(params.timeOfDay)
    ? params.timeOfDay
    : 'sunset';
  const maxPlayers = Math.max(2, Math.min(12, Math.round(params.maxPlayers ?? 8)));

  try {
    await setDoc(doc(db, 'online_rooms', roomId), {
      roomId,
      name: cleanName,
      hostUid: user.uid,
      hostDisplayName: googleDisplayName,
      hostPhotoURL: googlePhotoURL,
      isPublic: Boolean(params.isPublic),
      status: 'open',
      regionId,
      weather,
      timeOfDay,
      maxPlayers,
      bannedUids: [],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }

  const now = Date.now();
  return {
    roomId,
    name: cleanName,
    hostUid: user.uid,
    hostDisplayName: googleDisplayName,
    hostPhotoURL: googlePhotoURL,
    isPublic: Boolean(params.isPublic),
    status: 'open',
    regionId,
    weather,
    timeOfDay,
    maxPlayers,
    bannedUids: [],
    createdAtMs: now,
    updatedAtMs: now,
  };
}

export async function updateOnlineRoomMeta(
  roomId: string,
  patch: Partial<
    Pick<
      OnlineRoom,
      'name' | 'isPublic' | 'status' | 'regionId' | 'weather' | 'timeOfDay'
    >
  >,
): Promise<void> {
  const cleanId = normalizeRoomCode(roomId);
  const path = `online_rooms/${cleanId}`;
  const payload: Record<string, unknown> = {
    updatedAt: serverTimestamp(),
  };

  if (typeof patch.name === 'string') {
    payload.name = patch.name.trim().slice(0, 40) || 'Highway Session';
  }
  if (typeof patch.isPublic === 'boolean') {
    payload.isPublic = patch.isPublic;
  }
  if (
    patch.status === 'open' ||
    patch.status === 'active' ||
    patch.status === 'closed'
  ) {
    payload.status = patch.status;
  }
  if (patch.regionId && VALID_REGIONS.includes(patch.regionId)) {
    payload.regionId = patch.regionId;
  }
  if (patch.weather && VALID_WEATHERS.includes(patch.weather)) {
    payload.weather = patch.weather;
  }
  if (patch.timeOfDay && VALID_TIMES.includes(patch.timeOfDay)) {
    payload.timeOfDay = patch.timeOfDay;
  }

  try {
    await updateDoc(doc(db, 'online_rooms', cleanId), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export interface PlayerPoseInput {
  x: number;
  y: number;
  z: number;
  heading: number;
  vx: number;
  vz: number;
  speedKmh: number;
  steerAngle: number;
  braking: boolean;
  nitroActive: boolean;
  headlightsOn: boolean;
  s: number;
  warpAllowed?: boolean;
}

function buildPlayerMutableFields(
  user: User,
  save: PlayerSaveData,
  pose: PlayerPoseInput,
) {
  const { googleDisplayName, googlePhotoURL, cleanDriverName } =
    getGooglePublicIdentity(user, save.driverName);
  const activeCar =
    save.ownedCars[save.activeCarId] ?? Object.values(save.ownedCars)[0];
  const spec = getCarSpec(activeCar?.carId ?? save.activeCarId);
  const cust = activeCar?.customization;

  const paintColor =
    typeof cust?.paintColor === 'string' &&
    /^#[0-9a-fA-F]{6}$/.test(cust.paintColor)
      ? cust.paintColor
      : spec.defaultColor;
  const paintFinish =
    cust && VALID_FINISHES.includes(cust.paintFinish)
      ? cust.paintFinish
      : 'metallic';
  const spoiler =
    cust && VALID_SPOILERS.includes(cust.spoiler) ? cust.spoiler : 'none';
  const bodyKit =
    cust && VALID_BODYKITS.includes(cust.bodyKit) ? cust.bodyKit : 'stock';
  const rank = RANK_ORDER.includes(save.rank) ? save.rank : 'rookie';

  // Enforce physical speed magnitude ceiling matching Firestore vector magnitude check
  let vx = clamp(pose.vx, -162, 162, 0);
  let vz = clamp(pose.vz, -162, 162, 0);
  const magSq = vx * vx + vz * vz;
  if (magSq > 26500) {
    const scale = Math.sqrt(26500 / magSq);
    vx *= scale;
    vz *= scale;
  }

  return {
    googleDisplayName,
    googlePhotoURL,
    driverName: cleanDriverName,
    rank,
    carId: spec.id.slice(0, 64),
    paintColor,
    paintFinish,
    spoiler,
    bodyKit,
    x: clamp(pose.x, -955, 955, 0),
    y: clamp(pose.y, -22, 215, 0),
    z: clamp(pose.z, -955, 955, 0),
    heading: clamp(pose.heading, -90, 90, 0),
    vx,
    vz,
    speedKmh: clamp(pose.speedKmh, 0, 550, 0),
    steerAngle: clamp(pose.steerAngle, -1.9, 1.9, 0),
    braking: Boolean(pose.braking),
    nitroActive: Boolean(pose.nitroActive),
    headlightsOn: Boolean(pose.headlightsOn),
    s: clamp(pose.s, 0, 1, 0),
    warpAllowed: Boolean(pose.warpAllowed),
  };
}

export async function joinOnlineRoom(
  roomId: string,
  save: PlayerSaveData,
  initialPose: PlayerPoseInput,
): Promise<void> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Google sign-in is required for Online Mode.');
  }

  const cleanId = normalizeRoomCode(roomId);
  const path = `online_rooms/${cleanId}/players/${user.uid}`;
  const playerRef = doc(db, 'online_rooms', cleanId, 'players', user.uid);
  const mutable = buildPlayerMutableFields(user, save, initialPose);

  let exists = false;
  try {
    const snap = await getDoc(playerRef);
    exists = snap.exists();
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }

  try {
    if (!exists) {
      await setDoc(playerRef, {
        uid: user.uid,
        roomId: cleanId,
        ...mutable,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(playerRef, {
        ...mutable,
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
}

export async function publishOnlinePlayerPose(
  roomId: string,
  save: PlayerSaveData,
  pose: PlayerPoseInput,
): Promise<void> {
  const user = auth.currentUser;
  if (!user) return;

  const cleanId = normalizeRoomCode(roomId);
  const path = `online_rooms/${cleanId}/players/${user.uid}`;
  const playerRef = doc(db, 'online_rooms', cleanId, 'players', user.uid);
  const mutable = buildPlayerMutableFields(user, save, pose);

  try {
    await updateDoc(playerRef, {
      ...mutable,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function leaveOnlineRoom(
  roomId: string,
  isHost: boolean,
  remainingPlayerCount: number,
): Promise<void> {
  const user = auth.currentUser;
  if (!user) return;
  const cleanId = normalizeRoomCode(roomId);
  if (!cleanId) return;

  const playerPath = `online_rooms/${cleanId}/players/${user.uid}`;
  try {
    await deleteDoc(doc(db, 'online_rooms', cleanId, 'players', user.uid));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, playerPath);
  }

  if (isHost && remainingPlayerCount <= 1) {
    const roomPath = `online_rooms/${cleanId}`;
    try {
      await updateDoc(doc(db, 'online_rooms', cleanId), {
        status: 'closed',
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, roomPath);
    }
  }
}

export async function kickAndBanPlayer(
  roomId: string,
  targetUid: string,
): Promise<void> {
  const user = auth.currentUser;
  if (!user) throw new Error('Authentication required.');
  const cleanId = normalizeRoomCode(roomId);
  if (!cleanId || !targetUid || targetUid === user.uid) return;

  const roomPath = `online_rooms/${cleanId}`;
  try {
    await updateDoc(doc(db, 'online_rooms', cleanId), {
      bannedUids: arrayUnion(targetUid),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, roomPath);
  }

  const playerPath = `online_rooms/${cleanId}/players/${targetUid}`;
  try {
    await deleteDoc(doc(db, 'online_rooms', cleanId, 'players', targetUid));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, playerPath);
  }
}
