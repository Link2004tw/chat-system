// Firestore-backed user store — migration target for
// `schema/user.schema.ts` + `services/user.service.ts`.
//
// Design:
//  - `users/{clerkId}` — doc ID is the Clerk user ID, so every ObjectId
//    reference elsewhere becomes a plain Clerk-ID string.
//  - `usernames/{username}` → { userId } — Firestore has no unique indexes;
//    username uniqueness is enforced by claiming the name inside a
//    transaction (doc ID = the username itself).
//  - Returned records carry `_id` = Clerk ID so the rest of the codebase
//    (which currently uses `user._id`) keeps working through the cutover.

import { FieldValue } from "firebase-admin/firestore";
import type { DocumentSnapshot } from "firebase-admin/firestore";
import { firestore } from "./firestore.js";

export interface FirestoreUser {
  /** = Clerk user ID (the Firestore doc id). */
  _id: string;
  userId: string;
  email: string;
  username: string;
  profileImageUrl: string;
  /** Clerk IDs of friends (was ObjectId[] on Mongo). */
  friends: string[];
  deviceToken: string;
  encPublicKey: string;
  encPublicKeyVersion: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface UserProfileInput {
  email?: string;
  username?: string;
  profileImageUrl?: string;
}

class UsernameTaken extends Error {
  constructor(readonly candidate: string) {
    super(`Username "${candidate}" is already taken`);
    this.name = "UsernameTaken";
  }
}

const USERS = "users";
const USERNAMES = "usernames";

/** Username rules mirrored from the Mongo schema (min 3, max 30, [a-zA-Z0-9_]). */
const USERNAME_RE = /^[a-zA-Z0-9_]{3,30}$/;

const users = () => firestore().collection(USERS);
const usernames = () => firestore().collection(USERNAMES);

function toUser(doc: DocumentSnapshot): FirestoreUser | null {
  if (!doc.exists) return null;
  const d = doc.data()!;
  return {
    _id: doc.id,
    userId: (d.userId as string) ?? doc.id,
    email: (d.email as string) ?? "",
    username: (d.username as string) ?? "",
    profileImageUrl: (d.profileImageUrl as string) ?? "",
    friends: (d.friends as string[]) ?? [],
    deviceToken: (d.deviceToken as string) ?? "",
    encPublicKey: (d.encPublicKey as string) ?? "",
    encPublicKeyVersion: (d.encPublicKeyVersion as number) ?? 0,
    createdAt: toDate(d.createdAt),
    updatedAt: toDate(d.updatedAt),
  };
}

function toDate(v: unknown): Date {
  if (v instanceof Date) return v;
  if (v && typeof v === "object" && "toDate" in v) {
    return (v as { toDate(): Date }).toDate();
  }
  return new Date(0);
}

function normalizeBaseUsername(preferred?: string, email?: string): string {
  const raw = preferred?.trim() || email?.split("@")[0]?.trim() || "user";
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9_]/g, "_");
  return cleaned.length >= 3 ? cleaned.slice(0, 30) : `user_${cleaned}`;
}

/** Reads a user by Clerk ID, or null. */
export async function getUserByClerkId(clerkId: string): Promise<FirestoreUser | null> {
  const doc = await users().doc(clerkId).get();
  return toUser(doc);
}

/**
 * Returns the user for [clerkId], creating it from [input] on first sight —
 * the hot path: every request and WS message touches this.
 *
 * Username uniqueness is guaranteed by claiming `usernames/{username}` and
 * writing the user doc in the same transaction; on collision the next
 * candidate (`name`, `name1`, `name2`, …) is tried.
 */
export async function getOrCreateUserByClerkId(
  clerkId: string,
  input: UserProfileInput = {},
): Promise<FirestoreUser> {
  const existing = await getUserByClerkId(clerkId);
  if (existing) return existing;

  const base = normalizeBaseUsername(input.username, input.email);
  const data = {
    userId: clerkId,
    email: (input.email ?? "").toLowerCase(),
    profileImageUrl: input.profileImageUrl ?? "",
    friends: [] as string[],
    deviceToken: "",
    encPublicKey: "",
    encPublicKeyVersion: 0,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };

  for (let i = 0; i < 25; i++) {
    const candidate = i === 0 ? base : `${base}${i}`;
    try {
      await firestore().runTransaction(async (tx) => {
        const nameRef = usernames().doc(candidate);
        if ((await tx.get(nameRef)).exists) throw new UsernameTaken(candidate);
        tx.set(nameRef, { userId: clerkId, claimedAt: FieldValue.serverTimestamp() });
        tx.set(users().doc(clerkId), { ...data, username: candidate });
      });
      return (await getUserByClerkId(clerkId))!;
    } catch (err) {
      if (err instanceof UsernameTaken) continue;
      throw err;
    }
  }
  throw new Error(`Could not claim a unique username for ${clerkId}`);
}

/**
 * Updates a user's profile. A username change claims the new name (releasing
 * the old) and enforces the same rules as the Mongo schema.
 */
export async function updateUserProfile(
  clerkId: string,
  updates: { username?: string; profileImageUrl?: string },
): Promise<FirestoreUser> {
  const current = await getUserByClerkId(clerkId);
  if (!current) throw new Error("User not found");

  const patch: Record<string, unknown> = { updatedAt: FieldValue.serverTimestamp() };

  if (updates.profileImageUrl !== undefined) {
    patch.profileImageUrl = updates.profileImageUrl;
  }

  if (updates.username && updates.username !== current.username) {
    const next = updates.username.trim();
    if (!USERNAME_RE.test(next)) {
      throw new Error(
        "Username must be 3-30 characters, letters/numbers/underscores only",
      );
    }
    await firestore().runTransaction(async (tx) => {
      const nameRef = usernames().doc(next);
      const taken = await tx.get(nameRef);
      if (taken.exists && taken.data()?.userId !== clerkId) {
        throw new UsernameTaken(next);
      }
      tx.set(nameRef, { userId: clerkId, claimedAt: FieldValue.serverTimestamp() });
      // Release the old name (unless it's the same doc).
      if (next !== current.username) {
        tx.delete(usernames().doc(current.username));
      }
    });
    patch.username = next;
  }

  await users().doc(clerkId).update(patch);
  return (await getUserByClerkId(clerkId))!;
}

// ── Push + device keys (phase 6) ───────────────────────────────────────

/** Registers (or replaces) the FCM device token for a user. */
export async function registerPushToken(
  clerkId: string,
  token: string,
): Promise<void> {
  await users().doc(clerkId).update({
    deviceToken: token.trim(),
    updatedAt: FieldValue.serverTimestamp(),
  });
}

/** Registers the device public key for the dictionary, bumping the version. */
export async function registerEncPublicKey(
  clerkId: string,
  encPublicKey: string,
): Promise<number> {
  await users().doc(clerkId).update({
    encPublicKey: encPublicKey.trim(),
    encPublicKeyVersion: FieldValue.increment(1),
    updatedAt: FieldValue.serverTimestamp(),
  });
  const user = await getUserByClerkId(clerkId);
  return user?.encPublicKeyVersion ?? 0;
}

/**
 * Fetches users by Clerk ID. Firestore `in` queries cap at 10 values, so
 * the list is chunked. Used by the push sender to resolve recipient tokens.
 */
export async function getUsersByClerkIds(ids: string[]): Promise<FirestoreUser[]> {
  const unique = [...new Set(ids)];
  const out: FirestoreUser[] = [];
  for (let i = 0; i < unique.length; i += 10) {
    const chunk = unique.slice(i, i + 10);
    const snaps = await users().where("userId", "in", chunk).get();
    for (const s of snaps.docs) {
      const user = toUser(s);
      if (user) out.push(user);
    }
  }
  return out;
}

/** Non-empty FCM tokens for the given users (the push recipient set). */
export async function getPushTokens(ids: string[]): Promise<string[]> {
  const users = await getUsersByClerkIds(ids);
  return users.map((u) => u.deviceToken).filter((t) => t.length > 0);
}

/**
 * Looks up a user by exact username, or null. (Firestore has no substring
 * search — invite-by-username is exact, matching the client's join-by-name
 * flow.)
 */
export async function getUserByUsername(
  username: string,
): Promise<FirestoreUser | null> {
  const claim = await usernames().doc(username.trim()).get();
  if (!claim.exists) return null;
  const userId = claim.data()?.userId as string | undefined;
  if (!userId) return null;
  return getUserByClerkId(userId);
}

/**
 * Username prefix search (case-insensitive, on the normalized lowercase
 * username). Firestore can't do Mongo's substring regex — prefix match is
 * the documented downgrade. Results exclude nothing here; the caller
 * filters out self / non-friends as needed.
 */
export async function searchUsers(
  q: string,
  limit = 5,
): Promise<FirestoreUser[]> {
  const term = q.trim().toLowerCase();
  if (term.length < 2) return [];
  const snaps = await users()
    .where("username", ">=", term)
    .where("username", "<=", term + "\uf8ff")
    .limit(limit)
    .get();
  return snaps.docs
    .map((s) => toUser(s))
    .filter((u): u is FirestoreUser => u !== null);
}
