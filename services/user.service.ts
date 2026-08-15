// Firestore-backed user service — cutover (phase 7). Thin delegate over
// `db/users.store.ts`; the public functions keep their old signatures so
// routes and WS plugins are unchanged.

import type { FastifyInstance } from "fastify";
import { clerkClient } from "@clerk/fastify";
import {
  getOrCreateUserByClerkId,
  getUserByClerkId,
  updateUserProfile as storeUpdateUserProfile,
} from "../db/users.store.js";

/** Shape of the Clerk auth payload passed in (request.auth or a user doc). */
interface ClerkAuthLike {
  userId?: string;
  userid?: string;
  sessionClaims?: {
    userid?: string;
    email?: string;
    username?: string;
    image?: string;
  };
}

export async function getOrCreateUser(fastify: FastifyInstance, clerkUser: any) {
  const auth = (clerkUser ?? {}) as ClerkAuthLike;
  const userId =
    auth.userId ?? auth.userid ?? auth.sessionClaims?.userid ?? "";
  if (!userId) throw new Error("Missing Clerk user id");

  const claims = auth.sessionClaims;
  const input: { email?: string; username?: string; profileImageUrl?: string } =
    { profileImageUrl: claims?.image || "" };
  if (claims?.email) input.email = claims.email;
  if (claims?.username) input.username = claims.username;
  const user = await getOrCreateUserByClerkId(userId, input);
  fastify.log.info(`Created or loaded local user: @${user.username}`);
  return user;
}

// Optional: Update username or avatar later
export async function updateUserProfile(
  clerkId: string,
  updates: { username?: string; profileImageUrl?: string },
) {
  return storeUpdateUserProfile(clerkId, updates);
}

export async function getOrCreateUserById(clerkUserId: string) {
  const existing = await getUserByClerkId(clerkUserId);
  if (existing) return existing;

  // Fetch latest data from Clerk on first sight.
  const clerkUser = await clerkClient.users.getUser(clerkUserId);
  const primaryEmail = clerkUser.emailAddresses.find(
    (e: any) => e.id === clerkUser.primaryEmailAddressId,
  )?.emailAddress;

  const input: { email?: string; username?: string; profileImageUrl?: string } =
    { profileImageUrl: clerkUser.imageUrl || "" };
  if (primaryEmail) input.email = primaryEmail;
  const name = clerkUser.username || clerkUser.firstName;
  if (name) input.username = name;
  return getOrCreateUserByClerkId(clerkUserId, input);
}
