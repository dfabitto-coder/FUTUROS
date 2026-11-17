import React, { useEffect, useState, useCallback } from 'react';
import { CheckCircle2, XCircle, RefreshCw, Sliders } from 'lucide-react';
import {
  ChartCandlePoint,
  FullBotSnapshot,
  MarketRegime,
  StrategyConfig,
  StrategyProposal,
} from '../types/index.ts';
import { botApi } from '../api/client.ts';
import { CandleEmaRsiChart } from '../components/CandleEmaRsiChart.tsx';

interface Props {
  snapshot: FullBotSnapshot;
  onRefresh: () => Promise<void>;
}

export const StrategyPage: React.FC<Props> = ({ snapshot, onRefresh }) => {
  const { status, config } = snapshot;
  const [selectedPair, setSelectedPair] = useState(status.activeInstId || 'BTC-USDT-SWAP');
  const [candles, setCandles] = useState<ChartCandlePoint[]>([]);
  const [regime, setRegime] = useState<MarketRegime>(status.activeRegime);
  const [lastSignal, setLastSignal] = useState<{
    action: string;
    reason: string;
    indicators: {
      emaFastCurr: number;
      emaSlowCurr: number;
      rsiCurr: number;
      atrCurr: number;
      atrPercentile: number;
      htfTrend: string;
      fundingRate: number;
    };
  } | null>(null);
  const [proposals, setProposals] = useState<StrategyProposal[]>([]);
  const [formConfig, setFormConfig] = useState<StrategyConfig>(config);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [loadingChart, setLoadingChart] = useState(false);

  const loadChartAndProposals = useCallback(async (pair: string) => {
    setLoadingChart(true);
    try {
      const [chartData, propData] = await Promise.all([
        botApi.getChart(pair),
        botApi.getProposals(),
      ]);
      setCandles(chartData.candles);
      setRegime(chartData.regime);
      setLastSignal(chartData.lastSignal);
      setProposals(propData.proposals);
    } finally {
      setLoadingChart(false);
    }
  }, []);

  useEffect(() => {
    void loadChartAndProposals(selectedPair);
  }, [selectedPair, loadChartAndProposals]);

  const handleSaveParams = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    try {
      const res = await botApi.updateConfig(formConfig);
      setFeedback(res.message);
      await onRefresh();
      await loadChartAndProposals(selectedPair);
    } catch (err) {
      setFeedback(`Error: ${(err as Error).message}`);
    }
  };

  const handleEvaluateClosedCandle = async () => {
    setFeedback(null);
    try {
      const res = await botApi.evaluateNow(selectedPair);
      setFeedback(res.message);
      await onRefresh();
      await loadChartAndProposals(selectedPair);
    } catch (err) {
      setFeedback(`Error: ${(err as Error).message}`);
    }
  };

  const handleProposalDecision = async (id: string, decision: 'approve' | 'reject') => {
    setFeedback(null);
    try {
      const res =
        decision === 'approve'
          ? await botApi.approveProposal(id)
          : await botApi.rejectProposal(id);
      setFeedback(res.message);
      await onRefresh();
      await loadChartAndProposals(selectedPair);
    } catch (err) {
      setFeedback(`Error: ${(err as Error).message}`);
    }
  };

  const pendingRecommendations = proposals.filter((p) => p.status === 'pending');

  return (
    <div className="space-y-6">
      {/* Top Bar: Active Pair Selector & Closed Candle Evaluation */}
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-slate-100">
            Visualización de Estrategia Determinista (EMA + RSI + Filtros MTF/Funding/ATR)
          </h2>
          <p className="text-xs text-slate-400">
            Par activo: <span className="font-mono text-slate-200">{selectedPair}</span> · Timeframe
            ejecución: <span className="font-mono text-slate-200">{config.executionTimeframe}</span> ·
            Confirmación: <span className="font-mono text-slate-200">{config.confirmationTimeframe}</span> ·
            Régimen detectado: <span className="font-mono text-emerald-400">{regime}</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <select
            value={selectedPair}
            onChange={(e) => {
              setSelectedPair(e.target.value);
              void botApi.setActivePair(e.target.value);
            }}
            className="rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs font-mono text-slate-100"
          >
            {status.watchlist.map((inst) => (
              <option key={inst} value={inst}>
                {inst}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={handleEvaluateClosedCandle}
            className="px-3.5 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 rounded transition-colors whitespace-nowrap shrink-0"
          >
            Evaluar Vela Cerrada Ahora
          </button>

          <button
            type="button"
            onClick={() => loadChartAndProposals(selectedPair)}
            className="px-3 py-2 text-xs font-medium text-slate-300 bg-slate-800 hover:bg-slate-700 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingChart ? 'animate-spin' : ''}`} />
            Actualizar Gráfico
          </button>
        </div>
      </div>

      {feedback && (
        <div className="rounded border border-emerald-500/40 bg-emerald-950/20 px-4 py-2.5 text-xs text-emerald-300 font-mono">
          {feedback}
        </div>
      )}

      {/* Lightweight Charts Container */}
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-5">
        <CandleEmaRsiChart
          candles={candles}
          emaFastPeriod={config.emaFast}
          emaSlowPeriod={config.emaSlow}
          rsiPeriod={config.rsiPeriod}
        />

        {lastSignal && (
          <div className="mt-4 pt-4 border-t border-slate-800 flex flex-wrap items-center justify-between gap-4 text-xs font-mono tabular-nums text-slate-300">
            <div>
              Última evaluación:{' '}
              <strong className="text-emerald-400">{lastSignal.action}</strong> — {lastSignal.reason}
            </div>
            <div className="flex items-center gap-4 text-slate-400">
              <span>Tendencia {config.confirmationTimeframe}: {lastSignal.indicators.htfTrend}</span>
              <span>Funding: {(lastSignal.indicators.fundingRate * 100).toFixed(4)}%</span>
              <span>ATR Percentil: {lastSignal.indicators.atrPercentile}%</span>
            </div>
          </div>
        )}
      </div>

      {/* Pending Strategy / Parameter Recommendations from MetaController */}
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-5">
        <div className="flex items-center justify-between pb-4 border-b border-slate-800">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">
              Recomendaciones Pendientes del Meta-Controlador y Optimizador
            </h3>
            <p className="text-xs text-slate-400">
              Ningún cambio de estrategia o parámetros se aplica sin aprobación manual explícita ni con posiciones abiertas.
            </p>
          </div>
          <button
            type="button"
            onClick={async () => {
              const res = await botApi.runMetaController(selectedPair);
              setFeedback(
                `Meta-Controlador ejecutado en régimen ${res.report.regime}. Propuesta ${res.report.proposal.id} creada.`
              );
              await loadChartAndProposals(selectedPair);
            }}
            className="px-3.5 py-2 text-xs font-semibold text-slate-100 bg-slate-800 hover:bg-slate-700 rounded transition-colors whitespace-nowrap shrink-0"
          >
            Ejecutar Meta-Controlador Ahora
          </button>
        </div>

        {pendingRecommendations.length === 0 ? (
          <p className="py-6 text-xs text-slate-400 text-center">
            No hay propuestas pendientes de aprobación. Pulsa &ldquo;Ejecutar Meta-Controlador Ahora&rdquo; o usa la pestaña Laboratorio.
          </p>
        ) : (
          <div className="mt-4 divide-y divide-slate-800">
            {pendingRecommendations.map((prop) => (
              <div
                key={prop.id}
                className="py-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4"
              >
                <div className="space-y-1">
                  <div className="text-xs font-mono text-slate-300">
                    <strong className="text-emerald-400">{prop.id}</strong> · Tipo: {prop.type} · Par:{' '}
                    {prop.instId} · Régimen: {prop.regime}
                  </div>
                  <p className="text-xs text-slate-200">{prop.reason}</p>
                  <div className="text-xs font-mono tabular-nums text-slate-400">
                    Profit Factor: {prop.metrics.profitFactor.toFixed(2)} · Sharpe:{' '}
                    {prop.metrics.sharpeRatio.toFixed(2)} · Max DD:{' '}
                    {prop.metrics.maxDrawdownPercent.toFixed(2)}% · Winrate:{' '}
                    {prop.metrics.winratePercent.toFixed(1)}% ({prop.metrics.totalTrades} trades)
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => handleProposalDecision(prop.id, 'approve')}
                    className="px-3.5 py-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 rounded transition-colors flex items-center gap-1 whitespace-nowrap"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    Aprobar y Aplicar
                  </button>
                  <button
                    type="button"
                    onClick={() => handleProposalDecision(prop.id, 'reject')}
                    className="px-3.5 py-1.5 text-xs font-medium text-rose-300 bg-rose-950/50 hover:bg-rose-900/60 border border-rose-500/30 rounded transition-colors flex items-center gap-1 whitespace-nowrap"
                  >
                    <XCircle className="h-3.5 w-3.5" />
                    Rechazar
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Strategy Parameters Configuration Form */}
      <form
        onSubmit={handleSaveParams}
        className="rounded-lg border border-slate-800 bg-[#111827] p-5 space-y-5"
      >
        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <Sliders className="h-4 w-4 text-emerald-400" />
            <h3 className="text-sm font-semibold text-slate-100">
              Parámetros Deterministas (strategy.config.ts)
            </h3>
          </div>
          <button
            type="submit"
            className="px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 rounded transition-colors whitespace-nowrap shrink-0"
          >
            Guardar Parámetros en Upstash
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
          <div>
            <label className="block text-slate-400 mb-1">Estrategia Activa</label>
            <select
              value={formConfig.activeStrategyId}
              onChange={(e) =>
                setFormConfig({
                  ...formConfig,
                  activeStrategyId: e.target.value as StrategyConfig['activeStrategyId'],
                })
              }
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
            >
              <option value="ema_rsi">EMA(20/50) + RSI(14)</option>
              <option value="bollinger_trend">Bollinger Breakout</option>
              <option value="mean_reversion">Bollinger + RSI Mean Reversion</option>
            </select>
          </div>

          <div>
            <label className="block text-slate-400 mb-1">EMA Rápida (emaFast)</label>
            <input
              type="number"
              value={formConfig.emaFast}
              onChange={(e) => setFormConfig({ ...formConfig, emaFast: Number(e.target.value) })}
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
            />
          </div>

          <div>
            <label className="block text-slate-400 mb-1">EMA Lenta (emaSlow)</label>
            <input
              type="number"
              value={formConfig.emaSlow}
              onChange={(e) => setFormConfig({ ...formConfig, emaSlow: Number(e.target.value) })}
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
            />
          </div>

          <div>
            <label className="block text-slate-400 mb-1">Periodo RSI</label>
            <input
              type="number"
              value={formConfig.rsiPeriod}
              onChange={(e) => setFormConfig({ ...formConfig, rsiPeriod: Number(e.target.value) })}
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
            />
          </div>

          <div>
            <label className="block text-slate-400 mb-1">Riesgo por Trade (% Balance)</label>
            <input
              type="number"
              step="0.1"
              value={formConfig.riskPercent}
              onChange={(e) => setFormConfig({ ...formConfig, riskPercent: Number(e.target.value) })}
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
            />
          </div>

          <div>
            <label className="block text-slate-400 mb-1">Stop-Loss (%)</label>
            <input
              type="number"
              step="0.1"
              value={formConfig.stopLossPercent}
              onChange={(e) =>
                setFormConfig({ ...formConfig, stopLossPercent: Number(e.target.value) })
              }
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
            />
          </div>

          <div>
            <label className="block text-slate-400 mb-1">Take-Profit (%)</label>
            <input
              type="number"
              step="0.1"
              value={formConfig.takeProfitPercent}
              onChange={(e) =>
                setFormConfig({ ...formConfig, takeProfitPercent: Number(e.target.value) })
              }
              className="w-full rounded border border-slate-700 bg-[#0B0F17] px-3 py-2 font-mono text-slate-100"
            />
          </div>

          <div>
            <label className="block text-slate-400 mb-1">Trailing Stop (%) / Break-Even (%)</label>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="number"
                step="0.1"
                value={formConfig.trailingStopPercent}
                onChange={(e) =>
                  setFormConfig({ ...formConfig, trailingStopPercent: Number(e.target.value) })
                }
                className="w-full rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-2 font-mono text-slate-100"
              />
              <input
                type="number"
                step="0.1"
                value={formConfig.breakEvenTriggerPercent}
                onChange={(e) =>
                  setFormConfig({ ...formConfig, breakEvenTriggerPercent: Number(e.target.value) })
                }
                className="w-full rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-2 font-mono text-slate-100"
              />
            </div>
          </div>
        </div>

        <div className="pt-3 border-t border-slate-800 flex flex-wrap items-center gap-6 text-xs text-slate-300">
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={formConfig.enableMultiTimeframeFilter}
              onChange={(e) =>
                setFormConfig({ ...formConfig, enableMultiTimeframeFilter: e.target.checked })
              }
            />
            <span>Filtro Multi-Timeframe ({formConfig.confirmationTimeframe})</span>
          </label>

          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={formConfig.enableFundingRateFilter}
              onChange={(e) =>
                setFormConfig({ ...formConfig, enableFundingRateFilter: e.target.checked })
              }
            />
            <span>Filtro Funding Rate Perpetuos</span>
          </label>

          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={formConfig.enableAtrFilter}
              onChange={(e) => setFormConfig({ ...formConfig, enableAtrFilter: e.target.checked })}
            />
            <span>Filtro Volatilidad ATR(14) [P20–P80]</span>
          </label>

          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={formConfig.inverseAtrSizing}
              onChange={(e) =>
                setFormConfig({ ...formConfig, inverseAtrSizing: e.target.checked })
              }
            />
            <span>Ajuste de tamaño inverso al ATR</span>
          </label>
        </div>
      </form>
    </div>
  );
};
