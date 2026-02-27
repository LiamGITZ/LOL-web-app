require("dotenv").config();

const express = require("express");
const { createRiotApiClient } = require("./api_calls/riot_api_calls");
const {
  initializeFirebase,
  getUserDocRef,
  getUserDoc,
  readMatchesPage,
  readAllSeasonMatches,
  readAllCachedMatches,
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
  getApiCallCount: getFirebaseApiCallCount
} = require("./api_calls/firebase_api_calls");

const app = express();
const PORT = Number(process.env.PORT || 3000);
const RIOT_API_KEY = process.env.RIOT_API_KEY;
const DEFAULT_MATCH_COUNT = Number(process.env.DEFAULT_MATCH_COUNT || 20);
const MAX_MATCH_COUNT = 20;
const MATCH_COLLECTION = "matchHistoryUsers";
const GLOBAL_STATS_COLLECTION = "globalChampionStats";
const GLOBAL_STATS_DOC = "aggregate";
const GLOBAL_STATS_SUBCOLLECTION = "champions";
const GLOBAL_MATCH_INDEX_COLLECTION = "globalMatchIndex";
const SEASON_START_ISO = process.env.SEASON_START_ISO || "2026-01-09T00:00:00Z";
const SEASON_START_UNIX = Math.floor(new Date(SEASON_START_ISO).getTime() / 1000);
const SOLO_DUO_QUEUE = 420;
const RIOT_MATCH_PAGE_SIZE = Math.min(Number(process.env.RIOT_MATCH_PAGE_SIZE || 100), 100);
const RIOT_PER_SECOND = Number(process.env.RIOT_PER_SECOND || 10);
const RIOT_PER_2_MIN = Number(process.env.RIOT_PER_2_MIN || 90);
const REFRESH_DETAIL_BATCH_SIZE = 20;
const DEBUG_API_CALLS = process.argv.includes("--debug") || process.env.DEBUG_API_CALLS === "1";

const db = initializeFirebase();
const riotApi = createRiotApiClient({
  apiKey: RIOT_API_KEY,
  perSecond: RIOT_PER_SECOND,
  perTwoMin: RIOT_PER_2_MIN,
  soloQueueId: SOLO_DUO_QUEUE
});
const refreshProgress = new Map();

app.use(express.json());
app.use(express.static("public"));

function parseRiotId(input) {
  const normalized = (input || "").trim();
  const [gameName, tagLine] = normalized.split("#");

  if (!gameName || !tagLine) {
    return null;
  }

  return {
    gameName: gameName.trim(),
    tagLine: tagLine.trim()
  };
}

function getCacheDocId(region, gameName, tagLine) {
  const safe = `${region}_${gameName}_${tagLine}`.toLowerCase();
  return safe.replace(/[^a-z0-9_]/g, "_");
}

function getRefreshKey(region, gameName, tagLine) {
  return getCacheDocId(region, gameName, tagLine);
}

function setRefreshProgress(key, patch) {
  const existing = refreshProgress.get(key) || {};
  refreshProgress.set(key, {
    ...existing,
    ...patch,
    updatedAt: new Date().toISOString()
  });
}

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

function updateChampionStats(existingStats, matches, puuid) {
  const champMap = normalizeChampionStats(existingStats);
  matches.forEach((match) => {
    if (match?.info?.queueId !== 420) return;
    const participant = (match.info?.participants || []).find((p) => p.puuid === puuid);
    if (!participant) return;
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
    const builtItems = [participant.item0, participant.item1, participant.item2, participant.item3, participant.item4, participant.item5]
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
  return finalizeChampionStats(champMap);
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

function extractPlayerProfile(matches, puuid) {
  for (const match of matches || []) {
    const participant = (match?.info?.participants || []).find((p) => p.puuid === puuid);
    if (!participant) continue;
    return {
      profileIconId: Number(participant.profileIcon || 0) || null,
      summonerLevel: Number(participant.summonerLevel || 0) || null
    };
  }
  return {
    profileIconId: null,
    summonerLevel: null
  };
}

app.get("/api/match-history", async (req, res) => {
  try {
    const username = String(req.query.username || "");
    const region = String(req.query.region || "americas");
    const count = Math.max(1, Math.min(Number(req.query.count) || DEFAULT_MATCH_COUNT, MAX_MATCH_COUNT));
    const before = req.query.before ? Number(req.query.before) : null;
    const riotId = parseRiotId(username);

    if (!riotId) {
      return res.status(400).json({
        error: "username must be in Riot ID format: gameName#tagLine"
      });
    }

    const { gameName, tagLine } = riotId;
    const docId = getCacheDocId(region, gameName, tagLine);
    const docRef = getUserDocRef(db, MATCH_COLLECTION, docId);
    const userDoc = await getUserDoc(db, MATCH_COLLECTION, docId);

    if (!userDoc.exists) {
      return res.status(404).json({
        error: "No cached match history found. Use Refresh to fetch from Riot."
      });
    }

    const page = await readMatchesPage(docRef, SEASON_START_UNIX, count, before && Number.isFinite(before) ? before : null);
    const derivedProfile = extractPlayerProfile(page.matches, userDoc.data().puuid || null);
    return res.json({
      source: "firebase-cache",
      region,
      gameName,
      tagLine,
      puuid: userDoc.data().puuid || null,
      accountId: userDoc.data().accountId || userDoc.data().puuid || null,
      profileIconId: userDoc.data().profileIconId || derivedProfile.profileIconId,
      summonerLevel: userDoc.data().summonerLevel || derivedProfile.summonerLevel,
      matchIds: page.matches.map((match) => match?.metadata?.matchId).filter(Boolean),
      matches: page.matches,
      championStats: userDoc.data().championStats || [],
      championStatsUpdatedAt: userDoc.data().championStatsUpdatedAt || null,
      fetchedAt: userDoc.data().lastSyncAt || null,
      nextCursor: page.nextCursor
    });
  } catch (error) {
    const status = error.status && Number.isInteger(error.status) ? error.status : 500;
    return res.status(status).json({
      error: error.message || "Unknown error"
    });
  }
});

app.get("/api/match-history/refresh-progress", async (req, res) => {
  try {
    const username = String(req.query.username || "");
    const region = String(req.query.region || "americas");
    const riotId = parseRiotId(username);

    if (!riotId) {
      return res.status(400).json({
        error: "username must be in Riot ID format: gameName#tagLine"
      });
    }

    const { gameName, tagLine } = riotId;
    const key = getRefreshKey(region, gameName, tagLine);
    const progress = refreshProgress.get(key);
    if (!progress) {
      return res.json({
        status: "idle",
        processed: 0,
        total: 0,
        updatedAt: null
      });
    }
    return res.json(progress);
  } catch (error) {
    const status = error.status && Number.isInteger(error.status) ? error.status : 500;
    return res.status(status).json({
      error: error.message || "Unknown error"
    });
  }
});

if (DEBUG_API_CALLS) {
  app.get("/api/debug/api-call-counts", (req, res) => {
    return res.json({
      riotApiCalls: riotApi.getApiCallCount(),
      firebaseApiCalls: getFirebaseApiCallCount()
    });
  });
}

app.post("/api/match-history/refresh", async (req, res) => {
  try {
    const username = String(req.body?.username || "");
    const region = String(req.body?.region || "americas");
    const requestedCount = Math.max(1, Math.min(Number(req.body?.count) || MAX_MATCH_COUNT, MAX_MATCH_COUNT));
    const before = req.body?.before ? Number(req.body.before) : null;
    const riotId = parseRiotId(username);

    if (!riotId) {
      return res.status(400).json({
        error: "username must be in Riot ID format: gameName#tagLine"
      });
    }

    const { gameName, tagLine } = riotId;
    const refreshKey = getRefreshKey(region, gameName, tagLine);
    setRefreshProgress(refreshKey, {
      status: "running",
      processed: 0,
      total: null,
      error: null
    });

    const docId = getCacheDocId(region, gameName, tagLine);
    const docRef = getUserDocRef(db, MATCH_COLLECTION, docId);
    const userDoc = await getUserDoc(db, MATCH_COLLECTION, docId);
    const pageSize = RIOT_MATCH_PAGE_SIZE;
    const seasonBackfillComplete = Boolean(userDoc.exists && userDoc.data().seasonBackfillComplete);
    let backfillCompleteAfterRefresh = seasonBackfillComplete;

    let puuid = userDoc.exists ? userDoc.data().puuid : null;
    if (!puuid) {
      const account = await riotApi.fetchRiotAccount(region, gameName, tagLine);
      puuid = account.puuid;
    }
    await deleteOldSeasonMatches(docRef, SEASON_START_UNIX);
    await deleteNonSoloSeasonMatches(docRef, SEASON_START_UNIX, SOLO_DUO_QUEUE);
    const newMatchIds = [];
    if (!seasonBackfillComplete) {
      const allSeasonMatchIds = [];
      let start = 0;
      let reachedSeasonStart = false;

      while (true) {
        const pageIds = await riotApi.fetchMatchIds(region, puuid, start, pageSize, {
          startTime: SEASON_START_UNIX
        });
        if (!pageIds.length) {
          reachedSeasonStart = true;
          break;
        }
        allSeasonMatchIds.push(...pageIds);
        if (pageIds.length < pageSize) {
          reachedSeasonStart = true;
          break;
        }
        start += pageSize;
      }

      const existingIds = new Set(await readAllSeasonMatchIds(docRef, SEASON_START_UNIX));
      for (const id of allSeasonMatchIds) {
        if (!existingIds.has(id)) {
          newMatchIds.push(id);
        }
      }

      backfillCompleteAfterRefresh = reachedSeasonStart;
    } else {
      const latestCachedMatchId = await getLatestCachedMatchId(docRef, SEASON_START_UNIX);
      let start = 0;
      let reachedLatestCached = false;

      while (true) {
        const pageIds = await riotApi.fetchMatchIds(region, puuid, start, pageSize, {
          startTime: SEASON_START_UNIX
        });
        if (!pageIds.length) break;

        for (const id of pageIds) {
          if (latestCachedMatchId && id === latestCachedMatchId) {
            reachedLatestCached = true;
            break;
          }
          newMatchIds.push(id);
        }

        if (reachedLatestCached) break;
        if (pageIds.length < pageSize) break;
        start += pageSize;
      }
    }

    const uniqueNewMatchIds = [...new Set(newMatchIds)];
    setRefreshProgress(refreshKey, {
      status: "running",
      processed: 0,
      total: uniqueNewMatchIds.length,
      error: null
    });

    let newMatches = [];
    if (uniqueNewMatchIds.length) {
      let processedCount = 0;
      for (let i = 0; i < uniqueNewMatchIds.length; i += REFRESH_DETAIL_BATCH_SIZE) {
        const batchIds = uniqueNewMatchIds.slice(i, i + REFRESH_DETAIL_BATCH_SIZE);
        const batchMatches = await riotApi.fetchMatches(region, batchIds);
        newMatches.push(...batchMatches);

        const writtenInBatch = await writeMatches(docRef, batchMatches, SOLO_DUO_QUEUE);
        if (writtenInBatch) {
          processedCount += writtenInBatch;
          setRefreshProgress(refreshKey, {
            status: "running",
            processed: processedCount,
            total: uniqueNewMatchIds.length,
            error: null
          });
        }
      }
    } else {
      setRefreshProgress(refreshKey, {
        status: "running",
        processed: 0,
        total: 0,
        error: null
      });
    }

    const syncedAt = new Date().toISOString();
    await setUserSyncMeta(
      docRef,
      {
        region,
        gameName,
        tagLine,
        puuid,
        lastSyncAt: syncedAt,
        lastSyncSource: "riot-api",
        seasonStartIso: SEASON_START_ISO,
        seasonBackfillComplete: backfillCompleteAfterRefresh
      }
    );

    const allSeasonMatches = await readAllSeasonMatches(docRef, SEASON_START_UNIX);
    const championStats = updateChampionStats([], allSeasonMatches, puuid);
    const page = await readMatchesPage(
      docRef,
      SEASON_START_UNIX,
      requestedCount,
      before && Number.isFinite(before) ? before : null
    );
    const derivedProfile = extractPlayerProfile(page.matches, puuid);
    await setUserSyncMeta(
      docRef,
      {
        accountId: puuid,
        profileIconId: derivedProfile.profileIconId,
        summonerLevel: derivedProfile.summonerLevel
      }
    );
    await setChampionStats(docRef, championStats, syncedAt);
    setRefreshProgress(refreshKey, {
      status: "completed",
      processed: uniqueNewMatchIds.length,
      total: uniqueNewMatchIds.length,
      error: null
    });
    return res.json({
      source: "riot-api",
      region,
      gameName,
      tagLine,
      puuid,
      accountId: puuid,
      profileIconId: derivedProfile.profileIconId,
      summonerLevel: derivedProfile.summonerLevel,
      matchIds: page.matches.map((match) => match?.metadata?.matchId).filter(Boolean),
      matches: page.matches,
      championStats,
      championStatsUpdatedAt: syncedAt,
      fetchedAt: syncedAt,
      nextCursor: page.nextCursor
    });
  } catch (error) {
    const username = String(req.body?.username || "");
    const region = String(req.body?.region || "americas");
    const riotId = parseRiotId(username);
    if (riotId) {
      const { gameName, tagLine } = riotId;
      setRefreshProgress(getRefreshKey(region, gameName, tagLine), {
        status: "error",
        error: error.message || "Unknown error"
      });
    }
    const status = error.status && Number.isInteger(error.status) ? error.status : 500;
    return res.status(status).json({
      error: error.message || "Unknown error"
    });
  }
});

app.get("/api/champion-stats", async (req, res) => {
  try {
    const username = String(req.query.username || "");
    const region = String(req.query.region || "americas");
    const riotId = parseRiotId(username);

    if (!riotId) {
      return res.status(400).json({
        error: "username must be in Riot ID format: gameName#tagLine"
      });
    }

    const { gameName, tagLine } = riotId;
    const docId = getCacheDocId(region, gameName, tagLine);
    const docRef = getUserDocRef(db, MATCH_COLLECTION, docId);
    const userDoc = await getUserDoc(db, MATCH_COLLECTION, docId);

    if (!userDoc.exists) {
      return res.status(404).json({
        error: "No cached match history found. Use Refresh to fetch from Riot."
      });
    }

    const data = userDoc.data();
    return res.json({
      source: "firebase-cache",
      region,
      gameName,
      tagLine,
      puuid: data.puuid || null,
      championStats: data.championStats || [],
      updatedAt: data.championStatsUpdatedAt || null
    });
  } catch (error) {
    const status = error.status && Number.isInteger(error.status) ? error.status : 500;
    return res.status(status).json({
      error: error.message || "Unknown error"
    });
  }
});

app.get("/api/global-champion-stats", async (req, res) => {
  try {
    const globalDocRef = db.collection(GLOBAL_STATS_COLLECTION).doc(GLOBAL_STATS_DOC);
    const globalSnapshot = await globalDocRef.get();
    const existingStatsSnapshot = await globalDocRef.collection(GLOBAL_STATS_SUBCOLLECTION).get();
    const existingStats = existingStatsSnapshot.docs.map((doc) => doc.data());

    const { matchIds: indexedIds, matchPaths, docs: indexedDocs } = await readNewMatchesFromIndex(db, 200);

    const directPaths = [];
    const missingPathIds = [];

    matchPaths.forEach((path, idx) => {
      if (path) {
        directPaths.push(path);
      } else {
        missingPathIds.push(indexedIds[idx]);
      }
    });

    const newMatches = await fetchMatchesByPaths(db, directPaths);

    if (missingPathIds.length) {
      for (const matchId of missingPathIds) {
        const snapshot = await db
          .collectionGroup("matches")
          .where("matchId", "==", matchId)
          .limit(1)
          .get();
        if (snapshot.empty) continue;
        const doc = snapshot.docs[0];
        const match = doc.data()?.match;
        if (match) {
          newMatches.push(match);
          await db.collection(GLOBAL_MATCH_INDEX_COLLECTION).doc(matchId).set(
            {
              matchPath: doc.ref.path
            },
            { merge: true }
          );
        }
      }
    }

    if (!newMatches.length && !existingStats.length) {
      const allMatches = await readAllCachedMatches(db, MATCH_COLLECTION);
      if (!allMatches.length) {
        return res.status(404).json({
          error: "No cached match history found. Use Refresh to fetch from Riot."
        });
      }
      const championStats = updateChampionStatsGlobal([], allMatches);
      const gameVersion = allMatches[0]?.info?.gameVersion || null;
      let batch = db.batch();
      let pending = 0;
      for (const stat of championStats) {
        const statRef = globalDocRef.collection(GLOBAL_STATS_SUBCOLLECTION).doc(stat.championName);
        batch.set(statRef, stat, { merge: true });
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
      await globalDocRef.set(
        {
          gameVersion,
          updatedAt: new Date().toISOString()
        },
        { merge: true }
      );
      return res.json({
        source: "firebase-cache",
        championStats,
        gameVersion,
        updatedAt: new Date().toISOString()
      });
    }

    const championStats = newMatches.length
      ? updateChampionStatsGlobal(existingStats, newMatches)
      : existingStats;

    const gameVersion =
      newMatches[0]?.info?.gameVersion || (globalSnapshot.exists ? globalSnapshot.data().gameVersion : null);

    if (newMatches.length) {
      let batch = db.batch();
      let pending = 0;
      for (const stat of championStats) {
        const statRef = globalDocRef.collection(GLOBAL_STATS_SUBCOLLECTION).doc(stat.championName);
        batch.set(statRef, stat, { merge: true });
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
    }
    await globalDocRef.set(
      {
        gameVersion,
        updatedAt: new Date().toISOString()
      },
      { merge: true }
    );

    if (indexedDocs.length) {
      await markIndexProcessed(db, indexedDocs);
    }

    return res.json({
      source: "firebase-cache",
      championStats,
      gameVersion,
      updatedAt: new Date().toISOString()
    });
  } catch (error) {
    const status = error.status && Number.isInteger(error.status) ? error.status : 500;
    return res.status(status).json({
      error: error.message || "Unknown error"
    });
  }
});

app.listen(PORT, () => {
  console.log(`Server listening on http://localhost:${PORT}`);
});
