"use client";

import { useState } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { ImageIcon, Upload } from "lucide-react";
import { useForm } from "react-hook-form";

import LoadingOverlay from "@/components/LoadingOverlay";
import { Button } from "@/components/ui/button";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { ACCEPTED_IMAGE_TYPES, ACCEPTED_PDF_TYPES } from "@/lib/constants";
import type { BookUploadFormValues } from "@/types";
import { UploadSchema } from "@/lib/zod";
import FileUploader from "./FileUploader";
import VoiceSelector from "./VoiceSelector";
import { toast } from "sonner";
import { useAuth } from "@clerk/nextjs";
import {
  checkBookExists,
  createBook,
  discardBookUploads,
  saveBookSegments,
} from "@/lib/actions/book.actions";
import { useRouter } from "next/navigation";
import { parsePDFFile } from "@/lib/utils";
import { upload } from "@vercel/blob/client";
import { SparklesText } from "./ui/sparkels-text";

const UploadForm = () => {
  const [isSubmitting, setIsSubmitting] = useState(false);
  const { userId } = useAuth();
  const router = useRouter();

  const form = useForm<BookUploadFormValues>({
    resolver: zodResolver(UploadSchema),
    defaultValues: {
      title: "",
      author: "",
      persona: "",
      pdfFile: undefined,
      coverImage: undefined,
    },
  });

  const onSubmit = async (data: BookUploadFormValues) => {
    if (!userId) {
      return toast.error("Please login to upload books");
    }

    setIsSubmitting(true);

    const pendingUploads: string[] = [];

    try {
      const existsCheck = await checkBookExists(data.title);
      if (existsCheck?.exists && existsCheck.book) {
        toast.info("Book with same title already exists.");
        form.reset();
        router.push("/");
        return;
      }

      if (!existsCheck.uploadPrefix) {
        toast.error("Unable to verify your library. Please try again.");
        return;
      }

      const { uploadPrefix } = existsCheck;
      const pdfFile = data.pdfFile;

      const { content, cover: image } = await parsePDFFile(
        pdfFile,
        data.coverImage,
      );

      if (!content.length) {
        toast.error(
          "Failed to parse PDF. Please try again with a different file.",
        );
        return;
      }

      const uploadOptions = {
        access: "public",
        handleUploadUrl: "/api/upload",
      } as const;
      const pdf = await upload(`${uploadPrefix}book.pdf`, pdfFile, {
        ...uploadOptions,
        contentType: "application/pdf",
      });
      pendingUploads.push(pdf.pathname);

      const extension = image.type.split("/")[1].replace("jpeg", "jpg");
      const cover = await upload(`${uploadPrefix}cover.${extension}`, image, {
        ...uploadOptions,
        contentType: image.type,
      });
      pendingUploads.push(cover.pathname);

      const book = await createBook({
        clerkId: userId,
        title: data.title,
        author: data.author,
        persona: data.persona,
        fileURL: pdf.url,
        fileBlobKey: pdf.pathname,
        coverURL: cover.url,
        coverBlobKey: cover.pathname,
        fileSize: pdfFile.size,
      });

      if (!book.success) {
        toast.error((book.error as string) || "Failed to create book");
        if (book.isBillingError) {
          router.push("/subscriptions");
        }
        return;
      }

      if (book.alreadyExists) {
        toast.info("Book with same title already exists.");
        form.reset();
        router.push(`/books/${book.data.slug}`);
        return;
      }

      const segment = await saveBookSegments(book.data._id, userId, content);

      if (!segment?.success) {
        toast.error("Failed to save book segments");
        return;
      }
      pendingUploads.length = 0;
      form.reset();
      router.push("/");
    } catch (err) {
      console.error(err);
      toast.error("Failed to upload book. Please try again later.");
    } finally {
      if (pendingUploads.length) {
        await discardBookUploads(pendingUploads).catch(console.error);
      }
      setIsSubmitting(false);
    }
  };

  return (
    <>
      {isSubmitting && <LoadingOverlay />}

      <div className="new-book-wrapper">
        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-8">
            {/* PDF file uploader */}
            <FileUploader
              control={form.control}
              name="pdfFile"
              label="Book PDF File"
              acceptTypes={ACCEPTED_PDF_TYPES}
              icon={Upload}
              placeholder="Click to upload PDF"
              hint="PDF file (max 50MB)"
              disabled={isSubmitting}
            />

            {/* Cover Image Field Optional */}
            <FileUploader
              control={form.control}
              name="coverImage"
              label="Cover Image (Optional)"
              acceptTypes={ACCEPTED_IMAGE_TYPES}
              icon={ImageIcon}
              placeholder="Click to upload cover image"
              hint="Leave empty to auto-generate from PDF"
              disabled={isSubmitting}
            />

            {/* book title input field */}
            <FormField
              control={form.control}
              name="title"
              render={({ field }) => (
                <FormItem>
                  <FormLabel className="form-label">Title</FormLabel>
                  <FormControl>
                    <Input
                      {...field}
                      className="form-input h-12 md:h-14 border border-(--border-subtle) shadow-soft-sm"
                      placeholder="ex: Rich Dad Poor Dad"
                      disabled={isSubmitting}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            {/* Book Author input field */}
            <FormField
              control={form.control}
              name="author"
              render={({ field }) => (
                <FormItem>
                  <FormLabel className="form-label">Author Name</FormLabel>
                  <FormControl>
                    <Input
                      {...field}
                      className="form-input h-12 md:h-14 border border-(--border-subtle) shadow-soft-sm"
                      placeholder="ex: Robert Kiyosaki"
                      disabled={isSubmitting}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            {/* Voice Selection Radio choice */}
            <FormField
              control={form.control}
              name="persona"
              render={({ field }) => (
                <FormItem>
                  <FormLabel className="form-label">
                    Choose Assistant Voice
                  </FormLabel>
                  <FormControl>
                    <VoiceSelector
                      value={field.value}
                      onChange={field.onChange}
                      disabled={isSubmitting}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <Button type="submit" className="form-btn" disabled={isSubmitting}>
              <SparklesText text="Begin Synthesis" />
            </Button>
          </form>
        </Form>
      </div>
    </>
  );
};

export default UploadForm;
