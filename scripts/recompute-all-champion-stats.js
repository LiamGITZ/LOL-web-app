#!/usr/bin/env node
"use strict";

require("dotenv").config();
const admin = require("firebase-admin");

const MATCH_COLLECTION = "matchHistoryUsers";
const SEASON_START_ISO = process.env.SEASON_START_ISO || "2026-01-09T00:00:00Z";
const SEASON_START_MS = new Date(SEASON_START_ISO).getTime();
const SOLO_DUO_QUEUE = 420;
const PAGE_SIZE = 100;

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

  throw new Error("FIREBASE_SERVICE_ACCOUNT_KEY must be valid JSON or base64-encoded JSON.");
}

function finalizeChampionStats(champMap) {
  return Array.from(champMap.values()).map((entry) => {
    const wr = entry.games ? Math.round((entry.wins / entry.games) * 100) : 0;
    const kda = entry.deaths === 0 ? entry.kills + entry.assists : (entry.kills + entry.assists) / entry.deaths;
    const avgKills = entry.games ? entry.kills / entry.games : 0;
    const avgDeaths = entry.games ? entry.deaths / entry.games : 0;
    const avgAssists = entry.games ? entry.assists / entry.games : 0;

    const opponents = Object.entries(entry.opponents || {})
      .map(([name, stat]) => ({
        name,
        games: stat.games,
        wr: stat.games ? Math.round((stat.wins / stat.games) * 100) : 0
      }))
      .sort((a, b) => b.games - a.games || b.wr - a.wr);

    const items = Object.entries(entry.items || {})
      .map(([itemId, stat]) => ({
        itemId: Number(itemId),
        games: stat.games,
        wr: stat.games ? Math.round((stat.wins / stat.games) * 100) : 0
      }))
      .filter((item) => item.itemId > 0 && item.games > 0)
      .sort((a, b) => b.games - a.games || b.wr - a.wr);

    return {
      championName: entry.championName,
      games: entry.games,
      wins: entry.wins,
      kills: entry.kills,
      deaths: entry.deaths,
      assists: entry.assists,
      wr,
      kda: Number(kda.toFixed(2)),
      avgKills: Number(avgKills.toFixed(1)),
      avgDeaths: Number(avgDeaths.toFixed(1)),
      avgAssists: Number(avgAssists.toFixed(1)),
      opponents,
      items
    };
  });
}

function computeChampionStats(matches, puuid) {
  const champMap = new Map();

  for (const match of matches) {
    if (match?.info?.queueId !== SOLO_DUO_QUEUE) continue;

    const participant = (match.info?.participants || []).find((p) => p.puuid === puuid);
    if (!participant) continue;

    const opponent = (match.info?.participants || []).find(
      (p) => p.teamId !== participant.teamId && p.teamPosition === participant.teamPosition
    );

    const key = participant.championName;
    const entry = champMap.get(key) || {
      championName: key,
      games: 0,
      wins: 0,
      kills: 0,
      deaths: 0,
      assists: 0,
      opponents: {},
      items: {}
    };

    entry.games += 1;
    entry.wins += participant.win ? 1 : 0;
    entry.kills += participant.kills || 0;
    entry.deaths += participant.deaths || 0;
    entry.assists += participant.assists || 0;

    if (opponent?.championName) {
      const oppKey = opponent.championName;
      const opp = entry.opponents[oppKey] || { games: 0, wins: 0 };
      opp.games += 1;
      opp.wins += participant.win ? 1 : 0;
      entry.opponents[oppKey] = opp;
    }

    const uniqueItems = [
      participant.item0,
      participant.item1,
      participant.item2,
      participant.item3,
      participant.item4,
      participant.item5
    ]
      .map((id) => Number(id || 0))
      .filter((id) => id > 0)
      .filter((id, idx, arr) => arr.indexOf(id) === idx);

    for (const itemId of uniqueItems) {
      const item = entry.items[itemId] || { games: 0, wins: 0 };
      item.games += 1;
      item.wins += participant.win ? 1 : 0;
      entry.items[itemId] = item;
    }

    champMap.set(key, entry);
  }

  return finalizeChampionStats(champMap);
}

async function readAllSeasonMatches(docRef) {
  const snapshot = await docRef
    .collection("matches")
    .where("gameEndTimestamp", ">=", SEASON_START_MS)
    .orderBy("gameEndTimestamp", "desc")
    .get();

  return snapshot.docs.map((doc) => doc.data().match).filter(Boolean);
}

async function updateUserChampionStats(docRef, puuid) {
  const matches = await readAllSeasonMatches(docRef);
  const championStats = computeChampionStats(matches, puuid);
  const updatedAt = new Date().toISOString();

  await docRef.set(
    {
      championStats,
      championStatsUpdatedAt: updatedAt
    },
    { merge: true }
  );

  return {
    matches: matches.length,
    champs: championStats.length
  };
}

async function main() {
  const serviceAccount = parseServiceAccount();
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    projectId: process.env.FIREBASE_PROJECT_ID || serviceAccount.project_id
  });

  const db = admin.firestore();
  let lastDoc = null;
  let usersSeen = 0;
  let usersUpdated = 0;

  console.log(`Recomputing champion stats from Firebase only (season start: ${SEASON_START_ISO})`);

  while (true) {
    let query = db.collection(MATCH_COLLECTION).orderBy(admin.firestore.FieldPath.documentId()).limit(PAGE_SIZE);
    if (lastDoc) {
      query = query.startAfter(lastDoc);
    }

    const snapshot = await query.get();
    if (snapshot.empty) break;

    for (const userDoc of snapshot.docs) {
      usersSeen += 1;
      lastDoc = userDoc;
      const data = userDoc.data() || {};
      const puuid = data.puuid;
      if (!puuid) {
        console.log(`- skipped ${userDoc.id} (missing puuid)`);
        continue;
      }

      const result = await updateUserChampionStats(userDoc.ref, puuid);
      usersUpdated += 1;
      console.log(`- updated ${userDoc.id}: ${result.champs} champs from ${result.matches} matches`);
    }
  }

  console.log(`Done. Seen ${usersSeen} users, updated ${usersUpdated}.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
