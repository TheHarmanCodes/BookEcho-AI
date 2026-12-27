"use client";

import { useState, type MouseEvent } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { deleteBook } from "@/lib/actions/book.actions";
import { cn } from "@/lib/utils";
import type { DeleteBookDialogProps } from "@/types";

/**
 * Reusable confirmation dialog for permanently deleting a book along with its
 * MongoDB records (segments, chat transcript) and unreferenced Vercel Blob files.
 * Billing voice session records are detached from the book so monthly usage limits stay accurate.
 */
const DeleteBookDialog = ({
  bookId,
  bookTitle,
  redirectTo,
  onBeforeDelete,
  onDeleteError,
  onDeleted,
  triggerVariant = "button",
  triggerClassName,
}: DeleteBookDialogProps) => {
  const [open, setOpen] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const router = useRouter();

  /**
   * Prevents closing the dialog via Escape or backdrop click while a deletion request
   * is actively running on the server.
   */
  const handleOpenChange = (nextOpen: boolean) => {
    if (isDeleting) return;
    setOpen(nextOpen);
  };

  /**
   * Confirms and executes full book deletion.
   * Calls `event.preventDefault()` so the dialog remains visible with a loading indicator
   * until the server action completes (or stays open for retry on failure).
   */
  const handleConfirmDelete = async (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    if (isDeleting) return;

    setIsDeleting(true);

    try {
      // Allow callers (e.g. VapiControls) to stop active voice sessions before removal
      onBeforeDelete?.();

      const result = await deleteBook(bookId);

      if (!result.success) {
        onDeleteError?.();
        toast.error(result.error || "Failed to delete book. Please try again.");
        return;
      }

      if (result.data?.warning) {
        toast.warning(result.data.warning);
      } else {
        toast.success(`"${bookTitle}" has been permanently deleted.`);
      }

      setOpen(false);
      onDeleted?.();

      if (redirectTo) {
        router.push(redirectTo);
      }
      router.refresh();
    } catch (error) {
      console.error("Failed to delete book:", error);
      onDeleteError?.();
      toast.error("Failed to delete book. Please try again.");
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={handleOpenChange}>
      <AlertDialogTrigger asChild>
        {triggerVariant === "icon" ? (
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            aria-label={`Delete ${bookTitle}`}
            title={`Delete ${bookTitle}`}
            className={cn(
              "rounded-full bg-white/95 text-[#3d485e] border border-black/10 shadow-sm hover:bg-red-50 hover:text-red-600 hover:border-red-200 cursor-pointer",
              triggerClassName,
            )}
          >
            <Trash2 className="size-4" aria-hidden="true" />
          </Button>
        ) : (
          <Button
            type="button"
            variant="destructive"
            size="sm"
            className={cn(
              "bg-red-50 text-red-700 border border-red-200 hover:bg-red-100 hover:text-red-800 cursor-pointer",
              triggerClassName,
            )}
          >
            <Trash2 className="size-4" aria-hidden="true" />
            Delete Book
          </Button>
        )}
      </AlertDialogTrigger>

      <AlertDialogContent className="bg-white border border-black/10 shadow-lg sm:max-w-md">
        <AlertDialogHeader>
          <AlertDialogMedia className="bg-red-50 text-red-600">
            <Trash2 className="size-5" aria-hidden="true" />
          </AlertDialogMedia>
          <AlertDialogTitle className="font-serif text-xl font-semibold text-[#212a3b]">
            Delete this book?
          </AlertDialogTitle>
          <AlertDialogDescription className="text-[#3d485e] leading-relaxed">
            This will permanently delete{" "}
            <span className="font-semibold text-[#212a3b]">{bookTitle}</span>{" "}
            along with its uploaded PDF, cover image, indexed search data, and
            chat transcript history. Monthly voice session usage counts are
            preserved. This action cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>

        <AlertDialogFooter className="bg-[#f8f4e9]/70 border-t border-black/10">
          <AlertDialogCancel
            disabled={isDeleting}
            className="bg-white border-black/15 text-[#212a3b] hover:bg-[#f3e4c7]/60 cursor-pointer"
          >
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            onClick={handleConfirmDelete}
            disabled={isDeleting}
            variant="destructive"
            className="bg-red-600 text-white hover:bg-red-700 focus-visible:ring-red-500/40 cursor-pointer"
          >
            {isDeleting ? (
              <>
                <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                Deleting...
              </>
            ) : (
              <>
                <Trash2 className="size-4" aria-hidden="true" />
                Delete Book
              </>
            )}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

export default DeleteBookDialog;
