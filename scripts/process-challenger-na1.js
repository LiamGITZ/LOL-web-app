"use strict";

require("dotenv").config();

const { createRiotApiClient } = require("../api_calls/riot_api_calls");

const PORT = Number(process.env.PORT || 3000);
const RIOT_PER_SECOND = Number(process.env.RIOT_PER_SECOND || 10);
const RIOT_PER_2_MIN = Number(process.env.RIOT_PER_2_MIN || 90);

const PLATFORM = "na1";
const REGION = "americas";
const REFRESH_URL = `http://localhost:${PORT}/api/match-history/refresh`;
const TOP_COUNT = 200;
const PLAYER_DELAY_MS = 3 * 60 * 1000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function refreshPlayer(username) {
  const response = await fetch(REFRESH_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      username,
      region: REGION,
      count: 20
    })
  });

  if (!response.ok) {
    const text = await response.text();
    const error = new Error(`Refresh failed (${response.status}): ${text}`);
    error.status = response.status;
    throw error;
  }

  return response.json();
}

async function main() {
  const riotApi = createRiotApiClient({
    apiKey: process.env.RIOT_API_KEY,
    perSecond: RIOT_PER_SECOND,
    perTwoMin: RIOT_PER_2_MIN,
    soloQueueId: 420
  });

  const league = await riotApi.fetchChallengerLeague(PLATFORM);
  const entries = Array.isArray(league?.entries) ? league.entries : [];

  if (!entries.length) {
    console.log("No challenger entries returned.");
    return;
  }

  const topEntries = entries
    .slice()
    .sort((a, b) => (b.leaguePoints || 0) - (a.leaguePoints || 0))
    .slice(0, TOP_COUNT);

  console.log(`Processing top ${topEntries.length} challenger players on ${PLATFORM}...`);

  let processed = 0;
  for (const entry of topEntries) {
    processed += 1;
    try {
      const summoner = await riotApi.fetchSummonerById(PLATFORM, entry.summonerId);
      const account = await riotApi.fetchAccountByPuuid(REGION, summoner.puuid);
      const gameName = account?.gameName;
      const tagLine = account?.tagLine;

      if (!gameName || !tagLine) {
        console.log(`[${processed}/${topEntries.length}] Missing Riot ID for ${entry.summonerName || entry.summonerId}`);
        continue;
      }

      const riotId = `${gameName}#${tagLine}`;
      console.log(`[${processed}/${topEntries.length}] Refreshing ${riotId}...`);
      await refreshPlayer(riotId);
      console.log(`[${processed}/${topEntries.length}] Done ${riotId}`);
    } catch (error) {
      const label = entry?.summonerName || entry?.summonerId || "unknown";
      console.log(
        `[${processed}/${topEntries.length}] Failed ${label}: ${error?.message || "unknown error"}`
      );
    }
    if (processed < topEntries.length) {
      console.log(`Waiting ${Math.round(PLAYER_DELAY_MS / 60000)} minutes before next player...`);
      await sleep(PLAYER_DELAY_MS);
    }
  }

  console.log("Challenger processing complete.");
}

main().catch((error) => {
  console.error("Challenger processing failed:", error);
  process.exitCode = 1;
});
