// src/schemas/user.schema.ts
import type { Types } from "mongoose";
import mongoose, { Document } from "mongoose";

export interface IUser extends Document {
  userId: string; // Clerk's user ID (e.g., "user_2abc123")
  email: string;
  username: string;
  profileImageUrl: string;
  friends: Types.ObjectId[];
  deviceToken: string; // FCM registration token (last device) — optional
  encPublicKey: string; // device RSA public key for the dictionary feature
  encPublicKeyVersion: number; // bumps on device re-registration
  createdAt: Date;
  updatedAt: Date;
}

const userSchema = new mongoose.Schema(
  {
    userId: {
      type: String,
      required: true,
      unique: true, // One-to-one with Clerk user
      index: true,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    username: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      minlength: 3,
      maxlength: 30,
      match: /^[a-zA-Z0-9_]+$/, // Alphanumeric + underscore
    },
    profileImageUrl: {
      type: String,
      default: "", // We'll fill this on creation
    },
    friends: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    // FCM token registered by the mobile app (single-device for the MVP;
    // swap for an array if multi-device support is wanted later).
    deviceToken: { type: String, default: "" },
    // Device RSA public key for the encrypted per-chat dictionary. The
    // private half lives only in device secure storage; the server never
    // sees it. `encPublicKeyVersion` bumps on device re-registration so
    // peers can detect a stale wrap.
    encPublicKey: { type: String, default: "" },
    encPublicKeyVersion: { type: Number, default: 0 },
    updatedAt: { type: Date, default: Date.now },
  },
  {
    timestamps: true,
  },
);
userSchema.pre("save", function () {
  this.updatedAt = new Date();
});

export const User = mongoose.model("User", userSchema);
