// Binary upload state machine for `/ws/chat` (`file-start` JSON frame →
// `file-ack` → binary chunk(s) → `file-complete`). One [SocketUploadManager]
// per socket; it owns the single `pendingFile` buffer (the server holds one
// upload per socket at a time).
import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";

import { uploadToCloudinary } from "../../services/cloudinary.service.js";
import { detectAllowedType, contentTypeForMime } from "../../lib/media-types.js";
import { chatsStore } from "../../db/chats.store.js";
import type { ChatView } from "../../db/chats.store.js";
import { messagesStore } from "../../db/messages.store.js";
import { notifyNewMessage } from "../../utils/broadcast.js";
import { uploadFailureReason } from "./helpers.js";

/** Server-side cap for files sent over the WebSocket upload path.
 * Matches the limit used by the REST upload route; clients should cap lower. */
export const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

/** Parsed shape of a client's `file-start` frame (relevant fields). */
export interface FileStartFrame {
  name?: unknown;
  size?: unknown;
  mime?: unknown;
  replyTo?: string;
  caption?: string;
}

interface PendingFile {
  name: string;
  size: number;
  mime: string;
  replyTo: string | null;
  chunks: Buffer[];
  receivedBytes: number;
  caption: string | null;
}

export class SocketUploadManager {
  private pendingFile: PendingFile | null = null;

  constructor(
    private readonly deps: {
      fastify: FastifyInstance;
      socket: WebSocket;
      chatId: string;
      clerkUserId: string;
      /** Already membership-checked chat (the connection was admitted). */
      chat: ChatView;
    },
  ) {}

  /** Drops any in-flight buffer (used when the socket closes mid-upload). */
  abort(): void {
    this.pendingFile = null;
  }

  /** Handles a parsed `file-start` frame: validation + ack/rejection. */
  async handleFileStart(data: FileStartFrame): Promise<void> {
    const { socket, chatId, clerkUserId } = this.deps;

    // Only one upload per socket: a client that starts a second
    // upload while one is still buffering would silently orphan the
    // first one (and the old chunks), so reject it explicitly.
    if (this.pendingFile) {
      socket.send(
        JSON.stringify({
          type: "error",
          text: "Another upload is already in progress",
        }),
      );
      return;
    }

    // Read-only / muted / guest rooms: refuse before buffering any
    // chunks or touching Cloudinary. Fresh-state gate — same rationale
    // as the message path (mid-session permission changes must bind).
    const deniedReason = await chatsStore.sendMessageDeniedReasonLive(
      chatId,
      clerkUserId,
    );
    if (deniedReason) {
      socket.send(JSON.stringify({ type: "error", text: deniedReason }));
      return;
    }

    // Validate
    if (
      typeof data.name !== "string" ||
      typeof data.size !== "number" ||
      data.size <= 0 ||
      typeof data.mime !== "string"
    ) {
      socket.send(JSON.stringify({ type: "error", text: "Bad file metadata" }));
      return;
    }

    if (data.size > MAX_FILE_SIZE) {
      socket.send(
        JSON.stringify({
          type: "error",
          text: `File too large (max ${MAX_FILE_SIZE / 1024 / 1024} MB)`,
        }),
      );
      return;
    }

    this.pendingFile = {
      name: data.name,
      size: data.size,
      mime: data.mime,
      replyTo: data.replyTo ?? null,
      chunks: [],
      receivedBytes: 0,
      caption: data.caption || null,
    };

    console.log("File upload started:", {
      chatId,
      name: data.name,
      size: data.size,
      mime: data.mime,
    });

    socket.send(JSON.stringify({ type: "file-ack", status: "started" }));
  }

  /** Buffers one inbound binary chunk; completes the upload when done. */
  async handleBinaryChunk(raw: unknown): Promise<void> {
    const pendingFile = this.pendingFile;
    if (!pendingFile) {
      this.deps.socket.send(
        JSON.stringify({
          type: "error",
          text: "Unexpected binary data",
        }),
      );
      return;
    }
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);

    // Refuse to buffer more bytes than the client declared in file-start
    if (pendingFile.receivedBytes + chunk.length > pendingFile.size) {
      this.pendingFile = null;
      this.deps.socket.send(
        JSON.stringify({
          type: "error",
          text: "Received more bytes than declared",
        }),
      );
      return;
    }

    pendingFile.chunks.push(chunk);
    pendingFile.receivedBytes += chunk.length;

    // Optional: send progress back to this user only
    const progress = Math.round((pendingFile.receivedBytes / pendingFile.size) * 100);
    this.deps.socket.send(JSON.stringify({ type: "file-progress", progress }));

    if (pendingFile.receivedBytes >= pendingFile.size) {
      await this.#complete(pendingFile);
    }
  }

  async #complete(pendingFile: PendingFile): Promise<void> {
    const { fastify, socket, chatId, clerkUserId, chat } = this.deps;
    const fileName = pendingFile.name;
    const size = pendingFile.size;
    const mime = pendingFile.mime;
    try {
      const fullBuffer = Buffer.concat(pendingFile.chunks);

      // Safety check (in case client sent extra)
      if (fullBuffer.length > pendingFile.size) {
        throw new Error("Received more bytes than declared");
      }

      // Detect the real type from content bytes — never trust the
      // client-declared MIME. Same allowlist as the REST /upload route, so
      // arbitrary content (HTML/SVG/executables) can't be hosted through
      // either path.
      const mediaType = await detectAllowedType(fullBuffer);
      if (!mediaType) {
        socket.send(
          JSON.stringify({
            type: "error",
            text: "Upload failed: file type not allowed",
          }),
        );
        this.pendingFile = null;
        return;
      }
      const { url, public_id } = await uploadToCloudinary(fullBuffer, {
        folder: `chats/${chatId}`,
        public_id: `${Date.now()}-${pendingFile.name.replace(/[^a-z0-9]/gi, "-")}`,
        resource_type: mediaType.resourceType,
      });

      console.log("File uploaded:", { chatId, url, public_id });
      const message = await messagesStore.createMessage({
        content: url,
        chatId,
        clerkUserId,
        contentType: contentTypeForMime(mediaType.mime),
        fileName: pendingFile.name,
        mimeType: mediaType.mime,
        replyToMessageId: pendingFile.replyTo,
        fileSize: pendingFile.receivedBytes,
        cloudinaryPublicId: public_id,
        caption: pendingFile.caption,
      });
      await notifyNewMessage(fastify, chat, message, url, [], false);
      socket.send(
        JSON.stringify({
          type: "file-complete",
          messageId: message._id.toString(),
          url,
        }),
      );
      this.pendingFile = null;
    } catch (err: any) {
      this.pendingFile = null;
      console.error("File upload failed:", { chatId, fileName, size, mime }, err);
      socket.send(
        JSON.stringify({
          type: "error",
          text: `Upload failed: ${uploadFailureReason(
            err,
            "the upload could not be completed",
          )}`,
        }),
      );
    }
  }
}
