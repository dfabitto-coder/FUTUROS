import React, { useEffect, useState, useCallback } from 'react';
import { FlaskConical, Play, Layers, GitCompare, CheckCircle2, XCircle } from 'lucide-react';
import { FullBotSnapshot, StrategyProposal } from '../types/index.ts';
import { botApi } from '../api/client.ts';

interface Props {
  snapshot: FullBotSnapshot;
  onRefresh: () => Promise<void>;
}

export const LabPage: React.FC<Props> = ({ snapshot, onRefresh }) => {
  const { status, config } = snapshot;
  const [selectedPair, setSelectedPair] = useState(status.activeInstId || 'BTC-USDT-SWAP');
  const [timeframe, setTimeframe] = useState<string>(config.executionTimeframe);
  const [candlesCount, setCandlesCount] = useState(300);
  const [minTrades, setMinTrades] = useState(20);
  const [inSampleRatio, setInSampleRatio] = useState(0.7);

  const [runningMode, setRunningMode] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [proposals, setProposals] = useState<StrategyProposal[]>([]);

  const [btResult, setBtResult] = useState<{
    instId: string;
    timeframe: string;
    storageSource: string;
    candlesCount: number;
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
    trades: Array<{
      entryTs: number;
      exitTs: number;
      side: 'long' | 'short';
      entryPx: number;
      exitPx: number;
      sz: number;
      pnlUsdt: number;
      pnlPercent: number;
      exitReason: string;
    }>;
  } | null>(null);

  const [optReport, setOptReport] = useState<{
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
  } | null>(null);

  const [wfReport, setWfReport] = useState<{
    inSampleCandles: number;
    outOfSampleCandles: number;
    bestParams: { emaFast: number; emaSlow: number; stopLossPercent: number; takeProfitPercent: number };
    inSampleMetrics: { profitFactor: number; netPnlPercent: number; winratePercent: number; maxDrawdownPercent: number };
    outOfSampleMetrics: { profitFactor: number; netPnlPercent: number; winratePercent: number; maxDrawdownPercent: number };
    efficiencyRatioPercent: number;
    verdict: 'PASA' | 'RECHAZADO';
  } | null>(null);

  const loadProposals = useCallback(async () => {
    const res = await botApi.getProposals();
    setProposals(res.proposals);
  }, []);

  useEffect(() => {
    void loadProposals();
  }, [loadProposals]);

  const handleRunBacktest = async () => {
    setRunningMode('backtest');
    setFeedback(null);
    try {
      const res = await botApi.runBacktest({
        instId: selectedPair,
        timeframe,
        candlesCount,
      });
      setBtResult(res.result);
      setFeedback(
        `Backtest vela por vela completado (${res.result.candlesCount} velas desde ${res.result.storageSource}).`
      );
    } catch (err) {
      setFeedback(`Error: ${(err as Error).message}`);
    } finally {
      setRunningMode(null);
    }
  };

  const handleRunOptimizer = async () => {
    setRunningMode('optimizer');
    setFeedback(null);
    try {
      const res = await botApi.runOptimizer(selectedPair, minTrades);
      setOptReport(res.report);
      await loadProposals();
      setFeedback(
        `Grid Search finalizado: ${res.report.totalCombinationsTested} combinaciones (máx 500), ${res.report.qualifiedCount} calificadas con >= ${minTrades} trades.`
      );
    } catch (err) {
      setFeedback(`Error: ${(err as Error).message}`);
    } finally {
      setRunningMode(null);
    }
  };

  const handleRunWalkForward = async () => {
    setRunningMode('walkforward');
    setFeedback(null);
    try {
      const res = await botApi.runWalkForward(selectedPair, inSampleRatio);
      setWfReport(res.report);
      await loadProposals();
      setFeedback(
        `Walk-Forward completado: Eficiencia Out-of-Sample = ${res.report.efficiencyRatioPercent}% (Veredicto: ${res.report.verdict}).`
      );
    } catch (err) {
      setFeedback(`Error: ${(err as Error).message}`);
    } finally {
      setRunningMode(null);
    }
  };

  const handleProposalAction = async (id: string, action: 'approve' | 'reject') => {
    setFeedback(null);
    try {
      const res =
        action === 'approve'
          ? await botApi.approveProposal(id)
          : await botApi.rejectProposal(id);
      setFeedback(res.message);
      await loadProposals();
      await onRefresh();
    } catch (err) {
      setFeedback(`Error: ${(err as Error).message}`);
    }
  };

  return (
    <div className="space-y-6">
      {/* Control Panel for Offline Backtest, Grid Search, and Walk-Forward */}
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-5 space-y-5">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-slate-800 pb-4">
          <div>
            <h2 className="text-base font-semibold text-slate-100 flex items-center gap-2">
              <FlaskConical className="h-4 w-4 text-emerald-400" />
              Laboratorio Offline: Backtesting, Grid Search y Walk-Forward
            </h2>
            <p className="text-xs text-slate-400">
              Caché caliente en Upstash Redis + Históricos comprimidos Parquet/GZIP en almacenamiento de objetos (R2/S3)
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
              onClick={handleRunOptimizer}
              className="px-3.5 py-2 text-xs font-semibold text-slate-100 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <Layers className="h-3.5 w-3.5" />
              {runningMode === 'optimizer' ? 'Optimizando...' : '2. Grid Search (<=500 comb)'}
            </button>

            <button
              type="button"
              disabled={runningMode !== null}
              onClick={handleRunWalkForward}
              className="px-3.5 py-2 text-xs font-semibold text-slate-100 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <GitCompare className="h-3.5 w-3.5" />
              {runningMode === 'walkforward' ? 'Validando...' : '3. Walk-Forward (IS/OOS >=60%)'}
            </button>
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
              {status.watchlist.map((inst) => (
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
              onChange={(e) => setTimeframe(e.target.value)}
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
            >
              <option value="1m">1m</option>
              <option value="5m">5m</option>
              <option value="15m">15m</option>
              <option value="1H">1H</option>
            </select>
          </div>

          <div>
            <label className="block text-slate-400 mb-1">Velas Históricas</label>
            <input
              type="number"
              min={100}
              max={1000}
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

        {feedback && (
          <div className="rounded border border-emerald-500/40 bg-emerald-950/20 px-4 py-2.5 text-xs text-emerald-300 font-mono">
            {feedback}
          </div>
        )}
      </div>

      {/* Backtest Results Card */}
      {btResult && (
        <div className="rounded-lg border border-slate-800 bg-[#111827] p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
            <h3 className="text-sm font-semibold text-slate-100">
              Resultado del Backtest ({btResult.instId} · {btResult.timeframe})
            </h3>
            <span className="text-xs font-mono text-slate-400">
              Fuente de datos: {btResult.storageSource} · Régimen: {btResult.metrics.regimeDetected}
            </span>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 text-xs font-mono tabular-nums">
            <div className="p-3 rounded border border-slate-800 bg-[#0B0F17]">
              <div className="text-slate-400 font-sans">Profit Factor</div>
              <div className="mt-1 text-base font-bold text-slate-100">
                {btResult.metrics.profitFactor.toFixed(2)}
              </div>
            </div>
            <div className="p-3 rounded border border-slate-800 bg-[#0B0F17]">
              <div className="text-slate-400 font-sans">Retorno Neto</div>
              <div
                className={`mt-1 text-base font-bold ${
                  btResult.metrics.netPnlPercent >= 0 ? 'text-emerald-400' : 'text-rose-400'
                }`}
              >
                {btResult.metrics.netPnlPercent >= 0 ? '+' : ''}
                {btResult.metrics.netPnlPercent.toFixed(2)}%
              </div>
            </div>
            <div className="p-3 rounded border border-slate-800 bg-[#0B0F17]">
              <div className="text-slate-400 font-sans">Winrate</div>
              <div className="mt-1 text-base font-bold text-slate-100">
                {btResult.metrics.winratePercent.toFixed(1)}%
              </div>
            </div>
            <div className="p-3 rounded border border-slate-800 bg-[#0B0F17]">
              <div className="text-slate-400 font-sans">Max Drawdown</div>
              <div className="mt-1 text-base font-bold text-rose-400">
                -{btResult.metrics.maxDrawdownPercent.toFixed(2)}%
              </div>
            </div>
            <div className="p-3 rounded border border-slate-800 bg-[#0B0F17]">
              <div className="text-slate-400 font-sans">Sharpe Ratio</div>
              <div className="mt-1 text-base font-bold text-slate-100">
                {btResult.metrics.sharpeRatio.toFixed(2)}
              </div>
            </div>
            <div className="p-3 rounded border border-slate-800 bg-[#0B0F17]">
              <div className="text-slate-400 font-sans">Trades Simulados</div>
              <div className="mt-1 text-base font-bold text-slate-100">
                {btResult.metrics.totalTrades} ({btResult.metrics.winningTrades}W / {btResult.metrics.losingTrades}L)
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Walk-Forward Validation Card */}
      {wfReport && (
        <div className="rounded-lg border border-slate-800 bg-[#111827] p-5 space-y-4">
          <div className="flex items-center justify-between border-b border-slate-800 pb-3">
            <h3 className="text-sm font-semibold text-slate-100">
              Validación Walk-Forward (In-Sample vs Out-Of-Sample)
            </h3>
            <span
              className={`text-xs font-mono font-bold ${
                wfReport.verdict === 'PASA' ? 'text-emerald-400' : 'text-rose-400'
              }`}
            >
              VEREDICTO: {wfReport.verdict} (Eficiencia OOS/IS: {wfReport.efficiencyRatioPercent}%)
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs font-mono tabular-nums">
            <div className="p-4 rounded border border-slate-800 bg-[#0B0F17] space-y-1.5">
              <div className="text-slate-300 font-sans font-semibold">
                In-Sample ({wfReport.inSampleCandles} velas — Optimización)
              </div>
              <div>Profit Factor: {wfReport.inSampleMetrics.profitFactor.toFixed(2)}</div>
              <div>Retorno: {wfReport.inSampleMetrics.netPnlPercent.toFixed(2)}%</div>
              <div>Winrate: {wfReport.inSampleMetrics.winratePercent.toFixed(1)}%</div>
              <div>Max Drawdown: -{wfReport.inSampleMetrics.maxDrawdownPercent.toFixed(2)}%</div>
            </div>

            <div className="p-4 rounded border border-slate-800 bg-[#0B0F17] space-y-1.5">
              <div className="text-slate-300 font-sans font-semibold">
                Out-Of-Sample ({wfReport.outOfSampleCandles} velas — Validación Ciega)
              </div>
              <div>Profit Factor: {wfReport.outOfSampleMetrics.profitFactor.toFixed(2)}</div>
              <div>Retorno: {wfReport.outOfSampleMetrics.netPnlPercent.toFixed(2)}%</div>
              <div>Winrate: {wfReport.outOfSampleMetrics.winratePercent.toFixed(1)}%</div>
              <div>Max Drawdown: -{wfReport.outOfSampleMetrics.maxDrawdownPercent.toFixed(2)}%</div>
            </div>
          </div>
        </div>
      )}

      {/* Grid Search Top Candidates Table */}
      {optReport && optReport.topCandidates.length > 0 && (
        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 min-w-0">
          <h3 className="text-sm font-semibold text-slate-100 pb-3 border-b border-slate-800">
            Top Combinaciones del Grid Search ({optReport.totalCombinationsTested} probadas)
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
                {optReport.topCandidates.map((c, idx) => (
                  <tr key={idx} className="hover:bg-slate-800/30">
                    <td className="py-2.5 pr-3 text-slate-100">
                      EMA({c.emaFast}) / EMA({c.emaSlow})
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-300">
                      {c.stopLossPercent}% / {c.takeProfitPercent}%
                    </td>
                    <td className="py-2.5 px-3 text-right font-semibold text-emerald-400">
                      {c.profitFactor.toFixed(2)}
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-200">
                      {c.sharpeRatio.toFixed(2)}
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-200">
                      {c.winratePercent.toFixed(1)}% ({c.totalTrades}t)
                    </td>
                    <td className="py-2.5 px-3 text-right text-rose-400">
                      -{c.maxDrawdownPercent.toFixed(2)}%
                    </td>
                    <td
                      className={`py-2.5 pl-3 text-right font-semibold ${
                        c.netPnlPercent >= 0 ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {c.netPnlPercent >= 0 ? '+' : ''}
                      {c.netPnlPercent.toFixed(2)}%
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Persistent Parameter & Strategy Proposals Table (Upstash propuestas:<userId>) */}
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 min-w-0">
        <div className="pb-3 border-b border-slate-800">
          <h3 className="text-sm font-semibold text-slate-100">
            Tabla de Propuestas del Laboratorio (Upstash propuestas:&lt;userId&gt;)
          </h3>
          <p className="text-xs text-slate-400">
            Registro de experimentos de Grid Search y Walk-Forward
          </p>
        </div>

        {proposals.length === 0 ? (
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
                {proposals.map((p) => (
                  <tr key={p.id} className="hover:bg-slate-800/30">
                    <td className="py-3 pr-3 font-mono tabular-nums text-slate-200 whitespace-nowrap">
                      <div>{p.id}</div>
                      <div className="text-slate-500">
                        {new Date(p.createdAt).toLocaleTimeString()}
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
                        PF {p.metrics.profitFactor.toFixed(2)}
                      </span>{' '}
                      · {p.metrics.winratePercent.toFixed(1)}% ·{' '}
                      <span className="text-rose-400">-{p.metrics.maxDrawdownPercent.toFixed(2)}%</span>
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
                        {p.status.toUpperCase()}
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
