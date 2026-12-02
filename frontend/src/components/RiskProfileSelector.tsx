import React, { useState } from 'react';
import { ShieldCheck, Shield, Gauge, Flame, Zap } from 'lucide-react';
import { RiskProfile, StrategyConfig } from '../types/index';
import { botApi } from '../api/client';

export const RISK_PROFILE_OPTIONS: Array<{
  id: RiskProfile;
  label: string;
  buttonText: string;
  riskPercent: number;
  maxPositions: number;
  stopLossPercent: number;
  takeProfitPercent: number;
  dailyLossDemo: number;
  dailyLossLive: number;
  badgeColor: string;
  activeClass: string;
  selectedCardClass: string;
}> = [
  {
    id: 'muy_conservador',
    label: 'Muy Conservador',
    buttonText: '[ Muy Conservador ]',
    riskPercent: 0.25,
    maxPositions: 1,
    stopLossPercent: 0.8,
    takeProfitPercent: 1.5,
    dailyLossDemo: 1.0,
    dailyLossLive: 0.75,
    badgeColor: 'text-emerald-400',
    activeClass: 'bg-emerald-600 text-white border-emerald-400/50',
    selectedCardClass: 'border-emerald-500 bg-emerald-950/20 shadow-sm',
  },
  {
    id: 'conservador',
    label: 'Conservador',
    buttonText: '[ Conservador ]',
    riskPercent: 0.5,
    maxPositions: 2,
    stopLossPercent: 1.0,
    takeProfitPercent: 2.0,
    dailyLossDemo: 1.5,
    dailyLossLive: 1.0,
    badgeColor: 'text-sky-400',
    activeClass: 'bg-sky-600 text-white border-sky-400/50',
    selectedCardClass: 'border-sky-500 bg-sky-950/20 shadow-sm',
  },
  {
    id: 'normal',
    label: 'Normal',
    buttonText: '[ Normal ]',
    riskPercent: 1.0,
    maxPositions: 4,
    stopLossPercent: 2.0,
    takeProfitPercent: 4.0,
    dailyLossDemo: 3.0,
    dailyLossLive: 1.5,
    badgeColor: 'text-amber-400',
    activeClass: 'bg-amber-600 text-white border-amber-400/50',
    selectedCardClass: 'border-amber-500 bg-amber-950/20 shadow-sm',
  },
  {
    id: 'arriesgado',
    label: 'Arriesgado',
    buttonText: '[ Arriesgado ]',
    riskPercent: 2.0,
    maxPositions: 6,
    stopLossPercent: 3.0,
    takeProfitPercent: 6.0,
    dailyLossDemo: 6.0,
    dailyLossLive: 3.0,
    badgeColor: 'text-orange-400',
    activeClass: 'bg-orange-600 text-white border-orange-400/50',
    selectedCardClass: 'border-orange-500 bg-amber-950/20 shadow-sm',
  },
  {
    id: 'muy_arriesgado',
    label: 'Muy Arriesgado',
    buttonText: '[ Muy Arriesgado ]',
    riskPercent: 3.0,
    maxPositions: 8,
    stopLossPercent: 4.0,
    takeProfitPercent: 8.0,
    dailyLossDemo: 8.0,
    dailyLossLive: 4.0,
    badgeColor: 'text-red-400',
    activeClass: 'bg-red-600 text-white border-red-400/50',
    selectedCardClass: 'border-red-500 bg-red-950/30 shadow-sm',
  },
];

export function doesConfigMatchProfile(
  config: StrategyConfig,
  profileId: RiskProfile
): boolean {
  const opt = RISK_PROFILE_OPTIONS.find((o) => o.id === profileId);
  if (!opt) return false;
  const approxEq = (a: number | undefined, b: number) =>
    a !== undefined && Math.abs(Number(a) - b) < 1e-6;
  return (
    approxEq(config.riskPercent, opt.riskPercent) &&
    Number(config.maxTotalOpenPositions) === opt.maxPositions &&
    approxEq(config.stopLossPercent, opt.stopLossPercent) &&
    approxEq(config.takeProfitPercent, opt.takeProfitPercent) &&
    approxEq(config.maxDailyLossPercentDemo, opt.dailyLossDemo) &&
    approxEq(config.maxDailyLossPercentLive, opt.dailyLossLive)
  );
}

export function resolveDisplayRiskProfile(config: StrategyConfig): RiskProfile | 'custom' {
  if (
    config.riskProfile &&
    RISK_PROFILE_OPTIONS.some((o) => o.id === config.riskProfile) &&
    doesConfigMatchProfile(config, config.riskProfile)
  ) {
    return config.riskProfile;
  }
  const exactMatch = RISK_PROFILE_OPTIONS.find((o) => doesConfigMatchProfile(config, o.id));
  if (exactMatch) {
    return exactMatch.id;
  }
  return 'custom';
}

export function resolveActiveRiskProfile(config: StrategyConfig): RiskProfile {
  const display = resolveDisplayRiskProfile(config);
  if (display !== 'custom') return display;
  if (config.riskPercent <= 0.35) return 'muy_conservador';
  if (config.riskPercent <= 0.75) return 'conservador';
  if (config.riskPercent >= 2.5) return 'muy_arriesgado';
  if (config.riskPercent >= 1.75) return 'arriesgado';
  return 'normal';
}

function getProfileIcon(id: RiskProfile) {
  switch (id) {
    case 'muy_conservador':
      return ShieldCheck;
    case 'conservador':
      return Shield;
    case 'normal':
      return Gauge;
    case 'arriesgado':
      return Flame;
    case 'muy_arriesgado':
      return Zap;
  }
}

interface Props {
  config: StrategyConfig;
  onRefresh: () => Promise<void>;
  onConfigApplied?: (config: StrategyConfig) => void;
  onFeedback?: (msg: string) => void;
  compact?: boolean;
  disabled?: boolean;
}

export const RiskProfileSelector: React.FC<Props> = ({
  config,
  onRefresh,
  onConfigApplied,
  onFeedback,
  compact = false,
  disabled = false,
}) => {
  const [busy, setBusy] = useState(false);
  const [pendingProfile, setPendingProfile] = useState<RiskProfile | null>(null);
  const [localStatus, setLocalStatus] = useState<{ text: string; isError: boolean } | null>(null);
  const isLocked = busy || disabled;
  const activeProfile = resolveDisplayRiskProfile(config);
  const isCustom = activeProfile === 'custom';
  const activeOption = isCustom
    ? undefined
    : RISK_PROFILE_OPTIONS.find((o) => o.id === activeProfile);

  const handleSelect = async (profile: RiskProfile) => {
    if (isLocked) return;
    setBusy(true);
    setPendingProfile(profile);
    setLocalStatus(null);
    try {
      const res = await botApi.setRiskProfile(profile);
      onConfigApplied?.(res.config);
      setLocalStatus({ text: res.message, isError: false });
      onFeedback?.(res.message);
      void onRefresh();
    } catch (err) {
      const errMsg = `Error: ${(err as Error).message}`;
      setLocalStatus({ text: errMsg, isError: true });
      onFeedback?.(errMsg);
    } finally {
      setBusy(false);
      setPendingProfile(null);
    }
  };

  if (compact) {
    return (
      <div className="flex flex-col gap-2 w-full">
        <div className="flex flex-col sm:flex-row sm:items-center gap-2 w-full">
          <div className="flex items-center gap-2 whitespace-nowrap">
            <span className="text-xs font-medium text-slate-400">Perfil de Riesgo:</span>
            {isCustom && (
              <span className="px-2 py-0.5 text-[10px] font-mono font-bold rounded border border-violet-500/40 bg-violet-950/40 text-violet-300">
                PERSONALIZADO
              </span>
            )}
            {disabled && (
              <span className="px-2 py-0.5 text-[10px] font-mono rounded border border-sky-500/40 bg-sky-950/40 text-sky-300">
                Auto-Ajuste 4H activo
              </span>
            )}
          </div>
          <div className="flex flex-wrap gap-1.5 p-1 bg-[#0B0F17] rounded-lg border border-slate-800 w-full sm:w-auto">
            {RISK_PROFILE_OPTIONS.map((opt) => {
              const isSelected = activeProfile === opt.id;
              const isPending = pendingProfile === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  disabled={isLocked}
                  onClick={() => void handleSelect(opt.id)}
                  className={`px-2.5 py-1.5 text-xs font-mono font-bold rounded border transition-colors whitespace-nowrap disabled:opacity-60 disabled:cursor-not-allowed ${
                    isSelected
                      ? opt.activeClass
                      : isPending
                      ? 'border-emerald-500/60 bg-emerald-950/30 text-emerald-300'
                      : 'border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
                  }`}
                >
                  {isPending ? 'Aplicando...' : opt.buttonText}
                </button>
              );
            })}
          </div>
        </div>
        {disabled && (
          <div className="text-[11px] font-mono text-sky-400">
            Bloqueado por Modo Auto-Ajuste 4H. Desactívalo en Ajustes &rarr; Operación para elegir manualmente.
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-800 pb-3">
        <div>
          <h2 className="text-base font-semibold text-slate-100 flex items-center gap-2">
            <Gauge className="h-4 w-4 text-emerald-400" />
            Selector de Perfil de Riesgo
          </h2>
          <p className="text-xs text-slate-400">
            Ajusta automáticamente el riesgo por operación, límite de posiciones, Stop-Loss, Take-Profit y Kill Switches. Notifica a Telegram al cambiar.
          </p>
        </div>
        <div className="flex flex-col sm:items-end gap-1">
          <span
            className={`text-xs font-mono font-semibold ${
              isCustom ? 'text-violet-300' : activeOption?.badgeColor || 'text-emerald-400'
            }`}
          >
            Activo: {isCustom ? 'PERSONALIZADO (MANUAL)' : activeOption?.label.toUpperCase()}
          </span>
          {disabled && (
            <span className="text-[11px] font-mono text-sky-400">
              Controlado por Auto-Ajuste 4H (desactívalo arriba para elegir manualmente)
            </span>
          )}
        </div>
      </div>

      {/* 5 Selector Cards: Muy Conservador -> Conservador -> Normal -> Arriesgado -> Muy Arriesgado */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
        {RISK_PROFILE_OPTIONS.map((opt) => {
          const isSelected = activeProfile === opt.id;
          const isPending = pendingProfile === opt.id;
          const Icon = getProfileIcon(opt.id);
          return (
            <button
              key={opt.id}
              type="button"
              disabled={isLocked}
              onClick={() => void handleSelect(opt.id)}
              className={`text-left rounded-lg border p-3.5 transition-all flex flex-col justify-between gap-3 disabled:opacity-70 disabled:cursor-not-allowed ${
                isSelected
                  ? opt.selectedCardClass
                  : isPending
                  ? 'border-emerald-500/60 bg-emerald-950/20'
                  : 'border-slate-800 bg-[#0B0F17] hover:border-slate-700'
              }`}
            >
              <div className="flex items-center justify-between gap-2 w-full">
                <span
                  className={`text-[11px] font-mono font-bold px-2 py-1 rounded truncate ${
                    isSelected
                      ? opt.activeClass
                      : 'bg-slate-800 text-slate-300'
                  }`}
                >
                  {isPending ? 'Aplicando...' : opt.label}
                </span>
                <Icon className={`h-4 w-4 shrink-0 ${opt.badgeColor}`} />
              </div>

              <div className="grid grid-cols-2 gap-1.5 text-[11px] font-mono tabular-nums pt-2 border-t border-slate-800/80 w-full">
                <div className="text-slate-400">
                  Riesgo: <span className="text-slate-100 font-semibold">{opt.riskPercent}%</span>
                </div>
                <div className="text-slate-400">
                  Max Pos: <span className="text-slate-100 font-semibold">{opt.maxPositions}</span>
                </div>
                <div className="text-slate-400">
                  SL: <span className="text-rose-400 font-semibold">{opt.stopLossPercent}%</span>
                </div>
                <div className="text-slate-400">
                  TP: <span className="text-emerald-400 font-semibold">{opt.takeProfitPercent}%</span>
                </div>
              </div>
            </button>
          );
        })}
      </div>

      {localStatus && (
        <div
          className={`rounded border px-3 py-2 text-xs font-mono ${
            localStatus.isError
              ? 'border-red-500/50 bg-red-950/30 text-red-300'
              : 'border-emerald-500/40 bg-emerald-950/20 text-emerald-300'
          }`}
        >
          {localStatus.text}
        </div>
      )}
    </div>
  );
};
