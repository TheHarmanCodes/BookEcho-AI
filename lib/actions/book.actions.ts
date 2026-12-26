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
    const referencedBooks = await Book.find({
      $or: [{ fileURL: { $in: blobUrls } }, { coverURL: { $in: blobUrls } }],
    })
      .select("fileURL coverURL")
      .lean();

    const referencedUrls = new Set<string>();
    for (const book of referencedBooks) {
      if (book.fileURL) referencedUrls.add(book.fileURL);
      if (book.coverURL) referencedUrls.add(book.coverURL);
    }

    const orphanedUrls = blobUrls.filter((url) => !referencedUrls.has(url));
    if (orphanedUrls.length === 0) {
      return { success: true };
    }

    const result = await deleteBlobAssets(orphanedUrls);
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
 * Permanently deletes a book and all of its associated resources for the authenticated user:
 * 1. Verifies ownership and atomically removes the Book document from MongoDB.
 * 2. Deletes related BookSegment, VoiceSession (conversations), and TranscriptHistory (chat) records.
 * 3. Removes the book's PDF and cover image assets from Vercel Blob storage.
 * 4. Revalidates affected library and book detail routes.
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

    // Atomically delete the Book document while enforcing ownership
    const deletedBook = await Book.findOneAndDelete({
      _id: bookObjectId,
      clerkId: userId,
    }).lean();

    if (!deletedBook) {
      return { success: false, error: "Book not found" };
    }

    const blobUrls = extractBookBlobUrls(deletedBook);

    // Clean up all related MongoDB collections and Vercel Blob files concurrently
    const [segmentsResult, sessionsResult, transcriptResult, blobResult] =
      await Promise.allSettled([
        BookSegment.deleteMany({ bookId: bookObjectId, clerkId: userId }),
        VoiceSession.deleteMany({ bookId: bookObjectId, clerkId: userId }),
        TranscriptHistory.deleteMany({ bookId: bookObjectId, clerkId: userId }),
        deleteBlobAssets(blobUrls),
      ]);

    const warnings: string[] = [];

    if (segmentsResult.status === "rejected") {
      console.error("Failed to delete book segments:", segmentsResult.reason);
      warnings.push("some book search segments");
    }

    if (sessionsResult.status === "rejected") {
      console.error("Failed to delete voice sessions:", sessionsResult.reason);
      warnings.push("some voice conversation records");
    }

    if (transcriptResult.status === "rejected") {
      console.error(
        "Failed to delete transcript history:",
        transcriptResult.reason,
      );
      warnings.push("the chat transcript");
    }

    let blobWarning: string | undefined;
    if (blobResult.status === "rejected") {
      console.error("Unexpected blob deletion error:", blobResult.reason);
      blobWarning =
        "Book data was removed, but the PDF/cover files could not be deleted from storage.";
    } else if (!blobResult.value.deleted && blobResult.value.warning) {
      blobWarning = blobResult.value.warning;
    }

    // Revalidate the library page and the deleted book's route
    revalidatePath("/");
    revalidatePath(`/books/${deletedBook.slug}`);

    const partialWarning =
      warnings.length > 0
        ? `Book was deleted, though we could not fully remove ${warnings.join(", ")}.`
        : blobWarning;

    return {
      success: true,
      data: {
        deletedBookId: bookObjectId.toString(),
        slug: deletedBook.slug,
        ...(partialWarning ? { warning: partialWarning } : {}),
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
