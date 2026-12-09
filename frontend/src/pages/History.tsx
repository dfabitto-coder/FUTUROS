import React, { useState } from 'react';
import { ListOrdered, ScrollText } from 'lucide-react';
import {
  CumulativeStats,
  DailyStats,
  LogEntry,
  OrderRecord,
  Position,
  TradePerformanceBreakdown,
} from '../types/index';
import { OrdersPage } from './Orders';
import { LogsPage } from './Logs';

interface Props {
  orders: OrderRecord[];
  logs: LogEntry[];
  openPositions: Position[];
  dailyStats: DailyStats;
  cumulativeStats?: CumulativeStats;
  performanceBreakdown?: TradePerformanceBreakdown;
  onRefresh: () => Promise<void>;
}

type HistorySection = 'all' | 'orders' | 'logs';

export const HistoryPage: React.FC<Props> = ({
  orders,
  logs,
  openPositions,
  dailyStats,
  cumulativeStats,
  performanceBreakdown,
  onRefresh,
}) => {
  const [section, setSection] = useState<HistorySection>('all');

  return (
    <div className="space-y-6 min-w-0">
      {/* Unified History Sub-Selector: [ Todo ] | [ Órdenes ] | [ Logs ] */}
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-base font-semibold text-slate-100">
            Historial Unificado (Órdenes y Logs)
          </h1>
          <p className="text-xs text-slate-400">
            Consulta el registro completo de operaciones ejecutadas y eventos del motor en tiempo real.
          </p>
        </div>

        <div className="grid grid-cols-3 gap-1.5 p-1 bg-[#0B0F17] rounded-lg border border-slate-800 w-full sm:w-auto">
          <button
            type="button"
            onClick={() => setSection('all')}
            className={`px-3 py-1.5 text-xs font-mono font-bold rounded transition-colors whitespace-nowrap ${
              section === 'all'
                ? 'bg-emerald-600 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Todo
          </button>
          <button
            type="button"
            onClick={() => setSection('orders')}
            className={`px-3 py-1.5 text-xs font-mono font-bold rounded transition-colors flex items-center justify-center gap-1.5 whitespace-nowrap ${
              section === 'orders'
                ? 'bg-emerald-600 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <ListOrdered className="h-3.5 w-3.5 shrink-0" />
            <span>Órdenes ({orders.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setSection('logs')}
            className={`px-3 py-1.5 text-xs font-mono font-bold rounded transition-colors flex items-center justify-center gap-1.5 whitespace-nowrap ${
              section === 'logs'
                ? 'bg-emerald-600 text-white'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <ScrollText className="h-3.5 w-3.5 shrink-0" />
            <span>Logs ({logs.length})</span>
          </button>
        </div>
      </div>

      {(section === 'all' || section === 'orders') && (
        <OrdersPage
          orders={orders}
          openPositions={openPositions}
          dailyStats={dailyStats}
          cumulativeStats={cumulativeStats}
          performanceBreakdown={performanceBreakdown}
          onRefresh={onRefresh}
        />
      )}

      {(section === 'all' || section === 'logs') && <LogsPage logs={logs} />}
    </div>
  );
};
