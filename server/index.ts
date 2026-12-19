import "dotenv/config";
import express from "express";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import crypto from "node:crypto";
import { cert, getApps, initializeApp } from "firebase-admin/app";
import { getAuth as getAdminAuth } from "firebase-admin/auth";
import { getDatabase } from "firebase-admin/database";
import { createClient } from "@supabase/supabase-js";
import nodemailer from "nodemailer";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export async function createApp() {
  const app = express();
  app.use(express.json({ limit: "8mb" }));

  let serviceAccount: Record<string, unknown> | undefined;
  const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  const serviceAccountBase64 = process.env.FIREBASE_SERVICE_ACCOUNT_JSON_BASE64?.trim();
  if (serviceAccountJson) {
    try {
      serviceAccount = JSON.parse(serviceAccountJson);
    } catch (error) {
      console.error("FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON.", error);
    }
  } else if (serviceAccountBase64) {
    try {
      serviceAccount = JSON.parse(Buffer.from(serviceAccountBase64, "base64").toString("utf8"));
    } catch (error) {
      console.error("FIREBASE_SERVICE_ACCOUNT_JSON_BASE64 is not valid.", error);
    }
  }
  const databaseURL = process.env.FIREBASE_DATABASE_URL || process.env.VITE_FIREBASE_DATABASE_URL;
  const deviceAnnounceSecret = process.env.DEVICE_ANNOUNCE_SECRET;
  const adminApp = getApps()[0] ?? initializeApp({
    ...(serviceAccount ? { credential: cert(serviceAccount) } : {}),
    ...(databaseURL ? { databaseURL } : {}),
  });
  const adminAuth = getAdminAuth(adminApp);
  const adminDatabase = getDatabase(adminApp);
  const supabase = createClient(process.env.VITE_SUPABASE_URL ?? "", process.env.SUPABASE_SERVICE_ROLE_KEY ?? "");
  const bucket = process.env.SUPABASE_BUCKET || "incident-images";
  const adminVerificationCodes = new Map<string, { hash: string; expiresAt: number; attempts: number }>();
  const mailTransport = process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASSWORD
    ? nodemailer.createTransport({ host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT || 587), secure: Number(process.env.SMTP_PORT || 587) === 465, auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD } })
    : null;

  app.post("/api/devices/announce", async (req, res) => {
    try {
      if (!deviceAnnounceSecret || req.header("x-device-secret") !== deviceAnnounceSecret) return res.status(401).json({ error: "Unauthorized device announcement." });
      const deviceId = String(req.body?.deviceId || "").trim();
      if (!/^SLOPE-[A-Z0-9-]{4,40}$/.test(deviceId)) return res.status(400).json({ error: "Invalid device ID." });
      const ref = adminDatabase.ref(`monitoringDevices/${deviceId}`);
      const existing = await ref.get();
      if (existing.exists()) return res.json({ created: false, device: existing.val() });
      const now = Date.now();
      const device = { deviceId, name: "ESP32 Monitoring Device", pairingStatus: "unpaired", connectionStatus: "online", createdAt: now, lastCommunicationAt: now, sensorTypes: ["rain", "soilMoisture", "tilt", "vibration"] };
      const created = await ref.transaction((value) => value ?? device);
      const result = created.snapshot.val();
      res.status(201).json({ created: created.committed, device: result });
    } catch (error) { console.error("Device announcement failed", error); res.status(500).json({ error: "Unable to announce device." }); }
  });

  const requireAdmin = async (req: express.Request) => {
    const authorization = req.header("authorization") ?? "";
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    const decoded = await adminAuth.verifyIdToken(token);
    const profile = (await adminDatabase.ref(`users/${decoded.uid}`).get()).val() ?? {};
    const role = String(profile.role ?? decoded.role ?? decoded.userRole ?? "").toLowerCase();
    if (profile.admin !== true && decoded.admin !== true && !["admin", "administrator", "bdrrmc", "superadmin"].includes(role)) {
      const error = new Error("Administrator access is required.");
      (error as Error & { status?: number }).status = 403;
      throw error;
    }
    return decoded;
  };

  app.post("/api/admin-verification/send", async (req, res) => {
    try {
      const decoded = await requireAdmin(req);
      const profile = (await adminDatabase.ref(`users/${decoded.uid}`).get()).val() ?? {};
      if (String(profile.role || "").toLowerCase().replace(/[\s_-]/g, "") !== "superadmin") return res.status(403).json({ error: "Super admin access is required." });
      const email = String(req.body?.email || "").trim().toLowerCase();
      if (!/^[^\s@]+@gmail\.com$/.test(email)) return res.status(400).json({ error: "Enter a valid Gmail address." });
      if (!mailTransport) return res.status(503).json({ error: "SMTP email service is not configured." });
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
      adminVerificationCodes.set(email, { hash: crypto.createHash("sha256").update(code).digest("hex"), expiresAt: Date.now() + 5 * 60 * 1000, attempts: 0 });
      await mailTransport.sendMail({ from: process.env.EMAIL_FROM || process.env.SMTP_USER, to: email, subject: "SlopeSense administrator verification code", text: `Your SlopeSense administrator verification code is ${code}. It expires in 5 minutes.` });
      return res.json({ ok: true, expiresInSeconds: 300 });
    } catch (error) { return res.status(500).json({ error: (error as { message?: string }).message || "Unable to send verification code." }); }
  });

  app.post("/api/admin-verification/verify", async (req, res) => {
    try {
      const decoded = await requireAdmin(req);
      const profile = (await adminDatabase.ref(`users/${decoded.uid}`).get()).val() ?? {};
      if (String(profile.role || "").toLowerCase().replace(/[\s_-]/g, "") !== "superadmin") return res.status(403).json({ error: "Super admin access is required." });
      const email = String(req.body?.email || "").trim().toLowerCase();
      const code = String(req.body?.code || "").trim();
      const entry = adminVerificationCodes.get(email);
      if (!entry || Date.now() > entry.expiresAt || entry.attempts >= 5) return res.status(400).json({ error: "The verification code is invalid or expired." });
      entry.attempts += 1;
      if (crypto.createHash("sha256").update(code).digest("hex") !== entry.hash) return res.status(400).json({ error: "The verification code is invalid or expired." });
      adminVerificationCodes.delete(email);
      return res.json({ ok: true });
    } catch (error) { return res.status(500).json({ error: "Unable to verify the code." }); }
  });

  app.post("/api/admins", async (req, res) => {
    try {
      const creator = await requireAdmin(req);
      const email = String(req.body?.email || "").trim().toLowerCase();
      const password = String(req.body?.password || crypto.randomBytes(9).toString("base64url"));
      const fullName = String(req.body?.fullName || "").trim();
      const phone = String(req.body?.phone || "").trim();
      if (!email || !password || password.length < 6 || !fullName) {
        return res.status(400).json({ error: "Full name, email, and a password of at least 6 characters are required." });
      }
      const user = await adminAuth.createUser({ email, password, displayName: fullName });
      await adminDatabase.ref(`users/${user.uid}`).set({
        uid: user.uid, email, fullName, phone, role: "administrator", admin: true,
        memberSince: Date.now(), createdBy: creator.uid,
      });
      return res.status(201).json({ uid: user.uid, email, temporaryPassword: password });
    } catch (error) {
      const status = (error as { status?: number }).status ?? 500;
      return res.status(status).json({ error: status === 403 ? "Administrator access is required." : (error as { message?: string }).message || "Unable to create administrator." });
    }
  });

  app.post("/api/admin-requests", async (req, res) => {
    try {
      const email = String(req.body?.email || "").trim().toLowerCase();
      const fullName = String(req.body?.fullName || "").trim();
      if (!email || !fullName) return res.status(400).json({ error: "Full name and email are required." });
      const request = { email, fullName, status: "pending", requestedAt: Date.now() };
      const created = await adminDatabase.ref("adminRequests").push(request);
      return res.status(201).json({ id: created.key });
    } catch { return res.status(500).json({ error: "Unable to submit the administrator request." }); }
  });

  app.get("/api/admin-requests", async (req, res) => {
    try { await requireAdmin(req); return res.json((await adminDatabase.ref("adminRequests").get()).val() ?? {}); }
    catch (error) { return res.status((error as { status?: number }).status ?? 401).json({ error: "Unable to load administrator requests." }); }
  });

  app.get("/api/admins", async (req, res) => {
    try {
      await requireAdmin(req);
      const profiles = (await adminDatabase.ref("users").get()).val() ?? {};
      const admins = Object.entries(profiles).filter(([, profile]: any) => profile?.admin === true || ["admin", "administrator", "bdrrmc", "superadmin"].includes(String(profile?.role || "").toLowerCase())).map(([uid, profile]: any) => ({ uid, email: profile.email || "", fullName: profile.fullName || "", phone: profile.phone || "", role: profile.role || "administrator", memberSince: profile.memberSince || null }));
      return res.json(admins);
    } catch (error) { return res.status((error as { status?: number }).status ?? 401).json({ error: "Unable to load administrator accounts." }); }
  });

  app.post("/api/admins/bootstrap", async (req, res) => {
    try {
      const profiles = (await adminDatabase.ref("users").get()).val() ?? {};
      const hasAdmin = Object.values(profiles).some((profile: any) => profile?.admin === true || ["admin", "administrator", "bdrrmc", "superadmin"].includes(String(profile?.role || "").toLowerCase()));
      if (hasAdmin) return res.status(409).json({ error: "An administrator already exists. Ask an existing administrator to create your account." });
      const email = String(req.body?.email || "").trim().toLowerCase();
      const password = String(req.body?.password || "");
      const fullName = String(req.body?.fullName || "").trim();
      if (!email || !fullName || password.length < 6) return res.status(400).json({ error: "Full name, email, and a password of at least 6 characters are required." });
      const user = await adminAuth.createUser({ email, password, displayName: fullName });
      await adminDatabase.ref(`users/${user.uid}`).set({ uid: user.uid, email, fullName, phone: String(req.body?.phone || "").trim(), role: "administrator", admin: true, memberSince: Date.now() });
      return res.status(201).json({ email });
    } catch (error) { return res.status(500).json({ error: (error as { message?: string }).message || "Unable to create administrator." }); }
  });

  app.get("/api/devices", async (req, res) => {
    try { await requireAdmin(req); res.json((await adminDatabase.ref("monitoringDevices").get()).val() ?? {}); }
    catch (error) { res.status((error as { status?: number }).status ?? 401).json({ error: "Unable to load monitoring devices." }); }
  });

  app.post("/api/devices/prepare", async (req, res) => {
    try {
      const decoded = await requireAdmin(req);
      const deviceId = String(req.body?.deviceId || "").trim();
      const pairingToken = String(req.body?.pairingToken || "");
      if (!/^SLOPE-[A-Z0-9-]{4,40}$/.test(deviceId) || pairingToken.length < 16) return res.status(400).json({ error: "Invalid device identity." });
      const now = Date.now();
      const tokenHash = crypto.createHash("sha256").update(pairingToken).digest("hex");
      const result = await adminDatabase.ref(`monitoringDevices/${deviceId}`).transaction((device: any) => {
        if (device?.pairingStatus === "paired" && device.assignedAdminUid !== decoded.uid) return;
        return { ...(device || {}), deviceId, name: device?.name || "ESP32 Monitoring Device", pairingStatus: "unpaired", connectionStatus: "offline", tokenHash, tokenExpiresAt: now + 10 * 60 * 1000, createdAt: device?.createdAt || now, createdBy: device?.createdBy || decoded.uid, sensorTypes: device?.sensorTypes || ["rain", "soilMoisture", "tilt", "vibration"] };
      });
      if (!result.committed) return res.status(409).json({ error: "Device is already assigned to another administrator." });
      res.json({ deviceId });
    } catch (error) { res.status((error as { status?: number }).status ?? 401).json({ error: "Unable to prepare device." }); }
  });

  app.post("/api/devices/register", async (req, res) => {
    try {
      const decoded = await requireAdmin(req);
      const deviceId = `SLOPE-${crypto.randomBytes(6).toString("hex").toUpperCase()}`;
      const pairingToken = crypto.randomBytes(24).toString("base64url");
      const tokenHash = crypto.createHash("sha256").update(pairingToken).digest("hex");
      const now = Date.now();
      await adminDatabase.ref(`monitoringDevices/${deviceId}`).set({ deviceId, name: req.body?.name?.trim() || "ESP32 Monitoring Device", pairingStatus: "unpaired", connectionStatus: "offline", tokenHash, tokenExpiresAt: now + 24 * 60 * 60 * 1000, createdAt: now, createdBy: decoded.uid, sensorTypes: ["rain", "soilMoisture", "tilt", "vibration"] });
      res.status(201).json({ deviceId, pairingToken, expiresAt: now + 24 * 60 * 60 * 1000 });
    } catch (error) { res.status((error as { status?: number }).status ?? 401).json({ error: "Unable to register monitoring device." }); }
  });

  app.post("/api/devices/pair", async (req, res) => {
    try {
      const decoded = await requireAdmin(req);
      const { deviceId, pairingToken, location } = req.body ?? {};
      if (!deviceId || !pairingToken || !location?.trim()) return res.status(400).json({ error: "Device, pairing token, and deployment location are required." });
      const deviceRef = adminDatabase.ref(`monitoringDevices/${deviceId}`);
      const result = await deviceRef.transaction((device: any) => {
        if (!device) return;
        if (device.pairingStatus === "paired") return;
        const hash = crypto.createHash("sha256").update(String(pairingToken)).digest("hex");
        if (device.tokenHash !== hash || Number(device.tokenExpiresAt) < Date.now()) return;
        return { ...device, pairingStatus: "paired", tokenHash: null, tokenExpiresAt: null, assignedLocation: location.trim(), assignedAdminUid: decoded.uid, pairedAt: Date.now(), pairedBy: decoded.uid, pairedByUid: decoded.uid, pairedByEmail: decoded.email || null, qrRemovedAt: null, pairingQrPayload: JSON.stringify({ type: "slopesense-device", deviceId: device.deviceId, name: device.name || "ESP32 Monitoring Device", destination: `${process.env.PUBLIC_WEB_URL || "https://slope-sense-web.vercel.app"}/devices/${device.deviceId}`, sensorTypes: device.sensorTypes || ["rain", "soilMoisture", "tilt", "vibration"] }) };
      });
      if (!result.committed) return res.status(409).json({ error: "The token is invalid, expired, or the device is already paired." });
      res.json(result.snapshot.val());
    } catch (error) { res.status((error as { status?: number }).status ?? 401).json({ error: "Unable to pair monitoring device." }); }
  });

  app.get("/api/devices/:deviceId/qr", async (req, res) => {
    try {
      const decoded = await requireAdmin(req);
      const snapshot = await adminDatabase.ref(`monitoringDevices/${req.params.deviceId}`).get();
      const device = snapshot.val();
      if (!device || device.pairingStatus !== "paired" || device.assignedAdminUid !== decoded.uid) return res.status(404).json({ error: "Paired device not found." });
      res.json({ deviceId: device.deviceId, payload: device.pairingQrPayload, sensors: device.sensorTypes || ["rain", "soilMoisture", "tilt", "vibration"] });
    } catch (error) { res.status((error as { status?: number }).status ?? 401).json({ error: "Unable to load device QR data." }); }
  });

  app.post("/api/devices/:deviceId/unpair", async (req, res) => {
    try { const decoded = await requireAdmin(req); const ref = adminDatabase.ref(`monitoringDevices/${req.params.deviceId}`); await ref.update({ pairingStatus: "unpaired", assignedLocation: null, unpairedAt: Date.now(), unpairedBy: decoded.uid }); res.json({ ok: true }); }
    catch (error) { res.status((error as { status?: number }).status ?? 401).json({ error: "Unable to unpair monitoring device." }); }
  });

  app.post("/api/incident-images", async (req, res) => {
    try {
      const authorization = req.header("authorization") ?? "";
      const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
      const decoded = await adminAuth.verifyIdToken(token);
      const { reportId, mimeType, base64 } = req.body ?? {};
      if (!reportId || !base64 || !["image/jpeg", "image/png", "image/webp"].includes(mimeType)) {
        res.status(400).json({ error: "A valid image and report ID are required." });
        return;
      }
      const data = Buffer.from(String(base64), "base64");
      if (data.length > 5 * 1024 * 1024) {
        res.status(413).json({ error: "Images must be 5 MB or smaller." });
        return;
      }
      const extension = mimeType === "image/png" ? "png" : mimeType === "image/webp" ? "webp" : "jpg";
      const path = `incident-reports/${decoded.uid}/${reportId}/${crypto.randomUUID()}.${extension}`;
      const upload = await supabase.storage.from(bucket).upload(path, data, { contentType: mimeType, upsert: false });
      if (upload.error) throw upload.error;
      const signed = await supabase.storage.from(bucket).createSignedUrl(path, 60 * 60 * 24 * 30);
      if (signed.error || !signed.data?.signedUrl) throw signed.error ?? new Error("Unable to create image URL");
      res.json({ path, url: signed.data.signedUrl });
    } catch (error) {
      console.error("Incident image upload failed", error);
      res.status(401).json({ error: "Unable to upload the incident image." });
    }
  });

  // Serve static files from dist/public
  const staticPath = fs.existsSync(path.resolve(__dirname, "public"))
    ? path.resolve(__dirname, "public")
    : path.resolve(__dirname, "..", "dist", "public");

  app.use(express.static(staticPath));

  // Handle client-side routing - serve index.html for all routes
  app.get("*", (_req, res) => {
    res.sendFile(path.join(staticPath, "index.html"));
  });

  const port = process.env.PORT || 3000;

  return app;
}

if (!process.env.VERCEL) {
  createApp().then((app) => app.listen(process.env.PORT || 3000, () => {
    console.log(`Server running on http://localhost:${process.env.PORT || 3000}/`);
  })).catch(console.error);
}
