import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import sharp from 'sharp';

export const PHOTO_UPLOAD_LIMIT = 12 * 1024 * 1024;
const PHOTO_STORED_LIMIT = 3 * 1024 * 1024;
let client;

export const evidenceBucket = () => process.env.WORKER_EVIDENCE_BUCKET?.trim();
export const workerEvidenceEnabled = () => process.env.WORKER_EVIDENCE_ENABLED === 'true' && Boolean(evidenceBucket());

function storageClient() {
  if (!client) {
    const accessKeyId = process.env.WORKER_EVIDENCE_ACCESS_KEY_ID;
    const secretAccessKey = process.env.WORKER_EVIDENCE_SECRET_ACCESS_KEY;
    const credentials = accessKeyId || secretAccessKey
      ? { accessKeyId, secretAccessKey, sessionToken: process.env.WORKER_EVIDENCE_SESSION_TOKEN }
      : undefined;
    client = new S3Client({ region: process.env.WORKER_EVIDENCE_REGION || process.env.AWS_REGION, credentials });
  }
  return client;
}

export async function normalizeEvidencePhoto(file) {
  if (!Buffer.isBuffer(file) || !file.length || file.length > PHOTO_UPLOAD_LIMIT) throw new Error('Invalid image size.');
  const image = sharp(file, { failOn: 'error', limitInputPixels: 48_000_000 });
  const { format, pages = 1 } = await image.metadata();
  if (!['jpeg', 'png', 'webp', 'heif'].includes(format) || pages !== 1) throw new Error('Invalid image format.');
  const jpeg = await image.autoOrient().resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' }).jpeg({ quality: 82 }).toBuffer();
  if (jpeg.length > PHOTO_STORED_LIMIT) throw new Error('Image exceeds the stored size limit.');
  return jpeg;
}

const objectRef = id => ({ Bucket: evidenceBucket(), Key: `worker-evidence/${id}.jpg` });
const photoTimeout = () => ({ abortSignal: AbortSignal.timeout(15000) });

export async function storeEvidencePhoto(id, bytes) {
  await storageClient().send(new PutObjectCommand({
    ...objectRef(id), Body: bytes, ContentType: 'image/jpeg', CacheControl: 'private, no-store',
  }), photoTimeout());
}

export async function readEvidencePhoto(id) {
  const result = await storageClient().send(new GetObjectCommand(objectRef(id)), photoTimeout());
  return Buffer.from(await result.Body.transformToByteArray());
}

export async function removeEvidencePhoto(id) {
  await storageClient().send(new DeleteObjectCommand(objectRef(id)), photoTimeout());
}
