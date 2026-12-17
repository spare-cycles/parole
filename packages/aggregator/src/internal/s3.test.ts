import { describe, expect, it, vi } from "vitest";

const {
  send,
  S3ClientCtor,
  PutObjectCommandCtor,
  GetObjectCommandCtor,
  DeleteObjectCommandCtor,
} = vi.hoisted(() => {
  const send = vi.fn();
  return {
    send,
    S3ClientCtor: vi.fn(() => ({ send })),
    PutObjectCommandCtor: vi.fn((input: unknown) => ({
      __type: "put",
      input,
    })),
    GetObjectCommandCtor: vi.fn((input: unknown) => ({
      __type: "get",
      input,
    })),
    DeleteObjectCommandCtor: vi.fn((input: unknown) => ({
      __type: "delete",
      input,
    })),
  };
});
vi.mock("@aws-sdk/client-s3", () => ({
  S3Client: S3ClientCtor,
  PutObjectCommand: PutObjectCommandCtor,
  GetObjectCommand: GetObjectCommandCtor,
  DeleteObjectCommand: DeleteObjectCommandCtor,
}));

const { createS3AttachmentStore } = await import("./s3.js");

describe("createS3AttachmentStore", () => {
  it("upload() sends a PutObjectCommand with the bucket/key/body/contentType", async () => {
    send.mockResolvedValueOnce({});
    const store = createS3AttachmentStore({
      bucket: "test-bucket",
      region: "us-east-1",
    });
    await store.upload("k1", Buffer.from("data"), "image/jpeg");
    expect(PutObjectCommandCtor).toHaveBeenCalledWith({
      Bucket: "test-bucket",
      Key: "k1",
      Body: Buffer.from("data"),
      ContentType: "image/jpeg",
    });
  });

  it("fetch() returns null on a not-found error", async () => {
    send.mockRejectedValueOnce(
      Object.assign(new Error("not found"), { name: "NoSuchKey" }),
    );
    const store = createS3AttachmentStore({
      bucket: "test-bucket",
      region: "us-east-1",
    });
    await expect(store.fetch("missing")).resolves.toBeNull();
  });

  it("delete() sends a DeleteObjectCommand with the bucket/key", async () => {
    send.mockResolvedValueOnce({});
    const store = createS3AttachmentStore({
      bucket: "test-bucket",
      region: "us-east-1",
    });
    await store.delete("k1");
    expect(DeleteObjectCommandCtor).toHaveBeenCalledWith({
      Bucket: "test-bucket",
      Key: "k1",
    });
  });
});
