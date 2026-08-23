// WebSocket broadcast payloads for the per-chat socket (`/ws/chat`) plus the
// room-presence user shape. Kept in their own module because the union feeds
// `utils/broadcast.ts`, the chat routes, and the Fastify type augmentation.

export interface DictionaryUpdateBroadcast {
  type: "dictionary-update";
  chatId: string;
  version: number;
}

export interface ChatMessageBroadcast {
  type: "message";
  messageId: string;
  pendingId?: string | undefined;
  content: string;
  contentType: "text" | "image" | "file" | "video" | "audio" | "system";
  event?: "join" | "leave" | "kick" | "invite" | "room-update" | "friend-removed" | "mute" | "unmute";
  author: {
    _id: string;
    username: string;
    profileImageUrl?: string | undefined;
    userId: string;
  };
  createdAt: number;
  replyTo?: string | null;
  fileName?: string;
  mimeType?: string;
  fileSize?: number;
  isEdited?: boolean;
  caption?: string | null;
  seenBy?: { userId: string; username: string }[];
  mentions?: { userId: string; username: string }[];
  mentionAll?: boolean;
  forwardedFrom?: {
    chatId: string;
    messageId: string;
    authorId: string;
    username: string;
  } | null;
}

/** Read-receipt broadcast: who read up to which message, in a room. */
export interface ReadBroadcast {
  type: "read";
  chatId: string;
  userId: string;
  username: string;
  lastReadMessage: string | null;
  lastReadAt: string | null;
}

export interface MessageEditBroadcast {
  type: "edit";
  messageId: string;
  content: string;
  mentions?: { userId: string; username: string }[];
  mentionAll?: boolean;
  isEdited: true;
}

export interface MessageDeleteBroadcast {
  type: "delete";
  messageId: string;
}

export interface SystemBroadcast {
  type:
    | "join"
    | "leave"
    | "system"
    | "first-start"
    | "kick"
    | "invite"
    | "invited"
    | "leave-chat"
    | "room-update";
  text: string;
  createdAt?: number;
  name?: string;
}

export interface TypingBroadcast {
  type: "typing";
  userId: string;
  username: string;
}

export interface PresenceBroadcast {
  type: "presence";
  userId: string;
  username: string;
  status: "online" | "offline";
}

export type BroadcastMessage =
  | ChatMessageBroadcast
  | MessageEditBroadcast
  | MessageDeleteBroadcast
  | SystemBroadcast
  | TypingBroadcast
  | PresenceBroadcast
  | DictionaryUpdateBroadcast
  | ReadBroadcast;

export interface PresenceUser {
  userId: string;
  username: string;
}
