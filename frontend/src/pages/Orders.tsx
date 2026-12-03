import React, { useState } from 'react';
import { XCircle } from 'lucide-react';
import { CumulativeStats, DailyStats, OrderRecord, Position } from '../types/index';
import { botApi } from '../api/client';

interface Props {
  orders: OrderRecord[];
  openPositions: Position[];
  dailyStats: DailyStats;
  cumulativeStats?: CumulativeStats;
  onRefresh: () => Promise<void>;
}

function formatOrderPrice(px: number): string {
  if (!Number.isFinite(px)) return '0';
  if (px >= 1000) return px.toFixed(2);
  if (px >= 1) return String(Number(px.toFixed(4)));
  return String(Number(px.toFixed(6)));
}

function formatOrderSz(sz: number): string {
  if (!Number.isFinite(sz)) return '0';
  return String(Number(sz.toFixed(4)));
}

export const OrdersPage: React.FC<Props> = ({
  orders,
  openPositions,
  dailyStats,
  cumulativeStats,
  onRefresh,
}) => {
  const [feedback, setFeedback] = useState<string | null>(null);
  const [closingId, setClosingId] = useState<string | null>(null);

  const handleManualClose = async (posId: string) => {
    setClosingId(posId);
    setFeedback(null);
    try {
      const res = await botApi.closePosition(posId);
      setFeedback(res.message);
      await onRefresh();
    } catch (err) {
      setFeedback(`Error: ${(err as Error).message}`);
    } finally {
      setClosingId(null);
    }
  };

  return (
    <div className="space-y-6 min-w-0">
      {/* Daily Summary (estadisticas_diarias:<fecha>) */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4">
          <div className="text-xs text-slate-400">Fecha Resumen Diario</div>
          <div className="mt-1 text-lg font-bold font-mono tabular-nums text-slate-100">
            {dailyStats.date}
          </div>
        </div>
        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4">
          <div className="text-xs text-slate-400">P&L Realizado del Día</div>
          <div
            className={`mt-1 text-lg font-bold font-mono tabular-nums ${
              dailyStats.pnlUsdt >= 0 ? 'text-emerald-400' : 'text-rose-400'
            }`}
          >
            {dailyStats.pnlUsdt >= 0 ? '+' : ''}
            {dailyStats.pnlUsdt.toFixed(2)} USDT
          </div>
          {cumulativeStats && (
            <div className="mt-1 text-xs font-mono tabular-nums text-slate-400">
              Acumulado ({cumulativeStats.mode.toUpperCase()}):{' '}
              <span className={cumulativeStats.pnlUsdt >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                {cumulativeStats.pnlUsdt >= 0 ? '+' : ''}
                {cumulativeStats.pnlUsdt.toFixed(2)} USDT
              </span>
            </div>
          )}
        </div>
        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4">
          <div className="text-xs text-slate-400">Operaciones Cerradas Hoy</div>
          <div className="mt-1 text-lg font-bold font-mono tabular-nums text-slate-100">
            {dailyStats.tradesCount} ({dailyStats.winsCount}W / {dailyStats.lossesCount}L)
          </div>
          {cumulativeStats && (
            <div className="mt-1 text-xs font-mono tabular-nums text-slate-400">
              Total histórico: {cumulativeStats.tradesCount} ({cumulativeStats.winsCount}W /{' '}
              {cumulativeStats.lossesCount}L)
            </div>
          )}
        </div>
        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4">
          <div className="text-xs text-slate-400">Drawdown Máximo Diario</div>
          <div className="mt-1 text-lg font-bold font-mono tabular-nums text-rose-400">
            -{dailyStats.maxDrawdownPercent.toFixed(2)}%
          </div>
        </div>
      </div>

      {feedback && (
        <div className="rounded border border-emerald-500/40 bg-emerald-950/20 px-4 py-2.5 text-xs text-emerald-300 font-mono">
          {feedback}
        </div>
      )}

      {/* Open Positions with Manual Individual Close */}
      {openPositions.length > 0 && (
        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 min-w-0">
          <h3 className="text-sm font-semibold text-slate-100 pb-3 border-b border-slate-800">
            Cierre Manual de Posiciones Individuales Activas (sin detener el bot)
          </h3>
          <div className="mt-3 overflow-x-auto w-full">
            <table className="w-full min-w-[600px] text-left border-collapse text-xs font-mono tabular-nums">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400 font-sans">
                  <th className="py-2 pr-3">Instrumento</th>
                  <th className="py-2 px-3">Lado</th>
                  <th className="py-2 px-3 text-right">Tamaño</th>
                  <th className="py-2 px-3 text-right">Entrada / Marca</th>
                  <th className="py-2 px-3 text-right">P&L No Realizado</th>
                  <th className="py-2 pl-3 text-right">Acción Manual</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {openPositions.map((pos) => (
                  <tr key={pos.posId}>
                    <td className="py-2.5 pr-3 font-semibold text-slate-100">{pos.instId}</td>
                    <td className="py-2.5 px-3">
                      <span className={pos.side === 'long' ? 'text-emerald-400' : 'text-rose-400'}>
                        {pos.side.toUpperCase()}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-200">{pos.sz}</td>
                    <td className="py-2.5 px-3 text-right text-slate-300">
                      {pos.avgPx} / {pos.markPx}
                    </td>
                    <td
                      className={`py-2.5 px-3 text-right font-semibold ${
                        pos.upl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {pos.upl >= 0 ? '+' : ''}
                      {pos.upl.toFixed(2)} USDT
                    </td>
                    <td className="py-2.5 pl-3 text-right">
                      <button
                        type="button"
                        disabled={closingId === pos.posId}
                        onClick={() => handleManualClose(pos.posId)}
                        className="px-3 py-1 text-xs font-sans font-medium text-rose-300 bg-rose-950/50 hover:bg-rose-900/60 border border-rose-500/30 rounded transition-colors inline-flex items-center gap-1"
                      >
                        <XCircle className="h-3.5 w-3.5" />
                        {closingId === pos.posId ? 'Cerrando...' : 'Cerrar a Mercado'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Orders History Table (ordenes_recientes) */}
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 sm:p-5 min-w-0">
        <div className="pb-3 border-b border-slate-800">
          <h2 className="text-base font-semibold text-slate-100">
            Historial de Órdenes e Idempotencia (ordenes_recientes · últimas 500 órdenes)
          </h2>
          <p className="text-xs text-slate-400">
            Cada orden incluye su identificador único <code className="font-mono">clOrdId</code> para evitar duplicados ante fallos de red.
          </p>
        </div>

        {orders.length === 0 ? (
          <div className="py-10 text-center text-xs text-slate-400">
            No se han registrado órdenes todavía.
          </div>
        ) : (
          <div className="mt-3 overflow-x-auto w-full">
            <table className="w-full min-w-[680px] text-left border-collapse text-xs font-mono tabular-nums">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400 font-sans">
                  <th className="py-2.5 pr-3">Fecha / Hora</th>
                  <th className="py-2.5 px-3">clOrdId (Idempotencia)</th>
                  <th className="py-2.5 px-3">Par / Modo</th>
                  <th className="py-2.5 px-3">Operación</th>
                  <th className="py-2.5 px-3 text-right">Tamaño / Precio</th>
                  <th className="py-2.5 px-3 text-right">P&L Realizado</th>
                  <th className="py-2.5 pl-3">Motivo / Señal</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {orders.map((ord) => (
                  <tr key={ord.ordId} className="hover:bg-slate-800/30">
                    <td className="py-3 pr-3 text-slate-400 whitespace-nowrap">
                      {new Date(ord.createdAt).toLocaleString()}
                    </td>
                    <td className="py-3 px-3 text-slate-300 whitespace-nowrap">{ord.clOrdId}</td>
                    <td className="py-3 px-3 whitespace-nowrap">
                      <span className="text-slate-100 font-semibold">{ord.instId}</span>
                      <span className="text-slate-500"> · {ord.mode.toUpperCase()}</span>
                    </td>
                    <td className="py-3 px-3 whitespace-nowrap">
                      <span
                        className={
                          ord.side === 'buy'
                            ? 'text-emerald-400 font-semibold'
                            : 'text-rose-400 font-semibold'
                        }
                      >
                        {ord.side.toUpperCase()} ({ord.posSide.toUpperCase()})
                      </span>
                    </td>
                    <td className="py-3 px-3 text-right text-slate-200 whitespace-nowrap">
                      <div>{formatOrderSz(ord.sz)}</div>
                      <div className="text-[11px] text-slate-400">@ {formatOrderPrice(ord.px)}</div>
                    </td>
                    <td className="py-3 px-3 text-right whitespace-nowrap">
                      {ord.pnl !== undefined ? (
                        <div>
                          <span
                            className={`font-semibold ${
                              ord.pnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                            }`}
                          >
                            {ord.pnl >= 0 ? '+' : ''}
                            {ord.pnl.toFixed(2)} USDT
                          </span>
                          {ord.fee !== undefined && Math.abs(ord.fee) > 0 && (
                            <div className="text-[10px] text-slate-500">
                              Comisión: -{Math.abs(ord.fee).toFixed(2)} USDT
                            </div>
                          )}
                        </div>
                      ) : (
                        <span className="text-slate-500">Apertura</span>
                      )}
                    </td>
                    <td className="py-3 pl-3 text-slate-300 font-sans">{ord.reason}</td>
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
