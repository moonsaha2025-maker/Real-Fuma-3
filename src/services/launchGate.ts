export const LAUNCH_AT_ISO = '2026-12-16T00:00:00.000Z';
export const DEFAULT_LAUNCH_AT_MS = Date.parse(LAUNCH_AT_ISO);

export interface LaunchStatusSnapshot {
  serverNowMs: number;
  launchAtMs: number;
  launchAtIso: string;
  serverOffsetMs: number;
  isLaunched: boolean;
  canPlay: boolean;
  verifiedByServer: boolean;
}

export interface CountdownParts {
  totalMs: number;
  days: string;
  hours: string;
  minutes: string;
  seconds: string;
}

export function getSynchronizedNowMs(serverOffsetMs: number): number {
  return Date.now() + serverOffsetMs;
}

export function formatCountdownParts(remainingMs: number): CountdownParts {
  const safeMs = Math.max(0, Math.floor(remainingMs));
  const totalSec = Math.floor(safeMs / 1000);
  const daysNum = Math.floor(totalSec / 86400);
  const hoursNum = Math.floor((totalSec % 86400) / 3600);
  const minutesNum = Math.floor((totalSec % 3600) / 60);
  const secondsNum = totalSec % 60;

  return {
    totalMs: safeMs,
    days: String(daysNum).padStart(2, '0'),
    hours: String(hoursNum).padStart(2, '0'),
    minutes: String(minutesNum).padStart(2, '0'),
    seconds: String(secondsNum).padStart(2, '0'),
  };
}

function buildFallbackSnapshot(): LaunchStatusSnapshot {
  const nowMs = Date.now();
  const isLaunched = nowMs >= DEFAULT_LAUNCH_AT_MS;
  return {
    serverNowMs: nowMs,
    launchAtMs: DEFAULT_LAUNCH_AT_MS,
    launchAtIso: LAUNCH_AT_ISO,
    serverOffsetMs: 0,
    isLaunched,
    canPlay: isLaunched,
    verifiedByServer: false,
  };
}

export async function fetchLaunchStatus(): Promise<LaunchStatusSnapshot> {
  try {
    const resp = await fetch('/api/launch/status', {
      method: 'GET',
      cache: 'no-store',
    });

    const contentType = resp.headers.get('content-type') || '';
    if (!resp.ok || !contentType.includes('application/json')) {
      return buildFallbackSnapshot();
    }

    const data = (await resp.json()) as {
      ok?: boolean;
      serverNowMs?: number;
      launchAtMs?: number;
      launchAtIso?: string;
      isLaunched?: boolean;
      canPlay?: boolean;
    };

    if (
      !data.ok ||
      typeof data.serverNowMs !== 'number' ||
      typeof data.launchAtMs !== 'number'
    ) {
      return buildFallbackSnapshot();
    }

    const clientNow = Date.now();
    const serverOffsetMs = data.serverNowMs - clientNow;
    const isLaunched = Boolean(data.isLaunched);

    return {
      serverNowMs: data.serverNowMs,
      launchAtMs: data.launchAtMs,
      launchAtIso: data.launchAtIso || LAUNCH_AT_ISO,
      serverOffsetMs,
      isLaunched,
      canPlay: isLaunched,
      verifiedByServer: true,
    };
  } catch {
    return buildFallbackSnapshot();
  }
}
