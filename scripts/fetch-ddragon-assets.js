#!/usr/bin/env node
"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const ASSETS_ROOT = path.join(ROOT, "public", "assets", "ddragon");
const LOCALE = "en_US";

const MAX_CONCURRENCY = 8;

async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed ${res.status} for ${url}`);
  }
  return res.json();
}

async function downloadFile(url, destPath) {
  await fs.mkdir(path.dirname(destPath), { recursive: true });
  try {
    await fs.access(destPath);
    return;
  } catch (error) {
    // Continue to download.
  }

  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed ${res.status} for ${url}`);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  await fs.writeFile(destPath, buffer);
}

async function runPool(tasks, limit) {
  const results = [];
  let index = 0;

  async function worker() {
    while (index < tasks.length) {
      const current = index++;
      results[current] = await tasks[current]();
    }
  }

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

function collectChampionIcons(championJson) {
  return Object.values(championJson.data || {}).map((champ) => champ.image?.full).filter(Boolean);
}

function collectItemIcons(itemJson) {
  return Object.values(itemJson.data || {}).map((item) => item.image?.full).filter(Boolean);
}

function collectSpellIcons(spellJson) {
  return Object.values(spellJson.data || {}).map((spell) => spell.image?.full).filter(Boolean);
}

function collectRuneIcons(runesJson) {
  const icons = new Set();
  for (const style of runesJson || []) {
    if (style.icon) icons.add(style.icon);
    for (const slot of style.slots || []) {
      for (const rune of slot.runes || []) {
        if (rune.icon) icons.add(rune.icon);
      }
    }
  }
  return Array.from(icons);
}

function collectProfileIcons(profileJson) {
  return Object.values(profileJson.data || {})
    .map((icon) => icon.image?.full)
    .filter(Boolean);
}

async function main() {
  const versions = await fetchJson("https://ddragon.leagueoflegends.com/api/versions.json");
  const version = versions[0];
  if (!version) {
    throw new Error("Could not resolve latest Data Dragon version.");
  }

  const baseDataUrl = `https://ddragon.leagueoflegends.com/cdn/${version}/data/${LOCALE}`;
  const baseImgUrl = `https://ddragon.leagueoflegends.com/cdn/${version}/img`;

  const dataDir = path.join(ASSETS_ROOT, version, "data", LOCALE);
  const imgDir = path.join(ASSETS_ROOT, version, "img");

  const championJson = await fetchJson(`${baseDataUrl}/champion.json`);
  const itemJson = await fetchJson(`${baseDataUrl}/item.json`);
  const spellJson = await fetchJson(`${baseDataUrl}/summoner.json`);
  const runesJson = await fetchJson(`${baseDataUrl}/runesReforged.json`);
  const profileJson = await fetchJson(`${baseDataUrl}/profileicon.json`);

  await fs.mkdir(dataDir, { recursive: true });
  await fs.writeFile(path.join(dataDir, "champion.json"), JSON.stringify(championJson, null, 2));
  await fs.writeFile(path.join(dataDir, "item.json"), JSON.stringify(itemJson, null, 2));
  await fs.writeFile(path.join(dataDir, "summoner.json"), JSON.stringify(spellJson, null, 2));
  await fs.writeFile(path.join(dataDir, "runesReforged.json"), JSON.stringify(runesJson, null, 2));
  await fs.writeFile(path.join(dataDir, "profileicon.json"), JSON.stringify(profileJson, null, 2));

  const championIcons = collectChampionIcons(championJson);
  const itemIcons = collectItemIcons(itemJson);
  const spellIcons = collectSpellIcons(spellJson);
  const runeIcons = collectRuneIcons(runesJson);
  const profileIcons = collectProfileIcons(profileJson);

  const tasks = [];
  for (const icon of championIcons) {
    tasks.push(() => downloadFile(`${baseImgUrl}/champion/${icon}`, path.join(imgDir, "champion", icon)));
  }
  for (const icon of itemIcons) {
    tasks.push(() => downloadFile(`${baseImgUrl}/item/${icon}`, path.join(imgDir, "item", icon)));
  }
  for (const icon of spellIcons) {
    tasks.push(() => downloadFile(`${baseImgUrl}/spell/${icon}`, path.join(imgDir, "spell", icon)));
  }
  for (const icon of profileIcons) {
    tasks.push(() => downloadFile(`${baseImgUrl}/profileicon/${icon}`, path.join(imgDir, "profileicon", icon)));
  }
  for (const icon of runeIcons) {
    tasks.push(() => downloadFile(`https://ddragon.leagueoflegends.com/cdn/img/${icon}`, path.join(imgDir, icon)));
  }

  await runPool(tasks, MAX_CONCURRENCY);

  await fs.mkdir(path.join(ASSETS_ROOT, version), { recursive: true });
  await fs.writeFile(path.join(ASSETS_ROOT, "version.json"), JSON.stringify({ version }, null, 2));

  console.log(`Downloaded Data Dragon assets for ${version}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
