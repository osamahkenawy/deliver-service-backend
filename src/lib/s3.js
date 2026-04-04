/**
 * AWS S3 utilities — upload / get-url / delete
 */
import { S3Client, PutObjectCommand, DeleteObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import path from 'path';
import crypto from 'crypto';

const BUCKET  = process.env.AWS_BUCKET_NAME  || 'traseallo-delivery';
const REGION  = process.env.AWS_REGION        || 'us-east-1';

const s3 = new S3Client({
  region: REGION,
  credentials: {
    accessKeyId:     process.env.AWS_ACCESS_KEY_ID     || '',
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || '',
  },
});

/**
 * Upload a buffer or stream to S3
 * @param {Buffer|Stream} body  – file content
 * @param {string} folder       – e.g. 'logos', 'invoices'
 * @param {string} filename     – original filename (used for extension)
 * @param {string} contentType  – MIME type
 * @returns {{ url: string, key: string }}
 */
export async function uploadToS3(body, folder, filename, contentType) {
  const ext  = path.extname(filename).toLowerCase() || '.png';
  const key  = `${folder}/${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;

  await s3.send(new PutObjectCommand({
    Bucket:      BUCKET,
    Key:         key,
    Body:        body,
    ContentType: contentType,
  }));

  // Return both the direct S3 URL and the key
  // Routes will store the /api/s3-file/<key> proxy URL in DB for mobile access
  const url = `/api/s3-file/${key}`;
  return { url, key };
}

/**
 * Delete an object from S3 by key
 */
export async function deleteFromS3(key) {
  await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }));
}

/**
 * Build public URL from a key
 */
export function s3Url(key) {
  return `https://${BUCKET}.s3.${REGION}.amazonaws.com/${key}`;
}

/**
 * Generate a pre-signed GET URL (valid for 7 days by default)
 * @param {string} key - S3 object key
 * @param {number} [expiresIn=604800] - Expiry in seconds (default 7 days)
 * @returns {Promise<string>}
 */
export async function getSignedReadUrl(key, expiresIn = 604800) {
  return getSignedUrl(s3, new GetObjectCommand({ Bucket: BUCKET, Key: key }), { expiresIn });
}

export { BUCKET, REGION, s3 };
