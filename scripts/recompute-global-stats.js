"use strict";

require("dotenv").config();

const { initializeFirebase, readAllCachedMatches } = require("../api_calls/firebase_api_calls");

const MATCH_COLLECTION = "matchHistoryUsers";
const GLOBAL_STATS_COLLECTION = "globalChampionStats";
const GLOBAL_STATS_DOC = "aggregate";
const GLOBAL_STATS_SUBCOLLECTION = "champions";
const GLOBAL_MATCH_INDEX_COLLECTION = "globalMatchIndex";

function normalizeChampionStats(statsArray) {
  const map = new Map();
  (statsArray || []).forEach((entry) => {
    if (!entry?.championName) return;
    const normalizedOpponents = Array.isArray(entry.opponents)
      ? entry.opponents.reduce((acc, opp) => {
          if (!opp?.name) return acc;
          acc[opp.name] = {
            games: opp.games || 0,
            wins: Math.round(((opp.wr || 0) / 100) * (opp.games || 0))
          };
          return acc;
        }, {})
      : entry.opponents || {};
    const normalizedItems = Array.isArray(entry.items)
      ? entry.items.reduce((acc, item) => {
          const id = Number(item?.itemId || item?.id || 0);
          if (!id) return acc;
          acc[id] = {
            games: item.games || 0,
            wins: Math.round(((item.wr || 0) / 100) * (item.games || 0))
          };
          return acc;
        }, {})
      : entry.items || {};
    map.set(entry.championName, {
      championName: entry.championName,
      games: entry.games || 0,
      wins: entry.wins || 0,
      kills: entry.kills || 0,
      deaths: entry.deaths || 0,
      assists: entry.assists || 0,
      opponents: normalizedOpponents,
      items: normalizedItems
    });
  });
  return map;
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
      ...entry,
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

function updateChampionStatsGlobal(existingStats, matches) {
  const champMap = normalizeChampionStats(existingStats);
  matches.forEach((match) => {
    if (match?.info?.queueId !== 420) return;
    (match.info?.participants || []).forEach((participant) => {
      if (!participant?.championName) return;
      const opponent = (match.info?.participants || []).find(
        (p) => p.teamId !== participant.teamId && p.teamPosition === participant.teamPosition
      );
      const key = participant.championName;
      const entry =
        champMap.get(key) || {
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
      const builtItems = [
        participant.item0,
        participant.item1,
        participant.item2,
        participant.item3,
        participant.item4,
        participant.item5
      ]
        .map((id) => Number(id || 0))
        .filter((id) => id > 0);
      const uniqueItems = [...new Set(builtItems)];
      uniqueItems.forEach((itemId) => {
        const item = entry.items[itemId] || { games: 0, wins: 0 };
        item.games += 1;
        item.wins += participant.win ? 1 : 0;
        entry.items[itemId] = item;
      });
      champMap.set(key, entry);
    });
  });
  return finalizeChampionStats(champMap);
}

async function rebuildGlobalMatchIndex(db) {
  const usersSnap = await db.collection(MATCH_COLLECTION).get();
  let batch = db.batch();
  let pending = 0;
  let processed = 0;

  for (const userDoc of usersSnap.docs) {
    const matchesSnap = await userDoc.ref
      .collection("matches")
      .select("matchId", "gameEndTimestamp")
      .get();
    for (const matchDoc of matchesSnap.docs) {
      const data = matchDoc.data() || {};
      const matchId = data.matchId || matchDoc.id;
      if (!matchId) continue;
      const ref = db.collection(GLOBAL_MATCH_INDEX_COLLECTION).doc(matchId);
      batch.set(
        ref,
        {
          matchId,
          matchPath: matchDoc.ref.path,
          gameEndTimestamp: data.gameEndTimestamp || 0,
          processed: true
        },
        { merge: true }
      );
      pending += 1;
      processed += 1;
      if (pending >= 400) {
        await batch.commit();
        batch = db.batch();
        pending = 0;
        console.log(`Rebuilt index for ${processed} matches...`);
      }
    }
  }

  if (pending > 0) {
    await batch.commit();
  }
  console.log(`Rebuilt global match index for ${processed} matches.`);
}

async function main() {
  const db = initializeFirebase();
  const matches = await readAllCachedMatches(db, MATCH_COLLECTION);

  if (!matches.length) {
    console.log("No cached matches found. Nothing to recompute.");
    return;
  }

  const totalMatches = matches.length;
  const batchSize = 200;
  let championStats = [];

  for (let i = 0; i < totalMatches; i += batchSize) {
    const batch = matches.slice(i, i + batchSize);
    championStats = updateChampionStatsGlobal(championStats, batch);
    const completed = Math.min(i + batch.length, totalMatches);
    console.log(`Processed ${completed}/${totalMatches} matches...`);
  }

  const gameVersion = matches[0]?.info?.gameVersion || null;

  let batch = db.batch();
  let pending = 0;
  for (const stat of championStats) {
    const ref = db
      .collection(GLOBAL_STATS_COLLECTION)
      .doc(GLOBAL_STATS_DOC)
      .collection(GLOBAL_STATS_SUBCOLLECTION)
      .doc(stat.championName);
    batch.set(ref, stat, { merge: true });
    pending += 1;
    if (pending >= 400) {
      await batch.commit();
      batch = db.batch();
      pending = 0;
    }
  }
  if (pending > 0) {
    await batch.commit();
  }

  await db.collection(GLOBAL_STATS_COLLECTION).doc(GLOBAL_STATS_DOC).set(
    {
      gameVersion,
      updatedAt: new Date().toISOString()
    },
    { merge: true }
  );

  await rebuildGlobalMatchIndex(db);

  console.log(`Recomputed global stats from ${matches.length} matches.`);
}

main().catch((error) => {
  console.error("Failed to recompute global stats:", error);
  process.exitCode = 1;
});
