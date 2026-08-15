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
