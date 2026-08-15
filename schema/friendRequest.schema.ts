// src/models/FriendRequest.ts
import mongoose, { Schema, Document, Types } from "mongoose";

export enum FriendRequestStatus {
  PENDING = "pending",
  ACCEPTED = "accepted",
  DECLINED = "declined",
  CANCELLED = "cancelled",
}

export interface IFriendRequest extends Document {
  from: Types.ObjectId; // sender (who sent the request)
  to: Types.ObjectId; // receiver
  status: FriendRequestStatus;
  message?: string; // optional "Hey, let's chat!" note
  createdAt: Date;
  updatedAt: Date;
  respondedAt?: Date; // when accepted/declined
}

const friendRequestSchema = new Schema<IFriendRequest>(
  {
    from: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    to: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    status: {
      type: String,
      enum: Object.values(FriendRequestStatus),
      default: FriendRequestStatus.PENDING,
    },
    message: {
      type: String,
      trim: true,
      maxlength: 200,
    },
    respondedAt: Date,
  },
  {
    timestamps: true,
  },
);

// Prevent duplicate requests
friendRequestSchema.index({ from: 1, to: 1 }, { unique: true });

// Prevent requesting yourself
friendRequestSchema.pre("save", function () {
  if (this.from.equals(this.to)) {
    throw new Error("Cannot send friend request to yourself");
  }
});

export const FriendRequest = mongoose.model<IFriendRequest>(
  "FriendRequest",
  friendRequestSchema,
);
