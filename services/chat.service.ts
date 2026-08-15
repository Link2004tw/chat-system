// src/services/chat.service.ts
import { Message } from "../schema/message.schema.js";
import { getOrCreateUserById } from "./user.service.js";
import { Types } from "mongoose";
import { Chat, type IChat } from "../schema/chat.schema.js";
import type { IParticipant } from "../schema/participants.schema.js";
import { User } from "../schema/user.schema.js";

export class ChatService {
  constructor() {}

  // -------------------------
  // Get all chats a user is in
  // -------------------------
  async getUserChats(clerkUserId: string) {
    const user = await getOrCreateUserById(clerkUserId);

    const chats = await Chat.find({ "participants.user": user._id })
      .populate({
        path: "participants.user",
        select: "username profileImageUrl",
      })
      .sort({ createdAt: -1 })
      .lean();

    return chats;
  }

  // -------------------------
  // Create a new group chat
  // -------------------------
  async createGroupChat(
    id: string,
    name: string,
    participantIds: string[] = [],
    access: "public" | "private" | "protected" = "public",
    canSendMessages: "everyone" | "admins" = "everyone",
  ) {
    const allIds = [id, ...participantIds];
    const uniqueIds = [...new Set(allIds)];

    const users = await Promise.all(uniqueIds.map((id) => User.findById(id)));

    // Map to participant objects with roles
    const participants: IParticipant[] = users.map((user) => ({
      user: user._id,
      role: user._id.toString() === id ? "owner" : "member", // creator is owner
      mutedUntil: null,
    }));

    const chat = await Chat.create({
      name: name.trim(),
      participants,
      access: access,
      createdBy: new Types.ObjectId(
        users.find((u) => u._id.toString() === id)?._id,
      ),
      canSendMessages,
    });

    return await chat.populate({
      path: "participants.user",
      select: "username profileImageUrl",
    });
  }

  // -------------------------
  // Get chat by name
  // -------------------------
  async getChatByName(name: string) {
    const chat = await Chat.findOne({ name })
      .populate({
        path: "participants.user",
        select: "username profileImageUrl",
      })
      .lean();

    return chat;
  }

  // -------------------------
  // Get chat messages with pagination
  // -------------------------
  async getChatMessages(chatId: string, limit = 50, before?: string) {
    const query: any = { chat: chatId };
    if (before) query.createdAt = { $lt: new Date(before) };

    const messages = await Message.find(query)
      .sort({ createdAt: -1 })
      .limit(limit)
      .populate([
        { path: "author", select: "username profileImageUrl" },
        {
          path: "replyTo",
          select: "content author createdAt",
          populate: { path: "author", select: "username profileImageUrl" },
        },
      ])
      .lean();

    return messages.reverse(); // chronological order
  }

  // -------------------------
  // Create a message
  // -------------------------
  async createMessage(
    clerkUserId: string,
    chatId: string,
    content: string,
    contentType: "text" | "image" | "file" | "system" = "text",
    event?: "join" | "leave" | "kick" | "invite" | "room-update",
    replyToMessageId?: string,
  ) {
    const author = await getOrCreateUserById(clerkUserId);

    const chat = await Chat.findOne({
      _id: chatId,
      "participants.user": author._id,
    });
    if (!chat) throw new Error("User not in chat or chat not found");

    // Optional: check permissions
    // const participant = chat.participants.find((p) =>
    //   p.user.equals(author._id),
    // );

    if (!this.canSendMessage(chat, author._id)) {
      throw new Error(
        "You do not have permission to send messages in this chat",
      );
    }

    const message = await Message.create({
      content,
      author: author._id,
      chat: chatId,
      contentType,
      replyTo: replyToMessageId || null,
    });

    chat.lastMessage = message._id;
    chat.lastMessageAt = new Date();
    await chat.save();

    return await message.populate([
      { path: "author", select: "username profileImageUrl" },
      {
        path: "replyTo",
        select: "content author createdAt",
        populate: { path: "author", select: "username profileImageUrl" },
      },
    ]);
  }

  // -------------------------
  // Get or create DM chat
  // -------------------------
  async getOrCreateDM(userAId: string, userBId: string) {
    const ids = [userAId, userBId].sort();
    const dmKey = ids.join("_");

    let chat = await Chat.findOne({ dmKey });

    if (!chat) {
      chat = await Chat.create({
        access: "direct",
        participants: ids.map((id) => ({
          user: new Types.ObjectId(id),
          role: "member",
        })),
        createdBy: new Types.ObjectId(ids[0]),
        canSendMessages: "everyone",
      });
    }

    return chat;
  }

  async getOrCreateDMIds(userAId: string, userBId: string) {
    const ids = [userAId, userBId].sort();
    const dmKey = ids.join("_");

    let chat = await Chat.findOne({ dmKey }).select("_id");

    if (!chat) {
      chat = await Chat.create({
        access: "direct",
        participants: ids.map((id) => ({
          user: new Types.ObjectId(id),
          role: "member",
        })),
        createdBy: new Types.ObjectId(ids[0]),
        canSendMessages: "everyone",
      });
    }

    return chat;
  }

  // Get or create multiple DMs for a user with a list of friends
  async getOrCreateDMs(userId: string, friendIds: string[]): Promise<string[]> {
    const chats = await Promise.all(
      friendIds.map((friendId) => this.getOrCreateDMIds(userId, friendId)),
    );
    return chats.map((chat) => chat._id.toString());
  }

  async getChatById(chatId: string) {
    const chat = await Chat.findById(chatId).populate({
      path: "participants.user",
      select: "username profileImageUrl userId status",
    });
    return chat;
  }

  isUserInChat(chat: IChat, userId: Types.ObjectId): boolean {
    return chat.participants.some((p) => p.user.equals(userId));
  }
  // -------------------------
  // Permission helpers
  // -------------------------
  isOwner(chat: IChat, userId: Types.ObjectId) {
    return chat.participants.some(
      (p) => p.user.equals(userId) && p.role === "owner",
    );
  }

  isAdmin(chat: IChat, userId: Types.ObjectId) {
    return chat.participants.some(
      (p) =>
        p.user.equals(userId) && (p.role === "owner" || p.role === "admin"),
    );
  }

  canSendMessage(chat: IChat, userId: Types.ObjectId) {
    const participant = chat.participants.find((p) => p.user.equals(userId));

    // Not a participant → cannot send
    if (!participant) return false;

    // Guests cannot send
    if (participant.role === "guest") return false;

    // If user was kicked but kept as read-only
    if (participant.isKicked) return false;

    // If user is muted
    if (participant.mutedUntil && participant.mutedUntil > new Date()) {
      return false;
    }

    // 🔒 Room-level permission control
    if (chat.canSendMessages === "admins") {
      if (participant.role !== "admin" && participant.role !== "owner") {
        return false;
      }
    }

    return true;
  }

  // -------------------------
  // Get chat name by ID
  // -------------------------
  async getRoomName(chatId: string) {
    const chat = await Chat.findById(chatId).lean();
    if (!chat) throw new Error("Chat not found");
    if (chat.access !== "direct") return chat.name;
    //if (chat.participants.length === 2)
    const other = chat.participants.find((p) => !p.user.equals(chat.createdBy));

    if (!other) return "DM Chat";

    const user = await User.findById(other.user).select("username").lean();

    return user?.username ?? "DM Chat";
  }
  async getUnreadCountForUser(
    chatId: string,
    id: Types.ObjectId,
  ): Promise<number> {
    const chat = await Chat.findOne({
      _id: new Types.ObjectId(chatId),
      "participants.user": id,
    }).select("participants");

    if (!chat) {
      throw new Error("Chat not found or user not a participant");
    }

    const participant = chat.participants.find((p) => p.user.equals(id));

    if (!participant) {
      throw new Error("Participant not found");
    }

    const query: any = {
      chat: chat._id,
      author: { $ne: id }, // don't count own messages
    };

    // Case 1: user has read before
    if (participant.lastReadMessage) {
      query._id = { $gt: participant.lastReadMessage };
    }

    // Case 2: user never read → count everything
    // (no extra condition needed)

    return await Message.countDocuments(query);
  }
  async makeAsRead(chatId: string, userId: Types.ObjectId) {
    //  Get latest message in chat
    const lastMessage = await Message.findOne({
      chat: new Types.ObjectId(chatId),
    })
      .sort({ createdAt: -1 })
      .select("_id");

    if (!lastMessage) {
      return { updated: false, reason: "no-messages" };
    }

    // 2️ Update participant entry
    const result = await Chat.updateOne(
      {
        _id: new Types.ObjectId(chatId),
        "participants.user": userId,
      },
      {
        $set: {
          "participants.$.lastReadMessage": lastMessage._id,
          "participants.$.lastReadAt": new Date(),
        },
      },
    );

    return {
      updated: result.modifiedCount > 0,
      lastReadMessage: lastMessage._id,
    };
  }
}
