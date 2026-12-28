"use client";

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

type VapiMessage =
  | { type: "status-update"; status: string; endedReason?: string }
  | {
      type: "transcript";
      role: string;
      transcriptType: string;
      transcript: string;
    };

function callEndMessage(reason: string) {
  if (reason.includes("assistant-did-not-receive-customer-audio")) {
    return "Vapi didn't receive microphone audio. Check the selected input, microphone permissions and connection, then try again.";
  }
  if (reason.includes("exceeded-max-duration")) {
    return "The voice session reached its time limit.";
  }
  return null;
}

function extractVapiErrorMessage(error: unknown, depth = 0): string {
  if (typeof error === "string") return error.trim();
  if (!error || typeof error !== "object" || depth >= 3) return "";

  // SDK errors can wrap the underlying provider message several levels deep.
  const nested = "error" in error ? error.error : undefined;
  const message = "message" in error ? error.message : undefined;
  return (
    (typeof nested === "object" && extractVapiErrorMessage(nested, depth + 1)) ||
    extractVapiErrorMessage(message, depth + 1) ||
    (typeof nested === "string" ? nested.trim() : "")
  );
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

  // Keep refs in sync with latest values for use in callbacks
  const [sessionLimit, setSessionLimit] = useState<number | null>(null);
  const maxDurationSeconds =
    sessionLimit ?? limits.maxDurationPerSession * SECONDS_PER_MINUTE;
  const maxDurationRef = useRef(maxDurationSeconds);
  const messagesRef = useLatestRef(messages);
  const bookId = book._id;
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
      appendTranscriptMessage(bookId, message).catch((error) => {
        console.error("Failed to persist transcript message:", error);
      });
    },
    [bookId],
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
    const elapsedSeconds = () =>
      startTimeRef.current === null
        ? 0
        : Math.floor((Date.now() - startTimeRef.current) / TIMER_INTERVAL_MS);

    const handlers = {
      "call-start": () => {
        if (startTimeRef.current !== null) return;
        isStoppingRef.current = false;
        setStatus("starting"); // AI speaks first, wait for it
        setCurrentMessage("");
        setCurrentUserMessage("");

        // Start duration timer
        startTimeRef.current = Date.now();
        setDuration(0);
        timerRef.current = setInterval(() => {
          if (startTimeRef.current) {
            const newDuration = elapsedSeconds();
            setDuration(newDuration);

            // Check duration limit
            if (newDuration >= maxDurationRef.current) {
              isStoppingRef.current = true;
              if (timerRef.current) {
                clearInterval(timerRef.current);
                timerRef.current = null;
              }
              setLimitError(callEndMessage("exceeded-max-duration"));
              getVapi().stop().catch(console.error);
            }
          }
        }, TIMER_INTERVAL_MS);
      },

      "call-end": () => {
        flushPendingTranscript();

        isStoppingRef.current = true;
        setStatus("idle");
        setCurrentMessage("");
        setCurrentUserMessage("");

        // Stop timer
        if (timerRef.current) {
          clearInterval(timerRef.current);
          timerRef.current = null;
        }

        // End session tracking
        if (sessionIdRef.current) {
          endVoiceSession(sessionIdRef.current, elapsedSeconds()).catch(
            (err) => console.error("Failed to end voice session:", err),
          );
          sessionIdRef.current = null;
        }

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

      message: (message: VapiMessage) => {
        if (message.type === "status-update" && message.status === "ended") {
          const detail = callEndMessage(message.endedReason ?? "");
          if (detail && !isStoppingRef.current) setLimitError(detail);
          return;
        }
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

      error: (error: unknown) => {
        console.error("Vapi error:", error);
        flushPendingTranscript();

        isStoppingRef.current = true;
        setStatus("idle");
        setCurrentMessage("");
        setCurrentUserMessage("");

        // Stop timer on error
        if (timerRef.current) {
          clearInterval(timerRef.current);
          timerRef.current = null;
        }

        // End session tracking on error
        if (sessionIdRef.current) {
          endVoiceSession(sessionIdRef.current, elapsedSeconds()).catch(
            (err) =>
              console.error("Failed to end voice session on error:", err),
          );
          sessionIdRef.current = null;
        }

        // Show user-friendly error message
        const rawMessage = extractVapiErrorMessage(error);
        const lower = rawMessage.toLowerCase();

        const detail = callEndMessage(lower);
        if (detail) {
          setLimitError(detail);
        } else if (
          lower.includes("wallet") ||
          lower.includes("credit") ||
          lower.includes("balance") ||
          lower.includes("purchase more credits") ||
          lower.includes("upgrade your plan")
        ) {
          setLimitError(
            "AI Voice service credits exhausted: Your Vapi Wallet Balance is 0. Please purchase more credits or upgrade your plan in your Vapi dashboard to continue voice sessions."
          );
        } else if (
          lower.includes("notallowederror") ||
          lower.includes("permission") ||
          lower.includes("microphone")
        ) {
          setLimitError(
            "Microphone permission was denied. Please allow microphone access in your browser to speak with your book."
          );
        } else if (
          lower.includes("timeout") ||
          lower.includes("silence")
        ) {
          setLimitError(
            "Session ended due to inactivity. Click the mic to start again.",
          );
        } else if (
          lower.includes("network") ||
          lower.includes("connection")
        ) {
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
      const finalDuration = elapsedSeconds();
      // Persist any pending partial messages before cleanup
      const pendingUser = currentUserMessageRef.current.trim();
      const pendingAssistant = currentMessageRef.current.trim();
      if (pendingUser) {
        persistTranscriptMessage({ role: "user", content: pendingUser });
      }
      if (pendingAssistant) {
        persistTranscriptMessage({ role: "assistant", content: pendingAssistant });
      }
      // End active session on unmount
      if (sessionId) {
        getVapi().stop().catch(console.error);
        endVoiceSession(sessionId, finalDuration).catch((err) =>
          console.error("Failed to end voice session on unmount:", err),
        );
        sessionIdRef.current = null;
      }
      // Cleanup handlers
      Object.entries(handlers).forEach(([event, handler]) => {
        getVapi().off(event as keyof typeof handlers, handler as () => void);
      });
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [
    appendMessageIfNew,
    currentMessageRef,
    currentUserMessageRef,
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

    setLimitError(null);
    setIsBillingError(false);
    setStatus("connecting");

    try {
      // Check session limits and create session record
      const result = await startVoiceSession(userId, book._id);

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

      // Use the same plan limit for Vapi, the local timer, and the display.
      if (!result.maxDurationMinutes || result.maxDurationMinutes <= 0) {
        throw new Error("Could not verify the voice session time limit.");
      }
      const limitSeconds = result.maxDurationMinutes * SECONDS_PER_MINUTE;
      maxDurationRef.current = limitSeconds;
      setSessionLimit(limitSeconds);
      isStoppingRef.current = false;

      const firstMessage = `Hey, good to meet you. Quick question before we dive in - have you actually read ${book.title} yet, or are we starting fresh?`;

      const call = await getVapi().start(ASSISTANT_ID, {
        maxDurationSeconds: limitSeconds,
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
      // Startup failures normally emit an error first, which closes the session.
      if (!call && sessionIdRef.current === result.sessionId) {
        throw new Error("Voice connection failed. Please try again.");
      }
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
          "AI Voice service credits exhausted: Your Vapi Wallet Balance is 0. Please add credits to your Vapi account to proceed with voice conversations."
        );
      } else if (
        lower.includes("notallowederror") ||
        lower.includes("permission") ||
        lower.includes("microphone")
      ) {
        setLimitError(
          "Microphone permission was denied. Please allow microphone access in your browser to speak with your book."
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
    getVapi().stop().catch(console.error);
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
  };
}

export default useVapi;
