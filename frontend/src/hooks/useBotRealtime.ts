import { useEffect, useState, useCallback } from 'react';
import { io, Socket } from 'socket.io-client';
import { AuditEntry, FullBotSnapshot, LogEntry } from '../types/index.ts';
import { botApi } from '../api/client.ts';

export function useBotRealtime(isAuthenticated: boolean) {
  const [snapshot, setSnapshot] = useState<FullBotSnapshot | null>(null);
  const [socketConnected, setSocketConnected] = useState(false);
  const [loading, setLoading] = useState(true);

  const refreshSnapshot = useCallback(async () => {
    if (!isAuthenticated) return;
    try {
      const data = await botApi.getSnapshot();
      setSnapshot(data);
    } catch {
      // handled by caller
    } finally {
      setLoading(false);
    }
  }, [isAuthenticated]);

  useEffect(() => {
    if (!isAuthenticated) {
      setSnapshot(null);
      setLoading(false);
      return;
    }

    void refreshSnapshot();

    const socket: Socket = io(window.location.origin, {
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionDelay: 1500,
    });

    socket.on('connect', () => {
      setSocketConnected(true);
    });

    socket.on('disconnect', () => {
      setSocketConnected(false);
    });

    socket.on('bot:snapshot', (incoming: FullBotSnapshot) => {
      setSnapshot(incoming);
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
      socket.disconnect();
    };
  }, [isAuthenticated, refreshSnapshot]);

  return {
    snapshot,
    socketConnected,
    loading,
    refreshSnapshot,
  };
}
