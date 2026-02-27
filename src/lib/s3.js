/**
 * AWS S3 utilities — upload / get-url / delete
 */
import { S3Client, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import path from 'path';
import crypto from 'crypto';

const BUCKET  = process.env.AWS_BUCKET_NAME  || 'trasealla-delivery';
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
    ACL:         'public-read',
  }));

  const url = `https://${BUCKET}.s3.${REGION}.amazonaws.com/${key}`;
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

export { BUCKET, REGION, s3 };
