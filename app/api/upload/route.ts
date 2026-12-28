import { blobToken, bookUploadPrefix } from "@/lib/book-uploads.server";
import {
  ACCEPTED_IMAGE_TYPES,
  ACCEPTED_PDF_TYPES,
  MAX_FILE_SIZE,
  MAX_IMAGE_SIZE,
} from "@/lib/constants";
import { auth } from "@clerk/nextjs/server";
import { handleUpload, type HandleUploadBody } from "@vercel/blob/client";
import { NextResponse } from "next/server";

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const body = (await request.json()) as HandleUploadBody;

    if (!blobToken) {
      throw new Error(
        "Missing Blob token. Set BLOB_READ_WRITE_TOKEN (or bookecho_READ_WRITE_TOKEN).",
      );
    }

    const jsonResponse = await handleUpload({
      token: blobToken,
      body,
      request,
      onBeforeGenerateToken: async (pathname) => {
        const { userId } = await auth();
        if (!userId) {
          throw new Error("Unauthorized: User not authenticated");
        }
        const prefix = bookUploadPrefix(userId);
        const isPdf = pathname === `${prefix}book.pdf`;
        const isCover = ["png", "jpg", "webp"].some(
          (ext) => pathname === `${prefix}cover.${ext}`,
        );
        if (!isPdf && !isCover) {
          throw new Error("Unauthorized upload path");
        }
        return {
          allowedContentTypes: isPdf ? ACCEPTED_PDF_TYPES : ACCEPTED_IMAGE_TYPES,
          addRandomSuffix: true,
          maximumSizeInBytes: isPdf ? MAX_FILE_SIZE : MAX_IMAGE_SIZE,
        };
      },
    });
    return NextResponse.json(jsonResponse);
  } catch (err) {
    console.error("[/api/upload] Failed to generate upload token:", err);

    const message =
      err instanceof Error ? err.message : "An unknown error occurred";
    const status = message.includes("Unauthorized") ? 401 : 500;
    return NextResponse.json({ error: message }, { status });
  }
}
