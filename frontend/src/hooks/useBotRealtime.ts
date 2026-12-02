import { useEffect, useState, useCallback, useRef } from 'react';
import { io, Socket } from 'socket.io-client';
import { AuditEntry, FullBotSnapshot, LogEntry, StrategyConfig } from '../types/index';
import { botApi } from '../api/client';

export function useBotRealtime(isAuthenticated: boolean) {
  const [snapshot, setSnapshot] = useState<FullBotSnapshot | null>(null);
  const [socketConnected, setSocketConnected] = useState(false);
  const [loading, setLoading] = useState(true);
  const pinnedConfigRef = useRef<{ config: StrategyConfig; ts: number } | null>(null);

  const patchConfig = useCallback((nextConfig: StrategyConfig) => {
    pinnedConfigRef.current = { config: nextConfig, ts: Date.now() };
    setSnapshot((prev) => (prev ? { ...prev, config: nextConfig } : prev));
  }, []);

  const refreshSnapshot = useCallback(async (fresh = true) => {
    if (!isAuthenticated) return;
    try {
      const data = await botApi.getSnapshot(fresh);
      const pinned = pinnedConfigRef.current;
      if (!fresh && pinned && Date.now() - pinned.ts < 20_000) {
        setSnapshot({ ...data, config: pinned.config });
      } else {
        pinnedConfigRef.current = null;
        setSnapshot(data);
      }
    } catch {
      // handled by caller
    } finally {
      setLoading(false);
    }
  }, [isAuthenticated]);

  useEffect(() => {
    if (!isAuthenticated) {
      pinnedConfigRef.current = null;
      setSnapshot(null);
      setLoading(false);
      return;
    }

    void refreshSnapshot(true);

    // Poll snapshot every 15s so Serverless deployments (Vercel) stay updated in real time
    const pollTimer = window.setInterval(() => {
      void refreshSnapshot(false);
    }, 15000);

    const socket: Socket = io(window.location.origin, {
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionAttempts: 2,
      reconnectionDelay: 3000,
    });

    socket.on('connect', () => {
      setSocketConnected(true);
    });

    socket.on('disconnect', () => {
      setSocketConnected(false);
    });

    socket.on('connect_error', () => {
      setSocketConnected(false);
    });

    socket.on('bot:snapshot', (incoming: FullBotSnapshot) => {
      const pinned = pinnedConfigRef.current;
      if (pinned && Date.now() - pinned.ts < 20_000) {
        setSnapshot({ ...incoming, config: pinned.config });
      } else {
        pinnedConfigRef.current = null;
        setSnapshot(incoming);
      }
      setLoading(false);
    });

    socket.on('bot:log', (logEntry: LogEntry) => {
      setSnapshot((prev) => {
        if (!prev) return prev;
        if (prev.recentLogs.some((l) => l.id === logEntry.id)) return prev;
        return {
          ...prev,
          recentLogs: [logEntry, ...prev.recentLogs].slice(0, 150),
        };
      });
    });

    socket.on('bot:audit', (_auditEntry: AuditEntry) => {
      // Audit tab fetches or updates on event
    });

    return () => {
      window.clearInterval(pollTimer);
      socket.disconnect();
    };
  }, [isAuthenticated, refreshSnapshot]);

  return {
    snapshot,
    socketConnected,
    loading,
    refreshSnapshot,
    patchConfig,
  };
}
