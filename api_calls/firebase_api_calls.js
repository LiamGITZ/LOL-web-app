"use strict";

const admin = require("firebase-admin");
let firebaseApiCallCount = 0;
const GLOBAL_MATCH_INDEX_COLLECTION = "globalMatchIndex";

// Tracks Firestore operations for debug visibility in the UI.
function countFirebaseCall() {
  firebaseApiCallCount += 1;
}

// Parses service account JSON from env.
// Supports raw JSON or base64-encoded JSON.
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

// Initializes Firebase Admin once and returns a Firestore handle.
function initializeFirebase() {
  const serviceAccount = parseServiceAccount();

  if (!admin.apps.length) {
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      projectId: process.env.FIREBASE_PROJECT_ID || serviceAccount.project_id
    });
  }

  return admin.firestore();
}

// Returns the user document reference for the match collection.
function getUserDocRef(db, matchCollection, docId) {
  return db.collection(matchCollection).doc(docId);
}

// Reads the user document for cached metadata (puuid, sync info, stats).
async function getUserDoc(db, matchCollection, docId) {
  countFirebaseCall();
  return getUserDocRef(db, matchCollection, docId).get();
}

// Reads a paginated slice of season matches ordered newest -> oldest.
// `beforeTimestamp` enables cursor-based infinite scroll pagination.
async function readMatchesPage(docRef, seasonStartUnix, count, beforeTimestamp) {
  const matchesRef = docRef.collection("matches");
  let query = matchesRef
    .where("gameEndTimestamp", ">=", seasonStartUnix * 1000)
    .orderBy("gameEndTimestamp", "desc");

  if (beforeTimestamp) {
    query = query.where("gameEndTimestamp", "<", beforeTimestamp);
  }

  countFirebaseCall();
  const snapshot = await query.limit(count).get();
  const matches = snapshot.docs.map((doc) => doc.data().match);
  const last = snapshot.docs[snapshot.docs.length - 1];
  const nextCursor = last ? last.get("gameEndTimestamp") : null;
  return { matches, nextCursor };
}

// Reads all season matches for full recomputation (e.g., champion stats).
async function readAllSeasonMatches(docRef, seasonStartUnix) {
  countFirebaseCall();
  const snapshot = await docRef
    .collection("matches")
    .where("gameEndTimestamp", ">=", seasonStartUnix * 1000)
    .orderBy("gameEndTimestamp", "desc")
    .get();

  return snapshot.docs.map((doc) => doc.data().match);
}

// Reads all cached matches across every user document (for global stats).
async function readAllCachedMatches(db, matchCollection) {
  countFirebaseCall();
  const snapshot = await db.collection(matchCollection).get();
  const allMatches = [];
  const seenMatchIds = new Set();
  for (const doc of snapshot.docs) {
    countFirebaseCall();
    const matchesSnap = await doc.ref.collection("matches").get();
    matchesSnap.docs.forEach((matchDoc) => {
      const match = matchDoc.data()?.match;
      const matchId = match?.metadata?.matchId;
      if (!match) return;
      if (matchId) {
        if (seenMatchIds.has(matchId)) return;
        seenMatchIds.add(matchId);
      }
      allMatches.push(match);
    });
  }
  return allMatches;
}

// Reads cached matches that have not yet been processed for global stats.
async function readNewCachedMatches(db, matchCollection, processedMatchIds) {
  countFirebaseCall();
  const snapshot = await db.collection(matchCollection).get();
  const newMatches = [];
  const newMatchIds = [];
  const seenMatchIds = new Set();

  for (const doc of snapshot.docs) {
    countFirebaseCall();
    const matchesSnap = await doc.ref.collection("matches").get();
    matchesSnap.docs.forEach((matchDoc) => {
      const match = matchDoc.data()?.match;
      const matchId = match?.metadata?.matchId || matchDoc.id;
      if (!match) return;
      if (seenMatchIds.has(matchId)) return;
      seenMatchIds.add(matchId);
      if (processedMatchIds && processedMatchIds.has(matchId)) return;
      newMatches.push(match);
      newMatchIds.push(matchId);
    });
  }

  return { matches: newMatches, matchIds: newMatchIds };
}

// Reads all cached season match document IDs for missing-match detection.
async function readAllSeasonMatchIds(docRef, seasonStartUnix) {
  countFirebaseCall();
  const snapshot = await docRef
    .collection("matches")
    .where("gameEndTimestamp", ">=", seasonStartUnix * 1000)
    .orderBy("gameEndTimestamp", "desc")
    .select()
    .get();

  return snapshot.docs.map((doc) => doc.id);
}

// Deletes any cached matches that are older than the configured season start.
async function deleteOldSeasonMatches(docRef, seasonStartUnix) {
  const matchesRef = docRef.collection("matches");
  while (true) {
    countFirebaseCall();
    const oldSnapshot = await matchesRef
      .where("gameEndTimestamp", "<", seasonStartUnix * 1000)
      .orderBy("gameEndTimestamp", "asc")
      .limit(200)
      .get();

    if (oldSnapshot.empty) break;

    let batch = docRef.firestore.batch();
    for (const doc of oldSnapshot.docs) {
      batch.delete(doc.ref);
    }
    countFirebaseCall();
    await batch.commit();
  }
}

// Reads the newest cached season match ID to stop refresh backfill early.
async function getLatestCachedMatchId(docRef, seasonStartUnix) {
  countFirebaseCall();
  const latestCachedSnapshot = await docRef
    .collection("matches")
    .where("gameEndTimestamp", ">=", seasonStartUnix * 1000)
    .orderBy("gameEndTimestamp", "desc")
    .limit(1)
    .get();

  return latestCachedSnapshot.empty ? null : latestCachedSnapshot.docs[0].id;
}

// Deletes cached season matches that are not in the requested queue.
// This cleans up older cache data created before strict queue filtering.
async function deleteNonSoloSeasonMatches(docRef, seasonStartUnix, queueId) {
  countFirebaseCall();
  const snapshot = await docRef
    .collection("matches")
    .where("gameEndTimestamp", ">=", seasonStartUnix * 1000)
    .orderBy("gameEndTimestamp", "desc")
    .get();

  let batch = docRef.firestore.batch();
  let pending = 0;

  for (const doc of snapshot.docs) {
    const queue = doc.data()?.match?.info?.queueId;
    if (queue === queueId) continue;
    batch.delete(doc.ref);
    pending += 1;

    if (pending >= 400) {
      countFirebaseCall();
      await batch.commit();
      batch = docRef.firestore.batch();
      pending = 0;
    }
  }

  if (pending > 0) {
    countFirebaseCall();
    await batch.commit();
  }
}

// Writes a batch of match payloads into `matches/{matchId}` docs.
// Returns how many documents were written.
async function writeMatches(docRef, matches, queueId) {
  let batch = docRef.firestore.batch();
  let indexBatch = docRef.firestore.batch();
  let written = 0;

  for (const match of matches) {
    const matchId = match?.metadata?.matchId;
    if (!matchId) continue;
    if (queueId && match?.info?.queueId !== queueId) continue;

    const matchDocRef = docRef.collection("matches").doc(matchId);
    batch.set(matchDocRef, {
      matchId,
      gameEndTimestamp: match.info?.gameEndTimestamp || match.info?.gameCreation || 0,
      match
    });

    const indexRef = docRef.firestore.collection(GLOBAL_MATCH_INDEX_COLLECTION).doc(matchId);
    indexBatch.set(
      indexRef,
      {
        matchId,
        gameEndTimestamp: match.info?.gameEndTimestamp || match.info?.gameCreation || 0,
        matchPath: matchDocRef.path,
        queueId: match.info?.queueId || null,
        processed: false
      },
      { merge: true }
    );

    written += 1;
  }

  if (written > 0) {
    countFirebaseCall();
    await batch.commit();
    countFirebaseCall();
    await indexBatch.commit();
  }

  return written;
}

// Reads new match index entries (processed == false).
async function readNewMatchesFromIndex(db, limit = 200) {
  countFirebaseCall();
  const snapshot = await db
    .collection(GLOBAL_MATCH_INDEX_COLLECTION)
    .where("processed", "==", false)
    .orderBy("gameEndTimestamp", "desc")
    .limit(limit)
    .get();

  const matchIds = [];
  const matchPaths = [];
  snapshot.docs.forEach((doc) => {
    const data = doc.data();
    if (!data) return;
    matchIds.push(doc.id);
    if (data.matchPath) {
      matchPaths.push(data.matchPath);
    } else if (data.matchId) {
      matchPaths.push(null);
    }
  });

  return { matchIds, matchPaths, docs: snapshot.docs };
}

async function markIndexProcessed(db, docRefs) {
  if (!docRefs.length) return;
  let batch = db.batch();
  let pending = 0;
  for (const docRef of docRefs) {
    batch.set(docRef.ref || docRef, { processed: true }, { merge: true });
    pending += 1;
    if (pending >= 400) {
      countFirebaseCall();
      await batch.commit();
      batch = db.batch();
      pending = 0;
    }
  }
  if (pending > 0) {
    countFirebaseCall();
    await batch.commit();
  }
}

async function fetchMatchesByPaths(db, paths) {
  const refs = paths.filter(Boolean).map((path) => db.doc(path));
  if (!refs.length) return [];
  countFirebaseCall();
  const snapshots = await db.getAll(...refs);
  return snapshots.map((snap) => snap.data()?.match).filter(Boolean);
}

// Updates user-level sync metadata after refresh.
async function setUserSyncMeta(docRef, payload) {
  countFirebaseCall();
  await docRef.set(payload, { merge: true });
}

// Stores precomputed champion stats snapshot for holistic UI rendering.
async function setChampionStats(docRef, championStats, updatedAt) {
  countFirebaseCall();
  await docRef.set(
    {
      championStats,
      championStatsUpdatedAt: updatedAt
    },
    { merge: true }
  );
}

module.exports = {
  initializeFirebase,
  getUserDocRef,
  getUserDoc,
  readMatchesPage,
  readAllSeasonMatches,
  readAllCachedMatches,
  readNewCachedMatches,
  readNewMatchesFromIndex,
  markIndexProcessed,
  fetchMatchesByPaths,
  readAllSeasonMatchIds,
  deleteOldSeasonMatches,
  getLatestCachedMatchId,
  deleteNonSoloSeasonMatches,
  writeMatches,
  setUserSyncMeta,
  setChampionStats,
  getApiCallCount: () => firebaseApiCallCount
};
