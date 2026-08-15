import mongoose, { Types } from "mongoose";

export enum ParticipantType {
  Owner = "owner",
  Admin = "admin",
  Member = "member",
  Guest = "guest",
}
export interface IParticipant {
  user: Types.ObjectId;
  role: "owner" | "admin" | "member" | "guest";
  mutedUntil?: Date | null;
  lastReadMessage?: Types.ObjectId | null;
  lastReadAt?: Date | null;
}
export const participantSchema = new mongoose.Schema<IParticipant>({
  user: { type: Types.ObjectId, ref: "User", required: true },
  role: {
    type: String,
    enum: ["owner", "admin", "member", "guest"],
    default: "member",
  },

  mutedUntil: { type: Date, default: null },
  lastReadMessage: { type: Types.ObjectId, ref: "Message", default: null },
  lastReadAt: {
    type: Date,
    default: null,
  },
});

export const participant = mongoose.model("Participant", participantSchema);
