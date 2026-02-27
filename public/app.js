const form = document.getElementById("lookup-form");
const resultEl = document.getElementById("result");
const debugApiCountersEl = document.getElementById("debug-api-counters");
const hintEl = document.querySelector(".hint");
let hasSuccessfulLoad = false;
const LAST_PROFILE_KEY = "lastViewedProfile";

const infiniteSentinel = document.createElement("div");
infiniteSentinel.id = "infinite-sentinel";

let loadedMatches = [];
let nextCursor = null;
let lastQuery = null;
let isLoadingMore = false;
let observer = null;
let refreshProgressTimer = null;
let scrollCheckScheduled = false;
let debugCounterTimer = null;

let LOCAL_ASSET_VERSION = null;
let LOCAL_ASSET_REQUIRED = true;
let RUNE_ICON_BY_ID = null;
let RUNE_STYLE_ICON_BY_ID = null;
let SPELL_ICON_BY_ID = null;
let SPELL_NAME_BY_ID = null;

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

async function refreshDebugApiCounters() {
  if (!debugApiCountersEl) return;
  try {
    const response = await fetch("/api/debug/api-call-counts");
    if (!response.ok) {
      debugApiCountersEl.style.display = "none";
      if (response.status === 404 && debugCounterTimer) {
        clearInterval(debugCounterTimer);
        debugCounterTimer = null;
      }
      return;
    }
    const payload = await response.json();
    debugApiCountersEl.style.display = "block";
    debugApiCountersEl.textContent = `Riot API: ${payload.riotApiCalls || 0} | Firebase API: ${payload.firebaseApiCalls || 0}`;
  } catch (error) {
    debugApiCountersEl.style.display = "none";
  }
}

function formatDateHeader(timestampMs) {
  const date = new Date(timestampMs);
  return date.toLocaleDateString(undefined, { day: "2-digit", month: "short" });
}

function formatTimeAgo(timestampMs) {
  const diffMs = Date.now() - timestampMs;
  const diffMinutes = Math.max(1, Math.round(diffMs / 60000));
  if (diffMinutes < 60) return `${diffMinutes}m ago`;
  const diffHours = Math.round(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.round(diffHours / 24);
  return `${diffDays}d ago`;
}

function formatDuration(seconds) {
  const minutes = Math.round((seconds || 0) / 60);
  return `${minutes}m`;
}

function formatOrdinal(n) {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  const mod10 = n % 10;
  if (mod10 === 1) return `${n}st`;
  if (mod10 === 2) return `${n}nd`;
  if (mod10 === 3) return `${n}rd`;
  return `${n}th`;
}

function queueLabel(queueId, gameMode) {
  if (queueId === 420) return "Solo/Duo";
  if (queueId === 440) return "Flex";
  if (queueId === 450) return "ARAM";
  return gameMode || "Match";
}

function ddragonVersion(gameVersion) {
  const [major, minor] = String(gameVersion || "").split(".");
  if (!major || !minor) {
    return "16.1.1";
  }
  return `${major}.${minor}.1`;
}

function assetBase(version) {
  if (!LOCAL_ASSET_VERSION) {
    return `/assets/ddragon/${version}`;
  }
  return `/assets/ddragon/${LOCAL_ASSET_VERSION}`;
}

function ddragonChampionIcon(version, championName) {
  return `${assetBase(version)}/img/champion/${encodeURIComponent(championName)}.png`;
}

function ddragonProfileIcon(iconId) {
  return `${assetBase("16.4.1")}/img/profileicon/${iconId || 29}.png`;
}

function ddragonItemIcon(version, itemId) {
  return `${assetBase(version)}/img/item/${itemId}.png`;
}

function ddragonSpellIcon(version, spellId) {
  if (!SPELL_ICON_BY_ID || !spellId) return "";
  const spellFile = SPELL_ICON_BY_ID.get(Number(spellId));
  if (!spellFile) return "";
  return `${assetBase(version)}/img/spell/${spellFile}`;
}

function resolveSpellName(spellId) {
  if (!SPELL_NAME_BY_ID || !spellId) return "";
  return SPELL_NAME_BY_ID.get(Number(spellId)) || "";
}

function ddragonRuneIcon(version, iconPath) {
  if (!iconPath) return "";
  return `${assetBase(version)}/img/${iconPath}`;
}

function getParticipant(match, puuid) {
  return (match.info?.participants || []).find((p) => p.puuid === puuid);
}

function getOpponent(match, participant) {
  if (!participant?.teamPosition) return null;
  return (match.info?.participants || []).find(
    (p) => p.teamId !== participant.teamId && p.teamPosition === participant.teamPosition
  );
}

function calcKda(participant) {
  const kills = participant.kills || 0;
  const deaths = participant.deaths || 0;
  const assists = participant.assists || 0;
  const ratio = deaths === 0 ? kills + assists : (kills + assists) / deaths;
  return ratio.toFixed(1);
}

function calcDpm(participant, match) {
  const challengeDpm = participant.challenges?.damagePerMinute;
  if (typeof challengeDpm === "number" && Number.isFinite(challengeDpm)) {
    return Math.round(challengeDpm);
  }
  const durationMinutes = Math.max(1, (match.info?.gameDuration || 0) / 60);
  const damage = participant.totalDamageDealtToChampions || 0;
  return Math.round(damage / durationMinutes);
}

function formatName(participant) {
  const name = participant.riotIdGameName || participant.summonerName || "Unknown";
  const tag = participant.riotIdTagline ? `#${participant.riotIdTagline}` : "";
  return `${name}${tag}`;
}

function totalCs(participant) {
  return (participant.totalMinionsKilled || 0) + (participant.neutralMinionsKilled || 0);
}

function getSummonerSpellIds(participant) {
  return {
    spell1: participant?.summoner1Id ?? participant?.spell1Id ?? null,
    spell2: participant?.summoner2Id ?? participant?.spell2Id ?? null
  };
}

function buildTeamStats(team) {
  return team.reduce(
    (acc, p) => {
      acc.kills += p.kills || 0;
      acc.deaths += p.deaths || 0;
      acc.assists += p.assists || 0;
      acc.gold += p.goldEarned || 0;
      acc.damage += p.totalDamageDealtToChampions || 0;
      return acc;
    },
    { kills: 0, deaths: 0, assists: 0, gold: 0, damage: 0 }
  );
}

function renderTeamRows(team, version, maxDamage) {
  return team
    .map((p) => {
      const damage = p.totalDamageDealtToChampions || 0;
      const damagePercent = maxDamage ? Math.round((damage / maxDamage) * 100) : 0;
      const primaryPerk = p.perks?.styles?.[0]?.selections?.[0]?.perk;
      const secondaryStyle = p.perks?.styles?.[1]?.style;
      const primaryRuneIcon = ddragonRuneIcon(version, resolveRuneIcon(primaryPerk));
      const secondaryRuneIcon = ddragonRuneIcon(version, resolveStyleIcon(secondaryStyle));
      const spells = getSummonerSpellIds(p);
      const coreItemIds = [p.item0, p.item1, p.item2, p.item3, p.item4, p.item5];
      const trinketId = p.item6;

      return `
        <div class="team-row">
          <div class="player-cell">
            <img class="champion-icon small" src="${ddragonChampionIcon(version, p.championName)}" alt="${escapeHtml(p.championName)}" />
            <div class="player-meta">
              <div class="player-name">${escapeHtml(formatName(p))}</div>
              <div class="player-runes">
                ${spells.spell1 ? `<img src="${ddragonSpellIcon(version, spells.spell1)}" alt="Spell 1" />` : `<span class="item-empty"></span>`}
                ${spells.spell2 ? `<img src="${ddragonSpellIcon(version, spells.spell2)}" alt="Spell 2" />` : `<span class="item-empty"></span>`}
              </div>
            </div>
          </div>
          <div class="stat-cell">
            <div>${p.kills}/${p.deaths}/${p.assists}</div>
            <span>${calcKda(p)} KDA</span>
          </div>
          <div class="stat-cell damage">
            <div>${damage.toLocaleString()}</div>
            <div class="damage-bar">
              <span style="width:${damagePercent}%"></span>
            </div>
          </div>
          <div class="stat-cell">
            <div>${p.wardsPlaced || 0}</div>
            <span>${p.visionWardsBoughtInGame || 0} ctrl</span>
          </div>
          <div class="stat-cell">
            <div>${totalCs(p)}</div>
            <span>${((totalCs(p) / Math.max(1, (p.timePlayed || 0) / 60))).toFixed(1)}/m</span>
          </div>
          <div class="items-cell">
            <div class="items-runes-stack">
              ${primaryRuneIcon ? `<img src="${primaryRuneIcon}" alt="Primary rune" />` : `<span class="item-empty"></span>`}
              ${secondaryRuneIcon ? `<img src="${secondaryRuneIcon}" alt="Secondary rune" />` : `<span class="item-empty"></span>`}
            </div>
            <div class="items-core-grid">
              ${coreItemIds
                .map((id) =>
                  id
                    ? `<img src="${ddragonItemIcon(version, id)}" alt="Item ${id}" />`
                    : `<span class="item-empty"></span>`
                )
                .join("")}
            </div>
            <div class="items-trinket-slot">
              ${trinketId ? `<img src="${ddragonItemIcon(version, trinketId)}" alt="Item ${trinketId}" />` : `<span class="item-empty"></span>`}
            </div>
          </div>
        </div>
      `;
    })
    .join("");
}

function renderMatchDetail(match, version) {
  const participants = match.info?.participants || [];
  const blue = participants.filter((p) => p.teamId === 100);
  const red = participants.filter((p) => p.teamId === 200);
  const blueStats = buildTeamStats(blue);
  const redStats = buildTeamStats(red);
  const maxBlueDamage = Math.max(1, ...blue.map((p) => p.totalDamageDealtToChampions || 0));
  const maxRedDamage = Math.max(1, ...red.map((p) => p.totalDamageDealtToChampions || 0));

  return `
    <div class="match-detail">
      <div class="team-section blue">
        <div class="team-header">
          <span>Victory (Blue Team)</span>
          <span>${blueStats.kills} / ${blueStats.deaths} / ${blueStats.assists}</span>
          <span>${blueStats.damage.toLocaleString()} dmg</span>
          <span>${blueStats.gold.toLocaleString()} gold</span>
        </div>
        <div class="team-columns">
          <span>Player</span>
          <span>KDA</span>
          <span>Damage</span>
          <span>Wards</span>
          <span>CS</span>
          <span>Items</span>
        </div>
        ${renderTeamRows(blue, version, maxBlueDamage)}
      </div>
      <div class="team-section red">
        <div class="team-header">
          <span>Defeat (Red Team)</span>
          <span>${redStats.kills} / ${redStats.deaths} / ${redStats.assists}</span>
          <span>${redStats.damage.toLocaleString()} dmg</span>
          <span>${redStats.gold.toLocaleString()} gold</span>
        </div>
        <div class="team-columns">
          <span>Player</span>
          <span>KDA</span>
          <span>Damage</span>
          <span>Wards</span>
          <span>CS</span>
          <span>Items</span>
        </div>
        ${renderTeamRows(red, version, maxRedDamage)}
      </div>
    </div>
  `;
}

function resolveRuneIcon(perkId) {
  if (!RUNE_ICON_BY_ID || !perkId) return "";
  return RUNE_ICON_BY_ID.get(perkId) || "";
}

function resolveStyleIcon(styleId) {
  if (!RUNE_STYLE_ICON_BY_ID || !styleId) return "";
  return RUNE_STYLE_ICON_BY_ID.get(styleId) || "";
}

function renderMatches(payload) {
  const { matches, gameName, tagLine, region, fetchedAt, puuid, source } = payload;

  if (!Array.isArray(matches) || matches.length === 0) {
    resultEl.innerHTML = `
      <div class="empty">
        <h2>No matches found</h2>
        <p>Verify the Riot ID or refresh from Riot to seed the cache.</p>
      </div>
    `;
    return;
  }

  if (!hasSuccessfulLoad) {
    hasSuccessfulLoad = true;
    form.style.display = "none";
    if (hintEl) {
      hintEl.style.display = "none";
    }
  }

  try {
    localStorage.setItem(
      LAST_PROFILE_KEY,
      JSON.stringify({
        username: `${gameName}#${tagLine}`,
        region
      })
    );
  } catch (error) {
    // Ignore storage errors.
  }

  const header = `
    <section class="summary">
      <div class="profile-card">
        <div class="profile-icon-wrap">
          <img class="profile-icon" src="${ddragonProfileIcon(payload.profileIconId)}" alt="Profile icon" />
          <span class="profile-level">${Number(payload.summonerLevel || 0)}</span>
        </div>
        <div class="profile-meta">
          <div class="profile-title-row">
            <h2>${escapeHtml(gameName)}#${escapeHtml(tagLine)}</h2>
            <button class="refresh-inline-btn" type="button" title="Refresh From Riot" aria-label="Refresh From Riot"><span class="refresh-inline-icon">⟲</span></button>
          </div>
          <p class="meta">Region: ${escapeHtml(region)} · Source: ${escapeHtml(source || "unknown")} · Last fetch: ${escapeHtml(fetchedAt)}</p>
        </div>
        <div class="inline-query-controls">
          <input class="inline-username" type="text" value="${escapeHtml(gameName)}#${escapeHtml(tagLine)}" />
          <select class="inline-region">
            <option value="americas" ${region === "americas" ? "selected" : ""}>am</option>
            <option value="europe" ${region === "europe" ? "selected" : ""}>eu</option>
            <option value="asia" ${region === "asia" ? "selected" : ""}>as</option>
            <option value="sea" ${region === "sea" ? "selected" : ""}>se</option>
          </select>
        </div>
      </div>
    </section>
  `;

  const championPerformance = (payload.championStats || [])
    .slice()
    .sort((a, b) => (b.games || 0) - (a.games || 0) || (b.wr || 0) - (a.wr || 0))
    .slice(0, 8);

  const sidebar = `
    <aside class="sidebar">
      <div class="panel">
        <div class="panel-title">Champion Performance</div>
        <div class="panel-sub">Solo/Duo · Season</div>
        <div class="panel-grid">
          <span></span>
          <span>KDA</span>
          <span>Games</span>
          <span>WR</span>
        </div>
        ${championPerformance
          .map((entry) => {
            const version = ddragonVersion(matches[0]?.info?.gameVersion);
            return `
              <div class="panel-row">
                <div class="panel-player">
                  <img src="${ddragonChampionIcon(version, entry.championName)}" alt="${escapeHtml(entry.championName)}" />
                  <div>
                    <div class="panel-champ">${escapeHtml(entry.championName)}</div>
                    <div class="panel-kda-sub">${(entry.kda || 0).toFixed(1)} · ${Number(entry.avgKills || 0).toFixed(1)}/${Number(entry.avgDeaths || 0).toFixed(1)}/${Number(entry.avgAssists || 0).toFixed(1)}</div>
                  </div>
                </div>
                <div class="panel-kda">${(entry.kda || 0).toFixed(1)}</div>
                <div class="panel-games">${entry.games}</div>
                <div class="panel-wr">${entry.wr}%</div>
              </div>
            `;
          })
          .join("")}
        <a class="panel-button" href="champions.html?username=${encodeURIComponent(gameName)}%23${encodeURIComponent(tagLine)}&region=${encodeURIComponent(region)}">Show all</a>
        <a class="panel-button" href="statistics.html">Global stats</a>
      </div>
    </aside>
  `;

  const grouped = new Map();
  matches.forEach((match) => {
    const endTime = match.info?.gameEndTimestamp || match.info?.gameCreation || 0;
    const key = formatDateHeader(endTime);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(match);
  });

  const groupMarkup = Array.from(grouped.entries())
    .map(([dateLabel, dayMatches]) => {
      let wins = 0;
      let losses = 0;
      let totalDpm = 0;
      let counted = 0;

      const matchCards = dayMatches
        .map((match) => {
          const info = match.info || {};
          const participant = getParticipant(match, puuid);
          const opponent = participant ? getOpponent(match, participant) : null;
          const version = ddragonVersion(info.gameVersion);
          const endTime = info.gameEndTimestamp || info.gameCreation || 0;

          if (!participant) {
            return `
              <article class="match-card">
                <div class="match-core">
                  <div class="match-meta">
                    <p class="match-time">${escapeHtml(formatTimeAgo(endTime))}</p>
                    <p class="match-queue">${escapeHtml(queueLabel(info.queueId, info.gameMode))}</p>
                  </div>
                  <div class="match-details">
                    <h3>${escapeHtml(info.gameMode || "Match")}</h3>
                    <p class="meta">${escapeHtml(match.metadata?.matchId || "Unknown match")}</p>
                  </div>
                </div>
              </article>
            `;
          }

          const win = participant.win;
          if (win) wins += 1;
          else losses += 1;

          const dpm = calcDpm(participant, match);
          totalDpm += dpm;
          counted += 1;

          const itemIds = [participant.item0, participant.item1, participant.item2, participant.item3, participant.item4, participant.item5, participant.item6];
          const spells = getSummonerSpellIds(participant);
          const primaryPerk = participant.perks?.styles?.[0]?.selections?.[0]?.perk;
          const secondaryStyle = participant.perks?.styles?.[1]?.style;
          const primaryRuneIcon = ddragonRuneIcon(version, resolveRuneIcon(primaryPerk));
          const secondaryRuneIcon = ddragonRuneIcon(version, resolveStyleIcon(secondaryStyle));
          const allyKills = (info.participants || [])
            .filter((p) => p.teamId === participant.teamId)
            .reduce((sum, p) => sum + (p.kills || 0), 0);
          const rawKp = allyKills > 0 ? Math.round((((participant.kills || 0) + (participant.assists || 0)) / allyKills) * 100) : 0;
          const kp = Math.max(0, Math.min(rawKp, 100));
          const kpRanking = (info.participants || [])
            .map((p) => {
              const teamKills = (info.participants || [])
                .filter((ally) => ally.teamId === p.teamId)
                .reduce((sum, ally) => sum + (ally.kills || 0), 0);
              const value = teamKills > 0 ? (((p.kills || 0) + (p.assists || 0)) / teamKills) * 100 : 0;
              return { puuid: p.puuid, kp: value };
            })
            .sort((a, b) => b.kp - a.kp);
          const kpPlace = Math.max(1, kpRanking.findIndex((entry) => entry.puuid === participant.puuid) + 1);

          return `
            <details class="match-card ${win ? "win" : "loss"}">
              <summary class="match-summary">
                <div class="match-left">
                  <div class="match-meta">
                    <p class="match-time">${escapeHtml(formatTimeAgo(endTime))}</p>
                    <p class="match-queue">${escapeHtml(queueLabel(info.queueId, info.gameMode))}</p>
                    <p class="match-duration">${escapeHtml(formatDuration(info.gameDuration))}</p>
                  </div>
                  <div class="match-core">
                    <div class="champion-block">
                      <img class="summary-champ-icon" src="${ddragonChampionIcon(version, participant.championName)}" alt="${escapeHtml(participant.championName)}" />
                    </div>
                    <div class="kda-block">
                      <p class="kda-line">
                        <span>${participant.kills}</span> / <span class="deaths">${participant.deaths}</span> / <span>${participant.assists}</span>
                      </p>
                      <p class="kda-sub">${calcKda(participant)} KDA</p>
                      <span class="result-pill ${win ? "pill-win" : "pill-loss"}">${win ? "Win" : "Loss"}</span>
                    </div>
                    <div class="summary-loadout">
                      <div class="spell-pair">
                        ${spells.spell1 ? `<img src="${ddragonSpellIcon(version, spells.spell1)}" alt="Spell 1" />` : `<span class="loadout-empty"></span>`}
                        ${spells.spell2 ? `<img src="${ddragonSpellIcon(version, spells.spell2)}" alt="Spell 2" />` : `<span class="loadout-empty"></span>`}
                      </div>
                      <div class="rune-pair">
                        ${primaryRuneIcon ? `<img src="${primaryRuneIcon}" alt="Primary rune" />` : `<span class="loadout-empty"></span>`}
                        ${secondaryRuneIcon ? `<img src="${secondaryRuneIcon}" alt="Secondary rune" />` : `<span class="loadout-empty"></span>`}
                      </div>
                      <div class="summary-items-tier">
                        <div class="summary-items-core-grid">
                          ${itemIds
                            .slice(0, 6)
                            .map((id) =>
                              id
                                ? `<img src="${ddragonItemIcon(version, id)}" alt="Item ${id}" />`
                                : `<span class="loadout-empty"></span>`
                            )
                            .join("")}
                        </div>
                        <div class="summary-trinket-slot">
                          ${itemIds[6]
                            ? `<img src="${ddragonItemIcon(version, itemIds[6])}" alt="Item ${itemIds[6]}" />`
                            : `<span class="loadout-empty"></span>`}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
                <div class="match-right">
                  ${opponent ? `
                    <div class="opponent-right">
                      <img src="${ddragonChampionIcon(version, opponent.championName)}" alt="${escapeHtml(opponent.championName)}" />
                      <span>VS</span>
                    </div>
                  ` : ""}
                  <div class="kp-circle" style="--kp:${kp};">
                    <span>${kp}% KP</span>
                  </div>
                  <div class="kp-rank">${formatOrdinal(kpPlace)}</div>
                </div>
              </summary>
              ${renderMatchDetail(match, version)}
            </details>
          `;
        })
        .join("");

      const avgDpm = counted ? Math.round(totalDpm / counted) : 0;

      return `
        <section class="day-group">
          <div class="day-header">
            <h3>${escapeHtml(dateLabel)}</h3>
            <div class="day-meta">
              <span class="meta-chip">Avg DPM ${avgDpm}</span>
              <span class="meta-chip">${wins} wins</span>
              <span class="meta-chip">${losses} losses</span>
            </div>
          </div>
          ${matchCards}
        </section>
      `;
    })
    .join("");

  resultEl.innerHTML = `
    ${header}
    <div class="layout">
      ${sidebar}
      <div class="matches">${groupMarkup}</div>
    </div>
  `;
  attachInfiniteScroll(gameName, tagLine, region);
}

function renderError(message) {
  resultEl.innerHTML = `
    <div class="error-card">
      <h3>Error</h3>
      <p>${escapeHtml(message)}</p>
    </div>
  `;
}

function maybeLoadMoreFromScroll() {
  if (!nextCursor || isLoadingMore) return;
  const nearBottom =
    window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 1200;

  let sentinelNearViewport = false;
  if (infiniteSentinel.isConnected) {
    const rect = infiniteSentinel.getBoundingClientRect();
    sentinelNearViewport = rect.top <= window.innerHeight + 800;
  }

  if (nearBottom || sentinelNearViewport) {
    loadNextPage();
  }
}

function scheduleScrollCheck() {
  if (scrollCheckScheduled) return;
  scrollCheckScheduled = true;
  requestAnimationFrame(() => {
    scrollCheckScheduled = false;
    maybeLoadMoreFromScroll();
  });
}

function renderRefreshProgress(processed, total) {
  const safeProcessed = Number.isFinite(processed) ? processed : 0;
  const hasTotal = Number.isFinite(total);
  const suffix = hasTotal ? ` (${safeProcessed}/${total})` : ` (${safeProcessed})`;
  resultEl.innerHTML = `<div class="loading-card">Refreshing from Riot... Processed${suffix}</div>`;
}

function stopRefreshProgressPolling() {
  if (refreshProgressTimer) {
    clearInterval(refreshProgressTimer);
    refreshProgressTimer = null;
  }
}

function startRefreshProgressPolling(username, region) {
  stopRefreshProgressPolling();
  renderRefreshProgress(0, null);

  const poll = async () => {
    try {
      const response = await fetch(
        `/api/match-history/refresh-progress?username=${encodeURIComponent(username)}&region=${encodeURIComponent(region)}`
      );
      if (!response.ok) return;
      const payload = await response.json();
      if (payload.status === "error") {
        if (payload.error) {
          renderError(payload.error);
        }
        return;
      }
      renderRefreshProgress(payload.processed || 0, payload.total);
    } catch (error) {
      // Polling should be best-effort and must not interrupt refresh.
    }
  };

  poll();
  refreshProgressTimer = setInterval(poll, 800);
}

function attachInfiniteScroll(gameName, tagLine, region) {
  const matchesContainer = resultEl.querySelector(".matches");
  if (!matchesContainer) return;

  if (!nextCursor) {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (infiniteSentinel.parentElement) {
      infiniteSentinel.parentElement.removeChild(infiniteSentinel);
    }
    return;
  }

  if (!infiniteSentinel.parentElement) {
    matchesContainer.appendChild(infiniteSentinel);
  }

  if (observer) {
    observer.disconnect();
  }
  observer = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          loadNextPage();
        }
      });
    },
    { rootMargin: "600px 0px" }
  );
  observer.observe(infiniteSentinel);

  requestAnimationFrame(() => {
    if (!infiniteSentinel.isConnected || !nextCursor) return;
    const rect = infiniteSentinel.getBoundingClientRect();
    if (rect.top <= window.innerHeight + 600) {
      loadNextPage();
    }
  });
  scheduleScrollCheck();
}

async function ensureLocalAssets() {
  if (LOCAL_ASSET_VERSION !== null) {
    return;
  }

  try {
    const versionResponse = await fetch("/assets/ddragon/version.json");
    if (!versionResponse.ok) {
      throw new Error("Local assets missing.");
    }
    const data = await versionResponse.json();
    if (!data?.version) {
      throw new Error("Local assets missing.");
    }
    LOCAL_ASSET_VERSION = String(data.version);

    const runesResponse = await fetch(`/assets/ddragon/${LOCAL_ASSET_VERSION}/data/en_US/runesReforged.json`);
    if (!runesResponse.ok) {
      throw new Error("Rune data missing.");
    }
    const runesData = await runesResponse.json();
    RUNE_ICON_BY_ID = new Map();
    RUNE_STYLE_ICON_BY_ID = new Map();
    for (const style of runesData || []) {
      if (style.id && style.icon) {
        RUNE_STYLE_ICON_BY_ID.set(style.id, style.icon);
      }
      for (const slot of style.slots || []) {
        for (const rune of slot.runes || []) {
          if (rune.id && rune.icon) {
            RUNE_ICON_BY_ID.set(rune.id, rune.icon);
          }
        }
      }
    }

    const spellsResponse = await fetch(`/assets/ddragon/${LOCAL_ASSET_VERSION}/data/en_US/summoner.json`);
    if (!spellsResponse.ok) {
      throw new Error("Summoner spell data missing.");
    }
    const spellsData = await spellsResponse.json();
    SPELL_ICON_BY_ID = new Map();
    SPELL_NAME_BY_ID = new Map();
    Object.values(spellsData?.data || {}).forEach((spell) => {
      const spellId = Number(spell?.key || 0);
      const spellFile = spell?.image?.full;
      if (!spellId || !spellFile) return;
      SPELL_ICON_BY_ID.set(spellId, spellFile);
      SPELL_NAME_BY_ID.set(spellId, spell?.name || `Spell ${spellId}`);
    });
  } catch (error) {
    LOCAL_ASSET_REQUIRED = false;
  }
}

async function loadFromCache() {
  resultEl.innerHTML = `<div class="loading-card">Loading...</div>`;
  loadedMatches = [];
  nextCursor = null;
  isLoadingMore = false;

  const formData = new FormData(form);
  const username = formData.get("username");
  const region = formData.get("region");

  try {
    const response = await fetch(
      `/api/match-history?username=${encodeURIComponent(username)}&region=${encodeURIComponent(region)}`
    );
    const payload = await response.json();

    if (!response.ok) {
      if (response.status === 404) {
        await refreshFromRiot(username, region);
        return;
      }
      throw new Error(payload.error || "Request failed.");
    }

    await ensureLocalAssets();
    if (!LOCAL_ASSET_REQUIRED) {
      renderError("Local assets missing. Run `npm run fetch-assets` to download Data Dragon images.");
      return;
    }

    loadedMatches = payload.matches || [];
    nextCursor = payload.nextCursor || null;
    lastQuery = { username, region };
    renderMatches({ ...payload, matches: loadedMatches });
  } catch (error) {
    renderError(error.message || "Unexpected error.");
  }
}

async function refreshFromRiot(prefilledUsername, prefilledRegion) {
  loadedMatches = [];
  nextCursor = null;
  isLoadingMore = false;

  const formData = new FormData(form);
  const username = prefilledUsername || formData.get("username");
  const region = prefilledRegion || formData.get("region");
  startRefreshProgressPolling(username, region);

  try {
    const response = await fetch("/api/match-history/refresh", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ username, region })
    });
    const payload = await response.json();

    if (!response.ok) {
      throw new Error(payload.error || "Request failed.");
    }

    await ensureLocalAssets();
    if (!LOCAL_ASSET_REQUIRED) {
      renderError("Local assets missing. Run `npm run fetch-assets` to download Data Dragon images.");
      return;
    }

    loadedMatches = payload.matches || [];
    nextCursor = payload.nextCursor || null;
    lastQuery = { username, region };
    renderMatches({ ...payload, matches: loadedMatches });
  } catch (error) {
    renderError(error.message || "Unexpected error.");
  } finally {
    stopRefreshProgressPolling();
  }
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  loadFromCache();
});

resultEl.addEventListener("click", (event) => {
  const target = event.target.closest(".refresh-inline-btn");
  if (!target) return;
  refreshFromRiot();
});

resultEl.addEventListener("keydown", (event) => {
  if (!event.target.classList.contains("inline-username")) return;
  if (event.key !== "Enter") return;
  event.preventDefault();
  const username = event.target.value.trim();
  const region = resultEl.querySelector(".inline-region")?.value || "americas";
  form.username.value = username;
  form.region.value = region;
  loadFromCache();
});

resultEl.addEventListener("change", (event) => {
  if (!event.target.classList.contains("inline-region")) return;
  form.region.value = event.target.value;
});

async function loadNextPage() {
  if (!nextCursor || !lastQuery || isLoadingMore) return;
  isLoadingMore = true;
  let payload = null;
  try {
    const response = await fetch(
      `/api/match-history?username=${encodeURIComponent(lastQuery.username)}&region=${encodeURIComponent(
        lastQuery.region
      )}&before=${encodeURIComponent(nextCursor)}`
    );
    payload = await response.json();
    if (!response.ok) {
      throw new Error(payload.error || "Request failed.");
    }
    loadedMatches = loadedMatches.concat(payload.matches || []);
    nextCursor = payload.nextCursor || null;
  } catch (error) {
    renderError(error.message || "Unexpected error.");
    return;
  } finally {
    isLoadingMore = false;
  }
  renderMatches({ ...payload, matches: loadedMatches });
  scheduleScrollCheck();
}

window.addEventListener("scroll", scheduleScrollCheck, { passive: true });
window.addEventListener("resize", scheduleScrollCheck);
refreshDebugApiCounters();
debugCounterTimer = setInterval(refreshDebugApiCounters, 1000);

(() => {
  const params = new URLSearchParams(window.location.search);
  const usernameFromUrl = params.get("username");
  const regionFromUrl = params.get("region");
  let cached = null;
  try {
    cached = JSON.parse(localStorage.getItem(LAST_PROFILE_KEY) || "null");
  } catch (error) {
    cached = null;
  }

  const username = usernameFromUrl || cached?.username;
  const region = regionFromUrl || cached?.region || "americas";
  if (!username) return;
  form.username.value = username;
  form.region.value = region;
  loadFromCache();
})();
