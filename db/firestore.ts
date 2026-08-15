// Firestore client (migration from MongoDB). Single shared firebase-admin
// app: the push service reuses whatever app is initialized here.
//
// Mode selection:
//  - `FIRESTORE_EMULATOR_HOST` set  → local emulator (no credentials needed)
//  - `FIREBASE_PROJECT_ID` +
//    `FIREBASE_CLIENT_EMAIL` +
//    `FIREBASE_PRIVATE_KEY` set      → live project (service-account env vars)
//  - otherwise                       → Application Default Credentials
//
// `firestore()` is lazy: it throws only when actually used without a usable
// configuration, so the server can boot (still on MongoDB) while the
// migration is in progress.

import { applicationDefault, cert, getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import type { Firestore } from "firebase-admin/firestore";
import { getServiceAccountJson } from "../utils/serviceAccount.js";

let _db: Firestore | null = null;
let _failed: string | null = null;

/** Whether the SDK is pointed at the local emulator. */
export function isFirestoreEmulator(): boolean {
  return !!process.env.FIRESTORE_EMULATOR_HOST;
}

/**
 * Returns the shared Firestore client, initializing firebase-admin lazily.
 * Throws if no usable configuration exists (missing credentials and no
 * emulator).
 */
export function firestore(): Firestore {
  if (_db) return _db;
  if (_failed) throw new Error(_failed);

  try {
    if (getApps().length === 0) {
      if (isFirestoreEmulator()) {
        // Emulator: project id is arbitrary; no real credentials required.
        initializeApp({ projectId: "demo-chat" });
      } else {
        const serviceAccount = getServiceAccountJson();
        if (serviceAccount) {
          initializeApp({
            credential: cert(serviceAccount),
          });
        } else {
          initializeApp({ credential: applicationDefault() });
        }
      }
    }
    _db = getFirestore();
    return _db;
  } catch (err) {
    _failed = err instanceof Error ? err.message : String(err);
    throw err;
  }
}
