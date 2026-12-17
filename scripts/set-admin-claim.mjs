import "dotenv/config";
import { cert, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";

const uid = process.argv[2];
if (!uid) throw new Error("Usage: node scripts/set-admin-claim.mjs FIREBASE_AUTH_UID");
const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
if (!serviceAccount) throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON must be set on the trusted machine running this script.");
const app = initializeApp({ credential: cert(JSON.parse(serviceAccount)) });
await getAuth(app).setCustomUserClaims(uid, { admin: true, role: "admin" });
console.log(`Admin access granted to Firebase UID ${uid}. The user must sign out and sign in again.`);
