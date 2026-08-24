// CouchDB-backed user store (migration from Firestore — see tasks.md).
// Replaces `db/users.store.ts`'s Firestore implementation in place with the
// same exported functions/types, so routes, services and smoke scripts are
// unchanged.
//
// Design:
//  - `chat_users/{clerkId}` — doc ID is the Clerk user ID.
//  - `chat_usernames/{username}` → { userId } — CouchDB has no unique
//    indexes; username uniqueness is enforced by claiming the name as a
//    document ID (PUT → 409 = taken).
//  - Returned records carry `_id` = Clerk ID and `createdAt`/`updatedAt` as
//    `Date` (stored as ISO strings) so the rest of the codebase keeps
//    working through the cutover.

import type { DocumentFetchResponse, DocumentGetResponse, MaybeDocument } from "nano";
import { couch } from "./couch.js";
import * as cache from "./cache.js";
import { isConflict, retryOnConflict } from "./db-util.js";
import type { CouchUserDoc, UsernameClaimDoc } from "./schema.js";
import { CouchUserSchema, UsernameClaimSchema, isNotFound, parseDoc } from "./schema.js";

/** Public user record — same fields as the stored `CouchUserDoc`, but with
 * `createdAt`/`updatedAt` as `Date` (they're ISO strings on disk). */
export interface CouchUser extends Omit<CouchUserDoc, "createdAt" | "updatedAt" | "_rev"> {
  createdAt: Date;
  updatedAt: Date;
}

/** The only user fields kept in the Redis cache (Phase 11) — the display
 * surface (avatar + name). `friends`/`deviceToken`/`encPublicKey` never
 * leave CouchDB. */
export interface UserPublicProfile {
  userId: string;
  username: string;
  profileImageUrl: string;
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

const USERS = "chat_users";
const USERNAMES = "chat_usernames";

/** Username rules mirrored from the old Mongo schema (min 3, max 30, [a-zA-Z0-9_]). */
const USERNAME_RE = /^[a-zA-Z0-9_]{3,30}$/;

const users = () => couch().db.use(USERS);
const usernames = () => couch().db.use(USERNAMES);

/** Stored user doc (ISO-string timestamps) → public record (`Date` timestamps). */
function toUser(doc: unknown): CouchUser {
  const d = parseDoc(CouchUserSchema, doc, USERS, (doc as { _id?: string } | null)?._id ?? "?");
  return {
    _id: d._id,
    userId: d.userId,
    email: d.email,
    username: d.username,
    profileImageUrl: d.profileImageUrl,
    friends: d.friends,
    blocked: d.blocked,
    deviceToken: d.deviceToken,
    encPublicKey: d.encPublicKey,
    encPublicKeyVersion: d.encPublicKeyVersion,
    deviceKeys: d.deviceKeys,
    createdAt: toDate(d.createdAt),
    updatedAt: toDate(d.updatedAt),
  };
}

/** Full user record → the display-only surface kept in the Redis cache. */
function toPublicProfile(user: CouchUser): UserPublicProfile {
  return {
    userId: user.userId,
    username: user.username,
    profileImageUrl: user.profileImageUrl,
  };
}

function toDate(v: unknown): Date {
  if (v instanceof Date) return v;
  if (typeof v === "string" && v.length > 0) {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? new Date(0) : d;
  }
  return new Date(0);
}

function normalizeBaseUsername(preferred?: string, email?: string): string {
  const raw = preferred?.trim() || email?.split("@")[0]?.trim() || "user";
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9_]/g, "_");
  return cleaned.length >= 3 ? cleaned.slice(0, 30) : `user_${cleaned}`;
}

/** Reads a user by Clerk ID, or null. */
export class UsersStore {
  async getUserByClerkId(clerkId: string): Promise<CouchUser | null> {
    try {
      const doc = await users().get(clerkId);
      return toUser(doc);
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  /**
   * Display-only user (id + name + avatar), read through the Redis cache
   * (Phase 11). Never carries `friends`/`deviceToken`/`encPublicKey` — the
   * cache is warmed from the full doc on a miss. Returns null for unknown ids.
   */
  async getUserPublicProfile(clerkId: string): Promise<UserPublicProfile | null> {
    const cached = await cache.getUserProfileCached<UserPublicProfile>(clerkId);
    if (cached) return cached;
    const user = await this.getUserByClerkId(clerkId);
    if (!user) return null;
    const profile = toPublicProfile(user);
    await cache.cacheUserProfile(clerkId, profile);
    return profile;
  }

  /** Bulk variant of [getUserPublicProfile] — one `MGET` + a single CouchDB
   * fetch for the misses, then the misses are written back to the cache. */
  async getUserPublicProfiles(ids: string[]): Promise<UserPublicProfile[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];

    const cached = await cache.getManyUserProfilesCached<UserPublicProfile>(unique);
    const out: UserPublicProfile[] = [];
    const misses: string[] = [];
    cached.forEach((profile, i) => {
      if (profile) out.push(profile);
      else misses.push(unique[i]!);
    });

    if (misses.length > 0) {
      const found = await this.getUsersByClerkIds(misses);
      for (const user of found) {
        const profile = toPublicProfile(user);
        out.push(profile);
        await cache.cacheUserProfile(user.userId, profile);
      }
    }
    return out;
  }

  /**
   * Returns the user for [clerkId], creating it from [input] on first sight —
   * the hot path: every request and WS message touches this.
   *
   * Username uniqueness is guaranteed by claiming `chat_usernames/{username}`
   * (PUT → 409 = taken → next candidate `name`, `name1`, `name2`, …). On a
   * concurrent user-doc conflict (two first-sight calls racing), the existing
   * user wins and any orphaned username claim is cleaned up.
   */
  async getOrCreateUserByClerkId(
    clerkId: string,
    input: UserProfileInput = {},
  ): Promise<CouchUser> {
    const existing = await this.getUserByClerkId(clerkId);
    if (existing) return existing;

    const base = normalizeBaseUsername(input.username, input.email);
    const data = {
      userId: clerkId,
      email: (input.email ?? "").toLowerCase(),
      username: "",
      profileImageUrl: input.profileImageUrl ?? "",
      friends: [] as string[],
      blocked: [] as string[],
      deviceToken: "",
      encPublicKey: "",
      encPublicKeyVersion: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    for (let i = 0; i < 25; i++) {
      const candidate = i === 0 ? base : `${base}${i}`;
      try {
        // Claim the username first (atomic doc-id claim).
        await usernames().insert({ userId: clerkId } as unknown as MaybeDocument, candidate);
      } catch (err) {
        if (isConflict(err)) continue; // taken → next candidate
        throw err;
      }

      try {
        const res = await users().insert(
          { ...data, username: candidate } as unknown as MaybeDocument,
          clerkId,
        );
        // Defensive: a stale public profile can't normally exist for a brand-new
        // user, but invalidating after create keeps the cache authoritative.
        await cache.invalidateUser(clerkId);
        return toUser({
          ...data,
          username: candidate,
          _id: res.id,
          _rev: res.rev,
        } as unknown as DocumentGetResponse & CouchUser);
      } catch (err) {
        if (isConflict(err)) {
          // Someone else created the user while we were claiming — return
          // theirs and drop our (possibly different) username claim.
          const winner = await this.getUserByClerkId(clerkId);
          if (winner && winner.username !== candidate) {
            await usernames()
              .destroy(candidate, await this.getRev(USERNAMES, candidate))
              .catch(() => {});
          }
          if (winner) return winner;
          throw err;
        }
        // Non-conflict failure on the user write — release our claim.
        await usernames()
          .destroy(candidate, await this.getRev(USERNAMES, candidate))
          .catch(() => {});
        throw err;
      }
    }
    throw new Error(`Could not claim a unique username for ${clerkId}`);
  }

  /** Reads the current `_rev` of a doc (for deletes), or "" if it's gone. */
  async getRev(dbName: string, docId: string): Promise<string> {
    try {
      const doc = await couch().db.use(dbName).get(docId);
      return (doc as DocumentGetResponse)._rev ?? "";
    } catch {
      return "";
    }
  }

  /**
   * Updates a user's profile. A username change claims the new name (releasing
   * the old) and enforces the same rules as the old Mongo schema.
   */
  async updateUserProfile(
    clerkId: string,
    updates: { username?: string; profileImageUrl?: string },
  ): Promise<CouchUser> {
    const current = await this.getUserByClerkId(clerkId);
    if (!current) throw new Error("User not found");

    const patch: Record<string, unknown> = { updatedAt: new Date().toISOString() };

    if (updates.profileImageUrl !== undefined) {
      patch.profileImageUrl = updates.profileImageUrl;
    }

    if (updates.username && updates.username !== current.username) {
      const next = updates.username.trim();
      if (!USERNAME_RE.test(next)) {
        throw new Error("Username must be 3-30 characters, letters/numbers/underscores only");
      }
      // Claim the new name first (PUT → 409 = taken).
      try {
        await usernames().insert({ userId: clerkId } as unknown as MaybeDocument, next);
      } catch (err) {
        if (isConflict(err)) throw new UsernameTaken(next);
        throw err;
      }
      patch.username = next;
    }

    // Write the user doc (RMW with _rev; retry on conflict).
    const updated = await this.retryRmw(clerkId, patch);
    // Username/avatar changed → the cached public profile is stale.
    await cache.invalidateUser(clerkId);
    if (updated && updates.username && updates.username !== current.username) {
      // Release the old name (unless it's the same doc).
      const oldName = current.username;
      if (oldName && oldName !== updated.username) {
        await usernames()
          .destroy(oldName, await this.getRev(USERNAMES, oldName))
          .catch(() => {});
      }
    }
    return updated ?? current;
  }

  /** Read-modify-write on the user doc, retrying on conflict. The patch may
   * be a plain object or a function of the current parsed doc (for nested
   * merges like `deviceKeys`). */
  async retryRmw(
    clerkId: string,
    patch: Record<string, unknown> | ((current: Record<string, unknown>) => Record<string, unknown>),
  ): Promise<CouchUser | null> {
    const updated = await retryOnConflict(`user ${clerkId}`, async () => {
      const doc = await users()
        .get(clerkId)
        .catch((e) => (isNotFound(e) ? null : Promise.reject(e)));
      if (!doc) return null;
      const current = parseDoc(CouchUserSchema, doc, USERS, clerkId);
      const resolved =
        typeof patch === "function"
          ? patch(current as unknown as Record<string, unknown>)
          : patch;
      const merged = {
        ...current,
        ...resolved,
      } as unknown as MaybeDocument;
      const res = await users().insert(merged, clerkId);
      return toUser({
        ...(merged as object),
        _id: res.id,
        _rev: res.rev,
      } as unknown as DocumentGetResponse & CouchUser);
    });
    return updated ?? null;
  }

  // ── Blocking (spec §14 "Blocked Users") ───────────────────────────────

  /** Whether [ownerId] has blocked [targetClerkId]. */
  async isBlocked(ownerId: string, targetClerkId: string): Promise<boolean> {
    const owner = await this.getUserByClerkId(ownerId);
    return owner?.blocked.includes(targetClerkId) ?? false;
  }

  /** Whether [clerkId] and [otherClerkId] are currently friends. */
  async isFriend(clerkId: string, otherClerkId: string): Promise<boolean> {
    const user = await this.getUserByClerkId(clerkId);
    return user?.friends.includes(otherClerkId) ?? false;
  }

  /** The Clerk ids [clerkId] has blocked (their own list — one-way view). */
  async getBlockedIds(clerkId: string): Promise<string[]> {
    const user = await this.getUserByClerkId(clerkId);
    return user?.blocked ?? [];
  }

  /** Blocks [targetClerkId] (idempotent). Gates new DMs, friend requests
   * and invites; existing group memberships are unaffected. */
  async blockUser(clerkId: string, targetClerkId: string): Promise<void> {
    if (clerkId === targetClerkId) throw new Error("Cannot block yourself");
    const current = await this.getBlockedIds(clerkId);
    if (current.includes(targetClerkId)) return;
    await this.retryRmw(clerkId, {
      blocked: [...current, targetClerkId],
      updatedAt: new Date().toISOString(),
    });
    await cache.invalidateUser(clerkId);
  }

  /** Removes [targetClerkId] from the blocklist (idempotent). */
  async unblockUser(clerkId: string, targetClerkId: string): Promise<void> {
    const current = await this.getBlockedIds(clerkId);
    if (!current.includes(targetClerkId)) return;
    await this.retryRmw(clerkId, {
      blocked: current.filter((id) => id !== targetClerkId),
      updatedAt: new Date().toISOString(),
    });
    await cache.invalidateUser(clerkId);
  }

  // ── Push + device keys ────────────────────────────────────────────────

  /** Registers (or replaces) the FCM device token for a user. */
  async registerPushToken(clerkId: string, token: string): Promise<void> {
    await this.retryRmw(clerkId, {
      deviceToken: token.trim(),
      updatedAt: new Date().toISOString(),
    });
  }

  /** Registers the device public key for the dictionary, bumping the
   * version. Re-registering the IDENTICAL key is a no-op returning the
   * current version — old-build devices re-register on every load, and
   * bumping then would churn the version out from under other members'
   * wraps (coverage 422s for everyone sharing a chat with them). */
  async registerEncPublicKey(clerkId: string, encPublicKey: string): Promise<number> {
    const doc = await users()
      .get(clerkId)
      .catch((e) => (isNotFound(e) ? null : Promise.reject(e)));
    if (!doc) throw new Error("User not found");
    const current = parseDoc(CouchUserSchema, doc, USERS, clerkId);
    const key = encPublicKey.trim();
    if (current.encPublicKey && current.encPublicKey === key) {
      console.info(
        `[device-keys] ${clerkId}: identical legacy key re-registered — keeping v${current.encPublicKeyVersion}`,
      );
      return current.encPublicKeyVersion;
    }
    const version = current.encPublicKeyVersion + 1;
    await this.retryRmw(clerkId, {
      encPublicKey: key,
      encPublicKeyVersion: version,
      updatedAt: new Date().toISOString(),
    });
    return version;
  }

  /**
   * Registers (or re-registers) one device key for the E2E dictionary,
   * bumping that device's own version. Device slots are independent —
   * registering a phone never stales a laptop's wraps.
   */
  async registerDeviceKey(
    clerkId: string,
    deviceId: string,
    publicKey: string,
  ): Promise<number> {
    const id = deviceId.trim();
    if (!id || id.length > 128 || /[:\s]/.test(id)) {
      throw new Error("Invalid deviceId");
    }
    const updated = await this.retryRmw(clerkId, (current) => {
      const deviceKeys: Record<string, { publicKey: string; version: number; updatedAt: string }> =
        { ...(current.deviceKeys ?? {}) };
      let version = (deviceKeys[id]?.version ?? 0) + 1;
      // Legacy adoption: a user's first per-device registration keeps the
      // pre-registry single key's version when it's literally the same
      // public key — wraps made against the legacy key stay valid for this
      // device instead of orphaning every existing chat dictionary.
      const legacyPub = current.encPublicKey as string | undefined;
      const legacyVersion = current.encPublicKeyVersion as number;
      if (
        Object.keys(deviceKeys).length === 0 &&
        legacyPub &&
        legacyVersion > 0 &&
        legacyPub === publicKey.trim()
      ) {
        version = legacyVersion;
        console.info(
          `[device-keys] ${clerkId}: adopted legacy key (v${legacyVersion}) into device "${id}"`,
        );
      }
      deviceKeys[id] = {
        publicKey: publicKey.trim(),
        version,
        updatedAt: new Date().toISOString(),
      };
      return { deviceKeys, updatedAt: new Date().toISOString() };
    });
    if (!updated) throw new Error("User not found");
    return updated.deviceKeys?.[id]?.version ?? 0;
  }

  /**
   * All dictionary-capable devices of [clerkId]: one entry per registered
   * per-device key, plus the legacy single key as the `"default"` device
   * for users who never migrated.
   */
  async getUserDevices(
    clerkId: string,
  ): Promise<{ deviceId: string; encPublicKey: string; encPublicKeyVersion: number }[]> {
    const user = await this.getUserByClerkId(clerkId);
    if (!user) return [];
    const out: { deviceId: string; encPublicKey: string; encPublicKeyVersion: number }[] = [];
    for (const [deviceId, key] of Object.entries(user.deviceKeys ?? {})) {
      if (!key.publicKey) continue;
      out.push({
        deviceId,
        encPublicKey: key.publicKey,
        encPublicKeyVersion: key.version,
      });
    }
    // Legacy fallback so pre-registry keys keep working until re-registered.
    if (out.length === 0 && user.encPublicKey) {
      out.push({
        deviceId: "default",
        encPublicKey: user.encPublicKey,
        encPublicKeyVersion: user.encPublicKeyVersion,
      });
    }
    return out;
  }

  /**
   * Fetches users by Clerk ID via a bulk `_all_docs` fetch (missing ids are
   * skipped). Used by the push sender and dictionary participants.
   */
  async getUsersByClerkIds(ids: string[]): Promise<CouchUser[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];

    const res = (await users().fetch({ keys: unique })) as DocumentFetchResponse<CouchUser>;
    const out: CouchUser[] = [];
    for (const row of res.rows) {
      if ("doc" in row && row.doc) {
        const user = toUser(row.doc as DocumentGetResponse & CouchUser);
        if (user) out.push(user);
      }
    }
    return out;
  }

  /** Non-empty FCM tokens for the given users (the push recipient set). */
  async getPushTokens(ids: string[]): Promise<string[]> {
    const found = await this.getUsersByClerkIds(ids);
    return found.map((u) => u.deviceToken).filter((t) => t.length > 0);
  }

  /**
   * Looks up a user by exact username, or null.
   */
  async getUserByUsername(username: string): Promise<CouchUser | null> {
    const name = username.trim();
    const claim = await usernames()
      .get(name)
      .catch((e) => (isNotFound(e) ? null : Promise.reject(e)));
    if (!claim) return null;
    const parsed: UsernameClaimDoc = parseDoc(UsernameClaimSchema, claim, USERNAMES, name);
    return this.getUserByClerkId(parsed.userId);
  }

  /**
   * Username prefix search (case-insensitive, on the normalized lowercase
   * username) via the `by-username` Mango index. Same prefix-match semantics
   * as the Firestore version; no substring search (documented downgrade).
   */
  async searchUsers(q: string, limit = 5): Promise<CouchUser[]> {
    const term = q.trim().toLowerCase();
    if (term.length < 2) return [];
    const res = await users().find({
      selector: {
        username: { $gte: term, $lte: term + "\ufff0" },
      },
      limit,
      use_index: "by-username",
    });
    return res.docs
      .map((d) => toUser(d as DocumentGetResponse & CouchUser))
      .filter((u): u is CouchUser => u !== null);
  }
}

export const usersStore = new UsersStore();
