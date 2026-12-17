import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

export interface S3Config {
  bucket: string;
  region: string;
  endpoint?: string;
  forcePathStyle?: boolean;
}

export interface S3AttachmentStore {
  upload(key: string, data: Buffer, mimeType: string): Promise<void>;
  fetch(key: string): Promise<{ data: Buffer; mimeType: string } | null>;
  delete(key: string): Promise<void>;
}

export function createS3AttachmentStore(config: S3Config): S3AttachmentStore {
  const client = new S3Client({
    region: config.region,
    endpoint: config.endpoint,
    forcePathStyle: config.forcePathStyle,
  });
  return {
    async upload(key, data, mimeType) {
      await client.send(
        new PutObjectCommand({
          Bucket: config.bucket,
          Key: key,
          Body: data,
          ContentType: mimeType,
        }),
      );
    },
    async fetch(key) {
      try {
        const result = await client.send(
          new GetObjectCommand({ Bucket: config.bucket, Key: key }),
        );
        if (!result.Body) {
          return null;
        }
        const bytes = await result.Body.transformToByteArray();
        return {
          data: Buffer.from(bytes),
          mimeType: result.ContentType ?? "application/octet-stream",
        };
      } catch (error) {
        if (error instanceof Error && error.name === "NoSuchKey") {
          return null;
        }
        throw error;
      }
    },
    async delete(key) {
      await client.send(
        new DeleteObjectCommand({ Bucket: config.bucket, Key: key }),
      );
    },
  };
}
