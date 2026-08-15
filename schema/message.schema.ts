// src/models/Message.ts
import mongoose from "mongoose";

const messageSchema = new mongoose.Schema({
  content: { type: String, required: true },
  iv: {
    type: String, // base64
  },

  authTag: {
    type: String, // base64
  },

  encryptionVersion: {
    type: Number,
    default: 1,
  },
  author: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  chat: { type: mongoose.Schema.Types.ObjectId, ref: "Chat", required: true },
  createdAt: { type: Date, default: Date.now },
  isEdited: { type: Boolean, default: false },
  editedAt: { type: Date },
  isDeleted: { type: Boolean, default: false },
  deletedAt: { type: Date },
  contentType: {
    type: String,
    enum: ["text", "image", "file", "video", "system"],
    default: "text",
  },
  event: {
    type: String,
    enum: ["join", "leave", "kick", "invite", "room-update"],
  },
  replyTo: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Message",
    default: null, // null means it's not a reply
  },
  fileName: {
    type: String,
    trim: true,
    // required only when contentType !== "text"
    required: [
      function (this: any) {
        return this.contentType !== "text" && this.contentType !== "system";
      },
      "fileName is required for non-text messages",
    ],
  },
  mimeType: {
    type: String,
    // required for files/images/videos
    required: [
      function (this: any) {
        return this.contentType !== "text" && this.contentType !== "system";
      },
      "mimeType is required for non-text messages",
    ],
  },

  fileSize: {
    type: Number, // in bytes
    min: 0,
    required: [
      function (this: any) {
        return this.contentType !== "text" && this.contentType !== "system";
      },
      "fileSize is required for non-text messages",
    ],
  },
  // Optional: store Cloudinary public_id if you plan to delete/replace files later
  cloudinaryPublicId: {
    type: String,
    sparse: true, // only exists for cloudinary-hosted files
  },
  caption: {
    type: String,
    trim: true,
    default: null, // optional, can be empty
  },
});

// Index for fast querying by chat + time
messageSchema.index({ chat: 1, createdAt: -1 });
messageSchema.index({ replyTo: 1 });
// - Find messages in a chat that are replies (combined with chat)
messageSchema.index({ chat: 1, replyTo: 1 });
messageSchema.index({ contentType: 1, chat: 1 });

messageSchema.set("toJSON", {
  transform(_doc, ret) {
    delete ret.iv;
    delete ret.authTag;
    return ret;
  },
});

export const Message = mongoose.model("Message", messageSchema);
