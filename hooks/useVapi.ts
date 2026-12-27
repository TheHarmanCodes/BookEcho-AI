"use client";

// Create hooks/useVapi.ts: the core hook. Initializes Vapi SDK, manages call lifecycle (idle, connecting, starting, listening, thinking, speaking), tracks messages array + currentMessage streaming, handles duration timer with maxDuration enforcement, session tracking via server actions

import { useState, useEffect, useRef, useCallback } from "react";
import Vapi from "@vapi-ai/web";
import { useAuth } from "@clerk/nextjs";

import { useSubscription } from "@/hooks/useSubscription";
import { ASSISTANT_ID, DEFAULT_VOICE, VOICE_SETTINGS } from "@/lib/constants";
import { getVoice } from "@/lib/utils";
import { IBook, Messages } from "@/types";
import {
  startVoiceSession,
  endVoiceSession,
} from "@/lib/actions/session.actions";
import { appendTranscriptMessage } from "@/lib/actions/transcript.actions";

export function useLatestRef<T>(value: T) {
  const ref = useRef(value);

  useEffect(() => {
    ref.current = value;
  }, [value]);

  return ref;
}

const VAPI_API_KEY = process.env.NEXT_PUBLIC_VAPI_API_KEY;
const TIMER_INTERVAL_MS = 1000;
const SECONDS_PER_MINUTE = 60;

function extractVapiErrorMessage(error: unknown): string {
  if (!error) return "";
  if (typeof error === "string") return error;
  if (typeof error === "object") {
    const err = error as Record<string, any>;
    const candidates = [
      err.error?.message?.message,
      err.error?.error?.message,
      err.error?.message,
      err.message?.message,
      err.message,
      err.error,
    ];
    for (const c of candidates) {
      if (typeof c === "string" && c.trim()) {
        return c.trim();
      }
    }
  }
  return "";
}

let vapi: InstanceType<typeof Vapi>;
function getVapi() {
  if (!vapi) {
    if (!VAPI_API_KEY) {
      throw new Error(
        "NEXT_PUBLIC_VAPI_API_KEY environment variable is not set",
      );
    }
    vapi = new Vapi(VAPI_API_KEY);
  }
  return vapi;
}

export type CallStatus =
  | "idle"
  | "connecting"
  | "starting"
  | "listening"
  | "thinking"
  | "speaking";

export function useVapi(book: IBook, initialMessages: Messages[] = []) {
  const { userId } = useAuth();
  const { limits } = useSubscription();

  const [status, setStatus] = useState<CallStatus>("idle");
  const [messages, setMessages] = useState<Messages[]>(() => initialMessages);
  const [currentMessage, setCurrentMessage] = useState("");
  const [currentUserMessage, setCurrentUserMessage] = useState("");
  const [duration, setDuration] = useState(0);
  const [limitError, setLimitError] = useState<string | null>(null);
  const [isBillingError, setIsBillingError] = useState(false);

  const timerRef = useRef<NodeJS.Timeout | null>(null);
  const startTimeRef = useRef<number | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const isStoppingRef = useRef(false);
  const isBookDeletedRef = useRef(false);
  const pendingDeletionSnapshotRef = useRef<{
    sessionId: string | null;
    duration: number;
    pendingUserMessage: string;
    pendingAssistantMessage: string;
  } | null>(null);

  // Keep refs in sync with latest values for use in callbacks
  const maxDurationSeconds = limits?.maxDurationPerSession
    ? limits.maxDurationPerSession * 60
    : 15 * 60;
  const maxDurationRef = useLatestRef(maxDurationSeconds);
  const messagesRef = useLatestRef(messages);
  const bookIdRef = useLatestRef(book._id);
  const durationRef = useLatestRef(duration);
  const currentMessageRef = useLatestRef(currentMessage);
  const currentUserMessageRef = useLatestRef(currentUserMessage);
  const voice = book.persona || DEFAULT_VOICE;

  const appendMessageIfNew = useCallback(
    (nextMessage: Messages) => {
      const normalizedContent = nextMessage.content.trim();
      if (!normalizedContent) {
        return false;
      }

      const lastMessage = messagesRef.current[messagesRef.current.length - 1];
      if (
        lastMessage?.role === nextMessage.role &&
        lastMessage?.content === normalizedContent
      ) {
        return false;
      }

      setMessages((prev) => [
        ...prev,
        { role: nextMessage.role, content: normalizedContent },
      ]);

      return true;
    },
    [messagesRef],
  );

  const persistTranscriptMessage = useCallback(
    (message: Messages) => {
      if (isBookDeletedRef.current) return;
      appendTranscriptMessage(bookIdRef.current, message).catch((error) => {
        console.error("Failed to persist transcript message:", error);
      });
    },
    [bookIdRef],
  );

  const flushPendingTranscript = useCallback(() => {
    const pendingUserMessage = currentUserMessageRef.current.trim();
    const pendingAssistantMessage = currentMessageRef.current.trim();

    currentUserMessageRef.current = "";
    currentMessageRef.current = "";
    setCurrentUserMessage("");
    setCurrentMessage("");

    const pendingMessages: Messages[] = [];

    if (pendingUserMessage) {
      pendingMessages.push({
        role: "user",
        content: pendingUserMessage,
      });
    }

    if (pendingAssistantMessage) {
      pendingMessages.push({
        role: "assistant",
        content: pendingAssistantMessage,
      });
    }

    pendingMessages.forEach((message) => {
      const wasAdded = appendMessageIfNew(message);
      if (wasAdded) {
        persistTranscriptMessage(message);
      }
    });
  }, [
    appendMessageIfNew,
    currentMessageRef,
    currentUserMessageRef,
    persistTranscriptMessage,
  ]);

  // Set up Vapi event listeners
  useEffect(() => {
    const handlers = {
      "call-start": () => {
        isStoppingRef.current = false;
        setStatus("starting"); // AI speaks first, wait for it
        setCurrentMessage("");
        setCurrentUserMessage("");

        // Start duration timer
        startTimeRef.current = Date.now();
        setDuration(0);
        timerRef.current = setInterval(() => {
          if (startTimeRef.current) {
            const newDuration = Math.floor(
              (Date.now() - startTimeRef.current) / TIMER_INTERVAL_MS,
            );
            setDuration(newDuration);

            // Check duration limit
            if (newDuration >= maxDurationRef.current) {
              getVapi().stop();
              if (timerRef.current) {
                clearInterval(timerRef.current);
                timerRef.current = null;
              }
              setIsBillingError(true);

              setLimitError(
                `Session time limit (${Math.floor(
                  maxDurationRef.current / SECONDS_PER_MINUTE,
                )} minutes) reached. Upgrade your plan for longer sessions.`,
              );
            }
          }
        }, TIMER_INTERVAL_MS);
      },

      "call-end": () => {
        if (!isBookDeletedRef.current) {
          flushPendingTranscript();
        }

        // Don't reset isStoppingRef here - delayed events may still fire
        setStatus("idle");
        setCurrentMessage("");
        setCurrentUserMessage("");

        // Stop timer
        if (timerRef.current) {
          clearInterval(timerRef.current);
          timerRef.current = null;
        }

        // End session tracking
        if (sessionIdRef.current && !isBookDeletedRef.current) {
          endVoiceSession(sessionIdRef.current, durationRef.current).catch(
            (err) => console.error("Failed to end voice session:", err),
          );
        }
        sessionIdRef.current = null;

        startTimeRef.current = null;
      },

      "speech-start": () => {
        if (!isStoppingRef.current) {
          setStatus("speaking");
        }
      },
      "speech-end": () => {
        if (!isStoppingRef.current) {
          // After AI finishes speaking, user can talk
          setStatus("listening");
        }
      },

      message: (message: {
        type: string;
        role: string;
        transcriptType: string;
        transcript: string;
      }) => {
        if (message.type !== "transcript") return;

        // User finished speaking → AI is thinking
        if (message.role === "user" && message.transcriptType === "final") {
          if (!isStoppingRef.current) {
            setStatus("thinking");
          }
          setCurrentUserMessage("");
        }

        // Partial user transcript → show real-time typing
        if (message.role === "user" && message.transcriptType === "partial") {
          setCurrentUserMessage(message.transcript);
          return;
        }

        // Partial AI transcript → show word-by-word
        if (
          message.role === "assistant" &&
          message.transcriptType === "partial"
        ) {
          setCurrentMessage(message.transcript);
          return;
        }

        // Final transcript → add to messages
        if (message.transcriptType === "final") {
          if (message.role === "assistant") setCurrentMessage("");
          if (message.role === "user") setCurrentUserMessage("");

          const nextMessage = {
            role: message.role,
            content: message.transcript,
          };
          const wasAdded = appendMessageIfNew(nextMessage);
          if (wasAdded) {
            persistTranscriptMessage(nextMessage);
          }
        }
      },

      error: (error: any) => {
        console.error("Vapi error:", error);
        if (!isBookDeletedRef.current) {
          flushPendingTranscript();
        }

        // Don't reset isStoppingRef here - delayed events may still fire
        setStatus("idle");
        setCurrentMessage("");
        setCurrentUserMessage("");

        // Stop timer on error
        if (timerRef.current) {
          clearInterval(timerRef.current);
          timerRef.current = null;
        }

        // End session tracking on error
        if (sessionIdRef.current && !isBookDeletedRef.current) {
          endVoiceSession(sessionIdRef.current, durationRef.current).catch(
            (err) =>
              console.error("Failed to end voice session on error:", err),
          );
        }
        sessionIdRef.current = null;

        // Show user-friendly error message
        const rawMessage = extractVapiErrorMessage(error);
        const lower = rawMessage.toLowerCase();

        if (
          lower.includes("wallet") ||
          lower.includes("credit") ||
          lower.includes("balance") ||
          lower.includes("purchase more credits") ||
          lower.includes("upgrade your plan")
        ) {
          setLimitError(
            "AI Voice service credits exhausted: Your Vapi Wallet Balance is 0. Please purchase more credits or upgrade your plan in your Vapi dashboard to continue voice sessions.",
          );
        } else if (
          lower.includes("notallowederror") ||
          lower.includes("permission") ||
          lower.includes("microphone")
        ) {
          setLimitError(
            "Microphone permission was denied. Please allow microphone access in your browser to speak with your book.",
          );
        } else if (lower.includes("timeout") || lower.includes("silence")) {
          setLimitError(
            "Session ended due to inactivity. Click the mic to start again.",
          );
        } else if (lower.includes("network") || lower.includes("connection")) {
          setLimitError(
            "Connection lost. Please check your internet and try again.",
          );
        } else if (rawMessage) {
          setLimitError(rawMessage);
        } else {
          setLimitError(
            "Session ended unexpectedly. Click the mic to start again.",
          );
        }

        startTimeRef.current = null;
      },
    };

    // Register all handlers
    Object.entries(handlers).forEach(([event, handler]) => {
      getVapi().on(event as keyof typeof handlers, handler as () => void);
    });

    return () => {
      const sessionId = sessionIdRef.current;
      const finalDuration = startTimeRef.current
        ? Math.floor((Date.now() - startTimeRef.current) / TIMER_INTERVAL_MS)
        : 0;

      // Skip persisting transcript/session records if the book is being deleted
      if (!isBookDeletedRef.current) {
        const pendingUser = currentUserMessageRef.current.trim();
        const pendingAssistant = currentMessageRef.current.trim();
        if (pendingUser) {
          appendTranscriptMessage(bookIdRef.current, {
            role: "user",
            content: pendingUser,
          }).catch((err) =>
            console.error("Failed to persist user message on unmount:", err),
          );
        }
        if (pendingAssistant) {
          appendTranscriptMessage(bookIdRef.current, {
            role: "assistant",
            content: pendingAssistant,
          }).catch((err) =>
            console.error(
              "Failed to persist assistant message on unmount:",
              err,
            ),
          );
        }
        if (sessionId) {
          getVapi().stop();
          endVoiceSession(sessionId, finalDuration).catch((err) =>
            console.error("Failed to end voice session on unmount:", err),
          );
        }
      } else if (sessionId) {
        getVapi().stop();
      }
      sessionIdRef.current = null;

      // Cleanup handlers
      Object.entries(handlers).forEach(([event, handler]) => {
        getVapi().off(event as keyof typeof handlers, handler as () => void);
      });
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [
    appendMessageIfNew,
    bookIdRef,
    currentMessageRef,
    currentUserMessageRef,
    durationRef,
    flushPendingTranscript,
    maxDurationRef,
    messagesRef,
    persistTranscriptMessage,
  ]);

  const start = useCallback(async () => {
    if (!userId) {
      setLimitError("Please sign in to start a voice session.");
      return;
    }

    // Starting a fresh session means any prior deletion attempt was cancelled/aborted
    isBookDeletedRef.current = false;
    pendingDeletionSnapshotRef.current = null;
    setLimitError(null);
    setIsBillingError(false);
    setStatus("connecting");

    try {
      // Check session limits and create session record
      const result = await startVoiceSession(userId, book._id);
      if (isBookDeletedRef.current) {
        if (result.success && result.sessionId) {
          endVoiceSession(result.sessionId, 0).catch((endErr) =>
            console.error(
              "Failed to end voice session after deletion started:",
              endErr,
            ),
          );
        }
        return;
      }
      if (!result.success) {
        setLimitError(
          result.error || "Session limit reached. Please upgrade your plan.",
        );
        setIsBillingError(!!result.isBillingError);
        setStatus("idle");
        return;
      }

      sessionIdRef.current = result.sessionId || null;
      if (!sessionIdRef.current) {
        console.warn("Voice session started without session tracking ID");
      }

      // Note: Server-returned maxDurationMinutes is informational only
      // The actual limit is enforced by useLatestRef(limits.maxSessionMinutes * 60)

      const firstMessage = `Hey, good to meet you. Quick question before we dive in - have you actually read ${book.title} yet, or are we starting fresh?`;

      await getVapi().start(ASSISTANT_ID, {
        firstMessage,
        variableValues: {
          title: book.title,
          author: book.author,
          bookId: book._id,
        },
        voice: {
          provider: "11labs" as const,
          voiceId: getVoice(voice).id,
          model: "eleven_turbo_v2_5" as const,
          stability: VOICE_SETTINGS.stability,
          similarityBoost: VOICE_SETTINGS.similarityBoost,
          style: VOICE_SETTINGS.style,
          useSpeakerBoost: VOICE_SETTINGS.useSpeakerBoost,
        },
      });
    } catch (err) {
      console.error("Failed to start call:", err);
      if (sessionIdRef.current) {
        endVoiceSession(sessionIdRef.current, 0).catch((endErr) => {
          console.error(
            "Failed to rollback voice session after start failure:",
            endErr,
          );
        });
        sessionIdRef.current = null;
      }
      setStatus("idle");
      const rawMessage = extractVapiErrorMessage(err);
      const lower = rawMessage.toLowerCase();
      if (
        lower.includes("wallet") ||
        lower.includes("credit") ||
        lower.includes("balance") ||
        lower.includes("purchase more credits") ||
        lower.includes("upgrade your plan")
      ) {
        setLimitError(
          "AI Voice service credits exhausted: Your Vapi Wallet Balance is 0. Please add credits to your Vapi account to proceed with voice conversations.",
        );
      } else if (
        lower.includes("notallowederror") ||
        lower.includes("permission") ||
        lower.includes("microphone")
      ) {
        setLimitError(
          "Microphone permission was denied. Please allow microphone access in your browser to speak with your book.",
        );
      } else if (rawMessage) {
        setLimitError(rawMessage);
      } else {
        setLimitError("Failed to start voice session. Please try again.");
      }
    }
  }, [book._id, book.title, book.author, voice, userId]);

  const stop = useCallback(() => {
    isStoppingRef.current = true;
    flushPendingTranscript();
    getVapi().stop();
  }, [flushPendingTranscript]);

  const clearError = useCallback(() => {
    setLimitError(null);
    setIsBillingError(false);
  }, []);

  const clearTranscript = useCallback(() => {
    setMessages([]);
    setCurrentMessage("");
    setCurrentUserMessage("");
  }, []);

  /**
   * Stops any active voice call and temporarily pauses transcript/session persistence
   * while `deleteBook` is in flight. Captures a snapshot so a failed deletion can be
   * cleanly rolled back via `cancelBookDeletion`.
   */
  const prepareForBookDeletion = useCallback(() => {
    const elapsedDuration = startTimeRef.current
      ? Math.floor((Date.now() - startTimeRef.current) / TIMER_INTERVAL_MS)
      : durationRef.current;

    pendingDeletionSnapshotRef.current = {
      sessionId: sessionIdRef.current,
      duration: elapsedDuration,
      pendingUserMessage: currentUserMessageRef.current.trim(),
      pendingAssistantMessage: currentMessageRef.current.trim(),
    };

    isBookDeletedRef.current = true;
    isStoppingRef.current = true;
    currentUserMessageRef.current = "";
    currentMessageRef.current = "";
    sessionIdRef.current = null;
    startTimeRef.current = null;
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    try {
      vapi?.stop();
    } catch {
      // Ignore if Vapi was never initialized
    }
    setStatus("idle");
  }, [currentMessageRef, currentUserMessageRef, durationRef]);

  /**
   * Reverts `prepareForBookDeletion` when `deleteBook` fails:
   * re-enables persistence, flushes any captured partial transcript messages,
   * and finalizes the stopped voice session so it isn't left dangling.
   */
  const cancelBookDeletion = useCallback(() => {
    isBookDeletedRef.current = false;
    const snapshot = pendingDeletionSnapshotRef.current;
    pendingDeletionSnapshotRef.current = null;

    if (!snapshot) return;

    if (snapshot.pendingUserMessage) {
      const userMessage: Messages = {
        role: "user",
        content: snapshot.pendingUserMessage,
      };
      if (appendMessageIfNew(userMessage)) {
        persistTranscriptMessage(userMessage);
      }
    }

    if (snapshot.pendingAssistantMessage) {
      const assistantMessage: Messages = {
        role: "assistant",
        content: snapshot.pendingAssistantMessage,
      };
      if (appendMessageIfNew(assistantMessage)) {
        persistTranscriptMessage(assistantMessage);
      }
    }

    if (snapshot.sessionId) {
      endVoiceSession(snapshot.sessionId, snapshot.duration).catch((err) =>
        console.error(
          "Failed to end voice session after failed book deletion:",
          err,
        ),
      );
    }
  }, [appendMessageIfNew, persistTranscriptMessage]);

  /**
   * Commits book deletion state once the server confirms removal, discarding
   * the rollback snapshot and keeping unmount persistence suppressed.
   */
  const completeBookDeletion = useCallback(() => {
    pendingDeletionSnapshotRef.current = null;
    isBookDeletedRef.current = true;
  }, []);

  const isActive =
    status === "starting" ||
    status === "listening" ||
    status === "thinking" ||
    status === "speaking";

  return {
    status,
    isActive,
    messages,
    currentMessage,
    currentUserMessage,
    duration,
    start,
    stop,
    limitError,
    isBillingError,
    maxDurationSeconds,
    clearError,
    clearTranscript,
    prepareForBookDeletion,
    cancelBookDeletion,
    completeBookDeletion,
  };
}

export default useVapi;
