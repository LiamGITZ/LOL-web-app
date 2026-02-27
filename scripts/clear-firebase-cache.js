#!/usr/bin/env node
"use strict";

require("dotenv").config();
const admin = require("firebase-admin");

function parseServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
  if (!raw) {
    throw new Error("Missing FIREBASE_SERVICE_ACCOUNT_KEY in environment variables.");
  }

  const candidates = [raw];
  try {
    candidates.push(Buffer.from(raw, "base64").toString("utf8"));
  } catch (error) {
    // Ignore base64 parse attempt errors.
  }

  for (const value of candidates) {
    try {
      return JSON.parse(value);
    } catch (error) {
      // Try next parse strategy.
    }
  }

  throw new Error("FIREBASE_SERVICE_ACCOUNT_KEY must be a valid JSON string or base64-encoded JSON.");
}

async function deleteCollection(db, collectionName, batchSize = 200) {
  const collectionRef = db.collection(collectionName);
  const snapshot = await collectionRef.limit(batchSize).get();
  if (snapshot.empty) return 0;

  const batch = db.batch();
  snapshot.docs.forEach((doc) => batch.delete(doc.ref));
  await batch.commit();
  return snapshot.size;
}

async function main() {
  const serviceAccount = parseServiceAccount();
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    projectId: process.env.FIREBASE_PROJECT_ID || serviceAccount.project_id
  });

  const db = admin.firestore();
  const target = "matchHistoryUsers";

  let total = 0;
  while (true) {
    const deleted = await deleteCollection(db, target);
    total += deleted;
    if (deleted === 0) break;
  }

  console.log(`Deleted ${total} documents from ${target}.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
