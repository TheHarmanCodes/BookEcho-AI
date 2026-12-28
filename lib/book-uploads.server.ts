import { createHash } from "node:crypto";

export const blobToken =
  process.env.BLOB_READ_WRITE_TOKEN ?? process.env.bookecho_READ_WRITE_TOKEN;

// Keep Clerk identifiers out of public Blob URLs.
export function bookUploadPrefix(userId: string) {
  return `books/${createHash("sha256").update(userId).digest("hex")}/`;
}
