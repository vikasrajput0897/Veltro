import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { Prisma } from '@prisma/client';
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../config/env.js';
import { prisma } from '../db/prisma.js';

let r2Client: S3Client | null = null;

function getR2Client(): S3Client {
  if (r2Client) return r2Client;
  if (!env.R2_ENDPOINT || !env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY || !env.R2_BUCKET_NAME) {
    throw new Error('Cloudflare R2 credentials (R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME) are required');
  }
  r2Client = new S3Client({
    region: 'auto',
    endpoint: env.R2_ENDPOINT,
    credentials: {
      accessKeyId: env.R2_ACCESS_KEY_ID,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    },
  });
  return r2Client;
}

/**
 * Scan uploaded file buffer via ClamAV TCP INSTREAM (`clamd`) or HTTP REST scanner when configured,
 * falling back to signature/script heuristics in development/sandbox.
 */
export async function scanBufferWithClamAV(buf: Buffer): Promise<'CLEAN' | 'QUARANTINED'> {
  if (env.CLAMAV_HOST) {
    const clean = await scanViaClamdTcp(env.CLAMAV_HOST, env.CLAMAV_PORT, buf);
    return clean ? 'CLEAN' : 'QUARANTINED';
  }

  if (env.CLAMAV_HTTP_URL) {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(buf)]), 'evidence.bin');
    const res = await fetch(env.CLAMAV_HTTP_URL, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      return 'QUARANTINED';
    }
    const text = (await res.text()).toUpperCase();
    return text.includes('FOUND') || text.includes('INFECTED') ? 'QUARANTINED' : 'CLEAN';
  }

  // Fallback malware/script heuristic check
  const sample = buf.subarray(0, Math.min(buf.length, 65536)).toString('latin1');
  if (sample.includes('EICAR-STANDARD-ANTIVIRUS-TEST-FILE') || /\/JavaScript\b|\/JS\b|<script/i.test(sample)) {
    return 'QUARANTINED';
  }
  return 'CLEAN';
}

function scanViaClamdTcp(host: string, port: number, data: Buffer): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const chunks: Buffer[] = [];
    socket.setTimeout(15_000);

    socket.on('connect', () => {
      socket.write('zINSTREAM\0');
      const chunkSize = 64 * 1024;
      for (let offset = 0; offset < data.length; offset += chunkSize) {
        const slice = data.subarray(offset, offset + chunkSize);
        const lenHeader = Buffer.alloc(4);
        lenHeader.writeUInt32BE(slice.length, 0);
        socket.write(lenHeader);
        socket.write(slice);
      }
      const endHeader = Buffer.alloc(4);
      endHeader.writeUInt32BE(0, 0);
      socket.write(endHeader);
    });

    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => {
      const reply = Buffer.concat(chunks).toString('utf8');
      resolve(reply.includes('OK') && !reply.includes('FOUND'));
    });
    socket.on('timeout', () => {
      socket.destroy();
      reject(new Error('ClamAV TCP scan timed out'));
    });
    socket.on('error', (err) => reject(err));
  });
}

export async function putEncryptedEvidenceObject(
  params: {
    objectKey: string;
    ciphertext: Buffer;
  },
  tx?: Prisma.TransactionClient
): Promise<void> {
  if (env.EVIDENCE_STORAGE_PROVIDER === 'postgres') {
    const db = tx ?? prisma;
    const payload = new Uint8Array(params.ciphertext);
    await db.evidenceBlob.upsert({
      where: { objectKey: params.objectKey },
      create: {
        objectKey: params.objectKey,
        ciphertext: payload,
        sizeBytes: params.ciphertext.length,
      },
      update: {
        ciphertext: payload,
        sizeBytes: params.ciphertext.length,
      },
    });
    return;
  }

  if (env.EVIDENCE_STORAGE_PROVIDER === 'r2') {
    const client = getR2Client();
    await client.send(
      new PutObjectCommand({
        Bucket: env.R2_BUCKET_NAME,
        Key: `evidence/${params.objectKey}`,
        Body: params.ciphertext,
        ContentType: 'application/octet-stream',
      })
    );
    return;
  }

  const storageDir = path.resolve(process.cwd(), env.EVIDENCE_STORAGE_DIR);
  await fs.mkdir(storageDir, { recursive: true });
  await fs.writeFile(path.join(storageDir, params.objectKey), params.ciphertext);
}

export async function getEncryptedEvidenceObject(objectKey: string): Promise<Buffer> {
  if (env.EVIDENCE_STORAGE_PROVIDER === 'postgres') {
    const blob = await prisma.evidenceBlob.findUnique({ where: { objectKey } });
    if (!blob) throw new Error('Evidence object missing from PostgreSQL storage');
    return Buffer.from(blob.ciphertext);
  }

  if (env.EVIDENCE_STORAGE_PROVIDER === 'r2') {
    const client = getR2Client();
    const res = await client.send(
      new GetObjectCommand({
        Bucket: env.R2_BUCKET_NAME,
        Key: `evidence/${objectKey}`,
      })
    );
    const bytes = await res.Body?.transformToByteArray();
    if (!bytes) throw new Error('Evidence object missing from R2 bucket');
    return Buffer.from(bytes);
  }

  const storageDir = path.resolve(process.cwd(), env.EVIDENCE_STORAGE_DIR);
  return fs.readFile(path.join(storageDir, objectKey));
}

export async function createEvidencePresignedUrl(objectKey: string, expiresInSec = 120): Promise<string | null> {
  if (env.EVIDENCE_STORAGE_PROVIDER !== 'r2') return null;
  const client = getR2Client();
  return getSignedUrl(
    client,
    new GetObjectCommand({
      Bucket: env.R2_BUCKET_NAME,
      Key: `evidence/${objectKey}`,
    }),
    { expiresIn: expiresInSec }
  );
}
