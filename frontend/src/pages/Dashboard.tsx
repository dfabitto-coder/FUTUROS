import React, { useState } from 'react';
import {
  AlertOctagon,
  Play,
  Pause,
  Square,
  RotateCcw,
  Send,
  XCircle,
} from 'lucide-react';
import { FullBotSnapshot } from '../types/index.ts';
import { botApi } from '../api/client.ts';
import { RiskProfileSelector } from '../components/RiskProfileSelector.tsx';

interface Props {
  snapshot: FullBotSnapshot;
  onRefresh: () => Promise<void>;
  onOpenPanicModal: () => void;
}

export const DashboardPage: React.FC<Props> = ({
  snapshot,
  onRefresh,
  onOpenPanicModal,
}) => {
  const { status, balance, openPositions, config } = snapshot;
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [selectedPair, setSelectedPair] = useState(status.activeInstId || 'BTC-USDT-SWAP');

  const runAction = async (fn: () => Promise<{ message: string }>) => {
    setBusy(true);
    setActionMsg(null);
    try {
      const res = await fn();
      setActionMsg(res.message);
      await onRefresh();
    } catch (err) {
      setActionMsg(`Error: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5 min-w-0">
      {/* Kill Switch / Cooldown Alert Banner */}
      {status.state === 'KILLED' && (
        <div className="rounded-lg border border-red-500/50 bg-red-950/30 p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <div>
            <div className="text-sm font-semibold text-red-300">
              PARADA DE EMERGENCIA ACTIVA (ESTADO: KILLED)
            </div>
            <p className="mt-1 text-xs text-red-200">
              {status.killReason ||
                'Kill switch activado por condición de riesgo. Requiere reactivación manual explícita.'}
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => runAction(() => botApi.resetKill())}
            className="px-4 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-500 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            RESET KILL
          </button>
        </div>
      )}

      {status.cooldownUntil && status.cooldownUntil > Date.now() && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-950/20 p-4 flex items-center justify-between gap-4">
          <div className="text-xs text-amber-200">
            <strong>COOLDOWN POR PÉRDIDAS CONSECUTIVAS ACTIVO:</strong> El bot está en PAUSED hasta{' '}
            <span className="font-mono">{new Date(status.cooldownUntil).toLocaleTimeString()}</span>.
          </div>
        </div>
      )}

      {/* 1. Estado del Bot, Botones de Control (Start/Stop/Pánico) y Acceso Rápido de Perfil de Riesgo */}
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="text-xs text-slate-400">
              Estrategia Activa:{' '}
              <span className="text-slate-200 font-mono">{config.activeStrategyId.toUpperCase()}</span>
              {' · '}Régimen:{' '}
              <span className="text-emerald-400 font-mono">{status.activeRegime}</span>
            </div>
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="text-lg font-bold text-slate-100">
                Estado del Bot:{' '}
                <span
                  className={
                    status.state === 'RUNNING'
                      ? 'text-emerald-400'
                      : status.state === 'PAUSED'
                      ? 'text-amber-400'
                      : status.state === 'KILLED'
                      ? 'text-red-400'
                      : 'text-slate-400'
                  }
                >
                  {status.state}
                </span>
              </span>
              <span className="text-slate-600">·</span>
              <span className="text-xs text-slate-400 font-mono tabular-nums">
                WS OKX: {status.wsConnected ? 'CONECTADO' : `DESCONECTADO (${status.wsDisconnectedSeconds}s)`}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy || status.state === 'RUNNING' || status.state === 'KILLED'}
              onClick={() => runAction(() => botApi.startBot())}
              className="px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <Play className="h-3.5 w-3.5" />
              START
            </button>

            <button
              type="button"
              disabled={busy || status.state !== 'RUNNING'}
              onClick={() => runAction(() => botApi.pauseBot())}
              className="px-4 py-2 text-xs font-semibold text-slate-950 bg-amber-400 hover:bg-amber-300 disabled:opacity-40 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <Pause className="h-3.5 w-3.5" />
              PAUSE
            </button>

            <button
              type="button"
              disabled={busy || status.state === 'STOPPED' || status.state === 'KILLED'}
              onClick={() => runAction(() => botApi.stopBot())}
              className="px-4 py-2 text-xs font-medium text-slate-200 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <Square className="h-3.5 w-3.5" />
              STOP
            </button>

            {status.state === 'KILLED' && (
              <button
                type="button"
                disabled={busy}
                onClick={() => runAction(() => botApi.resetKill())}
                className="px-4 py-2 text-xs font-medium text-slate-200 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 rounded transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                RESET KILL
              </button>
            )}

            <button
              type="button"
              onClick={onOpenPanicModal}
              className="px-4 py-2 text-xs font-bold text-white bg-red-600 hover:bg-red-500 rounded border border-red-400/40 transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0"
            >
              <AlertOctagon className="h-4 w-4" />
              PÁNICO (CERRAR TODO)
            </button>
          </div>
        </div>

        {/* Quick Risk Profile Selector on Dashboard */}
        <div className="pt-3 border-t border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <RiskProfileSelector
            config={config}
            onRefresh={onRefresh}
            onFeedback={(msg) => setActionMsg(msg)}
            compact
          />
          <div className="text-xs font-mono text-slate-400">
            Riesgo: <span className="text-slate-200">{config.riskPercent}%</span> · Max Pos:{' '}
            <span className="text-slate-200">{config.maxTotalOpenPositions}</span> · SL:{' '}
            <span className="text-rose-400">{config.stopLossPercent}%</span> · TP:{' '}
            <span className="text-emerald-400">{config.takeProfitPercent}%</span>
          </div>
        </div>

        {actionMsg && (
          <div className="pt-3 border-t border-slate-800 text-xs text-emerald-300 font-mono">
            {actionMsg}
          </div>
        )}
      </div>

      {/* 2. KPI Cards Minimalistas: Saldo Total, P&L del Día y Posiciones Abiertas */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5">
          <div className="text-xs text-slate-400">Saldo Total ({status.mode.toUpperCase()})</div>
          <div className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-100">
            {balance.totalEqUsdt.toLocaleString('en-US', { minimumFractionDigits: 2 })} USDT
          </div>
          <div className="mt-1 text-xs text-slate-400 font-mono tabular-nums">
            Disponible: {balance.availEqUsdt.toLocaleString('en-US', { minimumFractionDigits: 2 })} USDT
          </div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5">
          <div className="text-xs text-slate-400">P&amp;L del Día</div>
          <div
            className={`mt-1.5 text-2xl font-bold font-mono tabular-nums ${
              balance.dailyRealizedPnlUsdt >= 0 ? 'text-emerald-400' : 'text-red-400'
            }`}
          >
            {balance.dailyRealizedPnlUsdt >= 0 ? '+' : ''}
            {balance.dailyRealizedPnlUsdt.toFixed(2)} USDT ({balance.dailyRealizedPnlPercent.toFixed(2)}%)
          </div>
          <div className="mt-1 text-xs text-slate-400 font-mono tabular-nums">
            Flotante (UPL):{' '}
            <span className={balance.unrealizedPnlUsdt >= 0 ? 'text-emerald-400' : 'text-red-400'}>
              {balance.unrealizedPnlUsdt >= 0 ? '+' : ''}
              {balance.unrealizedPnlUsdt.toFixed(2)} USDT
            </span>
          </div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5">
          <div className="text-xs text-slate-400">Posiciones Abiertas</div>
          <div className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-100">
            {openPositions.length} / {config.maxTotalOpenPositions}
          </div>
          <div className="mt-1 text-xs text-slate-400 font-mono tabular-nums">
            SL: -{config.stopLossPercent}% · TP: +{config.takeProfitPercent}%
          </div>
        </div>
      </div>

      {/* 3. Posiciones Abiertas (Ancho Completo, Sin Widgets de Correlación) */}
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 min-w-0">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-800">
          <div>
            <h2 className="text-base font-semibold text-slate-100">
              Posiciones Abiertas ({openPositions.length})
            </h2>
            <p className="text-xs text-slate-400">
              Gestión automática de Stop-Loss ({config.stopLossPercent}%) y Take-Profit ({config.takeProfitPercent}%)
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={selectedPair}
              onChange={(e) => setSelectedPair(e.target.value)}
              className="rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 text-xs font-mono text-slate-200"
            >
              {status.watchlist.map((inst) => (
                <option key={inst} value={inst}>
                  {inst}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={busy}
              onClick={() => runAction(() => botApi.sendDemoOrder(selectedPair, 'long'))}
              className="px-3 py-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 rounded transition-colors flex items-center gap-1 whitespace-nowrap shrink-0"
            >
              <Send className="h-3 w-3" />
              LONG
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => runAction(() => botApi.sendDemoOrder(selectedPair, 'short'))}
              className="px-3 py-1.5 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-500 rounded transition-colors flex items-center gap-1 whitespace-nowrap shrink-0"
            >
              <Send className="h-3 w-3" />
              SHORT
            </button>
          </div>
        </div>

        {openPositions.length === 0 ? (
          <div className="py-10 text-center">
            <p className="text-sm text-slate-400">
              No hay posiciones abiertas actualmente en modo {status.mode.toUpperCase()}.
            </p>
            <p className="mt-1 text-xs text-slate-500">
              El bot abrirá posiciones automáticamente en cada señal confirmada o puedes probar con LONG / SHORT arriba.
            </p>
          </div>
        ) : (
          <div className="mt-4 overflow-x-auto w-full">
            <table className="w-full min-w-[600px] text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-800 text-xs text-slate-400">
                  <th className="py-2.5 pr-3 font-medium">Instrumento</th>
                  <th className="py-2.5 px-3 font-medium">Lado</th>
                  <th className="py-2.5 px-3 font-medium text-right">Tamaño</th>
                  <th className="py-2.5 px-3 font-medium text-right">Entrada / Marca</th>
                  <th className="py-2.5 px-3 font-medium text-right">SL / TP</th>
                  <th className="py-2.5 px-3 font-medium text-right">P&amp;L Flotante</th>
                  <th className="py-2.5 pl-3 font-medium text-right">Acción</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70 text-xs font-mono tabular-nums">
                {openPositions.map((pos) => (
                  <tr key={pos.posId} className="hover:bg-slate-800/30">
                    <td className="py-3 pr-3 font-semibold text-slate-100">{pos.instId}</td>
                    <td className="py-3 px-3">
                      <span
                        className={
                          pos.side === 'long'
                            ? 'text-emerald-400 font-semibold'
                            : 'text-rose-400 font-semibold'
                        }
                      >
                        {pos.side.toUpperCase()}
                      </span>
                    </td>
                    <td className="py-3 px-3 text-right text-slate-200">{pos.sz}</td>
                    <td className="py-3 px-3 text-right text-slate-300">
                      {pos.avgPx} / <span className="text-slate-100">{pos.markPx}</span>
                    </td>
                    <td className="py-3 px-3 text-right">
                      <span className="text-rose-400">{pos.stopLossPx}</span> /{' '}
                      <span className="text-emerald-400">{pos.takeProfitPx}</span>
                    </td>
                    <td
                      className={`py-3 px-3 text-right font-semibold ${
                        pos.upl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {pos.upl >= 0 ? '+' : ''}
                      {pos.upl.toFixed(2)} USDT ({pos.uplRatio >= 0 ? '+' : ''}
                      {pos.uplRatio.toFixed(2)}%)
                    </td>
                    <td className="py-3 pl-3 text-right">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => runAction(() => botApi.closePosition(pos.posId))}
                        className="px-2.5 py-1 text-xs font-sans font-medium text-rose-300 bg-rose-950/50 hover:bg-rose-900/60 border border-rose-500/30 rounded transition-colors inline-flex items-center gap-1 whitespace-nowrap"
                      >
                        <XCircle className="h-3.5 w-3.5" />
                        Cerrar
                      </button>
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
