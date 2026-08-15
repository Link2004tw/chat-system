// src/schemas/user.schema.ts
import type { Types } from "mongoose";
import mongoose, { Document } from "mongoose";

export interface IUser extends Document {
  userId: string; // Clerk's user ID (e.g., "user_2abc123")
  email: string;
  username: string;
  profileImageUrl: string;
  friends: Types.ObjectId[];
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
