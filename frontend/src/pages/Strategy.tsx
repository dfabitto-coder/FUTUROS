import React, { useEffect, useState, useCallback } from 'react';
import { RefreshCw, Sliders, Loader2, AlertTriangle, CheckCircle2, Sparkles } from 'lucide-react';
import {
  ChartCandlePoint,
  FullBotSnapshot,
  MarketRegime,
  StrategyConfig,
} from '../types/index';
import { botApi } from '../api/client';
import { CandleEmaRsiChart } from '../components/CandleEmaRsiChart';

interface Props {
  snapshot: FullBotSnapshot;
  onRefresh: () => Promise<void>;
}

interface MetaEvaluationReport {
  regime: MarketRegime;
  winnerStrategyId: StrategyConfig['activeStrategyId'];
  winnerName: string;
  rankings: Array<{
    strategyId: string;
    name: string;
    profitFactor: number;
    maxDrawdownPercent: number;
    sharpeRatio: number;
    winratePercent: number;
    totalTrades: number;
    netPnlPercent: number;
  }>;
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
  const [formConfig, setFormConfig] = useState<StrategyConfig>(config);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [isErrorFeedback, setIsErrorFeedback] = useState(false);
  const [loadingChart, setLoadingChart] = useState(false);
  const [evaluatingCandle, setEvaluatingCandle] = useState(false);
  const [evaluatingRegime, setEvaluatingRegime] = useState(false);
  const [savingParams, setSavingParams] = useState(false);
  const [metaReport, setMetaReport] = useState<MetaEvaluationReport | null>(null);

  const loadChart = useCallback(async (pair: string) => {
    setLoadingChart(true);
    try {
      const chartData = await botApi.getChart(pair);
      setCandles(chartData.candles);
      setRegime(chartData.regime);
      setLastSignal(chartData.lastSignal);
    } catch (err) {
      console.error('[StrategyPage] Error cargando gráfico:', err);
    } finally {
      setLoadingChart(false);
    }
  }, []);

  useEffect(() => {
    void loadChart(selectedPair);
  }, [selectedPair, loadChart]);

  useEffect(() => {
    setFormConfig(config);
  }, [config]);

  const handleSaveParams = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingParams(true);
    setFeedback(null);
    setIsErrorFeedback(false);
    try {
      const res = await botApi.updateConfig(formConfig);
      setFeedback(res.message);
      await onRefresh();
      await loadChart(selectedPair);
    } catch (err) {
      setIsErrorFeedback(true);
      setFeedback(`Error guardando parámetros: ${(err as Error).message}`);
    } finally {
      setSavingParams(false);
    }
  };

  const handleEvaluateClosedCandle = async () => {
    setEvaluatingCandle(true);
    setFeedback(null);
    setIsErrorFeedback(false);
    try {
      const res = await botApi.evaluateNow(selectedPair);
      setFeedback(res.message);
      await onRefresh();
      await loadChart(selectedPair);
    } catch (err) {
      setIsErrorFeedback(true);
      setFeedback(`Error al evaluar vela cerrada: ${(err as Error).message}`);
    } finally {
      setEvaluatingCandle(false);
    }
  };

  const handleRunAutonomousMetaController = async () => {
    setEvaluatingRegime(true);
    setFeedback('Evaluando régimen de mercado y comparando las 3 estrategias (esto tomará ~2-4 segundos)...');
    setIsErrorFeedback(false);
    try {
      const res = await botApi.runMetaController(selectedPair);
      if (!res || !res.report) {
        throw new Error('El servidor no devolvió un reporte válido del Meta-Controlador.');
      }

      const detectedRegime = (res.report.regime || regime) as MarketRegime;
      const topRank = res.report.rankings?.[0];
      const winnerId = (topRank?.strategyId ||
        res.report.proposal?.recommendedStrategyId ||
        formConfig.activeStrategyId) as StrategyConfig['activeStrategyId'];
      const winnerName =
        topRank?.name || res.report.proposal?.recommendedStrategyId || 'Activa';

      setRegime(detectedRegime);
      setFormConfig((prev) => ({
        ...prev,
        activeStrategyId: winnerId,
      }));
      setMetaReport({
        regime: detectedRegime,
        winnerStrategyId: winnerId,
        winnerName,
        rankings: res.report.rankings || [],
      });

      setFeedback(
        `🤖 Régimen detectado en ${selectedPair}: ${detectedRegime} · Estrategia recomendada y activada: ${winnerName} (PF: ${(topRank?.profitFactor ?? 0).toFixed(2)}, Retorno: ${(topRank?.netPnlPercent ?? 0).toFixed(2)}%)`
      );
      await onRefresh();
      await loadChart(selectedPair);
    } catch (err) {
      console.error('[StrategyPage] Error en Auto-Evaluar Régimen Ahora:', err);
      setIsErrorFeedback(true);
      setFeedback(`Error al auto-evaluar régimen: ${(err as Error).message || 'Fallo en la petición a /api/proposals/meta-evaluate'}`);
    } finally {
      setEvaluatingRegime(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Top Bar: Active Pair Selector & Closed Candle Evaluation */}
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-slate-100">
            Visualización de Estrategia Determinista (Modo 100% Desatendido)
          </h2>
          <p className="text-xs text-slate-400">
            Par activo: <span className="font-mono text-slate-200">{selectedPair}</span> · Timeframe
            ejecución: <span className="font-mono text-slate-200">{config.executionTimeframe || '5m'}</span> ·
            Confirmación: <span className="font-mono text-slate-200">{config.confirmationTimeframe || '1H'}</span> ·
            Régimen detectado: <span className="font-mono text-emerald-400 font-bold">{regime}</span>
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
            disabled={evaluatingCandle || evaluatingRegime}
            onClick={handleEvaluateClosedCandle}
            className="px-3.5 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
          >
            {evaluatingCandle && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {evaluatingCandle ? 'Evaluando Vela...' : 'Evaluar Vela Cerrada Ahora'}
          </button>

          <button
            type="button"
            disabled={evaluatingRegime || evaluatingCandle}
            onClick={handleRunAutonomousMetaController}
            className="px-3.5 py-2 text-xs font-semibold text-slate-100 bg-sky-600 hover:bg-sky-500 disabled:opacity-50 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
          >
            {evaluatingRegime ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" />
            )}
            {evaluatingRegime ? 'Evaluando Régimen...' : 'Auto-Evaluar Régimen Ahora'}
          </button>

          <button
            type="button"
            disabled={loadingChart}
            onClick={() => loadChart(selectedPair)}
            className="px-3 py-2 text-xs font-medium text-slate-300 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingChart ? 'animate-spin' : ''}`} />
            Actualizar Gráfico
          </button>
        </div>
      </div>

      {feedback && (
        <div
          className={`rounded border px-4 py-3 text-xs font-mono flex items-start gap-2.5 ${
            isErrorFeedback
              ? 'border-red-500/50 bg-red-950/30 text-red-300'
              : evaluatingRegime
              ? 'border-sky-500/40 bg-sky-950/20 text-sky-200'
              : 'border-emerald-500/40 bg-emerald-950/20 text-emerald-300'
          }`}
        >
          {isErrorFeedback ? (
            <AlertTriangle className="h-4 w-4 text-red-400 shrink-0 mt-0.5" />
          ) : evaluatingRegime ? (
            <Loader2 className="h-4 w-4 text-sky-400 animate-spin shrink-0 mt-0.5" />
          ) : (
            <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
          )}
          <span>{feedback}</span>
        </div>
      )}

      {metaReport && (
        <div className="rounded-lg border border-sky-500/30 bg-[#111827] p-4 sm:p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
            <div className="text-xs sm:text-sm font-semibold text-slate-100 flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-sky-400" />
              <span>
                Resultado del Meta-Controlador ({selectedPair}) — Régimen:{' '}
                <strong className="font-mono text-emerald-400">{metaReport.regime}</strong>
              </span>
            </div>
            <span className="text-xs font-mono text-sky-300">
              Estrategia Activa: <strong>{metaReport.winnerName}</strong>
            </span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs font-mono tabular-nums">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400 font-sans">
                  <th className="py-2 pr-3">Estrategia Evaluada</th>
                  <th className="py-2 px-3 text-right">Profit Factor</th>
                  <th className="py-2 px-3 text-right">Winrate</th>
                  <th className="py-2 px-3 text-right">Max Drawdown</th>
                  <th className="py-2 pl-3 text-right">Retorno Neto</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {metaReport.rankings.map((r, idx) => (
                  <tr
                    key={r.strategyId}
                    className={idx === 0 ? 'bg-emerald-950/20' : 'hover:bg-slate-800/30'}
                  >
                    <td className="py-2.5 pr-3 text-slate-100 font-sans font-medium">
                      {r.name}
                      {idx === 0 && (
                        <span className="ml-2 px-2 py-0.5 text-[10px] font-bold bg-emerald-600 text-white rounded">
                          RECOMENDADA Y ACTIVADA
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-right font-semibold text-emerald-400">
                      {(r.profitFactor ?? 0).toFixed(2)}
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-200">
                      {(r.winratePercent ?? 0).toFixed(1)}% ({r.totalTrades ?? 0}t)
                    </td>
                    <td className="py-2.5 px-3 text-right text-rose-400">
                      -{(r.maxDrawdownPercent ?? 0).toFixed(2)}%
                    </td>
                    <td
                      className={`py-2.5 pl-3 text-right font-bold ${
                        (r.netPnlPercent ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {(r.netPnlPercent ?? 0) >= 0 ? '+' : ''}
                      {(r.netPnlPercent ?? 0).toFixed(2)}%
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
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
              <span>Tendencia {config.confirmationTimeframe || '1H'}: {lastSignal.indicators.htfTrend}</span>
              <span>Funding: {(lastSignal.indicators.fundingRate * 100).toFixed(4)}%</span>
              <span>ATR Percentil: {lastSignal.indicators.atrPercentile}%</span>
            </div>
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
            disabled={savingParams}
            className="px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
          >
            {savingParams && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {savingParams ? 'Guardando...' : 'Guardar Parámetros en Upstash'}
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
            <span>Filtro Multi-Timeframe ({formConfig.confirmationTimeframe || '1H'})</span>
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
