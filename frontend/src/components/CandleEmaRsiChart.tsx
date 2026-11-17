import React, { useEffect, useRef } from 'react';
import {
  createChart,
  CandlestickSeries,
  LineSeries,
  ColorType,
  UTCTimestamp,
} from 'lightweight-charts';
import { ChartCandlePoint } from '../types/index.ts';

interface Props {
  candles: ChartCandlePoint[];
  emaFastPeriod: number;
  emaSlowPeriod: number;
  rsiPeriod: number;
}

export const CandleEmaRsiChart: React.FC<Props> = ({
  candles,
  emaFastPeriod,
  emaSlowPeriod,
  rsiPeriod,
}) => {
  const mainContainerRef = useRef<HTMLDivElement | null>(null);
  const rsiContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!mainContainerRef.current || !rsiContainerRef.current || candles.length === 0) {
      return;
    }

    const mainEl = mainContainerRef.current;
    const rsiEl = rsiContainerRef.current;

    const mainChart = createChart(mainEl, {
      width: mainEl.clientWidth || 720,
      height: 300,
      layout: {
        background: { type: ColorType.Solid, color: '#0B0F17' },
        textColor: '#94A3B8',
        fontFamily: 'IBM Plex Mono, monospace',
      },
      grid: {
        vertLines: { color: 'rgba(30, 41, 59, 0.5)' },
        horzLines: { color: 'rgba(30, 41, 59, 0.5)' },
      },
      timeScale: {
        borderColor: '#1E293B',
        timeVisible: true,
        secondsVisible: false,
      },
      rightPriceScale: {
        borderColor: '#1E293B',
      },
    });

    const candleSeries = mainChart.addSeries(CandlestickSeries, {
      upColor: '#10B981',
      downColor: '#EF4444',
      borderVisible: false,
      wickUpColor: '#10B981',
      wickDownColor: '#EF4444',
    });

    const emaFastSeries = mainChart.addSeries(LineSeries, {
      color: '#38BDF8',
      lineWidth: 2,
      title: `EMA ${emaFastPeriod}`,
    });

    const emaSlowSeries = mainChart.addSeries(LineSeries, {
      color: '#F59E0B',
      lineWidth: 2,
      title: `EMA ${emaSlowPeriod}`,
    });

    const rsiChart = createChart(rsiEl, {
      width: rsiEl.clientWidth || 720,
      height: 130,
      layout: {
        background: { type: ColorType.Solid, color: '#0B0F17' },
        textColor: '#94A3B8',
        fontFamily: 'IBM Plex Mono, monospace',
      },
      grid: {
        vertLines: { color: 'rgba(30, 41, 59, 0.5)' },
        horzLines: { color: 'rgba(30, 41, 59, 0.5)' },
      },
      timeScale: {
        borderColor: '#1E293B',
        timeVisible: true,
        secondsVisible: false,
      },
      rightPriceScale: {
        borderColor: '#1E293B',
      },
    });

    const rsiSeries = rsiChart.addSeries(LineSeries, {
      color: '#A855F7',
      lineWidth: 2,
      title: `RSI ${rsiPeriod}`,
    });

    // Deduplicate and sort ascending by timestamp in seconds
    const uniqueBySec = new Map<number, ChartCandlePoint>();
    for (const c of candles) {
      uniqueBySec.set(Math.floor(c.ts / 1000), c);
    }
    const sorted = Array.from(uniqueBySec.entries()).sort((a, b) => a[0] - b[0]);

    candleSeries.setData(
      sorted.map(([sec, c]) => ({
        time: sec as UTCTimestamp,
        open: c.o,
        high: c.h,
        low: c.l,
        close: c.c,
      }))
    );

    emaFastSeries.setData(
      sorted.map(([sec, c]) => ({
        time: sec as UTCTimestamp,
        value: c.emaFast,
      }))
    );

    emaSlowSeries.setData(
      sorted.map(([sec, c]) => ({
        time: sec as UTCTimestamp,
        value: c.emaSlow,
      }))
    );

    rsiSeries.setData(
      sorted.map(([sec, c]) => ({
        time: sec as UTCTimestamp,
        value: c.rsi,
      }))
    );

    mainChart.timeScale().fitContent();
    rsiChart.timeScale().fitContent();

    const handleResize = () => {
      if (mainEl && rsiEl) {
        const nextMainWidth = Math.max(240, mainEl.clientWidth);
        const nextRsiWidth = Math.max(240, rsiEl.clientWidth);
        mainChart.applyOptions({ width: nextMainWidth });
        rsiChart.applyOptions({ width: nextRsiWidth });
      }
    };

    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(handleResize) : null;
    if (resizeObserver) {
      resizeObserver.observe(mainEl);
    }

    window.addEventListener('resize', handleResize);

    return () => {
      if (resizeObserver) {
        resizeObserver.disconnect();
      }
      window.removeEventListener('resize', handleResize);
      mainChart.remove();
      rsiChart.remove();
    };
  }, [candles, emaFastPeriod, emaSlowPeriod, rsiPeriod]);

  const latest = candles[candles.length - 1];

  return (
    <div className="space-y-3 w-full max-w-full overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 sm:gap-4 text-xs text-slate-400 px-1">
        <div className="flex flex-wrap items-center gap-3 sm:gap-4 font-mono tabular-nums">
          <span>
            Cierre: <strong className="text-slate-100">{latest?.c ?? '—'}</strong>
          </span>
          <span className="text-sky-400">
            EMA({emaFastPeriod}): <strong>{latest?.emaFast ?? '—'}</strong>
          </span>
          <span className="text-amber-400">
            EMA({emaSlowPeriod}): <strong>{latest?.emaSlow ?? '—'}</strong>
          </span>
          <span className="text-purple-400">
            RSI({rsiPeriod}): <strong>{latest?.rsi ?? '—'}</strong>
          </span>
        </div>
        <span className="text-slate-500">Evaluación exclusiva en velas cerradas (confirm=1)</span>
      </div>

      <div
        ref={mainContainerRef}
        className="w-full max-w-full h-[260px] sm:h-[300px] rounded border border-slate-800 overflow-hidden bg-[#0B0F17]"
      />
      <div
        ref={rsiContainerRef}
        className="w-full max-w-full h-[120px] sm:h-[130px] rounded border border-slate-800 overflow-hidden bg-[#0B0F17]"
      />
    </div>
  );
};
