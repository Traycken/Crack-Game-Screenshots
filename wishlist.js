// Surveillance de la wishlist : vérifie toutes les heures la première page et la
// recherche de chaque site, puis notifie quand un jeu suivi apparaît.
// Chargé par background.js via importScripts (même portée globale).

const WATCH_ALARM = "wishlistWatch";
const WATCH_PERIOD_MIN = 60;
const WATCH_SITES = {
  "www.skidrowreloaded.com": { label: "SkidrowReloaded", home: "https://www.skidrowreloaded.com/", search: (q) => "https://www.skidrowreloaded.com/?s=" + encodeURIComponent(q) },
  "igg-games.com": { label: "IGG-Games", home: "https://igg-games.com/", search: (q) => "https://igg-games.com/?s=" + encodeURIComponent(q) },
  "pcgamestorrents.com": { label: "PCGamesTorrents", home: "https://pcgamestorrents.com/", search: (q) => "https://pcgamestorrents.com/?s=" + encodeURIComponent(q) },
  // Online-Fix : uniquement pour les jeux coop/multijoueur, par recherche (pas d'accueil).
  "online-fix.me": {
    label: "Online-Fix",
    home: null,
    multiplayerOnly: true,
    charset: "windows-1251",
    search: (q) => "https://online-fix.me/index.php?do=search&subaction=search&story=" + encodeURIComponent(q).replace(/%20/g, "+"),
    parse: parseOnlineFix,
  },
};

// Page de recherche DLE : <a class="big-link" href="…"> puis <h2 class="title">Nom по сети</h2>
function parseOnlineFix(html, baseUrl) {
  const posts = [];
  const re = /<a class="big-link" href="([^"]+)"[\s\S]*?<h2 class="title">([\s\S]*?)<\/h2>/gi;
  let m;
  while ((m = re.exec(html))) {
    const title = m[2].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim().replace(/\s+по сети\s*$/i, "");
    if (!title) continue;
    try { posts.push({ url: new URL(m[1], baseUrl).href, title }); } catch (e) {}
  }
  return posts;
}

// Recherche ponctuelle (badge sur les cards des sites), mise en cache
const TTL_ONLINEFIX_FOUND = 12 * 60 * 60 * 1000;
const TTL_ONLINEFIX_NONE = 3 * 60 * 60 * 1000;
async function onlineFixLookup(name) {
  const variant = watchNormalize(name);
  if (!variant.length) return null;
  const key = "lgsp_cache_onlinefix_v1_" + hashString(variant.join(" "));
  const cached = await getStorageCache(key);
  if (cached !== null && cached !== undefined) return cached.url ? cached : null;
  const site = WATCH_SITES["online-fix.me"];
  const posts = await watchFetch(site.search(watchSearchQuery({ name })), site);
  const hit = posts.find((p) => watchMatches(watchSiteTitleTokens(p.title), variant));
  const result = hit ? { url: hit.url, title: hit.title } : { url: null };
  await setStorageCache(key, result, hit ? TTL_ONLINEFIX_FOUND : TTL_ONLINEFIX_NONE);
  return hit ? result : null;
}

// Coop / multijoueur d'après la fiche Steam (cache partagé avec les cards)
async function watchIsMultiplayer(item) {
  if (!item.appId) return false;
  try {
    const info = await getSteamFullInfoWithCache(item.appId);
    return (info?.modes || []).some((m) => /multi|coop|mmo/i.test(m));
  } catch (e) {
    return false;
  }
}
const WATCH_REQUEST_DELAY_MS = 1500;
const WATCH_FETCH_TIMEOUT_MS = 20000;
const WATCH_SEEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const WATCH_MAX_HITS = 100;
const ROMAN = { ii: "2", iii: "3", iv: "4", v: "5", vi: "6", vii: "7", viii: "8", ix: "9", x: "10" };
let watchRunning = null;

function watchNormalize(title) {
  return String(title || "")
    .replace(/&amp;/g, "&").replace(/&#8217;|&#039;|&#39;|&rsquo;/g, "'").replace(/&#\d+;|&[a-z]+;/gi, " ")
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .toLowerCase().replace(/[™®©]/g, "").replace(/&/g, " and ").replace(/['’]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim()
    .split(" ").filter(Boolean).map((t) => ROMAN[t] || t);
}

// Titre du site nettoyé (suffixes de groupe, version, « Free Download »…)
function watchSiteTitleTokens(rawTitle) {
  const noSuffix = String(rawTitle || "").replace(/\s+(?:Free\s+Download|PC\s+Download|Download)\b.*$/i, "");
  return watchNormalize(cleanGameTitle(noSuffix));
}

// Le nom suivi doit couvrir le début du titre, et le mot suivant ne doit pas
// être un numéro (évite « Hades » → « Hades II »).
function watchMatches(siteTokens, variantTokens) {
  if (!variantTokens.length || siteTokens.length < variantTokens.length) return false;
  for (let i = 0; i < variantTokens.length; i++) if (siteTokens[i] !== variantTokens[i]) return false;
  const next = siteTokens[variantTokens.length];
  return !(next && /^\d+$/.test(next) && next.length < 3);
}

function watchVariants(item) {
  const names = [item.name, ...(item.aliases || [])];
  const seen = new Set();
  return names.map(watchNormalize).filter((t) => {
    const k = t.join(" ");
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// Requête de recherche simple : sans sous-titre ni ponctuation
function watchSearchQuery(item) {
  const base = String(item.name).split(/\s*[:–—]\s+|\s+-\s+/)[0];
  return base.replace(/[™®©]/g, "").replace(/['’]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

// Pas de DOMParser dans le service worker : extraction des liens de titres h2.
function watchExtractPosts(html, baseUrl) {
  const posts = [];
  const re = /<h[12][^>]*>\s*<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    const title = m[2].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
    if (!title) continue;
    try { posts.push({ url: new URL(m[1], baseUrl).href, title }); } catch (e) {}
  }
  return posts;
}

// Cloudflare bloque parfois les requêtes faites en arrière-plan. Dans ce cas on
// ouvre la page dans une fenêtre minimisée, on laisse le navigateur passer le
// défi, puis on lit le HTML. Le cookie obtenu sert aussi aux fetch suivants.
const CF_RE = /cf-challenge|challenge-platform|cf_chl_|Just a moment\.\.\.|Attention Required! \| Cloudflare/i;
let cfWindowId = null;
let cfCloseTimer = null;
let cfQueue = Promise.resolve();

async function cfGetTab() {
  clearTimeout(cfCloseTimer);
  if (cfWindowId !== null) {
    try {
      const tabs = await chrome.tabs.query({ windowId: cfWindowId });
      if (tabs[0]) return tabs[0].id;
    } catch (e) {}
    cfWindowId = null;
  }
  const win = await chrome.windows.create({ url: "about:blank", state: "minimized", focused: false, type: "normal" });
  cfWindowId = win.id;
  return win.tabs[0].id;
}

function cfScheduleClose() {
  clearTimeout(cfCloseTimer);
  cfCloseTimer = setTimeout(() => {
    if (cfWindowId !== null) chrome.windows.remove(cfWindowId).catch(() => {});
    cfWindowId = null;
  }, 30000);
}

function fetchViaTab(url) {
  const job = cfQueue.then(async () => {
    const tabId = await cfGetTab();
    try {
      await chrome.tabs.update(tabId, { url });
      const deadline = Date.now() + 30000;
      await watchSleep(1500);
      while (Date.now() < deadline) {
        const tab = await chrome.tabs.get(tabId);
        if (tab.status === "complete") {
          const [res] = await chrome.scripting.executeScript({
            target: { tabId },
            func: () => ({ html: document.documentElement.outerHTML, title: document.title }),
          }).catch(() => [null]);
          const page = res && res.result;
          if (page && !CF_RE.test(page.title) && !(CF_RE.test(page.html) && !/<h2/i.test(page.html))) return page.html;
        }
        await watchSleep(1000);
      }
      throw new Error("Bloqué par Cloudflare (défi non résolu)");
    } finally {
      cfScheduleClose();
    }
  });
  cfQueue = job.catch(() => {});
  return job;
}

async function watchFetch(url, site = {}) {
  const parse = site.parse || watchExtractPosts;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), WATCH_FETCH_TIMEOUT_MS);
  let blocked = false;
  try {
    const res = await fetch(url, { signal: ctrl.signal, credentials: "include" });
    const html = site.charset ? new TextDecoder(site.charset).decode(await res.arrayBuffer()) : await res.text();
    if ([403, 429, 503].includes(res.status) || (CF_RE.test(html) && !/<h2/i.test(html))) blocked = true;
    else if (!res.ok) throw new Error("HTTP " + res.status);
    else return parse(html, url);
  } finally {
    clearTimeout(timer);
  }
  if (blocked && chrome.scripting && chrome.windows) return parse(await fetchViaTab(url), url);
  throw new Error("Bloqué par Cloudflare");
}

const watchSleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getWatchState() {
  const d = await chrome.storage.local.get(["watchList", "watchSettings", "watchSeen", "watchHits", "watchStatus"]);
  return {
    list: Array.isArray(d.watchList) ? d.watchList : [],
    settings: { enabled: true, frontPage: true, search: true, onlineFix: false, ...(d.watchSettings || {}) },
    seen: d.watchSeen || {},
    hits: Array.isArray(d.watchHits) ? d.watchHits : [],
    status: d.watchStatus || {},
  };
}

async function runWishlistCheck(reason = "alarm") {
  if (watchRunning) return watchRunning;
  watchRunning = (async () => {
    const state = await getWatchState();
    const startedAt = Date.now();
    const siteStatus = {};
    if (!state.settings.enabled && reason === "alarm") return { skipped: true };
    if (!state.list.length) {
      await chrome.storage.local.set({ watchStatus: { lastRun: startedAt, sites: {}, newHits: 0 } });
      return { newHits: 0 };
    }

    const disabled = await chrome.storage.local.get(Object.keys(WATCH_SITES).map((h) => h + ":disabled"));
    const hosts = Object.keys(WATCH_SITES).filter((h) => !disabled[h + ":disabled"] && (!WATCH_SITES[h].multiplayerOnly || state.settings.onlineFix));
    const multiIds = new Set();
    if (hosts.some((h) => WATCH_SITES[h].multiplayerOnly)) {
      for (const item of state.list) if (await watchIsMultiplayer(item)) multiIds.add(item.id);
    }
    const variants = state.list.map((item) => ({ item, variants: watchVariants(item) }));
    // Seul le post le plus récent par jeu et par site est conservé : les résultats
    // arrivent du plus récent au plus ancien (accueil, puis recherche).
    const latest = new Map(); // "id|host" -> post

    const consider = (host, post, onlyItem) => {
      const tokens = watchSiteTitleTokens(post.title);
      for (const { item, variants: vs } of variants) {
        if (onlyItem && item.id !== onlyItem.id) continue;
        if (!vs.some((v) => watchMatches(tokens, v))) continue;
        const key = item.id + "|" + host;
        if (!latest.has(key)) latest.set(key, { item, host, post });
        return;
      }
    };

    for (const host of hosts) {
      const site = WATCH_SITES[host];
      const st = { ok: 0, errors: [] };
      if (state.settings.frontPage && site.home) {
        try { (await watchFetch(site.home, site)).forEach((p) => consider(host, p)); st.ok++; }
        catch (e) { st.errors.push("Accueil : " + (e.name === "AbortError" ? "délai dépassé" : e.message)); }
      }
      if (state.settings.search || site.multiplayerOnly) {
        for (const { item } of variants) {
          if (site.multiplayerOnly && !multiIds.has(item.id)) continue;
          await watchSleep(WATCH_REQUEST_DELAY_MS);
          try { (await watchFetch(site.search(watchSearchQuery(item)), site)).forEach((p) => consider(host, p, item)); st.ok++; }
          catch (e) {
            st.errors.push(item.name + " : " + (e.name === "AbortError" ? "délai dépassé" : e.message));
            if (/Cloudflare/.test(e.message)) break; // inutile d'insister sur ce site
          }
        }
      }
      siteStatus[host] = { ok: st.ok, errors: st.errors.slice(0, 5), errorCount: st.errors.length };
    }

    // Un seul résultat par jeu et par site : on remplace l'ancien seulement par un post jamais vu.
    const byKey = new Map();
    for (const h of state.hits) {
      const k = h.id + "|" + h.host;
      if (!byKey.has(k)) byKey.set(k, h); // la liste stockée est déjà du plus récent au plus ancien
    }
    const newHits = [];
    for (const [k, { item, host, post }] of latest) {
      const prev = byKey.get(k);
      if (prev && prev.url === post.url) continue;
      if (prev && state.seen[post.url]) continue; // post plus ancien déjà signalé : on garde l'actuel
      const hit = { id: item.id, name: item.name, appId: item.appId || null, host, site: WATCH_SITES[host].label, title: post.title, url: post.url, foundAt: Date.now(), unread: true };
      state.seen[post.url] = Date.now();
      byKey.set(k, hit);
      newHits.push(hit);
    }
    const listIds = new Set(state.list.map((i) => i.id));
    const hits = [...byKey.values()].filter((h) => listIds.has(h.id)).sort((a, b) => b.foundAt - a.foundAt).slice(0, WATCH_MAX_HITS);

    const cutoff = Date.now() - WATCH_SEEN_TTL_MS;
    for (const [u, t] of Object.entries(state.seen)) if (t < cutoff) delete state.seen[u];
    await chrome.storage.local.set({
      watchSeen: state.seen,
      watchHits: hits,
      watchStatus: { lastRun: startedAt, durationMs: Date.now() - startedAt, sites: siteStatus, newHits: newHits.length },
    });
    newHits.forEach(watchNotify);
    await updateWatchBadge();
    return { newHits: newHits.length, sites: siteStatus };
  })().finally(() => { watchRunning = null; });
  return watchRunning;
}

function watchNotify(hit) {
  if (!chrome.notifications) return;
  chrome.notifications.create("watch:" + hit.url, {
    type: "basic",
    iconUrl: chrome.runtime.getURL("icons/icon-128.png"),
    title: "⭐ " + hit.name + " est disponible",
    message: hit.site + " : " + hit.title,
    priority: 2,
  }, () => void chrome.runtime.lastError);
}

async function updateWatchBadge() {
  const d = await chrome.storage.local.get(["watchHits", "updateAvailable"]);
  if (d.updateAvailable || !chrome.action) return; // le badge « MAJ » reste prioritaire
  const unread = (d.watchHits || []).filter((h) => h.unread).length;
  chrome.action.setBadgeText({ text: unread ? String(unread) : "" });
  if (unread) chrome.action.setBadgeBackgroundColor({ color: "#16a34a" });
}

// Candidats Steam pour choisir le nom officiel à l'ajout
async function searchSteamCandidates(query) {
  const q = String(query || "").trim();
  if (q.length < 2) return [];
  try {
    const res = await fetch("https://store.steampowered.com/api/storesearch/?term=" + encodeURIComponent(q) + "&l=french&cc=fr");
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data.items) && data.items.length) {
        return data.items.slice(0, 8).map((i) => ({ appId: String(i.id), name: i.name, image: i.tiny_image || "" }));
      }
    }
  } catch (e) {}
  try {
    const res = await fetch("https://steamcommunity.com/actions/SearchApps/" + encodeURIComponent(q));
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data)) return data.slice(0, 8).map((i) => ({ appId: String(i.appid), name: i.name, image: i.icon || "" }));
    }
  } catch (e) {}
  return [];
}

function ensureWatchAlarm() {
  chrome.alarms.get(WATCH_ALARM, (a) => {
    if (!a) chrome.alarms.create(WATCH_ALARM, { delayInMinutes: 1, periodInMinutes: WATCH_PERIOD_MIN });
  });
}

ensureWatchAlarm();
chrome.runtime.onInstalled.addListener(ensureWatchAlarm);
chrome.runtime.onStartup.addListener(() => { ensureWatchAlarm(); updateWatchBadge(); });
chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === WATCH_ALARM) runWishlistCheck("alarm"); });

if (chrome.notifications) {
  chrome.notifications.onClicked.addListener(async (id) => {
    if (!id.startsWith("watch:")) return;
    const url = id.slice(6);
    chrome.tabs.create({ url });
    chrome.notifications.clear(id);
    const d = await chrome.storage.local.get(["watchHits"]);
    await chrome.storage.local.set({ watchHits: (d.watchHits || []).map((h) => (h.url === url ? { ...h, unread: false } : h)) });
    updateWatchBadge();
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "WATCH_STEAM_CANDIDATES") {
    searchSteamCandidates(msg.query).then(sendResponse).catch(() => sendResponse([]));
    return true;
  }
  if (msg.type === "WATCH_STEAM_APP") {
    const appId = String(msg.appId || "").replace(/\D/g, "");
    fetch("https://store.steampowered.com/api/appdetails?appids=" + appId + "&filters=basic&l=french&cc=fr")
      .then((r) => r.json())
      .then((d) => {
        const data = d?.[appId]?.success ? d[appId].data : null;
        sendResponse(data ? { appId, name: data.name, image: data.header_image || data.capsule_image || "" } : null);
      })
      .catch(() => sendResponse(null));
    return true;
  }
  if (msg.type === "WATCH_FETCH_HTML") {
    let host = "";
    try { host = new URL(msg.url).hostname.replace(/^www\./, ""); } catch (e) {}
    const site = Object.entries(WATCH_SITES).find(([h]) => h.replace(/^www\./, "") === host)?.[1] || {};
    watchFetch(msg.url, { charset: site.charset, parse: (html) => html })
      .then((html) => sendResponse({ html }))
      .catch((e) => sendResponse({ error: e.message }));
    return true;
  }
  if (msg.type === "ONLINEFIX_LOOKUP") {
    onlineFixLookup(msg.name).then(sendResponse).catch((e) => sendResponse({ error: e.message }));
    return true;
  }
  if (msg.type === "WATCH_RUN_NOW") {
    runWishlistCheck("manual").then(sendResponse).catch((e) => sendResponse({ error: e.message }));
    return true;
  }
  if (msg.type === "WATCH_MARK_READ") {
    chrome.storage.local.get(["watchHits"]).then(async (d) => {
      await chrome.storage.local.set({ watchHits: (d.watchHits || []).map((h) => ({ ...h, unread: false })) });
      await updateWatchBadge();
      sendResponse({ ok: true });
    });
    return true;
  }
  return false;
});
