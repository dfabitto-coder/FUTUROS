import { upstash } from './upstashClient.ts';
import { okxWs } from './okxWebSocket.ts';
import { botEngine } from '../bot/botEngine.ts';
import { positionManager } from '../bot/positionManager.ts';
import { telegramNotifier } from './telegramNotifier.ts';

export class HealthCheckService {
  private lastAlertTs = 0;

  public async getPublicHealth(userId = 'usr_admin_default') {
    const upstashPing = await upstash.ping();
    const wsConnected = okxWs.isConnected();
    const wsDisconnectedSec = okxWs.getDisconnectedSeconds();
    const criticalFailure = !upstashPing.ok || wsDisconnectedSec > 60;

    if (criticalFailure && Date.now() - this.lastAlertTs > 120_000) {
      this.lastAlertTs = Date.now();
      await telegramNotifier.notify(
        userId,
        'healthCheckFail',
        'Fallo Crítico de Health Check (503)',
        `Upstash OK: ${upstashPing.ok} (${upstashPing.mode})\nOKX WS Conectado: ${wsConnected} (Desconectado: ${wsDisconnectedSec}s)`
      );
    }

    return {
      httpCode: criticalFailure ? 503 : 200,
      payload: {
        status: criticalFailure ? 'DEGRADED' : 'OK',
        server: 'ONLINE',
        upstash: {
          connected: upstashPing.ok,
          driver: upstashPing.mode,
          latencyMs: upstashPing.latencyMs,
        },
        okxWebSocket: {
          connected: wsConnected,
          endpoint: okxWs.getWsEndpoint(botEngine.getMode()),
          disconnectedSeconds: wsDisconnectedSec,
        },
        botState: botEngine.getState(),
        mode: botEngine.getMode(),
        timestamp: new Date().toISOString(),
      },
    };
  }

  public async getDetailedHealth() {
    const publicHealth = await this.getPublicHealth();
    const mem = process.memoryUsage();

    return {
      ...publicHealth.payload,
      uptimeSeconds: Math.floor(process.uptime()),
      memoryMb: {
        rss: Number((mem.rss / 1024 / 1024).toFixed(2)),
        heapUsed: Number((mem.heapUsed / 1024 / 1024).toFixed(2)),
        heapTotal: Number((mem.heapTotal / 1024 / 1024).toFixed(2)),
      },
      openPositionsCount: positionManager.getOpenPositions().length,
      lastProcessedCandleTs: botEngine.getLastProcessedCandleTs(),
      lastError: botEngine.getLastError(),
    };
  }
}

export const healthCheckService = new HealthCheckService();
