"use strict";

// Rate-limited FIFO queue for outbound Riot API requests.
class RiotRequestQueue {
  constructor({ perSecond, perTwoMin }) {
    this.perSecond = perSecond;
    this.perTwoMin = perTwoMin;
    this.queue = [];
    this.active = false;
    this.timestamps = [];
  }

  enqueue(task) {
    return new Promise((resolve, reject) => {
      this.queue.push({ task, resolve, reject });
      this.process();
    });
  }

  cleanup(now) {
    const cutoff = now - 2 * 60 * 1000;
    while (this.timestamps.length && this.timestamps[0] < cutoff) {
      this.timestamps.shift();
    }
  }

  nextDelay(now) {
    this.cleanup(now);
    const secondCutoff = now - 1000;
    let secondCount = 0;
    for (let i = this.timestamps.length - 1; i >= 0; i -= 1) {
      if (this.timestamps[i] >= secondCutoff) {
        secondCount += 1;
      } else {
        break;
      }
    }

    if (secondCount < this.perSecond && this.timestamps.length < this.perTwoMin) {
      return 0;
    }

    let waitMs = 0;
    if (secondCount >= this.perSecond) {
      const oldestInSecond = this.timestamps[this.timestamps.length - secondCount];
      waitMs = Math.max(waitMs, 1000 - (now - oldestInSecond));
    }
    if (this.timestamps.length >= this.perTwoMin) {
      const oldestInWindow = this.timestamps[0];
      waitMs = Math.max(waitMs, 2 * 60 * 1000 - (now - oldestInWindow));
    }
    return waitMs;
  }

  async process() {
    if (this.active) return;
    this.active = true;

    while (this.queue.length) {
      const now = Date.now();
      const waitMs = this.nextDelay(now);
      if (waitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        continue;
      }

      const entry = this.queue.shift();
      this.timestamps.push(Date.now());
      try {
        const result = await entry.task();
        entry.resolve(result);
      } catch (error) {
        entry.reject(error);
      }
    }

    this.active = false;
  }
}

function createRiotApiClient({ apiKey, perSecond, perTwoMin, soloQueueId }) {
  if (!apiKey) {
    throw new Error("Missing RIOT_API_KEY in environment variables.");
  }

  const riotQueue = new RiotRequestQueue({ perSecond, perTwoMin });
  let riotApiCallCount = 0;

  // Shared request path for all Riot endpoints.
  // Adds API key header, applies queue throttling, retries transient failures,
  // and increments debug call count on each outbound HTTP attempt.
  async function riotRequest(url) {
    const maxAttempts = 8;
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await riotQueue.enqueue(async () => {
          riotApiCallCount += 1;
          const response = await fetch(url, {
            headers: {
              "X-Riot-Token": apiKey
            }
          });

          if (response.ok) {
            return response.json();
          }

          const text = await response.text();
          const error = new Error(`Riot API error (${response.status}): ${text}`);
          error.status = response.status;
          error.retryAfter = response.headers.get("retry-after");
          throw error;
        });
      } catch (error) {
        const status = Number(error?.status || 0);
        const retryable = status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
        if (!retryable || attempt === maxAttempts) {
          throw error;
        }

        const retryAfterSeconds = Number(error?.retryAfter || 0);
        const retryDelay = retryAfterSeconds > 0
          ? retryAfterSeconds * 1000
          : Math.min(1000 * 2 ** (attempt - 1), 30000);
        await sleep(retryDelay);
      }
    }

    throw new Error("Riot request failed after retries.");
  }

  // Account-V1: resolve Riot ID -> account (includes puuid).
  async function fetchRiotAccount(region, gameName, tagLine) {
    const accountUrl = `https://${region}.api.riotgames.com/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(gameName)}/${encodeURIComponent(tagLine)}`;
    return riotRequest(accountUrl);
  }

  async function fetchAccountByPuuid(region, puuid) {
    const accountUrl = `https://${region}.api.riotgames.com/riot/account/v1/accounts/by-puuid/${encodeURIComponent(puuid)}`;
    return riotRequest(accountUrl);
  }

  async function fetchSummonerById(platform, summonerId) {
    const summonerUrl = `https://${platform}.api.riotgames.com/lol/summoner/v4/summoners/${encodeURIComponent(summonerId)}`;
    return riotRequest(summonerUrl);
  }

  async function fetchChallengerLeague(platform) {
    const leagueUrl = `https://${platform}.api.riotgames.com/lol/league/v4/challengerleagues/by-queue/RANKED_SOLO_5x5`;
    return riotRequest(leagueUrl);
  }

  // Match-V5 IDs list:
  // fetches paginated match IDs for a player, restricted to Solo/Duo queue.
  async function fetchMatchIds(region, puuid, start, count, options = {}) {
    const params = new URLSearchParams({
      start: String(start),
      count: String(count),
      queue: String(soloQueueId),
      type: "ranked"
    });
    if (options.startTime) {
      params.set("startTime", String(options.startTime));
    }
    const matchIdsUrl = `https://${region}.api.riotgames.com/lol/match/v5/matches/by-puuid/${encodeURIComponent(puuid)}/ids?${params.toString()}`;
    return riotRequest(matchIdsUrl);
  }

  // Match-V5 details:
  // fetches full match payloads for each provided match ID.
  async function fetchMatches(region, matchIds) {
    return Promise.all(
      matchIds.map((id) => riotRequest(`https://${region}.api.riotgames.com/lol/match/v5/matches/${encodeURIComponent(id)}`))
    );
  }

  // Public client surface consumed by server routes.
  return {
    fetchRiotAccount,
    fetchAccountByPuuid,
    fetchSummonerById,
    fetchChallengerLeague,
    fetchMatchIds,
    fetchMatches,
    getApiCallCount: () => riotApiCallCount
  };
}

module.exports = {
  createRiotApiClient
};
