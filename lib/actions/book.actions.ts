"use server";

import { connectToDatabase } from "@/database/mongoose";
import { CreateBook, TextSegment } from "@/types";
import {
  escapeRegex,
  excludeIndexSegments,
  generateSlug,
  serializeData,
} from "../utils";
import Book from "@/database/models/book.model";
import BookSegment from "@/database/models/book-segment.model";
import mongoose from "mongoose";
import { revalidatePath } from "next/cache";
import { getUserPlan } from "@/lib/subscription.server";
import { PLAN_LIMITS } from "@/lib/subscription-constants";
import { auth } from "@clerk/nextjs/server";
import { del } from "@vercel/blob";
import { blobToken, bookUploadPrefix } from "@/lib/book-uploads.server";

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
      uploadPrefix: bookUploadPrefix(userId),
    };
  } catch (err) {
    console.log("Error checking book exists: ", err);
    return {
      success: false,
      error: err,
    };
  }
};

// Delete only unattached files from this user's failed upload.
export async function discardBookUploads(paths: string[]) {
  const { userId } = await auth();
  if (!userId || !blobToken) return;
  if (!Array.isArray(paths) || !paths.length || paths.length > 2) {
    return;
  }
  const prefix = bookUploadPrefix(userId);
  const isOwnedUpload = (path: string) =>
    typeof path === "string" &&
    path.startsWith(prefix) &&
    /^(book|cover)-[a-zA-Z0-9_-]+\.(pdf|png|jpg|webp)$/.test(
      path.slice(prefix.length),
    );
  if (!paths.every(isOwnedUpload)) return;

  await connectToDatabase();
  const saved = await Book.exists({
    clerkId: userId,
    $or: [{ fileBlobKey: { $in: paths } }, { coverBlobKey: { $in: paths } }],
  });
  if (!saved) await del(paths, { token: blobToken });
}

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
