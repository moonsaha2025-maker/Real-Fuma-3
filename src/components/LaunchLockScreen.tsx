import React, { useEffect, useMemo, useState } from 'react';
import { Calendar, Lock } from 'lucide-react';
import {
  formatCountdownParts,
  getSynchronizedNowMs,
} from '../services/launchGate';

interface LaunchLockScreenProps {
  launchAtMs: number;
  serverOffsetMs: number;
  isLaunched: boolean;
  onTimerReachedZero: () => void;
}

const CARD_CHAMFER_CLIP =
  'polygon(0 0, 100% 0, 100% calc(100% - 14px), calc(100% - 14px) 100%, 0 100%)';

const STRIPED_TEXTURE =
  'repeating-linear-gradient(125deg, rgba(255,255,255,0.045) 0px, rgba(255,255,255,0.045) 2px, transparent 2px, transparent 16px)';

const EMBLEM_SRC = '/assets/aistudio/Real_Fuma_3_Racing_Emblem_1f1ab697.png';

export const LaunchLockScreen: React.FC<LaunchLockScreenProps> = ({
  launchAtMs,
  serverOffsetMs,
  isLaunched,
  onTimerReachedZero,
}) => {
  const [remainingMs, setRemainingMs] = useState(() =>
    Math.max(0, launchAtMs - getSynchronizedNowMs(serverOffsetMs)),
  );
  const [logoFailed, setLogoFailed] = useState(false);

  useEffect(() => {
    let notifiedZero = false;

    const tick = () => {
      const next = Math.max(0, launchAtMs - getSynchronizedNowMs(serverOffsetMs));
      setRemainingMs(next);
      if (next === 0 && !isLaunched && !notifiedZero) {
        notifiedZero = true;
        onTimerReachedZero();
      }
    };

    tick();
    const interval = window.setInterval(tick, 250);
    return () => window.clearInterval(interval);
  }, [launchAtMs, serverOffsetMs, isLaunched, onTimerReachedZero]);

  const countdown = useMemo(() => formatCountdownParts(remainingMs), [remainingMs]);

  const localLaunchLabel = useMemo(() => {
    try {
      return new Intl.DateTimeFormat(undefined, {
        dateStyle: 'long',
        timeStyle: 'short',
      }).format(new Date(launchAtMs));
    } catch {
      return 'December 16, 2026';
    }
  }, [launchAtMs]);

  return (
    <div className="fixed inset-0 z-50 bg-[#07080b] text-slate-100 overflow-y-auto flex flex-col justify-between">
      {/* Subtle atmospheric lighting & horizon arc */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 overflow-hidden"
      >
        <div
          className="absolute -top-32 left-1/2 -translate-x-1/2 w-[48rem] h-[48rem] rounded-full opacity-55"
          style={{
            background:
              'radial-gradient(circle at center, rgba(225,29,72,0.22) 0%, rgba(127,29,29,0.08) 42%, transparent 72%)',
          }}
        />
        <svg
          viewBox="0 0 1440 320"
          preserveAspectRatio="none"
          className="absolute inset-x-0 top-[44%] w-full h-40 sm:h-52 opacity-50"
        >
          <defs>
            <linearGradient id="launchHorizonArc" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="#e11d48" stopOpacity="0" />
              <stop offset="30%" stopColor="#fb7185" stopOpacity="0.65" />
              <stop offset="70%" stopColor="#c084fc" stopOpacity="0.7" />
              <stop offset="100%" stopColor="#e11d48" stopOpacity="0" />
            </linearGradient>
          </defs>
          <path
            d="M 80 230 Q 720 105 1360 190"
            fill="none"
            stroke="url(#launchHorizonArc)"
            strokeWidth="2.5"
          />
        </svg>
      </div>

      {/* Header bar */}
      <header className="relative z-10 w-full max-w-6xl mx-auto px-4 sm:px-8 pt-5 pb-3 flex items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          {!logoFailed ? (
            <img
              src={EMBLEM_SRC}
              alt="Real Fuma 3 Emblem"
              draggable={false}
              onError={() => setLogoFailed(true)}
              className="h-9 sm:h-11 w-auto max-w-[140px] sm:max-w-[175px] object-contain shrink-0"
            />
          ) : (
            <div className="w-10 h-10 bg-rose-600/20 border border-rose-500/40 flex items-center justify-center font-display italic font-bold text-rose-400">
              RF3
            </div>
          )}
          <div className="min-w-0">
            <div className="text-[11px] font-display tracking-[0.26em] text-rose-400 uppercase">
              SNIKKO GAMES
            </div>
            <div className="font-display font-bold text-sm sm:text-base tracking-wider text-white truncate">
              REAL FUMA 3
            </div>
          </div>
        </div>
      </header>

      {/* Center Countdown Stage */}
      <main className="relative z-10 flex-1 flex items-center justify-center px-4 sm:px-8 py-6">
        <div className="w-full max-w-4xl space-y-6">
          <div className="text-center space-y-3">
            <div className="inline-flex items-center gap-2 px-3.5 py-1.5 bg-rose-950/60 border border-rose-500/40 text-rose-300 font-display text-xs tracking-[0.22em] uppercase">
              <Calendar className="w-3.5 h-3.5 text-rose-400" />
              LAUNCHES DECEMBER 16, 2026
            </div>

            <h1 className="font-display font-bold tracking-tight text-4xl sm:text-6xl text-white uppercase">
              REAL FUMA <span className="text-rose-500">3</span>
            </h1>

            <p className="max-w-2xl mx-auto text-sm sm:text-base text-slate-300 leading-relaxed">
              Gameplay is locked until December 16, 2026. Once the timer ends, anyone can play freely.
            </p>
          </div>

          {/* Countdown Grid */}
          <div
            className="relative bg-[#0d1017]/95 border border-slate-800/90 p-5 sm:p-7 shadow-[0_24px_80px_rgba(0,0,0,0.65)]"
            style={{
              clipPath: CARD_CHAMFER_CLIP,
              backgroundImage: STRIPED_TEXTURE,
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 pb-4 mb-5 border-b border-slate-800/80">
              <div className="flex items-center gap-2 text-xs font-display tracking-[0.2em] uppercase text-slate-300">
                <Lock className="w-4 h-4 text-rose-500" />
                {isLaunched ? 'LAUNCH TIMER COMPLETE' : 'GLOBAL LAUNCH COUNTDOWN'}
              </div>
              <div className="text-xs font-mono-num text-slate-400">
                Dec 16, 2026 · 00:00 UTC ({localLaunchLabel})
              </div>
            </div>

            <div className="grid grid-cols-4 gap-2.5 sm:gap-4">
              {[
                { label: 'DAYS', value: countdown.days },
                { label: 'HOURS', value: countdown.hours },
                { label: 'MINUTES', value: countdown.minutes },
                { label: 'SECONDS', value: countdown.seconds },
              ].map((cell) => (
                <div
                  key={cell.label}
                  className="bg-black/55 border border-slate-800/90 px-2 py-4 sm:py-6 flex flex-col items-center justify-center"
                >
                  <span className="font-mono-num font-bold text-3xl sm:text-5xl md:text-6xl text-white tracking-tight">
                    {cell.value}
                  </span>
                  <span className="mt-1.5 font-display text-[10px] sm:text-xs tracking-[0.24em] text-rose-400 uppercase">
                    {cell.label}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </main>

      {/* Footer */}
      <footer className="relative z-10 w-full max-w-6xl mx-auto px-4 sm:px-8 pb-5 pt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
        <span>Real Fuma 3 · Snikko Games</span>
        <span>Public access unlocks December 16, 2026</span>
      </footer>
    </div>
  );
};
