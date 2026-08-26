// FCM push notifications (task 28).
//
// Deliberately self-contained and failure-safe:
//  - firebase-admin is initialized lazily, only when a push is actually
//    attempted AND the Firebase service-account env vars are set
//    (FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY —
//    see utils/serviceAccount.ts). Without them, every send is a silent
//    no-op, so the backend runs unchanged until push credentials are
//    configured.
//  - If Firebase is configured but the FCM send fails, we log and swallow
//    the error — push must never break the chat flow.
//
// Android delivery while the app is killed requires an explicit high-priority
// send targeting the notification channel the app creates at startup
// (`messages` — see MainActivity.kt). Without `channelId`, FCM falls back to
// the implicit "Miscellaneous" channel, which OEM ROMs routinely suppress.

import { cert, getApps, initializeApp } from "firebase-admin/app";
import type { App as FirebaseApp } from "firebase-admin/app";
import { getMessaging, type MulticastMessage } from "firebase-admin/messaging";
import { usersStore } from "../db/users.store.js";
import { getServiceAccountJson } from "../utils/serviceAccount.js";

/** Shared Android/iOS config: killed-app delivery needs high priority + a
 * channel id matching the NotificationChannel created by the app. */
function platformConfig(): Pick<MulticastMessage, "android" | "apns"> {
  return {
    android: {
      priority: "high",
      notification: { channelId: "messages", sound: "default" },
    },
    apns: { payload: { aps: { sound: "default" } } },
  };
}

let _app: FirebaseApp | null = null;
let _warned = false;

function app(): FirebaseApp | null {
  if (_app) return _app;
  const serviceAccount = getServiceAccountJson();
  if (!serviceAccount) {
    if (!_warned) {
      console.warn(
        "[push] FIREBASE_PROJECT_ID/CLIENT_EMAIL/PRIVATE_KEY not set — push notifications disabled",
      );
      _warned = true;
    }
    return null;
  }
  try {
    _app =
      getApps()[0] ??
      initializeApp({
        credential: cert(serviceAccount),
      });
    return _app;
  } catch (err) {
    console.error("[push] Failed to initialize Firebase:", err);
    return null;
  }
}

export interface NewMessagePushInput {
  chatId: string;
  chatName: string; // room name, or the other user's name for DMs
  senderClerkId: string;
  senderName: string;
  content: string; // decrypted message text (or "📷 Photo" for media)
  /** Users this message mentions (from `@name` / `@all`); they get a
   * `mention: "true"` data flag so clients can special-case the alert. */
  mentionedClerkIds?: string[];
}

/**
 * Sends an FCM notification about a new message to every recipient in
 * [recipientClerkIds] except the sender (device tokens were registered via
 * `POST /user/push-token`).
 *
 * Silent no-op when Firebase isn't configured, no recipients have tokens,
 * or the send fails — push must never break the message flow.
 */
export async function sendNewMessagePush(input: NewMessagePushInput, recipientClerkIds: string[]) {
  const firebaseApp = app();
  if (!firebaseApp) return;

  try {
    const others = recipientClerkIds.filter((id) => id !== input.senderClerkId);
    if (others.length === 0) return;

    const mentioned = new Set(input.mentionedClerkIds ?? []);
    const [mentionedIds, plainIds] = others.reduce<[string[], string[]]>(
      ([m, p], id) => (mentioned.has(id) ? [[...m, id], p] : [m, [...p, id]]),
      [[], []],
    );
    const send = async (ids: string[], mentionFlag: boolean) => {
      if (ids.length === 0) return;
      const tokens = await usersStore.getPushTokens(ids);
      if (tokens.length === 0) return;
      const response = await getMessaging(firebaseApp).sendEachForMulticast({
        notification: {
          title: input.chatName || "New message",
          body: `${input.senderName}: ${input.content}`,
        },
        data: {
          chatId: input.chatId,
          type: "new-message",
          mention: String(mentionFlag),
        },
        ...platformConfig(),
        tokens,
      });
      if (response.failureCount > 0) {
        console.warn(
          `[push] ${response.failureCount}/${response.successCount + response.failureCount} sends failed`,
        );
      }
    };
    await Promise.all([send(mentionedIds, true), send(plainIds, false)]);
  } catch (err) {
    console.error("[push] send failed:", err);
  }
}

export interface FriendRequestPushInput {
  requestId: string;
  senderClerkId: string;
  senderName: string;
}

/**
 * Sends an FCM notification about a new incoming friend request to
 * [recipientClerkId]. Covers the app-closed/background case; when the app is
 * open the chat-list `friend-request` WS event handles it (snackbar + live
 * list update). Silent no-op without Firebase config or a device token.
 */
export async function sendFriendRequestPush(
  recipientClerkId: string,
  input: FriendRequestPushInput,
) {
  const firebaseApp = app();
  if (!firebaseApp || recipientClerkId === input.senderClerkId) return;

  try {
    const tokens = await usersStore.getPushTokens([recipientClerkId]);
    if (tokens.length === 0) return;
    const response = await getMessaging(firebaseApp).sendEachForMulticast({
      notification: {
        title: "Friend request",
        body: `${input.senderName} sent you a friend request`,
      },
      data: {
        type: "friend-request",
        requestId: input.requestId,
      },
      ...platformConfig(),
      tokens,
    });
    if (response.failureCount > 0) {
      console.warn(
        `[push] ${response.failureCount}/${response.successCount + response.failureCount} friend-request sends failed`,
      );
    }
  } catch (err) {
    console.error("[push] friend-request push failed:", err);
  }
}
