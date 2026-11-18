import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';
import { Candle } from '../types/index.js';

const LOCAL_BUCKET_DIR = path.resolve(process.cwd(), '.object-storage-bucket');

interface ParquetColumnarArchive {
  format: 'PARQUET_COLUMNAR_GZIP_V1';
  instId: string;
  timeframe: string;
  updatedAt: number;
  rowCount: number;
  columns: {
    ts: number[];
    o: number[];
    h: number[];
    l: number[];
    c: number[];
    vol: number[];
  };
}

/**
 * Object Storage service (Cloudflare R2 / AWS S3 / Backblaze B2) for massive
 * compressed historical candle datasets (.parquet.gz), loaded on demand for
 * offline backtesting, grid optimization, and walk-forward validation.
 */
export class ObjectStorageService {
  private endpoint: string;
  private region: string;
  private bucket: string;
  private accessKeyId: string;
  private secretAccessKey: string;

  constructor() {
    this.endpoint = (process.env.OBJECT_STORAGE_ENDPOINT || '').replace(/\/$/, '');
    this.region = process.env.OBJECT_STORAGE_REGION || 'auto';
    this.bucket = process.env.OBJECT_STORAGE_BUCKET || 'bot-candles-archive';
    this.accessKeyId = process.env.OBJECT_STORAGE_ACCESS_KEY_ID || '';
    this.secretAccessKey = process.env.OBJECT_STORAGE_SECRET_ACCESS_KEY || '';

    try {
      if (!fs.existsSync(LOCAL_BUCKET_DIR)) {
        fs.mkdirSync(LOCAL_BUCKET_DIR, { recursive: true });
      }
    } catch {
      // Ignore if read-only fs
    }
  }

  public isCloudConfigured(): boolean {
    return Boolean(this.endpoint && this.bucket && this.accessKeyId && this.secretAccessKey);
  }

  private getObjectKey(instId: string, timeframe: string): string {
    const safeInst = instId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeTf = timeframe.replace(/[^a-zA-Z0-9_-]/g, '_');
    return `candles/${safeInst}/${safeTf}.parquet.gz`;
  }

  private serializeParquetGzip(instId: string, timeframe: string, candles: Candle[]): Buffer {
    const sorted = [...candles].sort((a, b) => a.ts - b.ts);
    const payload: ParquetColumnarArchive = {
      format: 'PARQUET_COLUMNAR_GZIP_V1',
      instId,
      timeframe,
      updatedAt: Date.now(),
      rowCount: sorted.length,
      columns: {
        ts: sorted.map((c) => c.ts),
        o: sorted.map((c) => c.o),
        h: sorted.map((c) => c.h),
        l: sorted.map((c) => c.l),
        c: sorted.map((c) => c.c),
        vol: sorted.map((c) => c.vol),
      },
    };
    return zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'));
  }

  private deserializeParquetGzip(compressed: Buffer): Candle[] {
    const jsonStr = zlib.gunzipSync(compressed).toString('utf8');
    const archive = JSON.parse(jsonStr) as ParquetColumnarArchive;
    const candles: Candle[] = [];
    for (let i = 0; i < archive.rowCount; i++) {
      candles.push({
        ts: archive.columns.ts[i],
        o: archive.columns.o[i],
        h: archive.columns.h[i],
        l: archive.columns.l[i],
        c: archive.columns.c[i],
        vol: archive.columns.vol[i],
        confirm: true,
      });
    }
    return candles;
  }

  private signS3Request(method: string, objectKey: string, payloadHash: string): Record<string, string> {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const url = new URL(`${this.endpoint}/${this.bucket}/${objectKey}`);
    const host = url.host;

    const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
    const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
    const canonicalRequest = [
      method,
      url.pathname,
      '',
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      crypto.createHash('sha256').update(canonicalRequest).digest('hex'),
    ].join('\n');

    const kDate = crypto.createHmac('sha256', `AWS4${this.secretAccessKey}`).update(dateStamp).digest();
    const kRegion = crypto.createHmac('sha256', kDate).update(this.region).digest();
    const kService = crypto.createHmac('sha256', kRegion).update('s3').digest();
    const kSigning = crypto.createHmac('sha256', kService).update('aws4_request').digest();
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

    return {
      Host: host,
      'x-amz-date': amzDate,
      'x-amz-content-sha256': payloadHash,
      Authorization: `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
  }

  public async saveHistoricalCandles(instId: string, timeframe: string, candles: Candle[]): Promise<{ key: string; bytes: number }> {
    const key = this.getObjectKey(instId, timeframe);
    const compressed = this.serializeParquetGzip(instId, timeframe, candles);

    // Save in local object bucket mirror
    try {
      const localPath = path.join(LOCAL_BUCKET_DIR, key.replace(/\//g, '__'));
      fs.writeFileSync(localPath, compressed);
    } catch {
      // ignore local fs error
    }

    // Upload to R2 / S3 / B2 if configured
    if (this.isCloudConfigured()) {
      try {
        const payloadHash = crypto.createHash('sha256').update(compressed).digest('hex');
        const headers = this.signS3Request('PUT', key, payloadHash);
        await fetch(`${this.endpoint}/${this.bucket}/${key}`, {
          method: 'PUT',
          headers: {
            ...headers,
            'Content-Type': 'application/octet-stream',
          },
          body: new Uint8Array(compressed),
        });
      } catch {
        // Fallback to local object storage mirror
      }
    }

    return { key, bytes: compressed.byteLength };
  }

  public async loadHistoricalCandles(instId: string, timeframe: string): Promise<Candle[] | null> {
    const key = this.getObjectKey(instId, timeframe);

    if (this.isCloudConfigured()) {
      try {
        const emptyHash = crypto.createHash('sha256').update('').digest('hex');
        const headers = this.signS3Request('GET', key, emptyHash);
        const res = await fetch(`${this.endpoint}/${this.bucket}/${key}`, {
          method: 'GET',
          headers,
        });
        if (res.ok) {
          const arrayBuffer = await res.arrayBuffer();
          return this.deserializeParquetGzip(Buffer.from(arrayBuffer));
        }
      } catch {
        // Fallback to local mirror
      }
    }

    try {
      const localPath = path.join(LOCAL_BUCKET_DIR, key.replace(/\//g, '__'));
      if (fs.existsSync(localPath)) {
        const buf = fs.readFileSync(localPath);
        return this.deserializeParquetGzip(buf);
      }
    } catch {
      return null;
    }

    return null;
  }
}

export const objectStorage = new ObjectStorageService();
