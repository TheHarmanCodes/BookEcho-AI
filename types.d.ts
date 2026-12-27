import { Document, Types } from "mongoose";
import { ReactNode } from "react";
import { Control, FieldPath, FieldValues } from "react-hook-form";
import { LucideIcon } from "lucide-react";
import z from "zod";
import { UploadSchema } from "@/lib/zod";
import { PlanType } from "@/lib/subscription-constants";

// DATABASE MODELS
export interface IBook extends Document {
  _id: string;
  clerkId: string;
  title: string;
  slug: string;
  author: string;
  persona?: string;
  fileURL: string;
  fileBlobKey: string;
  coverURL: string;
  coverBlobKey?: string;
  fileSize: number;
  totalSegments: number;
  isDeleting?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface IBookSegment extends Document {
  clerkId: string;
  bookId: Types.ObjectId;
  content: string;
  segmentIndex: number;
  pageNumber?: number;
  wordCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface IVoiceSession extends Document {
  _id: string;
  clerkId: string;
  bookId?: Types.ObjectId;
  startedAt: Date;
  endedAt?: Date;
  durationSeconds: number;
  billingPeriodStart: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface ITranscriptHistory extends Document {
  _id: string;
  clerkId: string;
  bookId: Types.ObjectId;
  messages: Messages[];
  createdAt: Date;
  updatedAt: Date;
}

// FORM & INPUT TYPES
export type BookUploadFormValues = z.infer<typeof UploadSchema>;

export interface CreateBook {
  clerkId: string;
  title: string;
  author: string;
  persona?: string;
  fileURL: string;
  fileBlobKey: string;
  coverURL?: string;
  coverBlobKey?: string;
  fileSize: number;
}

export interface TextSegment {
  text: string;
  segmentIndex: number;
  pageNumber?: number;
  wordCount: number;
}

export interface BookCardProps {
  bookId: string;
  title: string;
  author: string;
  coverURL: string;
  slug: string;
}

export interface Messages {
  role: string;
  content: string;
}

export interface ShadowBoxProps {
  children: ReactNode;
  className?: string;
}

export interface VoiceSelectorProps {
  disabled?: boolean;
  className?: string;
  value?: string;
  onChange: (voiceId: string) => void;
}

export interface InputFieldProps<T extends FieldValues> {
  control: Control<T>;
  name: FieldPath<T>;
  label: string;
  placeholder?: string;
  disabled?: boolean;
}

export interface FileUploadFieldProps<T extends FieldValues> {
  control: Control<T>;
  name: FieldPath<T>;
  label: string;
  acceptTypes: string[];
  disabled?: boolean;
  icon: LucideIcon;
  placeholder: string;
  hint: string;
}

export type FileDropzoneProps = {
  id: string;
  label: string;
  placeholder: string;
  hint: string;
  accept: string;
  icon: typeof Upload;
  file?: File;
  error?: string;
  onFileChange: (file?: File) => void;
};

export const voiceGroupLabels = {
  male: "Male Voices",
  female: "Female Voices",
} as const;

export const submitButtonStyle = {
  backgroundColor: "#663820",
  color: "#fff",
  fontFamily: '"IBM Plex Serif", serif',
} as const;

export interface SessionCheckResult {
  allowed: boolean;
  currentCount: number;
  limit: number;
  plan: PlanType;
  maxDurationMinutes: number;
  error?: string;
}

export interface StartSessionResult {
  success: boolean;
  sessionId?: string;
  maxDurationMinutes?: number;
  error?: string;
  isBillingError?: boolean;
}

export interface EndSessionResult {
  success: boolean;
  error?: string;
}

export interface TranscriptHistoryResult {
  success: boolean;
  messages: Messages[];
  error?: string;
}

export interface TranscriptMutationResult {
  success: boolean;
  error?: string;
  persisted?: boolean;
}

export interface DeleteBookResult {
  success: boolean;
  data?: {
    deletedBookId: string;
    slug: string;
    warning?: string;
  };
  error?: string;
}

export interface DeleteBookDialogProps {
  bookId: string;
  bookTitle: string;
  /** Optional route to navigate to after a successful deletion (e.g. "/"). */
  redirectTo?: string;
  /** Optional hook executed right before the delete request (e.g. stop active voice calls). */
  onBeforeDelete?: () => void;
  /** Optional hook executed when the delete request fails so callers can restore state. */
  onDeleteError?: () => void;
  /** Optional callback executed after the book is successfully deleted. */
  onDeleted?: () => void;
  /** Render variant for the trigger button ("icon" for book cards, "button" for detail headers). */
  triggerVariant?: "icon" | "button";
  /** Optional extra classes applied to the trigger button. */
  triggerClassName?: string;
}
