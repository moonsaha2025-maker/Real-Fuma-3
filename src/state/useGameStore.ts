import { useCallback, useEffect, useState } from 'react';
import {
  CAR_CATALOG,
  getCarSpec,
  getDefaultCustomization,
  getDefaultUpgrades,
  RANK_INFO,
  RANK_ORDER,
  UPGRADE_COSTS,
} from '../data/cars';
import {
  computeQuestStatuses,
  DAILY_LOGIN_PRIZES,
  formatLocalDateKey,
  getDailyLoginStatus,
  STARTING_FUMA_SHARDS,
  STARTING_MONEY,
} from '../data/quests';
import { ACHIEVEMENTS_LIST, DEFAULT_LEADERBOARD, REGIONS } from '../data/world';
import {
  computeSaveIntegrityDigest,
  sanitizeCleanText,
  sealLocalSaveEnvelope,
  unsealLocalSaveEnvelope,
} from '../engine/antiCheat';
import {
  CarCustomization,
  CarUpgrades,
  CareerRankId,
  DailyPrizeTier,
  GameSettings,
  OwnedCarData,
  PlayerSaveData,
  QuestId,
  RaceResultSummary,
  RegionId,
} from '../types/game';

const STORAGE_KEY = 'real_fuma_save_v2';
let localSaveTamperFlag = false;

export function consumeLocalSaveTamperFlag(): boolean {
  const val = localSaveTamperFlag;
  localSaveTamperFlag = false;
  return val;
}

export const DEFAULT_SETTINGS: GameSettings = {
  graphicsPreset: 'HIGH',
  rayTracing: 'balanced',
  controlScheme:
    typeof window !== 'undefined' &&
    ('ontouchstart' in window || navigator.maxTouchPoints > 0)
      ? 'buttons'
      : 'keyboard',
  transmission: 'auto',
  abs: true,
  tractionControl: true,
  steeringSensitivity: 1.0,
  touchButtonScale: 1.0,
  masterVolume: 0.75,
  engineVolume: 0.85,
  sfxVolume: 0.8,
  radioVolume: 0.55,
  radioStation: 'horizon_fm',
  muted: false,
  cameraShake: true,
  motionBlur: true,
  trafficDensity: 'normal',
  autoFullscreen: true,
  units: 'KMH',
};

function createInitialSaveData(): PlayerSaveData {
  const starter = CAR_CATALOG[0]; // Woking 765LT Spider (Coastal Blue #0284c7)
  return {
    driverName: 'FUMA_RACER',
    driverAge: undefined,
    onboarded: false,
    money: STARTING_MONEY,
    fumaShards: STARTING_FUMA_SHARDS,
    totalFumaShardsCollected: STARTING_FUMA_SHARDS,
    totalCashEarned: 0,
    bestNoBrakeDriftSec: 0,
    bestContinuousPlaySec: 0,
    claimedQuests: [],
    dailyLogin: {
      lastClaimDate: null,
      streakDay: 0,
    },
    xp: 0,
    reputation: 0,
    rank: 'rookie',
    activeCarId: starter.id,
    ownedCars: {
      [starter.id]: {
        carId: starter.id,
        customization: getDefaultCustomization(starter),
        upgrades: getDefaultUpgrades(),
        mileageKm: 0,
        dirtLevel: 0,
      },
    },
    completedEvents: [],
    unlockedRegions: ['sunset_coast'],
    achievements: [],
    stats: {
      racesCompleted: 0,
      racesWon: 0,
      totalDistanceKm: 0,
      topSpeedKmh: 0,
      totalDriftScore: 0,
    },
    recentResults: [],
    leaderboard: DEFAULT_LEADERBOARD,
    settings: DEFAULT_SETTINGS,
  };
}

function boundNumber(
  n: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof n !== 'number' || !Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function clampUpgradeTier(n: unknown): number {
  return Math.round(boundNumber(n, 0, 3, 0));
}

export function computeRankFromProgress(xp: number, rep: number): CareerRankId {
  let achieved: CareerRankId = 'rookie';
  for (const r of RANK_ORDER) {
    const info = RANK_INFO[r];
    if (xp >= info.minXp && rep >= info.minRep) {
      achieved = r;
    }
  }
  return achieved;
}

export function normalizeSaveData(
  parsed: Partial<PlayerSaveData> | null | undefined,
): PlayerSaveData {
  const base = createInitialSaveData();
  if (!parsed) return base;

  const validRegionIds = new Set(REGIONS.map((r) => r.id));
  const parsedRegions = Array.isArray(parsed.unlockedRegions)
    ? parsed.unlockedRegions.filter((id): id is RegionId =>
        validRegionIds.has(id as RegionId),
      )
    : [];

  const validCarIds = new Set(CAR_CATALOG.map((c) => c.id));
  const mergedOwned: Record<string, OwnedCarData> = {};
  if (parsed.ownedCars) {
    for (const [k, v] of Object.entries(parsed.ownedCars)) {
      if (validCarIds.has(k) && v) {
        const spec = getCarSpec(k);
        const defCust = getDefaultCustomization(spec);
        mergedOwned[k] = {
          carId: k,
          customization: {
            ...defCust,
            ...(v.customization ?? {}),
            paintColor:
              typeof v.customization?.paintColor === 'string' &&
              /^#[0-9a-fA-F]{6}$/.test(v.customization.paintColor)
                ? v.customization.paintColor
                : defCust.paintColor,
            windowTint: boundNumber(v.customization?.windowTint, 0, 1, defCust.windowTint),
          },
          upgrades: {
            engine: clampUpgradeTier(v.upgrades?.engine),
            turbo: clampUpgradeTier(v.upgrades?.turbo),
            tires: clampUpgradeTier(v.upgrades?.tires),
            suspension: clampUpgradeTier(v.upgrades?.suspension),
            brakes: clampUpgradeTier(v.upgrades?.brakes),
            nitro: clampUpgradeTier(v.upgrades?.nitro),
          },
          mileageKm: boundNumber(v.mileageKm, 0, 1_000_000, 0),
          dirtLevel: boundNumber(v.dirtLevel, 0, 1, 0),
        };
      }
    }
  }
  const ownedCars =
    Object.keys(mergedOwned).length > 0 ? mergedOwned : base.ownedCars;

  const activeCarId =
    parsed.activeCarId && ownedCars[parsed.activeCarId]
      ? parsed.activeCarId
      : Object.keys(ownedCars)[0];

  const xp = boundNumber(parsed.xp, 0, 5_000_000, 0);
  const reputation = boundNumber(parsed.reputation, 0, 2_500_000, 0);
  const rank = computeRankFromProgress(xp, reputation);
  const fumaShards = boundNumber(parsed.fumaShards, 0, 50_000, base.fumaShards);
  const totalFumaShardsCollected = Math.max(
    fumaShards,
    boundNumber(parsed.totalFumaShardsCollected, 0, 50_000, base.totalFumaShardsCollected),
  );
  const racesCompleted = Math.floor(
    boundNumber(parsed.stats?.racesCompleted, 0, 500_000, 0),
  );
  const racesWon = Math.min(
    racesCompleted,
    Math.floor(boundNumber(parsed.stats?.racesWon, 0, 500_000, 0)),
  );
  const rawDate = parsed.dailyLogin?.lastClaimDate;
  const cleanClaimDate =
    typeof rawDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
      ? rawDate
      : null;

  const normalized: PlayerSaveData = {
    ...base,
    ...parsed,
    driverName: sanitizeCleanText(parsed.driverName, 18, 'FUMA_RACER'),
    driverAge:
      typeof parsed.driverAge === 'number' && Number.isFinite(parsed.driverAge)
        ? Math.max(6, Math.min(120, Math.round(parsed.driverAge)))
        : undefined,
    onboarded: Boolean(parsed.onboarded),
    money: boundNumber(parsed.money, 0, 50_000_000, base.money),
    xp,
    reputation,
    rank,
    activeCarId,
    ownedCars,
    fumaShards,
    totalFumaShardsCollected,
    totalCashEarned: boundNumber(parsed.totalCashEarned, 0, 50_000_000, 0),
    bestNoBrakeDriftSec: boundNumber(parsed.bestNoBrakeDriftSec, 0, 7200, 0),
    bestContinuousPlaySec: boundNumber(parsed.bestContinuousPlaySec, 0, 172800, 0),
    claimedQuests: Array.isArray(parsed.claimedQuests)
      ? parsed.claimedQuests.slice(0, 20)
      : [],
    dailyLogin: {
      lastClaimDate: cleanClaimDate,
      streakDay: Math.round(boundNumber(parsed.dailyLogin?.streakDay, 0, 7, 0)),
    },
    completedEvents: Array.isArray(parsed.completedEvents)
      ? parsed.completedEvents.slice(0, 100)
      : [],
    unlockedRegions:
      parsedRegions.length > 0 ? parsedRegions.slice(0, 10) : base.unlockedRegions,
    achievements: Array.isArray(parsed.achievements)
      ? parsed.achievements.slice(0, 64)
      : [],
    stats: {
      racesCompleted,
      racesWon,
      totalDistanceKm: boundNumber(parsed.stats?.totalDistanceKm, 0, 1_000_000, 0),
      topSpeedKmh: boundNumber(parsed.stats?.topSpeedKmh, 0, 620, 0),
      totalDriftScore: boundNumber(parsed.stats?.totalDriftScore, 0, 100_000_000, 0),
    },
    recentResults: Array.isArray(parsed.recentResults)
      ? parsed.recentResults.slice(0, 20)
      : [],
    settings: {
      ...base.settings,
      ...(parsed.settings ?? {}),
      rayTracing:
        parsed.settings?.rayTracing === 'off' ||
        parsed.settings?.rayTracing === 'balanced' ||
        parsed.settings?.rayTracing === 'ultra'
          ? parsed.settings.rayTracing
          : base.settings.rayTracing,
    },
    leaderboard:
      parsed.leaderboard && parsed.leaderboard.length > 0
        ? parsed.leaderboard.slice(0, 30)
        : base.leaderboard,
  };

  normalized.integrityHash = computeSaveIntegrityDigest(normalized);
  return normalized;
}

function loadSaveData(): PlayerSaveData {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return createInitialSaveData();
    const { parsed, tampered } = unsealLocalSaveEnvelope(raw);
    if (tampered) {
      localSaveTamperFlag = true;
      return createInitialSaveData();
    }
    return normalizeSaveData(parsed);
  } catch {
    return createInitialSaveData();
  }
}

export function useGameStore() {
  const [save, setSave] = useState<PlayerSaveData>(() => loadSaveData());

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, sealLocalSaveEnvelope(save));
    } catch {
      // Ignore storage quota errors
    }
  }, [save]);

  const updateSettings = useCallback((patch: Partial<GameSettings>) => {
    setSave((prev) => ({
      ...prev,
      settings: { ...prev.settings, ...patch },
    }));
  }, []);

  const setDriverName = useCallback((name: string) => {
    const clean = name.trim().slice(0, 18) || 'FUMA_RACER';
    setSave((prev) => ({ ...prev, driverName: clean }));
  }, []);

  const completeOnboarding = useCallback((username: string, age: number) => {
    const cleanName = username.trim().slice(0, 18) || 'FUMA_RACER';
    const cleanAge = Math.max(6, Math.min(120, Math.round(age)));
    setSave((prev) => ({
      ...prev,
      driverName: cleanName,
      driverAge: cleanAge,
      onboarded: true,
    }));
  }, []);

  const selectCar = useCallback((carId: string) => {
    setSave((prev) => {
      if (!prev.ownedCars[carId]) return prev;
      return { ...prev, activeCarId: carId };
    });
  }, []);

  const buyCar = useCallback((carId: string): { ok: boolean; reason?: string } => {
    const spec = getCarSpec(carId);
    let result: { ok: boolean; reason?: string } = { ok: false };
    setSave((prev) => {
      if (prev.ownedCars[carId]) {
        result = { ok: true };
        return { ...prev, activeCarId: carId };
      }
      if (RANK_ORDER.indexOf(prev.rank) < RANK_ORDER.indexOf(spec.unlockRank)) {
        result = {
          ok: false,
          reason: `Requires ${RANK_INFO[spec.unlockRank].label} rank`,
        };
        return prev;
      }
      if (prev.money < spec.price) {
        result = { ok: false, reason: 'Insufficient credits' };
        return prev;
      }
      const newOwned: OwnedCarData = {
        carId,
        customization: getDefaultCustomization(spec),
        upgrades: getDefaultUpgrades(),
        mileageKm: 0,
        dirtLevel: 0,
      };
      const ownedCount = Object.keys(prev.ownedCars).length + 1;
      const newAchievements = [...prev.achievements];
      let bonusCash = 0;
      if (ownedCount >= 3 && !newAchievements.includes('collector_3')) {
        newAchievements.push('collector_3');
        bonusCash += 30000;
      }
      result = { ok: true };
      return {
        ...prev,
        money: prev.money - spec.price + bonusCash,
        totalCashEarned: prev.totalCashEarned + bonusCash,
        activeCarId: carId,
        ownedCars: { ...prev.ownedCars, [carId]: newOwned },
        achievements: newAchievements,
      };
    });
    return result;
  }, []);

  const updateCarCustomization = useCallback(
    (carId: string, patch: Partial<CarCustomization>) => {
      setSave((prev) => {
        const car = prev.ownedCars[carId];
        if (!car) return prev;
        return {
          ...prev,
          ownedCars: {
            ...prev.ownedCars,
            [carId]: {
              ...car,
              customization: { ...car.customization, ...patch },
            },
          },
        };
      });
    },
    [],
  );

  const buyUpgrade = useCallback(
    (carId: string, part: keyof CarUpgrades): boolean => {
      let success = false;
      setSave((prev) => {
        const car = prev.ownedCars[carId];
        if (!car) return prev;
        const currentLvl = car.upgrades[part];
        if (currentLvl >= 3) return prev;
        const cost = UPGRADE_COSTS[currentLvl + 1];
        if (prev.money < cost) return prev;
        success = true;
        return {
          ...prev,
          money: prev.money - cost,
          ownedCars: {
            ...prev.ownedCars,
            [carId]: {
              ...car,
              upgrades: { ...car.upgrades, [part]: currentLvl + 1 },
            },
          },
        };
      });
      return success;
    },
    [],
  );

  const setCarDirtLevel = useCallback((carId: string, dirtLevel: number) => {
    const clamped = Math.max(0, Math.min(1, dirtLevel));
    setSave((prev) => {
      const car = prev.ownedCars[carId];
      if (!car) return prev;
      if (Math.abs((car.dirtLevel ?? 0) - clamped) < 0.005 && clamped !== 0) {
        return prev;
      }
      return {
        ...prev,
        ownedCars: {
          ...prev.ownedCars,
          [carId]: {
            ...car,
            dirtLevel: clamped,
          },
        },
      };
    });
  }, []);

  const unlockRegion = useCallback((regionId: RegionId) => {
    setSave((prev) => {
      if (prev.unlockedRegions.includes(regionId)) return prev;
      const unlocked = [...prev.unlockedRegions, regionId];
      const newAch = [...prev.achievements];
      let bonus = 0;
      if (unlocked.length >= 4 && !newAch.includes('world_explorer')) {
        newAch.push('world_explorer');
        bonus += 25000;
      }
      return {
        ...prev,
        money: prev.money + bonus,
        totalCashEarned: prev.totalCashEarned + bonus,
        unlockedRegions: unlocked,
        achievements: newAch,
      };
    });
  }, []);

  const recordRaceResult = useCallback((summary: RaceResultSummary) => {
    setSave((prev) => {
      const nextXp = prev.xp + summary.xpEarned;
      const nextRep = prev.reputation + summary.repEarned;
      const nextRank = computeRankFromProgress(nextXp, nextRep);

      const newCompleted =
        summary.won && !prev.completedEvents.includes(summary.eventId)
          ? [...prev.completedEvents, summary.eventId]
          : prev.completedEvents;

      const newTopSpeed = Math.max(prev.stats.topSpeedKmh, summary.topSpeedKmh);
      const newDriftTotal = prev.stats.totalDriftScore + summary.driftScore;

      const newAch = [...prev.achievements];
      let achBonus = 0;
      const grant = (id: string) => {
        if (!newAch.includes(id)) {
          newAch.push(id);
          const found = ACHIEVEMENTS_LIST.find((a) => a.id === id);
          if (found) achBonus += found.rewardCash;
        }
      };
      if (summary.won) grant('first_win');
      if (newTopSpeed >= 300) grant('speed_300');
      if (newTopSpeed >= 400) grant('speed_400');
      if (newDriftTotal >= 25000) grant('drift_master');

      const activeSpec = getCarSpec(prev.activeCarId);
      const newLeaderboard = [
        ...prev.leaderboard,
        {
          id: `lb_${Date.now()}`,
          driverName: prev.driverName,
          carName: activeSpec.name,
          eventTitle: summary.eventTitle,
          timeSec: Math.round(summary.timeSec * 10) / 10,
          score:
            summary.driftScore > 0
              ? summary.driftScore
              : Math.round(summary.xpEarned * 25 + (summary.won ? 20000 : 5000)),
          isPlayer: true,
        },
      ]
        .sort((a, b) => b.score - a.score)
        .slice(0, 12);

      return {
        ...prev,
        money: prev.money + summary.cashEarned + achBonus,
        totalCashEarned: prev.totalCashEarned + summary.cashEarned + achBonus,
        xp: nextXp,
        reputation: nextRep,
        rank: nextRank,
        completedEvents: newCompleted,
        achievements: newAch,
        stats: {
          ...prev.stats,
          racesCompleted: prev.stats.racesCompleted + 1,
          racesWon: prev.stats.racesWon + (summary.won ? 1 : 0),
          topSpeedKmh: newTopSpeed,
          totalDriftScore: newDriftTotal,
        },
        recentResults: [summary, ...prev.recentResults].slice(0, 20),
        leaderboard: newLeaderboard,
      };
    });
  }, []);

  const addFreeRoamRewards = useCallback(
    (
      cash: number,
      xp: number,
      rep: number,
      distanceKm: number,
      topSpeed: number,
      driftPts: number,
    ) => {
      setSave((prev) => {
        const nextXp = prev.xp + xp;
        const nextRep = prev.reputation + rep;
        const nextRank = computeRankFromProgress(nextXp, nextRep);
        const activeOwned = prev.ownedCars[prev.activeCarId];
        return {
          ...prev,
          money: prev.money + cash,
          totalCashEarned: prev.totalCashEarned + cash,
          xp: nextXp,
          reputation: nextRep,
          rank: nextRank,
          ownedCars: activeOwned
            ? {
                ...prev.ownedCars,
                [prev.activeCarId]: {
                  ...activeOwned,
                  mileageKm: activeOwned.mileageKm + distanceKm,
                },
              }
            : prev.ownedCars,
          stats: {
            ...prev.stats,
            totalDistanceKm: prev.stats.totalDistanceKm + distanceKm,
            topSpeedKmh: Math.max(prev.stats.topSpeedKmh, topSpeed),
            totalDriftScore: prev.stats.totalDriftScore + driftPts,
          },
        };
      });
    },
    [],
  );

  const recordNoBrakeDriftSec = useCallback((sec: number) => {
    if (!Number.isFinite(sec) || sec <= 0) return;
    setSave((prev) => {
      if (sec <= (prev.bestNoBrakeDriftSec ?? 0)) return prev;
      return { ...prev, bestNoBrakeDriftSec: Math.round(sec * 10) / 10 };
    });
  }, []);

  const updateContinuousPlaySec = useCallback((sessionSec: number) => {
    if (!Number.isFinite(sessionSec) || sessionSec <= 0) return;
    setSave((prev) => {
      if (sessionSec <= (prev.bestContinuousPlaySec ?? 0)) return prev;
      return { ...prev, bestContinuousPlaySec: Math.floor(sessionSec) };
    });
  }, []);

  const claimQuestReward = useCallback(
    (questId: QuestId, sessionPlaySec = 0): number => {
      let awarded = 0;
      setSave((prev) => {
        if ((prev.claimedQuests ?? []).includes(questId)) return prev;
        const statuses = computeQuestStatuses(prev, sessionPlaySec);
        const item = statuses.find((s) => s.quest.id === questId);
        if (!item || !item.completed || item.claimed) return prev;
        awarded = item.quest.rewardShards;
        return {
          ...prev,
          fumaShards: (prev.fumaShards ?? 0) + awarded,
          totalFumaShardsCollected:
            (prev.totalFumaShardsCollected ?? 0) + awarded,
          claimedQuests: [...(prev.claimedQuests ?? []), questId],
        };
      });
      return awarded;
    },
    [],
  );

  const claimDailyLoginPrize = useCallback((): DailyPrizeTier | null => {
    let claimedTier: DailyPrizeTier | null = null;
    setSave((prev) => {
      const status = getDailyLoginStatus(
        prev.dailyLogin ?? { lastClaimDate: null, streakDay: 0 },
      );
      if (!status.canClaimToday) return prev;
      const tier =
        DAILY_LOGIN_PRIZES.find((t) => t.day === status.claimableDay) ??
        DAILY_LOGIN_PRIZES[0];
      claimedTier = tier;
      return {
        ...prev,
        money: prev.money + tier.cash,
        totalCashEarned: (prev.totalCashEarned ?? 0) + tier.cash,
        fumaShards: (prev.fumaShards ?? 0) + tier.shards,
        totalFumaShardsCollected:
          (prev.totalFumaShardsCollected ?? 0) + tier.shards,
        dailyLogin: {
          lastClaimDate: formatLocalDateKey(),
          streakDay: tier.day,
        },
      };
    });
    return claimedTier;
  }, []);

  const replaceSave = useCallback((nextSave: PlayerSaveData) => {
    const normalized = normalizeSaveData(nextSave);
    setSave(normalized);
    try {
      localStorage.setItem(STORAGE_KEY, sealLocalSaveEnvelope(normalized));
    } catch {
      // Ignore storage quota errors
    }
  }, []);

  const resetProgress = useCallback(() => {
    const fresh = createInitialSaveData();
    setSave(fresh);
    try {
      localStorage.setItem(STORAGE_KEY, sealLocalSaveEnvelope(fresh));
    } catch {
      // Ignore storage quota errors
    }
  }, []);

  const activeCarData: OwnedCarData =
    save.ownedCars[save.activeCarId] ?? Object.values(save.ownedCars)[0];

  return {
    save,
    activeCarData,
    updateSettings,
    setDriverName,
    completeOnboarding,
    selectCar,
    buyCar,
    updateCarCustomization,
    buyUpgrade,
    setCarDirtLevel,
    unlockRegion,
    recordRaceResult,
    addFreeRoamRewards,
    recordNoBrakeDriftSec,
    updateContinuousPlaySec,
    claimQuestReward,
    claimDailyLoginPrize,
    replaceSave,
    resetProgress,
  };
}
