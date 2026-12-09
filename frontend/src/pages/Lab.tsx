import React, { useEffect, useState, useCallback, useRef } from 'react';
import {
  FlaskConical,
  Play,
  Layers,
  GitCompare,
  CheckCircle2,
  XCircle,
  Trophy,
  Loader2,
  AlertTriangle,
  Activity,
  ListChecks,
} from 'lucide-react';
import {
  FullBotSnapshot,
  RiskProfile,
  SelfAdaptationStatus,
  StrategyProposal,
  WatchlistReviewReport,
  WeeklyHealthCheckResult,
  WeeklyWalkForwardResult,
} from '../types/index';
import { botApi, NETWORK_CONNECTION_ERROR_MSG } from '../api/client';
import {
  RISK_PROFILE_OPTIONS,
  resolveActiveRiskProfile,
  resolveDisplayRiskProfile,
} from '../components/RiskProfileSelector';

interface Props {
  snapshot: FullBotSnapshot;
  onRefresh: () => Promise<void>;
}

interface GridSearchReportPayload {
  totalCombinationsTested: number;
  qualifiedCount: number;
  topCandidates: Array<{
    emaFast: number;
    emaSlow: number;
    stopLossPercent: number;
    takeProfitPercent: number;
    profitFactor: number;
    maxDrawdownPercent: number;
    sharpeRatio: number;
    winratePercent: number;
    totalTrades: number;
    netPnlPercent: number;
  }>;
  proposal?: StrategyProposal | null;
}

interface WalkForwardReportPayload {
  instId?: string;
  timeframe?: string;
  inSampleCandles: number;
  outOfSampleCandles: number;
  bestParams: { emaFast: number; emaSlow: number; stopLossPercent: number; takeProfitPercent: number };
  inSampleMetrics: { profitFactor: number; netPnlPercent: number; winratePercent: number; maxDrawdownPercent: number };
  outOfSampleMetrics: { profitFactor: number; netPnlPercent: number; winratePercent: number; maxDrawdownPercent: number };
  efficiencyRatioPercent: number;
  verdict: 'PASA' | 'RECHAZADO';
  proposal?: StrategyProposal;
}

function getDefaultCandlesFor30Days(tf: string): number {
  switch (tf) {
    case '1m':
      return 8640;
    case '5m':
      return 8640;
    case '15m':
      return 2880;
    case '1H':
    case '1h':
      return 720;
    default:
      return 8640;
  }
}

function formatLabError(err: unknown): string {
  const raw = (err as Error)?.message || '';
  if (
    !raw ||
    raw.toLowerCase().includes('failed to fetch') ||
    raw.toLowerCase().includes('networkerror') ||
    raw.toLowerCase().includes('load failed')
  ) {
    return NETWORK_CONNECTION_ERROR_MSG;
  }
  return raw;
}

export const LabPage: React.FC<Props> = ({ snapshot, onRefresh }) => {
  const { status, config } = snapshot;
  const [selectedPair, setSelectedPair] = useState(status.activeInstId || 'BTC-USDT-SWAP');
  const [timeframe, setTimeframe] = useState<string>(config.executionTimeframe || '5m');
  const [candlesCount, setCandlesCount] = useState(1500);
  const [selectedRiskProfile, setSelectedRiskProfile] = useState<RiskProfile>(
    resolveActiveRiskProfile(config)
  );
  const [minTrades, setMinTrades] = useState(15);
  const [inSampleRatio, setInSampleRatio] = useState(0.7);

  const [runningMode, setRunningMode] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [isErrorFeedback, setIsErrorFeedback] = useState(false);
  const [proposals, setProposals] = useState<StrategyProposal[]>([]);
  const [healthChecks, setHealthChecks] = useState<WeeklyHealthCheckResult[]>([]);
  const [lastHealthCheckIso, setLastHealthCheckIso] = useState<string | null>(null);
  const [watchlistReviews, setWatchlistReviews] = useState<WatchlistReviewReport[]>([]);
  const [lastWatchlistReviewIso, setLastWatchlistReviewIso] = useState<string | null>(null);
  const [weeklyWalkForwards, setWeeklyWalkForwards] = useState<WeeklyWalkForwardResult[]>([]);
  const [lastWeeklyWfIso, setLastWeeklyWfIso] = useState<string | null>(null);

  // Walk-Forward Polling State
  const [jobProgress, setJobProgress] = useState<number>(0);
  const [jobStage, setJobStage] = useState<string>('');
  const pollTimerRef = useRef<number | null>(null);

  const [btResult, setBtResult] = useState<{
    instId: string;
    timeframe: string;
    storageSource: string;
    candlesCount: number;
    riskProfile?: RiskProfile;
    metrics: {
      profitFactor: number;
      maxDrawdownPercent: number;
      sharpeRatio: number;
      winratePercent: number;
      totalTrades: number;
      winningTrades: number;
      losingTrades: number;
      netPnlUsdt: number;
      netPnlPercent: number;
      totalFeesUsdt?: number;
      totalSlippageUsdt?: number;
      feeRatePercent?: number;
      slippageRatePercent?: number;
      regimeDetected: string;
    };
    trades: Array<{
      entryTs: number;
      exitTs: number;
      side: 'long' | 'short';
      entryPx: number;
      exitPx: number;
      sz: number;
      pnlUsdt: number;
      pnlPercent: number;
      feeUsdt?: number;
      slippageUsdt?: number;
      exitReason: string;
    }>;
  } | null>(null);

  const [profileComparison, setProfileComparison] = useState<{
    instId: string;
    timeframe: string;
    candlesCount: number;
    bestProfile: RiskProfile;
    comparisons: Array<{
      profile: RiskProfile;
      label: string;
      params: {
        riskPercent: number;
        maxTotalOpenPositions: number;
        stopLossPercent: number;
        takeProfitPercent: number;
      };
      metrics: {
        profitFactor: number;
        maxDrawdownPercent: number;
        sharpeRatio: number;
        winratePercent: number;
        totalTrades: number;
        winningTrades: number;
        losingTrades: number;
        netPnlUsdt: number;
        netPnlPercent: number;
        regimeDetected: string;
      };
    }>;
  } | null>(null);

  const [optReport, setOptReport] = useState<GridSearchReportPayload | null>(null);
  const [wfReport, setWfReport] = useState<WalkForwardReportPayload | null>(null);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      stopPolling();
    };
  }, [stopPolling]);

  const loadProposals = useCallback(async () => {
    try {
      const res = await botApi.getProposals();
      setProposals(res.proposals);
    } catch {
      // ignore initial load error
    }
  }, []);

  const loadHealthChecks = useCallback(async () => {
    try {
      const res = await botApi.getHealthCheckHistory();
      setHealthChecks(Array.isArray(res.history) ? res.history : []);
      setLastHealthCheckIso(res.lastRunIso || null);
    } catch {
      // ignore initial load error
    }
  }, []);

  const loadWatchlistReviews = useCallback(async () => {
    try {
      const res = await botApi.getWatchlistReviewHistory();
      setWatchlistReviews(Array.isArray(res.history) ? res.history : []);
      setLastWatchlistReviewIso(res.lastRunIso || null);
    } catch {
      // ignore initial load error
    }
  }, []);

  const loadWeeklyWalkForwards = useCallback(async () => {
    try {
      const res = await botApi.getWeeklyWalkForwardHistory();
      setWeeklyWalkForwards(Array.isArray(res.history) ? res.history : []);
      setLastWeeklyWfIso(res.lastRunIso || null);
    } catch {
      // ignore initial load error
    }
  }, []);

  useEffect(() => {
    void loadProposals();
    void loadHealthChecks();
    void loadWatchlistReviews();
    void loadWeeklyWalkForwards();
  }, [loadProposals, loadHealthChecks, loadWatchlistReviews, loadWeeklyWalkForwards]);

  const pollBackgroundJob = useCallback(
    (jobId: string, expectedType: 'walk-forward', consecutiveNetworkErrors = 0) => {
      stopPolling();
      pollTimerRef.current = window.setTimeout(async () => {
        try {
          const job = await botApi.getLabJobStatus(jobId);

          setJobProgress(typeof job.progress === 'number' ? job.progress : 15);
          if (job.stage) {
            setJobStage(job.stage);
          }

          if (job.status === 'completed') {
            stopPolling();
            setRunningMode(null);
            setIsErrorFeedback(false);

            const payload = (job?.report ?? job?.result) as unknown;

            if (expectedType === 'walk-forward' && payload && typeof payload === 'object') {
              const report = payload as WalkForwardReportPayload;
              setWfReport(report);
              const eff = report?.efficiencyRatioPercent ?? 0;
              const verdict = report?.verdict ?? 'RECHAZADO';
              setFeedback(
                `Walk-Forward completado: Eficiencia Out-of-Sample = ${eff}% (Veredicto: ${verdict}).`
              );
            } else {
              setFeedback('Cálculo completado en segundo plano.');
            }

            if (job?.proposals && Array.isArray(job.proposals)) {
              setProposals(job.proposals);
            } else {
              await loadProposals();
            }
            return;
          }

          if (job.status === 'failed') {
            stopPolling();
            setRunningMode(null);
            setIsErrorFeedback(true);
            setFeedback(`Error en trabajo: ${job.error || 'El cálculo falló o expiró por timeout.'}`);
            return;
          }

          // Still pending or running -> poll again in 3 seconds
          pollBackgroundJob(jobId, expectedType, 0);
        } catch (err) {
          const nextErrCount = consecutiveNetworkErrors + 1;
          if (nextErrCount <= 4) {
            setJobStage(
              'Reconectando con el servidor para consultar progreso...'
            );
            pollBackgroundJob(jobId, expectedType, nextErrCount);
            return;
          }

          stopPolling();
          setRunningMode(null);
          setIsErrorFeedback(true);
          setFeedback(formatLabError(err));
        }
      }, 3000);
    },
    [loadProposals, stopPolling]
  );

  const handleRunBacktest = async () => {
    setRunningMode('backtest');
    setFeedback(null);
    setIsErrorFeedback(false);
    try {
      const res = await botApi.runBacktest({
        instId: selectedPair,
        timeframe,
        candlesCount,
        riskProfile: selectedRiskProfile,
      });
      if (res?.result) {
        setBtResult({ ...res.result, riskProfile: res.riskProfile || selectedRiskProfile });
        const label =
          RISK_PROFILE_OPTIONS.find((o) => o.id === selectedRiskProfile)?.label || selectedRiskProfile;
        setFeedback(
          `Backtest completado con perfil [${label}] (${res.result?.candlesCount ?? candlesCount} velas desde ${res.result?.storageSource ?? 'OKX'}).`
        );
      }
    } catch (err) {
      setIsErrorFeedback(true);
      setFeedback(formatLabError(err));
    } finally {
      setRunningMode(null);
    }
  };

  const handleCompareProfiles = async () => {
    setRunningMode('compare');
    setFeedback(null);
    setIsErrorFeedback(false);
    try {
      const res = await botApi.compareRiskProfiles({
        instId: selectedPair,
        timeframe,
        candlesCount,
      });
      if (res) {
        setProfileComparison(res);
        const bestLabel =
          RISK_PROFILE_OPTIONS.find((o) => o.id === res.bestProfile)?.label || res.bestProfile;
        setFeedback(
          `Comparativa completada: El perfil más rentable históricamente en ${res.instId} (${res.timeframe}) es [${bestLabel}].`
        );
      }
    } catch (err) {
      setIsErrorFeedback(true);
      setFeedback(formatLabError(err));
    } finally {
      setRunningMode(null);
    }
  };

  const handleApplyProfileLive = async (profile: RiskProfile) => {
    setFeedback(null);
    setIsErrorFeedback(false);
    try {
      const res = await botApi.setRiskProfile(profile);
      setSelectedRiskProfile(profile);
      setFeedback(res.message);
      await onRefresh();
    } catch (err) {
      setIsErrorFeedback(true);
      setFeedback(formatLabError(err));
    }
  };

  const handleRunOptimizer = async () => {
    setRunningMode('optimizer');
    setFeedback(null);
    setIsErrorFeedback(false);
    try {
      const res = await botApi.startGridSearchJob({
        instId: selectedPair,
        timeframe,
        riskProfile: selectedRiskProfile,
        candlesCount,
        minTradesRequired: minTrades,
      });
      if (res?.result && typeof res.result === 'object') {
        const report = res.result as GridSearchReportPayload;
        setOptReport(report);
        const totalTested = report?.totalCombinationsTested ?? 16;
        const qualified = report?.qualifiedCount ?? 0;
        setFeedback(
          `Grid Search finalizado: ${totalTested} combinaciones evaluadas, ${qualified} calificadas con >= ${minTrades} trades.`
        );
      }
      if (res?.proposals && Array.isArray(res.proposals)) {
        setProposals(res.proposals);
      } else {
        await loadProposals();
      }
    } catch (err) {
      setIsErrorFeedback(true);
      setFeedback(formatLabError(err));
    } finally {
      setRunningMode(null);
    }
  };

  const handleRunWalkForward = async () => {
    stopPolling();
    setRunningMode('walkforward');
    setFeedback(null);
    setIsErrorFeedback(false);
    setJobProgress(5);
    setJobStage('Iniciando validación Walk-Forward (70/30) en segundo plano...');
    try {
      const res = await botApi.startWalkForwardJob(selectedPair, inSampleRatio);
      if (res?.jobId) {
        pollBackgroundJob(res.jobId, 'walk-forward', 0);
      } else {
        setRunningMode(null);
      }
    } catch (err) {
      setRunningMode(null);
      setIsErrorFeedback(true);
      setFeedback(formatLabError(err));
    }
  };

  const handleForceHealthCheck = async () => {
    setRunningMode('healthcheck');
    setFeedback(null);
    setIsErrorFeedback(false);
    try {
      const res = await botApi.forceHealthCheck();
      if (res?.history) {
        setHealthChecks(res.history);
      } else {
        await loadHealthChecks();
      }
      if (res?.result) {
        setLastHealthCheckIso(res.result.executedAtIso);
        const curPnl = `${res.result.currentMetrics.pnlPercent >= 0 ? '+' : ''}${res.result.currentMetrics.pnlPercent.toFixed(2)}%`;
        const bestPnl = `${res.result.bestMetrics.pnlPercent >= 0 ? '+' : ''}${res.result.bestMetrics.pnlPercent.toFixed(2)}%`;
        setFeedback(
          `Health Check Semanal (${res.result.instId} · ${res.result.candlesCount} velas 1H): Actual [${res.result.currentProfileLabel}] ${curPnl} vs Mejor [${res.result.bestProfileLabel}] ${bestPnl}. ${
            res.result.notified ? 'Alerta enviada a Telegram.' : 'Sin alerta Telegram (silencioso).'
          }`
        );
      }
    } catch (err) {
      setIsErrorFeedback(true);
      setFeedback(formatLabError(err));
    } finally {
      setRunningMode(null);
    }
  };

  const handleForceWatchlistReview = async () => {
    setRunningMode('watchlistreview');
    setFeedback(null);
    setIsErrorFeedback(false);
    try {
      const res = await botApi.forceWatchlistReview();
      if (res?.history) {
        setWatchlistReviews(res.history);
      } else {
        await loadWatchlistReviews();
      }
      if (res?.report) {
        setLastWatchlistReviewIso(res.report.executedAtIso);
        setFeedback(
          `Revisión de Watchlist completada (${res.report.watchlistCount} pares): ${res.report.healthyCount} saludables, ${res.report.warningCount} en alerta, ${res.report.criticalCount} críticos, ${res.report.suggestions.length} sugerencias. ${
            res.report.notified ? 'Reporte enviado a Telegram.' : 'Guardado en historial (sin envío Telegram).'
          }`
        );
      }
    } catch (err) {
      setIsErrorFeedback(true);
      setFeedback(formatLabError(err));
    } finally {
      setRunningMode(null);
    }
  };

  const handleForceWeeklyWalkForward = async () => {
    setRunningMode('weeklywf');
    setFeedback(null);
    setIsErrorFeedback(false);
    try {
      const res = await botApi.forceWeeklyWalkForward();
      if (res?.history) {
        setWeeklyWalkForwards(res.history);
      } else {
        await loadWeeklyWalkForwards();
      }
      if (res?.result) {
        setLastWeeklyWfIso(res.result.executedAtIso);
        setFeedback(
          `Walk-Forward Semanal (${res.result.instId} ${res.result.timeframe}): ${res.result.verdict} (OOS/IS=${res.result.efficiencyRatioPercent}%) · ${res.result.note}`
        );
        if (res.result.proposalCreated) {
          await loadProposals();
        }
      }
    } catch (err) {
      setIsErrorFeedback(true);
      setFeedback(formatLabError(err));
    } finally {
      setRunningMode(null);
    }
  };

  const handleProposalAction = async (id: string, action: 'approve' | 'reject') => {
    setFeedback(null);
    setIsErrorFeedback(false);
    try {
      const res =
        action === 'approve'
          ? await botApi.approveProposal(id)
          : await botApi.rejectProposal(id);
      setFeedback(res.message);
      await loadProposals();
      await onRefresh();
    } catch (err) {
      setIsErrorFeedback(true);
      setFeedback(formatLabError(err));
    }
  };

  return (
    <div className="space-y-6 min-w-0">
      {/* Control Panel for Offline Backtest, Risk Profile Comparison, Grid Search, and Walk-Forward */}
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 space-y-5">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-slate-800 pb-4">
          <div>
            <h2 className="text-base font-semibold text-slate-100 flex items-center gap-2">
              <FlaskConical className="h-4 w-4 text-emerald-400" />
              Laboratorio Offline: Backtesting y Comparador de Perfiles de Riesgo
            </h2>
            <p className="text-xs text-slate-400">
              Simula y compara los 5 perfiles de riesgo (Muy Conservador a Muy Arriesgado) antes de aplicarlos en vivo.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={runningMode !== null}
              onClick={handleRunBacktest}
              className="px-3.5 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <Play className="h-3.5 w-3.5" />
              {runningMode === 'backtest' ? 'Simulando...' : '1. Ejecutar Backtest'}
            </button>

            <button
              type="button"
              disabled={runningMode !== null}
              onClick={handleCompareProfiles}
              className="px-3.5 py-2 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-500 disabled:opacity-40 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <Trophy className="h-3.5 w-3.5" />
              {runningMode === 'compare' ? 'Comparando...' : 'Comparar los 5 Perfiles'}
            </button>

            <button
              type="button"
              disabled={runningMode !== null}
              onClick={handleRunOptimizer}
              className="px-3.5 py-2 text-xs font-semibold text-slate-100 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <Layers className="h-3.5 w-3.5" />
              {runningMode === 'optimizer' ? 'Optimizando...' : 'Grid Search'}
            </button>

            <button
              type="button"
              disabled={runningMode !== null}
              onClick={handleRunWalkForward}
              className="px-3.5 py-2 text-xs font-semibold text-slate-100 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <GitCompare className="h-3.5 w-3.5" />
              {runningMode === 'walkforward' ? 'Validando...' : 'Walk-Forward'}
            </button>

            <button
              type="button"
              disabled={runningMode !== null}
              onClick={handleForceHealthCheck}
              className="px-3.5 py-2 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <Activity className="h-3.5 w-3.5" />
              {runningMode === 'healthcheck' ? 'Evaluando...' : 'Ejecutar Health Check Semanal'}
            </button>

            <button
              type="button"
              disabled={runningMode !== null}
              onClick={handleForceWatchlistReview}
              className="px-3.5 py-2 text-xs font-semibold text-white bg-teal-600 hover:bg-teal-500 disabled:opacity-40 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <ListChecks className="h-3.5 w-3.5" />
              {runningMode === 'watchlistreview' ? 'Revisando...' : 'Revisar Watchlist Ahora'}
            </button>
          </div>
        </div>

        {/* Selector de Perfil de Riesgo para Backtesting: [ Conservador ] | [ Normal ] | [ Arriesgado ] */}
        <div className="p-3.5 rounded-lg border border-slate-800 bg-[#0B0F17] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="text-xs font-semibold text-slate-200">
              Perfil de Riesgo para Simulación de Backtest
            </div>
            <div className="text-[11px] text-slate-400">
              Selecciona el perfil a evaluar o pulsa &quot;Comparar los 5 Perfiles&quot; para ver cuál fue más rentable.
            </div>
          </div>

          <div className="flex flex-wrap gap-1.5 p-1 bg-[#111827] rounded border border-slate-800 w-full sm:w-auto">
            {RISK_PROFILE_OPTIONS.map((opt) => {
              const isSelected = selectedRiskProfile === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setSelectedRiskProfile(opt.id)}
                  className={`px-3 py-1.5 text-xs font-mono font-bold rounded border transition-colors whitespace-nowrap ${
                    isSelected
                      ? opt.activeClass
                      : 'border-transparent text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {opt.buttonText}
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4 text-xs">
          <div>
            <label className="block text-slate-400 mb-1">Par (instId)</label>
            <select
              value={selectedPair}
              onChange={(e) => setSelectedPair(e.target.value)}
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
            >
              {(status?.watchlist ?? []).map((inst) => (
                <option key={inst} value={inst}>
                  {inst}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-slate-400 mb-1">Timeframe</label>
            <select
              value={timeframe}
              onChange={(e) => {
                const nextTf = e.target.value;
                setTimeframe(nextTf);
              }}
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
            >
              <option value="1m">1m</option>
              <option value="5m">5m</option>
              <option value="15m">15m</option>
              <option value="1H">1H</option>
              <option value="4H">4H</option>
              <option value="1D">1D</option>
            </select>
          </div>

          <div>
            <label className="block text-slate-400 mb-1">Velas Históricas</label>
            <input
              type="number"
              min={100}
              max={1500}
              value={candlesCount}
              onChange={(e) => setCandlesCount(Number(e.target.value))}
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
            />
          </div>

          <div>
            <label className="block text-slate-400 mb-1">Mín. Trades (Grid Search)</label>
            <input
              type="number"
              min={5}
              max={100}
              value={minTrades}
              onChange={(e) => setMinTrades(Number(e.target.value))}
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
            />
          </div>

          <div>
            <label className="block text-slate-400 mb-1">Split In-Sample (Walk-Forward)</label>
            <select
              value={String(inSampleRatio)}
              onChange={(e) => setInSampleRatio(Number(e.target.value))}
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
            >
              <option value="0.7">70% In-Sample / 30% OOS</option>
              <option value="0.6">60% In-Sample / 40% OOS</option>
              <option value="0.8">80% In-Sample / 20% OOS</option>
            </select>
          </div>
        </div>

        {runningMode === 'optimizer' && (
          <div className="rounded-lg border border-sky-500/40 bg-sky-950/20 p-4 flex items-center gap-2.5 text-xs font-semibold text-sky-200">
            <Loader2 className="h-4 w-4 animate-spin text-sky-400 shrink-0" />
            <span>Optimizando (esto tomará ~5 segundos)...</span>
          </div>
        )}

        {runningMode === 'walkforward' && (
          <div className="rounded-lg border border-sky-500/40 bg-sky-950/20 p-4 space-y-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-semibold text-sky-200">
                <Loader2 className="h-4 w-4 animate-spin text-sky-400 shrink-0" />
                <span>Procesando... (puede tardar unos minutos)</span>
              </div>
              <span className="font-mono text-sky-300 font-bold tabular-nums">
                {jobProgress}%
              </span>
            </div>
            <progress
              value={Math.max(5, Math.min(100, jobProgress))}
              max={100}
              className="w-full h-2 rounded-full overflow-hidden [&::-webkit-progress-bar]:bg-slate-800 [&::-webkit-progress-value]:bg-sky-500 [&::-moz-progress-bar]:bg-sky-500"
            />
            <div className="text-[11px] font-mono text-slate-300">
              {jobStage || 'Consultando progreso en Upstash Redis cada 3 segundos...'}
            </div>
          </div>
        )}

        {feedback && (
          <div
            className={`rounded border px-4 py-2.5 text-xs font-mono flex items-start gap-2 ${
              isErrorFeedback
                ? 'border-red-500/50 bg-red-950/30 text-red-300'
                : 'border-emerald-500/40 bg-emerald-950/20 text-emerald-300'
            }`}
          >
            {isErrorFeedback && <AlertTriangle className="h-4 w-4 text-red-400 shrink-0 mt-0.5" />}
            <span>{feedback}</span>
          </div>
        )}
      </div>

      {/* Risk Profile Historical Comparison Table */}
      {profileComparison && Array.isArray(profileComparison.comparisons) && (
        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 space-y-4 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
                <Trophy className="h-4 w-4 text-amber-400" />
                Comparativa Histórica de Perfiles ({profileComparison.instId} · {profileComparison.timeframe} · {profileComparison.candlesCount ?? 0} velas)
              </h3>
              <p className="text-xs text-slate-400">
                Compara el rendimiento histórico de los 5 perfiles antes de activarlos en vivo.
              </p>
            </div>
          </div>

          <div className="overflow-x-auto w-full">
            <table className="w-full min-w-[640px] text-left border-collapse text-xs font-mono tabular-nums">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400 font-sans">
                  <th className="py-2.5 pr-3">Perfil de Riesgo</th>
                  <th className="py-2.5 px-3">Parámetros (Riesgo / Pos / SL / TP)</th>
                  <th className="py-2.5 px-3 text-right">Profit Factor</th>
                  <th className="py-2.5 px-3 text-right">Winrate</th>
                  <th className="py-2.5 px-3 text-right">Max Drawdown</th>
                  <th className="py-2.5 px-3 text-right">Retorno Neto</th>
                  <th className="py-2.5 pl-3 text-right">Acción en Vivo</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {(profileComparison?.comparisons ?? []).map((item) => {
                  const isBest = item.profile === profileComparison.bestProfile;
                  const isCurrentlyLive = resolveDisplayRiskProfile(config) === item.profile;
                  return (
                    <tr
                      key={item.profile}
                      className={isBest ? 'bg-emerald-950/20' : 'hover:bg-slate-800/30'}
                    >
                      <td className="py-3 pr-3 font-semibold text-slate-100 whitespace-nowrap">
                        <span>{item.label}</span>
                        {isBest && (
                          <span className="ml-2 px-2 py-0.5 text-[10px] font-bold bg-emerald-600 text-white rounded">
                            MÁS RENTABLE
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-3 text-slate-300 whitespace-nowrap">
                        {item.params?.riskPercent ?? 0}% · Max {item.params?.maxTotalOpenPositions ?? 1} · SL{' '}
                        {item.params?.stopLossPercent ?? 0}% · TP {item.params?.takeProfitPercent ?? 0}%
                      </td>
                      <td className="py-3 px-3 text-right font-semibold text-slate-100">
                        {(item.metrics?.profitFactor ?? 0).toFixed(2)}
                      </td>
                      <td className="py-3 px-3 text-right text-slate-200">
                        {(item.metrics?.winratePercent ?? 0).toFixed(1)}% ({item.metrics?.totalTrades ?? 0}t)
                      </td>
                      <td className="py-3 px-3 text-right text-rose-400">
                        -{(item.metrics?.maxDrawdownPercent ?? 0).toFixed(2)}%
                      </td>
                      <td
                        className={`py-3 px-3 text-right font-bold ${
                          (item.metrics?.netPnlPercent ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        {(item.metrics?.netPnlPercent ?? 0) >= 0 ? '+' : ''}
                        {(item.metrics?.netPnlPercent ?? 0).toFixed(2)}% ({(item.metrics?.netPnlUsdt ?? 0) >= 0 ? '+' : ''}
                        {(item.metrics?.netPnlUsdt ?? 0).toFixed(2)} USDT)
                      </td>
                      <td className="py-3 pl-3 text-right whitespace-nowrap">
                        {isCurrentlyLive ? (
                          <span className="text-emerald-400 font-sans font-semibold">
                            Activo en Vivo
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => void handleApplyProfileLive(item.profile)}
                            className="px-2.5 py-1 text-xs font-sans font-semibold text-white bg-emerald-600 hover:bg-emerald-500 rounded transition-colors"
                          >
                            Aplicar en Vivo
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Single Backtest Results Card */}
      {btResult && (
        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
            <h3 className="text-sm font-semibold text-slate-100">
              Resultado del Backtest ({btResult.instId} · {btResult.timeframe} · {btResult.candlesCount ?? 0} velas · Perfil:{' '}
              {(btResult.riskProfile || selectedRiskProfile).toUpperCase()})
            </h3>
            <span className="text-xs font-mono text-slate-400">
              Fuente: {btResult.storageSource} · Régimen: {btResult.metrics?.regimeDetected ?? 'RANGING'} · Comisiones:{' '}
              {(btResult.metrics?.totalFeesUsdt ?? 0).toFixed(2)} USDT ({btResult.metrics?.feeRatePercent ?? 0.05}%/lado) · Slippage:{' '}
              {(btResult.metrics?.totalSlippageUsdt ?? 0).toFixed(2)} USDT ({btResult.metrics?.slippageRatePercent ?? 0.03}%/lado)
            </span>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 text-xs font-mono tabular-nums">
            <div className="p-3 rounded border border-slate-800 bg-[#0B0F17]">
              <div className="text-slate-400 font-sans">Profit Factor</div>
              <div className="mt-1 text-base font-bold text-slate-100">
                {(btResult.metrics?.profitFactor ?? 0).toFixed(2)}
              </div>
            </div>
            <div className="p-3 rounded border border-slate-800 bg-[#0B0F17]">
              <div className="text-slate-400 font-sans">Retorno Neto</div>
              <div
                className={`mt-1 text-base font-bold ${
                  (btResult.metrics?.netPnlPercent ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'
                }`}
              >
                {(btResult.metrics?.netPnlPercent ?? 0) >= 0 ? '+' : ''}
                {(btResult.metrics?.netPnlPercent ?? 0).toFixed(2)}%
              </div>
            </div>
            <div className="p-3 rounded border border-slate-800 bg-[#0B0F17]">
              <div className="text-slate-400 font-sans">Winrate</div>
              <div className="mt-1 text-base font-bold text-slate-100">
                {(btResult.metrics?.winratePercent ?? 0).toFixed(1)}%
              </div>
            </div>
            <div className="p-3 rounded border border-slate-800 bg-[#0B0F17]">
              <div className="text-slate-400 font-sans">Max Drawdown</div>
              <div className="mt-1 text-base font-bold text-rose-400">
                -{(btResult.metrics?.maxDrawdownPercent ?? 0).toFixed(2)}%
              </div>
            </div>
            <div className="p-3 rounded border border-slate-800 bg-[#0B0F17]">
              <div className="text-slate-400 font-sans">Sharpe Ratio</div>
              <div className="mt-1 text-base font-bold text-slate-100">
                {(btResult.metrics?.sharpeRatio ?? 0).toFixed(2)}
              </div>
            </div>
            <div className="p-3 rounded border border-slate-800 bg-[#0B0F17]">
              <div className="text-slate-400 font-sans">Trades Simulados</div>
              <div className="mt-1 text-base font-bold text-slate-100">
                {btResult.metrics?.totalTrades ?? 0} ({btResult.metrics?.winningTrades ?? 0}W / {btResult.metrics?.losingTrades ?? 0}L)
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Walk-Forward Validation Card */}
      {wfReport && (
        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 space-y-4">
          <div className="flex items-center justify-between border-b border-slate-800 pb-3">
            <h3 className="text-sm font-semibold text-slate-100">
              Validación Walk-Forward (In-Sample vs Out-Of-Sample)
            </h3>
            <span
              className={`text-xs font-mono font-bold ${
                wfReport?.verdict === 'PASA' ? 'text-emerald-400' : 'text-rose-400'
              }`}
            >
              VEREDICTO: {wfReport?.verdict ?? 'RECHAZADO'} (Eficiencia OOS/IS: {wfReport?.efficiencyRatioPercent ?? 0}%)
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs font-mono tabular-nums">
            <div className="p-4 rounded border border-slate-800 bg-[#0B0F17] space-y-1.5">
              <div className="text-slate-300 font-sans font-semibold">
                In-Sample ({wfReport?.inSampleCandles ?? 0} velas — Optimización)
              </div>
              <div>Profit Factor: {(wfReport?.inSampleMetrics?.profitFactor ?? 0).toFixed(2)}</div>
              <div>Retorno: {(wfReport?.inSampleMetrics?.netPnlPercent ?? 0).toFixed(2)}%</div>
              <div>Winrate: {(wfReport?.inSampleMetrics?.winratePercent ?? 0).toFixed(1)}%</div>
              <div>Max Drawdown: -{(wfReport?.inSampleMetrics?.maxDrawdownPercent ?? 0).toFixed(2)}%</div>
            </div>

            <div className="p-4 rounded border border-slate-800 bg-[#0B0F17] space-y-1.5">
              <div className="text-slate-300 font-sans font-semibold">
                Out-Of-Sample ({wfReport?.outOfSampleCandles ?? 0} velas — Validación Ciega)
              </div>
              <div>Profit Factor: {(wfReport?.outOfSampleMetrics?.profitFactor ?? 0).toFixed(2)}</div>
              <div>Retorno: {(wfReport?.outOfSampleMetrics?.netPnlPercent ?? 0).toFixed(2)}%</div>
              <div>Winrate: {(wfReport?.outOfSampleMetrics?.winratePercent ?? 0).toFixed(1)}%</div>
              <div>Max Drawdown: -{(wfReport?.outOfSampleMetrics?.maxDrawdownPercent ?? 0).toFixed(2)}%</div>
            </div>
          </div>
        </div>
      )}

      {/* Grid Search Top Candidates Table */}
      {optReport && (optReport?.topCandidates ?? []).length > 0 && (
        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 min-w-0">
          <h3 className="text-sm font-semibold text-slate-100 pb-3 border-b border-slate-800">
            Top Combinaciones del Grid Search ({optReport?.totalCombinationsTested ?? 0} probadas)
          </h3>
          <div className="mt-3 overflow-x-auto w-full">
            <table className="w-full min-w-[600px] text-left border-collapse text-xs font-mono tabular-nums">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400 font-sans">
                  <th className="py-2 pr-3">EMA Rápida / Lenta</th>
                  <th className="py-2 px-3 text-right">SL % / TP %</th>
                  <th className="py-2 px-3 text-right">Profit Factor</th>
                  <th className="py-2 px-3 text-right">Sharpe</th>
                  <th className="py-2 px-3 text-right">Winrate</th>
                  <th className="py-2 px-3 text-right">Max DD</th>
                  <th className="py-2 pl-3 text-right">Retorno Neto</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {(optReport?.topCandidates ?? []).map((c, idx) => (
                  <tr key={idx} className="hover:bg-slate-800/30">
                    <td className="py-2.5 pr-3 text-slate-100">
                      EMA({c?.emaFast ?? 20}) / EMA({c?.emaSlow ?? 50})
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-300">
                      {c?.stopLossPercent ?? 1.5}% / {c?.takeProfitPercent ?? 3.0}%
                    </td>
                    <td className="py-2.5 px-3 text-right font-semibold text-emerald-400">
                      {(c?.profitFactor ?? 0).toFixed(2)}
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-200">
                      {(c?.sharpeRatio ?? 0).toFixed(2)}
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-200">
                      {(c?.winratePercent ?? 0).toFixed(1)}% ({c?.totalTrades ?? 0}t)
                    </td>
                    <td className="py-2.5 px-3 text-right text-rose-400">
                      -{(c?.maxDrawdownPercent ?? 0).toFixed(2)}%
                    </td>
                    <td
                      className={`py-2.5 pl-3 text-right font-semibold ${
                        (c?.netPnlPercent ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {(c?.netPnlPercent ?? 0) >= 0 ? '+' : ''}
                      {(c?.netPnlPercent ?? 0).toFixed(2)}%
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Silent Weekly Health Check History (Last 8 runs / 2 months) */}
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 min-w-0">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-slate-800">
          <div>
            <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
              <Activity className="h-4 w-4 text-indigo-400" />
              Health Check Semanal Silencioso (Últimas 2 semanas · 336 velas 1H)
            </h3>
            <p className="text-xs text-slate-400">
              Compara los 5 perfiles sin modificar parámetros automáticamente.{' '}
              {lastHealthCheckIso
                ? `Última ejecución: ${new Date(lastHealthCheckIso).toLocaleString()}`
                : 'Aún sin ejecuciones registradas.'}
            </p>
          </div>
          <button
            type="button"
            disabled={runningMode !== null}
            onClick={handleForceHealthCheck}
            className="px-3 py-1.5 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 rounded transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 self-start sm:self-auto"
          >
            <Activity className="h-3.5 w-3.5" />
            {runningMode === 'healthcheck' ? 'Evaluando...' : 'Ejecutar Health Check Semanal'}
          </button>
        </div>

        {(healthChecks ?? []).length === 0 ? (
          <div className="py-6 text-center text-xs text-slate-400">
            No hay registros todavía. Se ejecuta automáticamente cada lunes a las 8:00 AM (hora Colombia) o pulsa &quot;Ejecutar Health Check Semanal&quot;.
          </div>
        ) : (
          <div className="mt-3 overflow-x-auto w-full">
            <table className="w-full min-w-[680px] text-left border-collapse text-xs font-mono tabular-nums">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400 font-sans">
                  <th className="py-2.5 pr-3">Fecha</th>
                  <th className="py-2.5 px-3">Par</th>
                  <th className="py-2.5 px-3">Perfil Actual</th>
                  <th className="py-2.5 px-3">Mejor Perfil (2 sem)</th>
                  <th className="py-2.5 px-3 text-right">PnL Comparado (Actual vs Mejor)</th>
                  <th className="py-2.5 px-3 text-right">PF / Max DD</th>
                  <th className="py-2.5 pl-3 text-right">Telegram</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {(healthChecks ?? []).slice(0, 8).map((hc) => {
                  const curPnl = hc.currentMetrics?.pnlPercent ?? 0;
                  const bestPnl = hc.bestMetrics?.pnlPercent ?? 0;
                  const diff = hc.pnlDiffPercent ?? 0;
                  return (
                    <tr key={hc.id} className="hover:bg-slate-800/30">
                      <td className="py-2.5 pr-3 text-slate-200 whitespace-nowrap">
                        <div>{new Date(hc.executedAt).toLocaleDateString()}</div>
                        <div className="text-[11px] text-slate-400">
                          {new Date(hc.executedAt).toLocaleTimeString()} · {hc.trigger === 'manual' ? 'Manual' : 'Lunes 8AM'}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-slate-300 whitespace-nowrap">
                        {hc.instId}
                      </td>
                      <td className="py-2.5 px-3 text-slate-200 whitespace-nowrap font-sans font-medium">
                        {hc.currentProfileLabel}
                      </td>
                      <td className="py-2.5 px-3 text-emerald-400 whitespace-nowrap font-sans font-semibold">
                        {hc.bestProfileLabel}
                      </td>
                      <td className="py-2.5 px-3 text-right whitespace-nowrap">
                        <span className={curPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                          {curPnl >= 0 ? '+' : ''}
                          {curPnl.toFixed(2)}%
                        </span>
                        <span className="text-slate-500 mx-1.5">vs</span>
                        <span className={bestPnl >= 0 ? 'text-emerald-400 font-bold' : 'text-rose-400 font-bold'}>
                          {bestPnl >= 0 ? '+' : ''}
                          {bestPnl.toFixed(2)}%
                        </span>
                        <span className="text-slate-400 ml-1.5 text-[11px]">
                          ({diff >= 0 ? '+' : ''}{diff.toFixed(2)}%)
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-300 whitespace-nowrap">
                        PF {(hc.currentMetrics?.profitFactor ?? 0).toFixed(2)}→{(hc.bestMetrics?.profitFactor ?? 0).toFixed(2)} · DD -{(hc.currentMetrics?.maxDrawdown ?? 0).toFixed(1)}%→-{(hc.bestMetrics?.maxDrawdown ?? 0).toFixed(1)}%
                      </td>
                      <td className="py-2.5 pl-3 text-right whitespace-nowrap font-sans">
                        {hc.notified ? (
                          <span className="px-2 py-0.5 text-[11px] font-semibold bg-amber-500/20 text-amber-300 border border-amber-500/30 rounded" title={hc.notifyReason}>
                            Enviado
                          </span>
                        ) : (
                          <span className="px-2 py-0.5 text-[11px] font-medium bg-slate-800 text-slate-400 rounded" title={hc.notifyReason}>
                            Silencioso
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Revisiones de Watchlist (Último reporte semanal + historial de últimos 4) */}
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 min-w-0 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-slate-800">
          <div>
            <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
              <ListChecks className="h-4 w-4 text-teal-400" />
              Revisiones de Watchlist (Últimas 168 velas 1H · Domingos 8:00 PM Colombia)
            </h3>
            <p className="text-xs text-slate-400">
              Análisis informativo y sugerencias de reemplazo. Nunca modifica tu Watchlist automáticamente.{' '}
              {lastWatchlistReviewIso
                ? `Última revisión: ${new Date(lastWatchlistReviewIso).toLocaleString()}`
                : 'Aún sin revisiones registradas.'}
            </p>
          </div>
          <button
            type="button"
            disabled={runningMode !== null}
            onClick={handleForceWatchlistReview}
            className="px-3 py-1.5 text-xs font-semibold text-white bg-teal-600 hover:bg-teal-500 disabled:opacity-40 rounded transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 self-start sm:self-auto"
          >
            <ListChecks className="h-3.5 w-3.5" />
            {runningMode === 'watchlistreview' ? 'Revisando...' : 'Revisar Watchlist Ahora'}
          </button>
        </div>

        {(watchlistReviews ?? []).length === 0 ? (
          <div className="py-6 text-center text-xs text-slate-400">
            No hay revisiones todavía. Se ejecuta automáticamente los domingos a las 8:00 PM (hora Colombia) o pulsa &quot;Revisar Watchlist Ahora&quot;.
          </div>
        ) : (
          (() => {
            const latestReview = watchlistReviews[0];
            const formatVol = (v: number) =>
              v >= 1_000_000_000
                ? `$${(v / 1_000_000_000).toFixed(2)}B`
                : `$${(v / 1_000_000).toFixed(1)}M`;

            return (
              <div className="space-y-4">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                  <div className="p-3 rounded border border-slate-800 bg-[#0B0F17]">
                    <div className="text-slate-400">Fecha del Reporte</div>
                    <div className="mt-1 font-mono font-semibold text-slate-100">
                      {new Date(latestReview.executedAt).toLocaleString()}
                    </div>
                  </div>
                  <div className="p-3 rounded border border-emerald-500/30 bg-emerald-950/15">
                    <div className="text-emerald-300">Pares Saludables</div>
                    <div className="mt-1 text-base font-mono font-bold text-emerald-400">
                      {latestReview.healthyCount} / {latestReview.watchlistCount}
                    </div>
                  </div>
                  <div className="p-3 rounded border border-amber-500/30 bg-amber-950/15">
                    <div className="text-amber-300">En Alerta / Críticos</div>
                    <div className="mt-1 text-base font-mono font-bold text-amber-400">
                      {latestReview.warningCount} alerta · {latestReview.criticalCount} crítico
                    </div>
                  </div>
                  <div className="p-3 rounded border border-teal-500/30 bg-teal-950/15">
                    <div className="text-teal-300">Sugerencias</div>
                    <div className="mt-1 text-base font-mono font-bold text-teal-400">
                      {latestReview.suggestions.length} reemplazo(s)
                    </div>
                  </div>
                </div>

                <div className="overflow-x-auto w-full">
                  <table className="w-full min-w-[680px] text-left border-collapse text-xs font-mono tabular-nums">
                    <thead>
                      <tr className="border-b border-slate-800 text-slate-400 font-sans">
                        <th className="py-2 pr-3">Par / Sector</th>
                        <th className="py-2 px-3 text-center">Estado</th>
                        <th className="py-2 px-3 text-right">Trades (7d)</th>
                        <th className="py-2 px-3 text-right">PnL Semanal</th>
                        <th className="py-2 px-3 text-right">Win Rate</th>
                        <th className="py-2 px-3 text-right">Volumen 24h</th>
                        <th className="py-2 pl-3">Diagnóstico</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70">
                      {(latestReview.pairs ?? []).map((p) => (
                        <tr key={p.instId} className="hover:bg-slate-800/30">
                          <td className="py-2.5 pr-3 text-slate-100 whitespace-nowrap font-semibold">
                            {p.instId}{' '}
                            <span className="text-[11px] font-normal text-slate-400">({p.sector})</span>
                          </td>
                          <td className="py-2.5 px-3 text-center whitespace-nowrap font-sans">
                            <span
                              className={`px-2 py-0.5 text-[11px] font-semibold rounded border ${
                                p.status === 'healthy'
                                  ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                                  : p.status === 'warning'
                                  ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                                  : 'bg-rose-500/15 text-rose-300 border-rose-500/30'
                              }`}
                            >
                              {p.status === 'healthy'
                                ? 'Saludable'
                                : p.status === 'warning'
                                ? 'Alerta'
                                : 'Crítico'}
                            </span>
                          </td>
                          <td className="py-2.5 px-3 text-right text-slate-200 whitespace-nowrap">
                            {p.tradesCount}
                            {p.daysSinceLastTrade !== null && (
                              <span className="text-slate-400 text-[11px] ml-1">
                                ({p.daysSinceLastTrade}d)
                              </span>
                            )}
                          </td>
                          <td
                            className={`py-2.5 px-3 text-right font-semibold whitespace-nowrap ${
                              p.pnlUsdt >= 0 ? 'text-emerald-400' : 'text-rose-400'
                            }`}
                          >
                            {p.pnlUsdt >= 0 ? '+' : ''}
                            {p.pnlUsdt.toFixed(2)} USDT
                          </td>
                          <td className="py-2.5 px-3 text-right text-slate-200 whitespace-nowrap">
                            {p.winRate.toFixed(1)}%
                          </td>
                          <td className="py-2.5 px-3 text-right text-slate-300 whitespace-nowrap">
                            {formatVol(p.avgVolume24h)}{' '}
                            <span
                              className={`text-[11px] ${
                                p.volumeChangePercent <= -30 ? 'text-rose-400' : 'text-slate-400'
                              }`}
                            >
                              ({p.volumeChangePercent >= 0 ? '+' : ''}
                              {p.volumeChangePercent}%)
                            </span>
                          </td>
                          <td className="py-2.5 pl-3 text-slate-300 font-sans">{p.reason}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {latestReview.suggestions.length > 0 && (
                  <div className="rounded-lg border border-teal-500/30 bg-teal-950/15 p-3.5 space-y-2">
                    <div className="text-xs font-semibold text-teal-300">
                      Sugerencias de Reemplazo (Top 20 Liquidez OKX · Sector Diversificado)
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs">
                      {latestReview.suggestions.map((s) => (
                        <div
                          key={s.suggestedInstId}
                          className="rounded border border-slate-800 bg-[#0B0F17] p-3 flex flex-col gap-1"
                        >
                          <div className="font-mono font-semibold text-slate-100">
                            {s.replaceInstId ? `${s.replaceInstId} → ` : ''}
                            <span className="text-teal-400">{s.suggestedInstId}</span>{' '}
                            <span className="text-[11px] font-normal text-slate-400">
                              ({s.sector})
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-300">
                            Volumen 24h: {formatVol(s.volume24hUsdt)} · Último: ${s.lastPx} (
                            {s.change24hPercent >= 0 ? '+' : ''}
                            {s.change24hPercent}%)
                          </div>
                          <div className="text-[11px] text-slate-400">{s.reason}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {watchlistReviews.length > 1 && (
                  <div className="text-[11px] text-slate-400 pt-1">
                    Historial guardado ({Math.min(4, watchlistReviews.length)}/4 reportes):{' '}
                    {watchlistReviews
                      .map(
                        (r) =>
                          `${new Date(r.executedAt).toLocaleDateString()} (${r.healthyCount}🟢/${r.warningCount}🟡/${r.criticalCount}🔴)`
                      )
                      .join(' · ')}
                  </div>
                )}
              </div>
            );
          })()
        )}
      </div>

      {/* Self-Adaptation Status, Active 7d Blocks & Rollback Monitor */}
      {(() => {
        const adapt: SelfAdaptationStatus | undefined = snapshot.selfAdaptationStatus;
        if (!adapt) return null;
        return (
          <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 min-w-0 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-slate-800">
              <div>
                <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
                  <Activity className="h-4 w-4 text-sky-400" />
                  Auto-Adaptación Estadística ({adapt.mode.toUpperCase()})
                </h3>
                <p className="text-xs text-slate-400">
                  Mínimo {adapt.minTradesForHistoryRules} trades reales por par/combinación antes de bloquear o rotar estrategia. Ajustes en Ajustes → Operación → Parámetros Avanzados.
                </p>
              </div>
              <span
                className={`px-2.5 py-1 text-xs font-mono font-bold rounded border self-start sm:self-auto ${
                  adapt.activeInCurrentMode
                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                    : 'bg-slate-800 text-slate-300 border-slate-700'
                }`}
              >
                {adapt.activeInCurrentMode ? 'ACTIVA EN ESTE MODO' : 'SOLO PROPUESTAS / INACTIVA'}
              </span>
            </div>

            {adapt.checkpoint && (
              <div className="rounded border border-slate-800 bg-[#0B0F17] p-3 text-xs space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-slate-200">
                    Monitoreo Post-Calibración ({adapt.checkpoint.sourceProposalId})
                  </span>
                  <span
                    className={`px-2 py-0.5 text-[11px] font-mono font-semibold rounded ${
                      adapt.checkpoint.status === 'monitoring'
                        ? 'bg-sky-500/20 text-sky-300'
                        : adapt.checkpoint.status === 'confirmed'
                        ? 'bg-emerald-500/20 text-emerald-300'
                        : 'bg-amber-500/20 text-amber-300'
                    }`}
                  >
                    {adapt.checkpoint.status === 'monitoring'
                      ? `Monitoreando (${adapt.checkpoint.evaluatedTrades} trades)`
                      : adapt.checkpoint.status === 'confirmed'
                      ? 'Confirmada'
                      : 'Revertida automáticamente'}
                  </span>
                </div>
                <div className="text-[11px] font-mono text-slate-400">
                  EMA {adapt.checkpoint.previousParams.emaFast}/{adapt.checkpoint.previousParams.emaSlow} →{' '}
                  {adapt.checkpoint.appliedParams.emaFast}/{adapt.checkpoint.appliedParams.emaSlow} · SL{' '}
                  {adapt.checkpoint.previousParams.stopLossPercent}% →{' '}
                  {adapt.checkpoint.appliedParams.stopLossPercent}% · TP{' '}
                  {adapt.checkpoint.previousParams.takeProfitPercent}% →{' '}
                  {adapt.checkpoint.appliedParams.takeProfitPercent}%
                  {typeof adapt.checkpoint.postProfitFactor === 'number' &&
                    ` · PF real: ${adapt.checkpoint.postProfitFactor.toFixed(2)}`}
                </div>
                {adapt.checkpoint.note && (
                  <div className="text-[11px] text-slate-300">{adapt.checkpoint.note}</div>
                )}
              </div>
            )}

            {adapt.activeBlocks.length > 0 ? (
              <div className="space-y-2">
                <div className="text-xs font-semibold text-amber-300">
                  Pausas Temporales Activas (7 días por rendimiento negativo ≥ {adapt.minTradesForHistoryRules} trades):
                </div>
                <div className="space-y-1.5">
                  {adapt.activeBlocks.map((blk) => (
                    <div
                      key={blk.key}
                      className="flex flex-wrap items-center justify-between gap-2 rounded border border-amber-500/30 bg-amber-950/20 px-3 py-2 text-xs"
                    >
                      <div className="text-slate-200">
                        <span className="font-mono font-semibold text-amber-300">{blk.label}</span>
                        <span className="text-slate-400 ml-2 text-[11px]">
                          PF {blk.profitFactorAtBlock.toFixed(2)} · {blk.netPnlAtBlock.toFixed(2)} USDT · vence{' '}
                          {new Date(blk.blockedUntil).toLocaleDateString()}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={async () => {
                          await botApi.clearAdaptiveBlock(blk.key);
                          await onRefresh();
                        }}
                        className="px-2.5 py-1 text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 rounded border border-slate-700"
                      >
                        Desbloquear
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="text-xs text-slate-400">
                Sin pares ni combinaciones pausadas actualmente.
              </div>
            )}

            {adapt.recentEvents.length > 0 && (
              <div className="pt-2 border-t border-slate-800 space-y-1">
                <div className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide">
                  Últimos eventos de auto-adaptación
                </div>
                {adapt.recentEvents.slice(0, 4).map((ev) => (
                  <div key={ev.id} className="text-[11px] text-slate-300 font-mono">
                    <span className="text-slate-500">{new Date(ev.ts).toLocaleString()}</span> · {ev.summary}
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })()}

      {/* Weekly Walk-Forward Auto-Calibration */}
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 min-w-0">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-slate-800">
          <div>
            <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
              <GitCompare className="h-4 w-4 text-emerald-400" />
              Walk-Forward Semanal (Domingos 9:00 PM Colombia)
            </h3>
            <p className="text-xs text-slate-400">
              {snapshot.selfAdaptationStatus?.activeInCurrentMode
                ? `Auto-aplicación acotada ACTIVA en ${snapshot.status.mode.toUpperCase()} (si PF OOS ≥ 1.20, ≥ 10 trades y sin posiciones abiertas, con rollback automático).`
                : 'Valida parámetros fuera de muestra. En este modo crea propuestas pendientes de aprobación.'}{' '}
              {lastWeeklyWfIso
                ? `Última ejecución: ${new Date(lastWeeklyWfIso).toLocaleString()}`
                : 'Aún sin ejecuciones registradas.'}
            </p>
          </div>
          <button
            type="button"
            disabled={runningMode !== null}
            onClick={handleForceWeeklyWalkForward}
            className="px-3 py-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 rounded transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 self-start sm:self-auto"
          >
            <GitCompare className="h-3.5 w-3.5" />
            {runningMode === 'weeklywf' ? 'Validando...' : 'Ejecutar Walk-Forward Semanal'}
          </button>
        </div>

        {(weeklyWalkForwards ?? []).length === 0 ? (
          <div className="py-6 text-center text-xs text-slate-400">
            No hay validaciones semanales todavía. Se ejecuta cada domingo a las 9:00 PM (hora Colombia) o al pulsar el botón.
          </div>
        ) : (
          <div className="mt-3 overflow-x-auto w-full">
            <table className="w-full min-w-[680px] text-left border-collapse text-xs font-mono tabular-nums">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400 font-sans">
                  <th className="py-2.5 pr-3">Fecha</th>
                  <th className="py-2.5 px-3">Par / TF</th>
                  <th className="py-2.5 px-3 text-center">Veredicto</th>
                  <th className="py-2.5 px-3 text-right">Eficiencia OOS/IS</th>
                  <th className="py-2.5 px-3 text-right">PF / Retorno OOS</th>
                  <th className="py-2.5 pl-3">Propuesta</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {(weeklyWalkForwards ?? []).slice(0, 8).map((wf) => (
                  <tr key={wf.id} className="hover:bg-slate-800/30">
                    <td className="py-2.5 pr-3 text-slate-200 whitespace-nowrap">
                      <div>{new Date(wf.executedAt).toLocaleDateString()}</div>
                      <div className="text-[11px] text-slate-400">
                        {new Date(wf.executedAt).toLocaleTimeString()} · {wf.trigger === 'manual' ? 'Manual' : 'Dom 9PM'}
                      </div>
                    </td>
                    <td className="py-2.5 px-3 text-slate-200 whitespace-nowrap">
                      {wf.instId} · {wf.timeframe}
                    </td>
                    <td className="py-2.5 px-3 text-center whitespace-nowrap">
                      <span
                        className={`px-2 py-0.5 text-[11px] font-semibold rounded ${
                          wf.verdict === 'PASA'
                            ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                            : 'bg-rose-500/20 text-rose-300 border border-rose-500/30'
                        }`}
                      >
                        {wf.verdict}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-200 whitespace-nowrap">
                      {wf.efficiencyRatioPercent.toFixed(1)}% ({wf.outOfSampleTrades}t)
                    </td>
                    <td className="py-2.5 px-3 text-right whitespace-nowrap">
                      <span className="text-slate-200">PF {wf.outOfSampleProfitFactor.toFixed(2)}</span>{' '}
                      ·{' '}
                      <span className={wf.outOfSampleNetPnlPercent >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                        {wf.outOfSampleNetPnlPercent >= 0 ? '+' : ''}
                        {wf.outOfSampleNetPnlPercent.toFixed(2)}%
                      </span>
                    </td>
                    <td className="py-2.5 pl-3 text-slate-300 font-sans">
                      {wf.autoApplied && wf.proposalId ? (
                        <span className="text-emerald-400 font-mono">
                          Auto-aplicada: {wf.proposalId}
                        </span>
                      ) : wf.proposalCreated && wf.proposalId ? (
                        <span className="text-amber-300 font-mono">
                          Pendiente: {wf.proposalId}
                        </span>
                      ) : (
                        <span className="text-slate-400">{wf.note}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Persistent Parameter & Strategy Proposals Table */}
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 min-w-0">
        <div className="pb-3 border-b border-slate-800">
          <h3 className="text-sm font-semibold text-slate-100">
            Tabla de Propuestas del Laboratorio (Upstash propuestas:&lt;userId&gt;)
          </h3>
          <p className="text-xs text-slate-400">
            Registro de experimentos de Grid Search y Walk-Forward
          </p>
        </div>

        {(proposals ?? []).length === 0 ? (
          <div className="py-8 text-center text-xs text-slate-400">
            Aún no hay propuestas generadas. Ejecuta Grid Search o Walk-Forward para generar propuestas.
          </div>
        ) : (
          <div className="mt-3 overflow-x-auto w-full">
            <table className="w-full min-w-[640px] text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400">
                  <th className="py-2.5 pr-3">ID / Fecha</th>
                  <th className="py-2.5 px-3">Tipo / Par / Régimen</th>
                  <th className="py-2.5 px-3">Detalle y Parámetros</th>
                  <th className="py-2.5 px-3 text-right">PF / Winrate / DD</th>
                  <th className="py-2.5 px-3 text-center">Estado</th>
                  <th className="py-2.5 pl-3 text-right">Acciones</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {(proposals ?? []).map((p) => (
                  <tr key={p.id} className="hover:bg-slate-800/30">
                    <td className="py-3 pr-3 font-mono tabular-nums text-slate-200 whitespace-nowrap">
                      <div>{p.id}</div>
                      <div className="text-slate-500">
                        {p.createdAt ? new Date(p.createdAt).toLocaleTimeString() : '-'}
                      </div>
                    </td>
                    <td className="py-3 px-3 font-mono text-slate-300 whitespace-nowrap">
                      <div>{p.type}</div>
                      <div className="text-slate-400">
                        {p.instId} · {p.regime}
                      </div>
                    </td>
                    <td className="py-3 px-3 text-slate-300 max-w-md">{p.reason}</td>
                    <td className="py-3 px-3 text-right font-mono tabular-nums whitespace-nowrap">
                      <span className="text-emerald-400 font-semibold">
                        PF {(p?.metrics?.profitFactor ?? 0).toFixed(2)}
                      </span>{' '}
                      · {(p?.metrics?.winratePercent ?? 0).toFixed(1)}% ·{' '}
                      <span className="text-rose-400">-{(p?.metrics?.maxDrawdownPercent ?? 0).toFixed(2)}%</span>
                    </td>
                    <td className="py-3 px-3 text-center font-mono">
                      <span
                        className={
                          p.status === 'approved'
                            ? 'text-emerald-400'
                            : p.status === 'rejected'
                            ? 'text-rose-400'
                            : 'text-amber-400'
                        }
                      >
                        {(p.status || 'pending').toUpperCase()}
                      </span>
                    </td>
                    <td className="py-3 pl-3 text-right whitespace-nowrap">
                      {p.status === 'pending' ? (
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => handleProposalAction(p.id, 'approve')}
                            className="px-2.5 py-1 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 rounded transition-colors inline-flex items-center gap-1"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            Aprobar
                          </button>
                          <button
                            type="button"
                            onClick={() => handleProposalAction(p.id, 'reject')}
                            className="px-2.5 py-1 text-xs font-medium text-rose-300 bg-rose-950/50 hover:bg-rose-900/60 border border-rose-500/30 rounded transition-colors inline-flex items-center gap-1"
                          >
                            <XCircle className="h-3.5 w-3.5" />
                            Rechazar
                          </button>
                        </div>
                      ) : (
                        <span className="text-slate-500">Procesada</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
