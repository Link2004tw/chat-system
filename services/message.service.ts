// src/services/message.service.ts
import { Message } from "../schema/message.schema.js";
import { Chat } from "../schema/chat.schema.js";
import { Types } from "mongoose";
import { getOrCreateUserById } from "./user.service.js";
import { decryptMessage, encryptMessage } from "../utils/ecryptHelper.js";

export interface PopulatedAuthor {
  _id: Types.ObjectId | string;
  username: string;
  profileImageUrl?: string;
  userId?: string;
}
export interface PopulatedMessage {
  _id: Types.ObjectId;
  content: string;
  author: PopulatedAuthor;
  createdAt: Date;
  isEdited?: boolean;
  contentType: "text" | "image" | "file" | "video" | "system";
  event?: "join" | "leave" | "kick" | "invite" | "room-update";
  replyTo?: Types.ObjectId;
  fileName: string;
  mimeType: string;
  fileSize: number;
  caption?: string;
  // Add other fields if you populate more later
}
export interface CreateMessageInput {
  content: string;
  chatId: string;
  clerkUserId: string;
  contentType?: "text" | "image" | "file" | "video" | "system";
  event?: "join" | "leave" | "kick" | "invite" | "room-update";
  replyToMessageId?: string | null;
  mimeType?: string | null;
  fileSize?: number | null;
  cloudinaryPublicId?: string | null;
  fileName?: string | null;
  caption?: string | null;
}

export interface EditMessageInput {
  messageId: string;
  newContent: string;
  clerkUserId: string;
}

export interface DeleteMessageInput {
  messageId: string;
  clerkUserId: string;
}
type messageContent = {
  content: string;
  author: {};
  chat: string;
  contentType: "text" | "image" | "file" | "video" | "system";
  event?: "join" | "leave" | "kick" | "invite" | "room-update";
  replyTo: Types.ObjectId | null;
  fileSize?: number;
  cloudinaryPublicId?: string;
  mimeType?: string;
  fileName?: string;
  caption?: string | null;
  iv?: string;
  authTag?: string;
  encryptionVersion?: number;
  captionIv?: string | null;
  captionAuthTag?: string | null;
};

export class MessageService {
  // Get messages for a chat with pagination (newest first)
  async getMessages(
    chatId: string,
    limit: number = 50,
    before?: string, // ISO date string or MongoDB ObjectId
  ): Promise<{
    messages: PopulatedMessage[];
    hasMore: boolean;
    nextCursor: string | null;
  }> {
    const query: any = {
      chat: new Types.ObjectId(chatId),
      isDeleted: { $ne: true },
    };

    if (before) {
      //console.log("before", before);
      // Support both timestamp and ObjectId cursors
      if (Types.ObjectId.isValid(before)) {
        query._id = { $lt: new Types.ObjectId(before) };
      } else {
        query.createdAt = { $lt: new Date(before) };
      }
    }
    //console.log("Query:", JSON.stringify(query));
    const fetchLimit = limit + 1;

    const messages = await Message.find(query)
      .sort({ createdAt: -1 })
      .limit(fetchLimit)
      .populate([
        {
          path: "author",
          select: "username profileImageUrl userId",
        },
        {
          path: "replyTo",
          select: "content author createdAt",
          populate: {
            path: "author",
            select: "username profileImageUrl userId",
          },
        },
      ]);
    //console.log(`Found ${messages.length} messages (asked for ${fetchLimit})`);
    for (const msg of messages) {
      if (msg.contentType === "text" || msg.contentType === "system") {
        try {
          msg.content = decryptMessage({
            content: msg.content,
            iv: msg.iv,
            authTag: msg.authTag,
          });
        } catch (err) {
          console.error("Failed to decrypt message", msg._id);
          msg.content = "[Unable to decrypt message]";
        }
      } else {
        try {
          msg.caption = decryptMessage({
            content: msg.caption,
            iv: msg.iv,
            authTag: msg.authTag,
          });
        } catch (err) {
          console.error("Failed to decrypt message", msg._id);
          msg.caption = "[Unable to decrypt message]";
        }
      }
    }
    // This is the key decision
    const hasMore = messages.length === fetchLimit;
    const resultMessages = hasMore ? messages.slice(0, limit) : messages;
    if (resultMessages.length >= 50)
      console.log(resultMessages.filter((m) => m.contentType === "file"));
    // Return in chronological order (oldest first)
    return {
      messages: JSON.parse(JSON.stringify(resultMessages.reverse())),
      hasMore,
      // Optional: next cursor (very useful for the frontend)
      nextCursor: hasMore ? resultMessages[0]?._id.toString() : null,
    };
  }
  async getMediaMessages(chatId: string): Promise<PopulatedMessage[]> {
    const messages = await Message.find({
      chat: new Types.ObjectId(chatId),
      contentType: { $in: ["image", "file", "video"] },
    })
      .sort({ createdAt: -1 })
      .populate([
        {
          path: "author",
          select: "username userId",
        },
        {
          path: "replyTo",
          select: "content author createdAt",
          populate: {
            path: "author",
            select: "username userId",
          },
        },
      ]);
    for (const msg of messages) {
      if (msg.caption && msg.iv && msg.authTag) {
        try {
          msg.caption = decryptMessage({
            content: msg.caption,
            iv: msg.iv,
            authTag: msg.authTag,
          });
        } catch (err) {
          console.error("Failed to decrypt caption for message", msg._id);
          msg.caption = "[Unable to decrypt caption]";
        }
      }
    }
    return JSON.parse(JSON.stringify(messages));
  }

  // Create and save a new message
  async createMessage({
    content,
    chatId,
    clerkUserId,
    contentType = "text",
    event,
    replyToMessageId,
    mimeType,
    fileSize,
    cloudinaryPublicId,
    fileName,
    caption,
  }: CreateMessageInput) {
    if (!content?.trim()) {
      throw new Error("Message content cannot be empty");
    }

    const author = await getOrCreateUserById(clerkUserId);

    // Verify user is in the chat
    const chat = await Chat.findOne({
      _id: chatId,
      "participants.user": author._id,
    });

    if (!chat) {
      throw new Error("Chat not found or user not authorized");
    }
    let messageData: messageContent;
    if (contentType === "text") {
      const encryptedContent = encryptMessage(content.trim());
      messageData = {
        content: encryptedContent.content.trim(),
        iv: encryptedContent.iv.trim(),
        authTag: encryptedContent.authTag.trim(),
        author: author._id,
        chat: chatId,
        contentType,
        replyTo: replyToMessageId ? new Types.ObjectId(replyToMessageId) : null,
      };
    } else if (contentType === "system") {
      const encryptedContent = encryptMessage(content.trim());

      messageData = {
        content: encryptedContent.content.trim(),
        iv: encryptedContent.iv.trim(),
        authTag: encryptedContent.authTag.trim(),
        contentType: "system",
        chat: chatId,
        author: author._id,
        event,
      };
    } else {
      if (!mimeType) {
        throw new Error("mimeType is required for non-text messages");
      }
      if (!content) {
        throw new Error("url is required for non-text messages");
      }
      if (!fileSize) {
        throw new Error("fileSize is required for non-text messages");
      }
      if (!cloudinaryPublicId) {
        throw new Error("cloudinaryPublicId is required for non-text messages");
      }
      if (!fileName) {
        throw new Error("filename is required for non-text messages");
      }
      let captionEncrypted;
      if (caption) {
        captionEncrypted = encryptMessage(caption.trim());
      }
      messageData = {
        content: content.trim(),
        contentType,
        chat: chatId,
        author: author._id,
        replyTo: replyToMessageId ? new Types.ObjectId(replyToMessageId) : null,
        fileSize,
        cloudinaryPublicId,
        mimeType,
        fileName,
        caption: captionEncrypted?.content || null,
        iv: captionEncrypted?.iv,
        authTag: captionEncrypted?.authTag,
      };
    }
    const message = await Message.create(messageData);
    await Chat.findByIdAndUpdate(chatId, {
      lastMessage: message._id,
      lastMessageAt: message.createdAt,
    });
    // Populate author details for immediate response/broadcast
    return await message.populate([
      {
        path: "author",
        select: "username profileImageUrl userId",
      },
      {
        path: "replyTo",
        select: "content author createdAt",
        populate: {
          path: "author",
          select: "username profileImageUrl userId",
        },
      },
    ]);
  }
  async editMessage({ messageId, newContent, clerkUserId }: EditMessageInput) {
    if (!newContent?.trim()) {
      throw new Error("Message content cannot be empty");
    }

    const author = await getOrCreateUserById(clerkUserId);

    const message = await Message.findOne({
      _id: messageId,
      author: author._id, // Security: only author can edit
    });

    if (!message) {
      throw new Error("Message not found or you are not the author");
    }
    if (message.contentType === "text") {
      //message.content = newContent.trim();
      const {
        content: ciphertext,
        iv,
        authTag,
      } = encryptMessage(newContent.trim());
      message.content = ciphertext;
      message.iv = iv;
      message.authTag = authTag;
    } else {
      const {
        content: captionCiphertext,
        iv: captionIv,
        authTag: captionAuthTag,
      } = encryptMessage(newContent.trim());
      message.caption = captionCiphertext;
      message.iv = captionIv;
      message.authTag = captionAuthTag;
    }
    message.isEdited = true;
    message.editedAt = new Date(); // Optional: track edit time
    message.encryptionVersion++;
    await message.save();
    return await message.populate([
      {
        path: "author",
        select: "username profileImageUrl userId",
      },
      {
        path: "replyTo",
        select: "content author createdAt",
        populate: {
          path: "author",
          select: "username profileImageUrl userId",
        },
      },
    ]);
  }

  async deleteMessage({ messageId, clerkUserId }: DeleteMessageInput) {
    const author = await getOrCreateUserById(clerkUserId);

    const message = await Message.findOneAndDelete({
      _id: messageId,
      author: author._id, // Only author can delete
    }).populate([
      {
        path: "author",
        select: "username profileImageUrl userId",
      },
      {
        path: "replyTo",
        select: "content author createdAt",
        populate: {
          path: "author",
          select: "username profileImageUrl userId",
        },
      },
    ]);

    if (!message) {
      throw new Error("Message not found or you are not the author");
    }

    return { success: true, deletedMessageId: messageId };
  }

  // Alternative: Soft delete (recommended for chat apps)
  // Add this field to your message schema first:
  // isDeleted: { type: Boolean, default: false }

  async softDeleteMessage({ messageId, clerkUserId }: DeleteMessageInput) {
    const author = await getOrCreateUserById(clerkUserId);

    const message = await Message.findOneAndUpdate(
      { _id: messageId, author: author._id },
      { isDeleted: true, deletedAt: new Date() },
      { new: true },
    );

    const prevMessage = await Message.findOne({
      chat: message?.chat,
      isDeleted: false,
      _id: { $ne: message._id },
    }).sort({ createdAt: -1 });

    await Chat.findByIdAndUpdate(message?.chat, {
      lastMessage: prevMessage?._id ?? null,
      lastMessageAt: prevMessage?.createdAt ?? null,
    });

    if (!message) {
      throw new Error("Message not found or you are not the author");
    }

    return { success: true, messageId };
  }
}
