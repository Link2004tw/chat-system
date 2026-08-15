// Firebase service-account built from discrete env vars. FCM push
// (`services/push.service.ts`) and the Firestore client (`db/firestore.ts`)
// both consume this.
//
// Required:
//   FIREBASE_PROJECT_ID
//   FIREBASE_CLIENT_EMAIL
//   FIREBASE_PRIVATE_KEY   (PEM; may contain literal \n or real newlines)
// Optional (mirrors the service-account JSON):
//   FIREBASE_PRIVATE_KEY_ID
//   FIREBASE_CLIENT_ID
//   FIREBASE_AUTH_URI
//   FIREBASE_TOKEN_URI
//   FIREBASE_AUTH_PROVIDER_X509_CERT_URL
//   FIREBASE_CLIENT_X509_CERT_URL
//
// Returns null when any required var is missing, so callers no-op safely.

export function getServiceAccountJson(): Record<string, unknown> | null {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY;

  if (!projectId || !clientEmail || !privateKey) return null;

  return {
    type: "service_account",
    project_id: projectId,
    client_email: clientEmail,
    private_key: privateKey.replace(/\\n/g, "\n"),
    ...(process.env.FIREBASE_PRIVATE_KEY_ID
      ? { private_key_id: process.env.FIREBASE_PRIVATE_KEY_ID }
      : {}),
    ...(process.env.FIREBASE_CLIENT_ID
      ? { client_id: process.env.FIREBASE_CLIENT_ID }
      : {}),
    ...(process.env.FIREBASE_AUTH_URI
      ? { auth_uri: process.env.FIREBASE_AUTH_URI }
      : {}),
    ...(process.env.FIREBASE_TOKEN_URI
      ? { token_uri: process.env.FIREBASE_TOKEN_URI }
      : {}),
    ...(process.env.FIREBASE_AUTH_PROVIDER_X509_CERT_URL
      ? { auth_provider_x509_cert_url: process.env.FIREBASE_AUTH_PROVIDER_X509_CERT_URL }
      : {}),
    ...(process.env.FIREBASE_CLIENT_X509_CERT_URL
      ? { client_x509_cert_url: process.env.FIREBASE_CLIENT_X509_CERT_URL }
      : {}),
  };
}