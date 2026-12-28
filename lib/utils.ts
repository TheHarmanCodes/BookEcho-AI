import type { TextSegment } from "@/types";
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from "pdfjs-dist";
import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import { DEFAULT_VOICE, voiceOptions } from "./constants";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

// Serialize Mongoose documents to plain JSON objects (strips ObjectId, Date, etc...)
export const serializeData = <T>(data: T): T =>
  JSON.parse(JSON.stringify(data));

// My Auto generate slug (similar to my uag project)
export function generateSlug(text: string): string {
  return text
    .replace(/\.[^/.]+$/, "") // Remove file extension
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, "") // Remove special characters (keep letters, numbers, spaces, hyphens)
    .replace(/[\s_]+/g, "-") // Replace spaces and underscores with hyphens
    .replace(/^-+|-+$/g, ""); // Remove leading/trailing hyphens
}

// Escape regex special characters to prevent ReDoS attacks
export const escapeRegex = (str: string): string => {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
};

// Splits text content into segments for MongoDB storage and search
export const splitIntoSegments = (
  text: string,
  segmentSize: number = 500, // Maximum words per segment
  overlapSize: number = 50, // Words to overlap between segments for context
): TextSegment[] => {
  // Validate parameters to prevent infinite loops
  if (segmentSize <= 0) {
    throw new Error("segmentSize must be greater than 0");
  }
  if (overlapSize < 0 || overlapSize >= segmentSize) {
    throw new Error("overlapSize must be >= 0 and < segmentSize");
  }

  const words = text.split(/\s+/).filter((word) => word.length > 0);
  const segments: TextSegment[] = [];

  let segmentIndex = 0;
  let startIndex = 0;

  while (startIndex < words.length) {
    const endIndex = Math.min(startIndex + segmentSize, words.length);
    const segmentWords = words.slice(startIndex, endIndex);
    const segmentText = segmentWords.join(" ");

    segments.push({
      text: segmentText,
      segmentIndex,
      wordCount: segmentWords.length,
    });

    segmentIndex++;

    if (endIndex >= words.length) break;
    startIndex = endIndex - overlapSize;
  }

  return segments;
};

export const excludeIndexSegments = (
  segments: TextSegment[],
  scanLimit: number = 25,
  skipCount: number = 10,
): TextSegment[] => {
  const headingPattern =
    /^\s*(?:index|contents?|table\s+of\s+contents|toc|chapter\s+contents|list\s+of\s+(?:figures|tables|illustrations|plates)|illustrations|figures|tables)\b/i;

  const indexStart = segments
    .slice(0, scanLimit)
    .findIndex((segment) => headingPattern.test(segment.text.trim()));

  if (indexStart === -1) return segments;

  return segments
    .filter((_, segmentPosition) => {
      return (
        segmentPosition < indexStart ||
        segmentPosition >= indexStart + skipCount
      );
    })
    .map((segment, segmentIndex) => ({
      ...segment,
      segmentIndex,
    }));
};

// Get voice data by persona key or voice ID
export const getVoice = (persona?: string) => {
  if (!persona) return voiceOptions[DEFAULT_VOICE];

  // Find by voice ID
  const voiceEntry = Object.values(voiceOptions).find((v) => v.id === persona);
  if (voiceEntry) return voiceEntry;

  // Find by key
  const voiceByKey = voiceOptions[persona as keyof typeof voiceOptions];
  if (voiceByKey) return voiceByKey;

  // Default fallback
  return voiceOptions[DEFAULT_VOICE];
};

// Format duration in seconds to MM:SS format
export const formatDuration = (seconds: number): string => {
  const totalSeconds = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
};

async function renderCover(pdf: PDFDocumentProxy): Promise<Blob> {
  const firstPage = await pdf.getPage(1);
  const page = firstPage.getViewport({ scale: 1 });
  // Bound the canvas size even for oversized PDF pages.
  const scale = Math.min(2, 1500 / Math.max(page.width, page.height));
  const viewport = firstPage.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  await firstPage.render({ canvas, viewport }).promise;

  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("Could not generate the book cover"));
    }, "image/png");
  });
}

export async function parsePDFFile(file: File, coverImage?: File) {
  if (typeof window === "undefined") {
    throw new Error("parsePDFFile can only be called in a browser environment");
  }
  let loadingTask: PDFDocumentLoadingTask | undefined;
  try {
    const pdfjsLib = await import("pdfjs-dist");
    pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
      "pdfjs-dist/build/pdf.worker.min.mjs",
      import.meta.url,
    ).toString();

    loadingTask = pdfjsLib.getDocument({ data: await file.arrayBuffer() });
    const pdfDocument = await loadingTask.promise;

    const cover = coverImage ?? (await renderCover(pdfDocument));

    // Extract text from all pages
    let fullText = "";

    for (let pageNum = 1; pageNum <= pdfDocument.numPages; pageNum++) {
      const page = await pdfDocument.getPage(pageNum);
      const textContent = await page.getTextContent();
      const pageText = textContent.items
        .filter((item) => "str" in item)
        .map((item) => item.str)
        .join(" ");
      fullText += pageText + "\n";
    }

    return { content: splitIntoSegments(fullText), cover };
  } catch (error) {
    console.error("Error parsing PDF:", error);
    throw new Error(
      `Failed to parse PDF file: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    await loadingTask?.destroy();
  }
}
