"use server";

import { connectToDatabase } from "@/database/mongoose";
import { CreateBook, DeleteBookResult, TextSegment } from "@/types";
import {
  escapeRegex,
  excludeIndexSegments,
  generateSlug,
  serializeData,
} from "../utils";
import Book from "@/database/models/book.model";
import BookSegment from "@/database/models/book-segment.model";
import TranscriptHistory from "@/database/models/transcript-history.model";
import VoiceSession from "@/database/models/voice-session.model";
import { del } from "@vercel/blob";
import mongoose from "mongoose";
import { revalidatePath } from "next/cache";
import { getUserPlan } from "@/lib/subscription.server";
import { PLAN_LIMITS } from "@/lib/subscription-constants";
import { auth } from "@clerk/nextjs/server";

/**
 * Resolves the Vercel Blob read/write token from supported environment variable names.
 * Matches the token lookup used in `/api/upload`.
 */
const getBlobToken = (): string | undefined => {
  return (
    process.env.BLOB_READ_WRITE_TOKEN ?? process.env.bookecho_READ_WRITE_TOKEN
  );
};

/**
 * Validates that a candidate URL points to an HTTPS Vercel Blob object.
 * Prevents attempting to delete external cover URLs (e.g. OpenLibrary) or local paths.
 */
const isVercelBlobUrl = (value?: string | null): value is string => {
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname.endsWith(".blob.vercel-storage.com")
    );
  } catch {
    return false;
  }
};

/**
 * Collects unique Vercel Blob URLs associated with a book record (PDF file and cover image).
 */
const extractBookBlobUrls = (book: {
  fileURL?: string | null;
  coverURL?: string | null;
}): string[] => {
  const candidates = [book.fileURL, book.coverURL].filter(isVercelBlobUrl);
  return Array.from(new Set(candidates));
};

/**
 * Filters a list of Vercel Blob URLs down to those no longer referenced by any remaining Book record.
 * Pass `excludeBookId` when checking assets for a book currently marked `isDeleting: true`.
 * Returns `ok: false` if the database lookup fails so callers skip deletion rather than risking shared assets.
 */
const filterUnreferencedBlobUrls = async (
  blobUrls: string[],
  excludeBookId?: mongoose.Types.ObjectId,
): Promise<{ ok: true; urls: string[] } | { ok: false; warning: string }> => {
  if (blobUrls.length === 0) {
    return { ok: true, urls: [] };
  }

  try {
    const query: Record<string, unknown> = {
      $or: [{ fileURL: { $in: blobUrls } }, { coverURL: { $in: blobUrls } }],
    };
    if (excludeBookId) {
      query._id = { $ne: excludeBookId };
    }

    const referencedBooks = await Book.find(query)
      .select("fileURL coverURL")
      .lean();

    const referencedUrls = new Set<string>();
    for (const book of referencedBooks) {
      if (book.fileURL) referencedUrls.add(book.fileURL);
      if (book.coverURL) referencedUrls.add(book.coverURL);
    }

    return {
      ok: true,
      urls: blobUrls.filter((url) => !referencedUrls.has(url)),
    };
  } catch (err) {
    console.error("Failed to verify Blob asset references:", err);
    return {
      ok: false,
      warning:
        "Book data was removed, but storage files were preserved because reference checks failed.",
    };
  }
};

/**
 * Deletes one or more assets from Vercel Blob storage on the server.
 * Never throws so callers can report partial cleanup warnings without losing state consistency.
 */
const deleteBlobAssets = async (
  urls: string[],
): Promise<{ deleted: boolean; warning?: string }> => {
  if (urls.length === 0) {
    return { deleted: true };
  }

  const blobToken = getBlobToken();
  if (!blobToken) {
    console.error(
      "Missing Blob token when attempting to delete assets. Set BLOB_READ_WRITE_TOKEN (or bookecho_READ_WRITE_TOKEN).",
    );
    return {
      deleted: false,
      warning:
        "Book data was removed, but storage credentials are missing so the PDF/cover files could not be deleted.",
    };
  }

  try {
    await del(urls, { token: blobToken });
    return { deleted: true };
  } catch (err) {
    console.error("Failed to delete assets from Vercel Blob:", err);
    return {
      deleted: false,
      warning:
        "Book data was removed, but one or more files could not be deleted from storage.",
    };
  }
};

export const getAllBooks = async (search?: string) => {
  try {
    const { userId } = await auth();

    if (!userId) {
      return {
        success: false,
        error: "Unauthorized",
        data: [],
      };
    }

    await connectToDatabase();
    let query: Record<string, unknown> = {
      clerkId: userId,
    };

    if (search) {
      const escapedSearch = escapeRegex(search);
      const regex = new RegExp(escapedSearch, "i");
      query = {
        clerkId: userId,
        $or: [{ title: { $regex: regex } }, { author: { $regex: regex } }],
      };
    }

    const books = await Book.find(query).sort({ createdAt: -1 }).lean();

    return {
      success: true,
      data: serializeData(books),
    };
  } catch (err) {
    console.error(`Error fetching books`, err);
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
};

export const checkBookExists = async (title: string) => {
  try {
    const { userId } = await auth();

    if (!userId) {
      return {
        exists: false,
        success: false,
        error: "Unauthorized",
      };
    }

    await connectToDatabase();

    const slug = generateSlug(title);

    const existingBook = await Book.findOne({ slug, clerkId: userId });

    if (existingBook) {
      return {
        exists: true,
        book: serializeData(existingBook),
      };
    }

    return {
      exists: false,
    };
  } catch (err) {
    console.log("Error checking book exists: ", err);
    return {
      success: false,
      error: err,
    };
  }
};

export const createBook = async (data: CreateBook) => {
  try {
    await connectToDatabase();
    const { userId } = await auth();
    if (!userId || userId !== data.clerkId) {
      return { success: false, error: "Unauthorized" };
    }
    // this slug will be used as a variable during routing...
    const slug = generateSlug(data.title);
    //checking for conflicts
    const existingBook = await Book.findOne({
      slug,
      clerkId: userId,
    }).lean();

    if (existingBook) {
      return {
        success: true,
        data: serializeData(existingBook),
        alreadyExists: true,
      };
    }

    const plan = await getUserPlan();
    const limits = PLAN_LIMITS[plan];
    if (!limits) {
      console.error(`Unknown plan type: ${plan}`);
      return { success: false, error: "Unable to verify subscription limits" };
    }
    const bookCount = await Book.countDocuments({ clerkId: userId });

    if (bookCount >= limits.maxBooks) {
      return {
        success: false,
        error: `You have reached the maximum number of books allowed for your ${plan} plan (${limits.maxBooks}). Please upgrade to add more books.`,
        isBillingError: true,
      };
    }
    const book = await Book.create({ ...data, slug, totalSegments: 0 });

    revalidatePath("/");

    return {
      success: true,
      data: serializeData(book),
    };
  } catch (err) {
    console.error("Error creating the book", err);
    return {
      success: false,
      error: err,
    };
  }
};

export const saveBookSegments = async (
  bookId: string,
  clerkId: string,
  segments: TextSegment[],
) => {
  try {
    await connectToDatabase();

    console.log("Saving book segments...");
    const filteredSegments = excludeIndexSegments(segments);
    const segmentsToInsert = filteredSegments.map(
      ({ text, segmentIndex, pageNumber, wordCount }) => ({
        clerkId,
        bookId,
        content: text,
        segmentIndex,
        pageNumber,
        wordCount,
      }),
    );

    await BookSegment.insertMany(segmentsToInsert);
    await Book.findByIdAndUpdate(bookId, {
      totalSegments: filteredSegments.length,
    });
    console.log("Book segments saved successfully");
    return {
      success: true,
      data: { segmentsCreated: filteredSegments.length },
    };
  } catch (err) {
    console.error("Error saving book segments: " + err);

    // if we can't save the segment then we also have to delete the book and also partial segments that might be stored
    try {
      await BookSegment.deleteMany({ bookId });
      await Book.findByIdAndDelete(bookId);
      console.log(
        "Deleted book segments and book due to failure to save other segments.",
      );
    } catch (cleanupErr) {
      console.error(
        "Failed to cleanup after segment save failure:",
        cleanupErr,
      );
    }
    return {
      success: false,
      error: err,
    };
  }
};

export const getBookBySlug = async (slug: string) => {
  try {
    const { userId } = await auth();

    if (!userId) {
      return { success: false, error: "Unauthorized" };
    }

    await connectToDatabase();

    const book = await Book.findOne({ slug, clerkId: userId }).lean();
    if (!book) {
      return { success: false, error: "Book not found" };
    }
    return {
      success: true,
      data: serializeData(book),
    };
  } catch (err) {
    console.error("Error fetching book using slug", err);
    return { success: false, error: err };
  }
};

// Searches book segments using MongoDB text search with regex fallback
export const searchBookSegments = async (
  bookId: string,
  query: string,
  limit: number = 5,
) => {
  try {
    await connectToDatabase();

    // Log printing *Remove
    console.log(`Searching for: "${query}" in book ${bookId}`);
    //  extra checks
    if (!mongoose.Types.ObjectId.isValid(bookId)) {
      return { success: false, error: "Invalid book ID format", data: [] };
    }
    const bookObjectId = new mongoose.Types.ObjectId(bookId);

    // Try MongoDB text search first (requires text index)
    let segments: Record<string, unknown>[] = [];
    try {
      segments = await BookSegment.find({
        bookId: bookObjectId,
        $text: { $search: query },
      })
        .select("_id bookId content segmentIndex pageNumber wordCount")
        .sort({ score: { $meta: "textScore" } })
        .limit(limit)
        .lean();
    } catch {
      // Text index may not exist — fall through to regex fallback
      segments = [];
    }

    // Fallback: regex search matching ANY keyword
    if (segments.length === 0) {
      const keywords = query.split(/\s+/).filter((k) => k.length > 2);
      // If no valid keywords, return empty results
      if (keywords.length === 0) {
        return {
          success: true,
          data: [],
        };
      }
      const pattern = keywords.map(escapeRegex).join("|");

      segments = await BookSegment.find({
        bookId: bookObjectId,
        content: { $regex: pattern, $options: "i" },
      })
        .select("_id bookId content segmentIndex pageNumber wordCount")
        .sort({ segmentIndex: 1 })
        .limit(limit)
        .lean();
    }

    console.log(`Search complete. Found ${segments.length} results`);

    return {
      success: true,
      data: serializeData(segments),
    };
  } catch (error) {
    console.error("Error searching segments:", error);
    return {
      success: false,
      error: (error as Error).message,
      data: [],
    };
  }
};

/**
 * Deletes orphaned Vercel Blob uploads (for example when book creation or segment saving fails).
 * Runs exclusively on the server and refuses to delete URLs referenced by existing Book records.
 */
export const deleteUploadedBlobs = async (
  urls: string[],
): Promise<{ success: boolean; error?: string }> => {
  try {
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: "Unauthorized" };
    }

    const blobUrls = Array.from(new Set(urls.filter(isVercelBlobUrl)));
    if (blobUrls.length === 0) {
      return { success: true };
    }

    await connectToDatabase();

    // Ensure none of the requested URLs belong to a persisted book record
    const referenceCheck = await filterUnreferencedBlobUrls(blobUrls);
    if (!referenceCheck.ok) {
      return { success: false, error: referenceCheck.warning };
    }

    if (referenceCheck.urls.length === 0) {
      return { success: true };
    }

    const result = await deleteBlobAssets(referenceCheck.urls);
    if (!result.deleted) {
      return { success: false, error: result.warning };
    }

    return { success: true };
  } catch (error) {
    console.error("Error deleting uploaded blobs:", error);
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Failed to clean up uploaded files.",
    };
  }
};

/**
 * Cleans up book-specific MongoDB records and detaches billing sessions for a deleted/deleting book.
 * Scoped strictly to `{ bookId, clerkId }` so retries are safe even when no Book document remains.
 */
const cleanupBookRecords = async (
  bookObjectId: mongoose.Types.ObjectId,
  clerkId: string,
) => {
  const [segmentsResult, sessionsResult, transcriptResult] =
    await Promise.allSettled([
      BookSegment.deleteMany({ bookId: bookObjectId, clerkId }),
      VoiceSession.updateMany(
        { bookId: bookObjectId, clerkId },
        { $unset: { bookId: "" } },
      ),
      TranscriptHistory.deleteMany({ bookId: bookObjectId, clerkId }),
    ]);

  const failedParts: string[] = [];
  let affectedCount = 0;

  if (segmentsResult.status === "rejected") {
    console.error("Failed to delete book segments:", segmentsResult.reason);
    failedParts.push("some book search segments");
  } else {
    affectedCount += segmentsResult.value.deletedCount ?? 0;
  }

  if (sessionsResult.status === "rejected") {
    console.error(
      "Failed to detach voice sessions from deleted book:",
      sessionsResult.reason,
    );
    failedParts.push("some voice session references");
  } else {
    affectedCount += sessionsResult.value.modifiedCount ?? 0;
  }

  if (transcriptResult.status === "rejected") {
    console.error(
      "Failed to delete transcript history:",
      transcriptResult.reason,
    );
    failedParts.push("the chat transcript");
  } else {
    affectedCount += transcriptResult.value.deletedCount ?? 0;
  }

  return { failedParts, affectedCount };
};

/**
 * Permanently deletes a book and its book-specific resources for the authenticated user:
 * 1. Atomically marks the Book as `isDeleting: true` so `appendTranscriptMessage` immediately stops
 *    accepting new writes (and cleans up any concurrent in-flight upsert).
 * 2. Deletes related BookSegment and TranscriptHistory (chat) records, and detaches VoiceSession
 *    records while keeping `clerkId` and `billingPeriodStart` intact for monthly usage enforcement.
 * 3. Removes unreferenced PDF and cover image assets from Vercel Blob storage (excluding this book
 *    from the reference check and skipping deletion if the lookup fails).
 * 4. Removes the Book document only after MongoDB child cleanup succeeds so failed attempts remain
 *    safely retryable. If a retry finds no Book document at all (and no other user owns it), it still
 *    runs user-scoped cleanup for any orphaned records.
 * 5. Revalidates affected library and book detail routes.
 */
export const deleteBook = async (
  bookId: string,
): Promise<DeleteBookResult> => {
  try {
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: "Unauthorized" };
    }

    if (!bookId || !mongoose.Types.ObjectId.isValid(bookId)) {
      return { success: false, error: "Invalid book ID" };
    }

    await connectToDatabase();
    const bookObjectId = new mongoose.Types.ObjectId(bookId);

    // Atomically mark the Book as deleting while enforcing ownership so concurrent
    // transcript writes observe `isDeleting: true` before cleanup runs.
    const claimedBook = await Book.findOneAndUpdate(
      { _id: bookObjectId, clerkId: userId },
      { $set: { isDeleting: true } },
      { returnDocument: "before" },
    ).lean();

    if (!claimedBook) {
      // Do not touch another user's book if the ID exists under a different owner
      const existsForAnotherUser = await Book.exists({ _id: bookObjectId });
      if (existsForAnotherUser) {
        return { success: false, error: "Book not found" };
      }

      // Retry path: Book document is already gone; still run user-scoped cleanup
      const { failedParts, affectedCount } = await cleanupBookRecords(
        bookObjectId,
        userId,
      );

      if (failedParts.length > 0) {
        return {
          success: false,
          error: `Could not finish cleaning up ${failedParts.join(", ")}. Please try again.`,
        };
      }

      if (affectedCount === 0) {
        return { success: false, error: "Book not found" };
      }

      revalidatePath("/");
      return {
        success: true,
        data: {
          deletedBookId: bookObjectId.toString(),
          slug: "",
        },
      };
    }

    // Run MongoDB child cleanup while `isDeleting: true` blocks new transcript writes
    const { failedParts } = await cleanupBookRecords(bookObjectId, userId);

    if (failedParts.length > 0) {
      return {
        success: false,
        error: `Could not remove ${failedParts.join(", ")}. Please try again.`,
      };
    }

    // Check remaining Book references (excluding this book) and remove unreferenced Blob assets
    const blobUrls = extractBookBlobUrls(claimedBook);
    const referenceCheck = await filterUnreferencedBlobUrls(
      blobUrls,
      bookObjectId,
    );
    const blobResult = referenceCheck.ok
      ? await deleteBlobAssets(referenceCheck.urls)
      : { deleted: false, warning: referenceCheck.warning };

    // Remove the Book document once all MongoDB child records have been cleaned up
    await Book.deleteOne({ _id: bookObjectId, clerkId: userId });

    const blobWarning =
      !blobResult.deleted && blobResult.warning
        ? blobResult.warning
        : undefined;

    // Revalidate the library page and the deleted book's route
    revalidatePath("/");
    revalidatePath(`/books/${claimedBook.slug}`);

    return {
      success: true,
      data: {
        deletedBookId: bookObjectId.toString(),
        slug: claimedBook.slug,
        ...(blobWarning ? { warning: blobWarning } : {}),
      },
    };
  } catch (error) {
    console.error("Error deleting book:", error);
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : "Failed to delete book. Please try again.",
    };
  }
};
