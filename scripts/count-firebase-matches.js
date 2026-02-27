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

function getCacheDocId(region, gameName, tagLine) {
  const safe = `${region}_${gameName}_${tagLine}`.toLowerCase();
  return safe.replace(/[^a-z0-9_]/g, "_");
}

async function main() {
  const [username, region = "americas"] = process.argv.slice(2);
  if (!username || !username.includes("#")) {
    throw new Error("Usage: node scripts/count-firebase-matches.js \"gameName#tagLine\" [region]");
  }

  const [gameName, tagLine] = username.split("#");
  const seasonStartIso = process.env.SEASON_START_ISO || "2026-01-09T00:00:00Z";
  const seasonStartMs = new Date(seasonStartIso).getTime();

  const serviceAccount = parseServiceAccount();
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    projectId: process.env.FIREBASE_PROJECT_ID || serviceAccount.project_id
  });

  const db = admin.firestore();
  const docId = getCacheDocId(region, gameName, tagLine);
  const docRef = db.collection("matchHistoryUsers").doc(docId);
  const userDoc = await docRef.get();
  if (!userDoc.exists) {
    console.log("No user document found.");
    return;
  }

  const snapshot = await docRef
    .collection("matches")
    .where("gameEndTimestamp", ">=", seasonStartMs)
    .get();

  console.log(`Matches since ${seasonStartIso}: ${snapshot.size}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
