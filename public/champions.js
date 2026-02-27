const container = document.getElementById("champion-page");
const form = document.getElementById("lookup-form");
const backLink = document.querySelector("a.panel-button");
const LAST_PROFILE_KEY = "lastViewedProfile";

let LOCAL_ASSET_VERSION = null;
let currentStats = [];
let currentVersion = "16.4.1";
let sortKey = "games";
let sortDir = "desc";
let searchTerm = "";

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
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

function ddragonItemIcon(version, itemId) {
  return `${assetBase(version)}/img/item/${itemId}.png`;
}

async function ensureLocalAssets() {
  const versionResponse = await fetch("/assets/ddragon/version.json");
  if (!versionResponse.ok) {
    throw new Error("Local assets missing.");
  }
  const data = await versionResponse.json();
  if (!data?.version) {
    throw new Error("Local assets missing.");
  }
  LOCAL_ASSET_VERSION = String(data.version);
}

function sortStats(stats) {
  const sorted = [...stats];
  sorted.sort((a, b) => {
    if (sortKey === "championName") {
      const cmp = String(a.championName || "").localeCompare(String(b.championName || ""));
      return sortDir === "asc" ? cmp : -cmp;
    }
    const aVal = Number(a[sortKey] || 0);
    const bVal = Number(b[sortKey] || 0);
    if (aVal === bVal) {
      const cmp = String(a.championName || "").localeCompare(String(b.championName || ""));
      return cmp;
    }
    return sortDir === "asc" ? aVal - bVal : bVal - aVal;
  });
  return sorted;
}

function renderTable(stats, version) {
  const filtered = searchTerm
    ? stats.filter((entry) => String(entry.championName || "").toLowerCase().includes(searchTerm))
    : stats;
  const rows = sortStats(filtered)
    .map((entry, index) => {
      const topOpponents = entry.opponents.slice(0, 3);
      const allOpponents = entry.opponents;
      const allItems = entry.items || [];
      const rowId = `champ-${index}`;
      return `
        <details class="champ-row">
          <summary>
            <div class="champ-cell">
              <img src="${ddragonChampionIcon(version, entry.championName)}" alt="${escapeHtml(entry.championName)}" />
              <span>${escapeHtml(entry.championName)}</span>
            </div>
            <div>${entry.games}</div>
            <div>${entry.wr}%</div>
            <div>${entry.kda.toFixed(1)}</div>
            <div class="opp-cell">
              ${topOpponents
                .map(
                  (opp) => `
                    <span>${escapeHtml(opp.name)} · ${opp.wr}%</span>
                  `
                )
                .join("")}
            </div>
          </summary>
          <div class="opp-detail">
            <div class="detail-tabs" data-row-id="${rowId}">
              <button class="detail-tab-btn active" type="button" data-tab="opponents">Opposing Champions</button>
              <button class="detail-tab-btn" type="button" data-tab="items">Items Winrate</button>
            </div>
            <div class="detail-panel" data-panel="opponents" data-row-id="${rowId}">
              <div class="opp-title">Opposing Champions (same role)</div>
              <div class="opp-list">
                ${allOpponents
                  .map(
                    (opp) => `
                      <div class="opp-name-cell">
                        <img src="${ddragonChampionIcon(version, opp.name)}" alt="${escapeHtml(opp.name)}" />
                        <span>${escapeHtml(opp.name)}</span>
                      </div>
                      <div>${opp.games} games</div>
                      <div>${opp.wr}% WR</div>
                    `
                  )
                  .join("") || `<div>None</div><div>-</div><div>-</div>`}
              </div>
            </div>
            <div class="detail-panel hidden" data-panel="items" data-row-id="${rowId}">
              <div class="opp-title">Winrate by Item Purchased</div>
              <div class="opp-list">
                ${allItems
                  .map(
                    (item) => `
                      <div class="item-cell"><img src="${ddragonItemIcon(version, item.itemId)}" alt="Item ${item.itemId}" /><span>${item.itemId}</span></div>
                      <div>${item.games} games</div>
                      <div>${item.wr}% WR</div>
                    `
                  )
                  .join("") || `<div>None</div><div>-</div><div>-</div>`}
              </div>
            </div>
          </div>
        </details>
      `;
    })
    .join("");

  container.innerHTML = `
    <div class="champ-table">
      <div class="champ-head">
        <button class="head-btn ${sortKey === "championName" ? "active" : ""}" data-sort="championName" data-dir="${sortDir}">Champion</button>
        <button class="head-btn ${sortKey === "games" ? "active" : ""}" data-sort="games" data-dir="${sortDir === "asc" ? "desc" : "asc"}">Played</button>
        <button class="head-btn ${sortKey === "wr" ? "active" : ""}" data-sort="wr" data-dir="${sortDir === "asc" ? "desc" : "asc"}">W/R</button>
        <button class="head-btn ${sortKey === "kda" ? "active" : ""}" data-sort="kda" data-dir="${sortDir === "asc" ? "desc" : "asc"}">KDA</button>
        <div class="head-opponents">
          <span>Top Opponents</span>
          <input class="champ-search" type="search" placeholder="Search champion" value="${escapeHtml(searchTerm)}" />
        </div>
      </div>
      ${rows || `<div class="empty">No Solo/Duo data found.</div>`}
    </div>
  `;
}

async function loadStats(username, region) {
  try {
    await ensureLocalAssets();
  } catch (error) {
    container.innerHTML = `<div class="error-card">Local assets missing. Run \`npm run fetch-assets\`.</div>`;
    return;
  }

  const response = await fetch(
    `/api/champion-stats?username=${encodeURIComponent(username)}&region=${encodeURIComponent(region)}`
  );
  const payload = await response.json();
  if (!response.ok) {
    container.innerHTML = `<div class="empty">${escapeHtml(payload.error || "Unable to load champion stats.")}</div>`;
    return;
  }

  const stats = payload.championStats || [];
  const version = ddragonVersion(payload.gameVersion || "16.4.1");
  currentStats = stats;
  currentVersion = version;
  renderTable(currentStats, currentVersion);

  try {
    localStorage.setItem(
      LAST_PROFILE_KEY,
      JSON.stringify({
        username,
        region
      })
    );
  } catch (error) {
    // Ignore storage errors.
  }

  if (backLink) {
    backLink.href = `match-history.html?username=${encodeURIComponent(username)}&region=${encodeURIComponent(region)}`;
  }
}

function init() {
  const params = new URLSearchParams(window.location.search);
  const username = params.get("username");
  const region = params.get("region") || "americas";
  if (username) {
    if (form) {
      form.username.value = username;
      form.region.value = region;
    }
    loadStats(username, region);
  }
}

if (form) {
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const username = form.username.value;
    const region = form.region.value;
    loadStats(username, region);
  });
}

container.addEventListener("click", (event) => {
  const headButton = event.target.closest(".head-btn");
  if (headButton) {
    const nextKey = headButton.dataset.sort;
    if (sortKey === nextKey) {
      sortDir = sortDir === "asc" ? "desc" : "asc";
    } else {
      sortKey = nextKey;
      sortDir = "desc";
    }
    renderTable(currentStats, currentVersion);
    return;
  }
  const button = event.target.closest(".detail-tab-btn");
  if (!button) return;
  const tabsRoot = button.closest(".detail-tabs");
  if (!tabsRoot) return;
  const rowId = tabsRoot.dataset.rowId;
  const tab = button.dataset.tab;

  tabsRoot.querySelectorAll(".detail-tab-btn").forEach((btn) => {
    btn.classList.toggle("active", btn === button);
  });

  container
    .querySelectorAll(`.detail-panel[data-row-id="${rowId}"]`)
    .forEach((panel) => {
      panel.classList.toggle("hidden", panel.dataset.panel !== tab);
    });
});

container.addEventListener("input", (event) => {
  const searchInput = event.target.closest(".champ-search");
  if (!searchInput) return;
  searchTerm = String(searchInput.value || "").trim().toLowerCase();
  renderTable(currentStats, currentVersion);
});

init();
