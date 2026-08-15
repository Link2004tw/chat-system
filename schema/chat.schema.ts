// src/models/Chat.ts
import mongoose, { Document, Types } from "mongoose";
import { participantSchema, type IParticipant } from "./participants.schema.js";

export interface IChat extends Document {
  name: string;
  createdAt: Date;
  participants: IParticipant[];
  createdBy: Types.ObjectId;
  access: "direct" | "private" | "public" | "protected";
  inviteCode?: string;
  dmKey?: string;
  updatedAt: Date;
  lastMessage?: Types.ObjectId | null;
  lastMessageAt?: Date | null;
  canSendMessages: "everyone" | "admins";
  dictionary?: IDictionary;
  dictionaryWraps?: IDictionaryWrap[];
}

export interface IDictionary {
  // AES-256-GCM ciphertext of the canonical entries JSON: [{code, meaning}].
  // Version bumps on every save so clients can detect stale caches.
  ciphertext: string;
  iv: string;
  authTag: string;
  version: number;
}

export interface IDictionaryWrap {
  // The per-chat AES key, wrapped to this member's device public key via
  // X25519 (ephemeral) + AES-GCM. The server stores it opaque — only the
  // member can unwrap using their device private key and the ephemeral
  // public key `wrapPub` we recorded here.
  user: Types.ObjectId;
  deviceKeyVersion: number;
  encKey: string;
  iv: string;
  authTag: string;
  wrapPub: string;
}

const chatSchema = new mongoose.Schema<IChat>({
  name: { type: String, trim: true }, // e.g., "General", "TypeScript Help"
  createdAt: { type: Date, default: Date.now },
  participants: {
    type: [participantSchema],
    default: [],
  },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  access: {
    type: String,
    enum: ["direct", "private", "public", "protected"],
    default: "public",
  },
  inviteCode: {
    type: String,
    index: true,
    sparse: true,
  },
  dmKey: {
    type: String,
    unique: true,
    sparse: true,
  },
  updatedAt: { type: Date, default: Date.now },
  // src/models/Chat.ts
  lastMessage: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Message",
    default: null,
  },
  lastMessageAt: {
    type: Date,
    default: null,
  },
  canSendMessages: {
    type: String,
    enum: ["everyone", "admins"],
    default: "everyone",
  },
  // Encrypted per-chat dictionary (private code-word layer). Opaque to the
  // server: ciphertext is AES-256-GCM under a per-chat key that is itself
  // RSA-OAEP wrapped per-member in `dictionaryWraps`.
  dictionary: {
    type: new mongoose.Schema<IDictionary>(
      {
        ciphertext: { type: String, default: "" },
        iv: { type: String, default: "" },
        authTag: { type: String, default: "" },
        version: { type: Number, default: 0 },
      },
      { _id: false },
    ),
    default: undefined,
  },
  dictionaryWraps: {
    type: [
      new mongoose.Schema<IDictionaryWrap>(
        {
          user: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
          deviceKeyVersion: { type: Number, default: 0 },
          encKey: { type: String, default: "" },
          iv: { type: String, default: "" },
          authTag: { type: String, default: "" },
          wrapPub: { type: String, default: "" },
        },
        { _id: false },
      ),
    ],
    default: undefined,
  },
});

chatSchema.pre("validate", function () {
  if (this.access !== "direct") {
    delete this.dmKey;
    return;
  }

  if (!this.participants || this.participants.length !== 2) {
    throw new Error("Direct chats must have exactly 2 participants");
  }

  const userIds = this.participants.map((p) => p.user.toString()).sort();

  this.dmKey = userIds.join("_");
});

chatSchema.index({ "participants.user": 1 });
chatSchema.index({ updatedAt: -1 });
// Public room discovery
chatSchema.index({ access: 1, createdAt: -1 });

// Invite links
//chatSchema.index({ inviteCode: 1 });

// Optional
chatSchema.index({ name: "text" });
chatSchema.index({ createdBy: 1 });

export const Chat = mongoose.model("Chat", chatSchema);
