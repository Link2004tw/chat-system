import mongoose, { Schema, Types } from "mongoose";

export type JoinRequestStatus = "pending" | "approved" | "rejected";

export interface JoinRequestDocument {
  _id: Types.ObjectId;

  chat: Types.ObjectId; // Chat being requested
  user: Types.ObjectId; // User requesting access

  status: JoinRequestStatus;

  decidedAt?: Date;
  decidedBy?: Types.ObjectId; // Admin who approved/rejected

  createdAt: Date;
  updatedAt: Date;
}

const JoinRequestSchema = new Schema<JoinRequestDocument>(
  {
    chat: {
      type: Schema.Types.ObjectId,
      ref: "Chat",
      required: true,
      index: true,
    },

    user: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    status: {
      type: String,
      enum: ["pending", "approved", "rejected"],
      default: "pending",
      index: true,
    },

    decidedAt: {
      type: Date,
    },

    decidedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
    },
  },
  {
    timestamps: true,
  },
);
JoinRequestSchema.index(
  { chat: 1, user: 1 },
  {
    unique: true,
    partialFilterExpression: { status: "pending" },
  },
);
JoinRequestSchema.statics.hasPending = function (
  chatId: Types.ObjectId,
  userId: Types.ObjectId,
) {
  return this.exists({
    chat: chatId,
    user: userId,
    status: "pending",
  });
};
JoinRequestSchema.statics.createPending = function (
  chatId: Types.ObjectId,
  userId: Types.ObjectId,
) {
  return this.create({
    chat: chatId,
    user: userId,
    status: "pending",
  });
};
export const JoinRequest =
  mongoose.models.JoinRequest ||
  mongoose.model<JoinRequestDocument>("JoinRequest", JoinRequestSchema);
