importScripts("wishlist.js");
// Service worker (MV3) : contourne CORS pour appeler l'API Steam storefront
// et récupérer les détails complets du jeu (Langues, Notes, Prix, Modes, Screenshots, Trailers).

const steamGameCache = new Map();
const steamSearchCache = new Map();
const downloadLinkCache = new Map();
const igdbSearchPending = new Map();
let igdbRequestQueue = Promise.resolve();
let igdbLastRequestAt = 0;
let igdbTokenPending = null;

// Configuration par défaut du cache
const DEFAULT_CACHE_CONFIG = {
  maxMb: 25, // 25 Mo max
  ttlDays: 7, // 7 jours de validité
};

const isCacheKey = (k) =>
  typeof k === "string" &&
  (k.startsWith("lgsp_g_") || k.startsWith("lgsp_s_") || k.startsWith("lgsp_p_") || k.startsWith("lgsp_link_") || k.startsWith("lgsp_cache_"));

function hashString(str) {
  let hash = 5381;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) + hash) + str.charCodeAt(i);
    hash = hash & hash;
  }
  return (hash >>> 0).toString(36);
}

function estimateSize(obj) {
  try {
    return JSON.stringify(obj).length * 2;
  } catch (e) {
    return 1024;
  }
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "0 Ko";
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} Ko`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} Mo`;
}

// Récupération depuis le stockage persistant chrome.storage.local avec mise à jour du dernier accès
async function getStorageCache(key) {
  try {
    const configRes = await chrome.storage.local.get(["cacheTtlDays"]);
    const ttlDays = Number(configRes.cacheTtlDays) || DEFAULT_CACHE_CONFIG.ttlDays;
    const ttlMs = ttlDays * 24 * 60 * 60 * 1000;

    const res = await chrome.storage.local.get([key]);
    const item = res ? res[key] : null;
    if (!item) return null;

    const now = Date.now();
    const isExpired = (item.expiresAt && item.expiresAt < now) ||
                      (item.createdAt && (now - item.createdAt > ttlMs));

    if (isExpired) {
      chrome.storage.local.remove([key]);
      return null;
    }

    // Mise à jour de la date de dernier accès et du compteur d'utilisations (LRU / LFU)
    item.lastAccessedAt = now;
    item.hitCount = (item.hitCount || 0) + 1;
    chrome.storage.local.set({ [key]: item }).catch(() => {});

    return item.data;
  } catch (e) {}
  return null;
}

// Sauvegarde dans chrome.storage.local avec éviction automatique LRU/LFU si la taille max est atteinte
async function setStorageCache(key, data, customTtl) {
  try {
    const configRes = await chrome.storage.local.get(["cacheMaxMb", "cacheTtlDays"]);
    const maxMb = Number(configRes.cacheMaxMb) || DEFAULT_CACHE_CONFIG.maxMb;
    const ttlDays = Number(configRes.cacheTtlDays) || DEFAULT_CACHE_CONFIG.ttlDays;
    const maxBytes = maxMb * 1024 * 1024;
    const ttlMs = customTtl || (ttlDays * 24 * 60 * 60 * 1000);

    const now = Date.now();
    const entry = {
      data,
      createdAt: now,
      lastAccessedAt: now,
      hitCount: 1,
      expiresAt: now + ttlMs,
    };
    const entrySize = estimateSize(entry);
    entry.sizeBytes = entrySize;

    // Analyse du volume total du cache actuel
    const all = await chrome.storage.local.get(null);
    let totalBytes = 0;
    const cacheEntries = [];

    for (const [k, v] of Object.entries(all)) {
      if (isCacheKey(k) && v && typeof v === "object") {
        const sz = v.sizeBytes || estimateSize(v);
        totalBytes += sz;
        cacheEntries.push({ key: k, val: v, size: sz });
      }
    }

    // Si l'ajout dépasse la taille maximale autorisée, on évince les plus anciens / moins utilisés
    if (totalBytes + entrySize > maxBytes) {
      cacheEntries.sort((a, b) => {
        // Supprimer en premier les éléments expirés
        const expA = a.val.expiresAt && a.val.expiresAt < now ? 0 : 1;
        const expB = b.val.expiresAt && b.val.expiresAt < now ? 0 : 1;
        if (expA !== expB) return expA - expB;

        // Score composite d'éviction : Date de dernier accès + bonus de fréquence
        const scoreA = (a.val.lastAccessedAt || a.val.createdAt || 0) + ((a.val.hitCount || 1) * 3600000);
        const scoreB = (b.val.lastAccessedAt || b.val.createdAt || 0) + ((b.val.hitCount || 1) * 3600000);
        return scoreA - scoreB;
      });

      const keysToRemove = [];
      let freedBytes = 0;
      const targetFreed = (totalBytes + entrySize) - (maxBytes * 0.85); // Libérer jusqu'à 85% de la limite

      for (const item of cacheEntries) {
        if (freedBytes >= targetFreed && (totalBytes + entrySize - freedBytes) <= maxBytes) break;
        keysToRemove.push(item.key);
        freedBytes += item.size;
      }

      if (keysToRemove.length > 0) {
        await chrome.storage.local.remove(keysToRemove);
        console.log(`[Cache LRU] Éviction : ${formatBytes(freedBytes)} libérés (${keysToRemove.length} entrées supprimées).`);
      }
    }

    await chrome.storage.local.set({ [key]: entry });
  } catch (e) {
    console.warn("[Cache Error]", e);
  }
}

// Calcul des statistiques complètes du cache
async function getCacheStats() {
  try {
    const all = await chrome.storage.local.get(null);
    let count = 0;
    let totalBytes = 0;
    const now = Date.now();

    for (const [k, v] of Object.entries(all)) {
      if (isCacheKey(k) && v && typeof v === "object") {
        count++;
        totalBytes += v.sizeBytes || estimateSize(v);
      }
    }

    const maxMb = Number(all.cacheMaxMb) || DEFAULT_CACHE_CONFIG.maxMb;
    const ttlDays = Number(all.cacheTtlDays) || DEFAULT_CACHE_CONFIG.ttlDays;
    const maxBytes = maxMb * 1024 * 1024;
    const usagePercent = maxBytes > 0 ? Math.min(100, Math.round((totalBytes / maxBytes) * 100)) : 0;

    return {
      success: true,
      count,
      totalBytes,
      formattedSize: formatBytes(totalBytes),
      maxMb,
      ttlDays,
      usagePercent,
    };
  } catch (e) {
    return { success: false, count: 0, totalBytes: 0, formattedSize: "0 Ko", maxMb: 25, ttlDays: 7, usagePercent: 0 };
  }
}

// Vider l'intégralité du cache
async function clearAllCache() {
  steamGameCache.clear();
  steamSearchCache.clear();
  downloadLinkCache.clear();

  const all = await chrome.storage.local.get(null);
  const keysToRemove = Object.keys(all).filter((k) => isCacheKey(k));
  if (keysToRemove.length > 0) {
    await chrome.storage.local.remove(keysToRemove);
  }

  // Notifier tous les onglets actifs pour vider leur cache mémoire
  try {
    chrome.tabs.query({}, (tabs) => {
      tabs.forEach((t) => {
        if (t.id) chrome.tabs.sendMessage(t.id, { type: "CACHE_CLEARED" }).catch(() => {});
      });
    });
  } catch (e) {}

  return { success: true, count: keysToRemove.length };
}

// Nettoyage périodique au démarrage
async function cleanExpiredStorageCache() {
  try {
    const all = await chrome.storage.local.get(null);
    const keysToRemove = [];
    const now = Date.now();
    for (const [key, val] of Object.entries(all)) {
      if (isCacheKey(key) && val && typeof val === "object" && val.expiresAt) {
        if (val.expiresAt < now) {
          keysToRemove.push(key);
        }
      }
    }
    if (keysToRemove.length > 0) {
      await chrome.storage.local.remove(keysToRemove);
      console.log(`[Cache] ${keysToRemove.length} entrées expirées supprimées au démarrage.`);
    }
  } catch (e) {}
}

cleanExpiredStorageCache();

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "STEAM_GAME_INFO" || msg.type === "STEAM_LANG_CHECK") {
    const appId = msg.appId;
    if (!appId) {
      sendResponse({ error: "missing appId" });
      return false;
    }

    getSteamFullInfoWithCache(appId)
      .then((result) => sendResponse(result))
      .catch((err) => {
        console.warn("[Background] Steam API Error:", err);
        sendResponse({ error: err.message, french: { interface: false, audio: false, subtitles: false, status: "unknown" } });
      });

    return true; // Réponse asynchrone
  }

  if (msg.type === "SEARCH_STEAM_GAME") {
    searchSteamGame(msg.title)
      .then((res) => sendResponse(res))
      .catch((err) => {
        console.warn("[Background] Steam Search Error:", err);
        sendResponse(null);
      });
    return true;
  }

  if (msg.type === "SEARCH_IGDB_STEAM_GAME") {
    searchIgdbSteamGame(msg.title)
      .then(sendResponse)
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (msg.type === "TEST_IGDB_CONNECTION") {
    igdbQuery('games', 'fields id; limit 1;')
      .then(() => sendResponse({ success: true }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (msg.type === "GET_CACHE_STATS") {
    getCacheStats().then((res) => sendResponse(res));
    return true;
  }

  if (msg.type === "CLEAR_ALL_CACHE") {
    clearAllCache().then((res) => sendResponse(res));
    return true;
  }

  if (msg.type === "UPDATE_CACHE_CONFIG") {
    const payload = {};
    if (typeof msg.maxMb === "number") payload.cacheMaxMb = msg.maxMb;
    if (typeof msg.ttlDays === "number") payload.cacheTtlDays = msg.ttlDays;
    chrome.storage.local.set(payload, async () => {
      const stats = await getCacheStats();
      sendResponse(stats);
    });
    return true;
  }

  if (msg.type === "SYNC_STEAM_DATA") {
    syncSteamUserData(msg.input)
      .then((res) => sendResponse(res))
      .catch((err) => {
        console.warn("[Background] Steam Sync Error:", err);
        sendResponse({ success: false, error: err.message || "Erreur de synchronisation" });
      });
    return true;
  }

  if (msg.type === "CHECK_EXTENSION_UPDATES") {
    checkExtensionUpdates()
      .then((res) => sendResponse(res))
      .catch((err) => {
        console.warn("[Background] Check updates error:", err);
        sendResponse({ success: false, error: err.message });
      });
    return true;
  }

  if (msg.type === "CHECK_DOWNLOAD_LINK") {
    checkDownloadLinkStatusWithCache(msg.url, msg.host)
      .then((res) => sendResponse(res))
      .catch((err) => {
        console.warn("[Background] Link check error:", err);
        sendResponse({ status: "unknown", message: err.message || "Erreur de vérification" });
      });
    return true;
  }
});

async function getSteamFullInfoWithCache(appId) {
  if (steamGameCache.has(appId)) {
    return steamGameCache.get(appId);
  }

  const cacheKey = `lgsp_g_${appId}`;
  const persistentData = await getStorageCache(cacheKey);
  if (persistentData && persistentData.success) {
    steamGameCache.set(appId, persistentData);
    return persistentData;
  }

  const result = await fetchSteamFullInfo(appId);
  if (result) {
    steamGameCache.set(appId, result);
    if (result.success) {
      await setStorageCache(cacheKey, result);
    }
  }
  return result;
}

function cleanGameTitle(rawTitle) {
  if (!rawTitle) return "";
  let title = rawTitle;

  title = title.replace(/&amp;/g, "&").replace(/&#\d+;/g, "").replace(/&[a-z]+;/g, "");

  title = title
    .replace(/\b(?:SKIDROW|CODEX|PLAZA|CPY|HOODLUM|RELOADED|EMPRESS|RUNE|TENOKE|DOGE|FLT|RAZOR1911|FitGirl|DODI|ElAmigos|GOG|P2P|UNLEASHED|DARKSiDERS|TiNYiSO|TiNYISO|PROPHET|DEVIANCE|FAIRLIGHT|HI2U|ALiAS|CHRONOS)\b/gi, "")
    .replace(/\b(?:v\d+(?:\.\d+)*[a-z]?|Build\s*\d+|Update\s*\d+|v[0-9._]+)\b/gi, "")
    .replace(/\b(?:MULTi\d+|ENG?|FRENCH|GERMAN|SPANiSH|RUSSIAN|JAPANESE|PORTUGUESE|ITALIAN)\b/gi, "")
    .replace(/\b(?:Incl\s*DLC|Incl\s*All\s*DLCs?|All\s*DLCs?|Repack|Early\s*Access|Deluxe\s*Edition|Ultimate\s*Edition|Complete\s*Edition|Standard\s*Edition|Definitive\s*Edition|Special\s*Edition|Enhanced\s*Edition|Anniversary\s*Edition|Collector(?:'s)?\s*Edition|GOTY|Game\s*of\s*the\s*Year(?:\s*Edition)?|Edition)\b/gi, "")
    .replace(/[\[\(][^\]\)]*[\]\)]/g, "")
    .replace(/[-_–—:]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return title;
}

// Le suffixe IGG comprend les versions et DLCs; préserver le vrai titre et ses éditions.
function cleanIggGameTitle(rawTitle) {
  return String(rawTitle || '').replace(/\s+Free\s+Download\b.*$/i, '').replace(/\s+/g, ' ').trim();
}

function normalizeIgdbTitle(title) {
  return String(title || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/&/g, 'and').replace(/[^\p{L}\p{N}]/gu, '');
}

async function getIgdbToken() {
  const settings = await chrome.storage.local.get(['igdbClientId', 'igdbClientSecret', 'igdbToken']);
  const clientId = (settings.igdbClientId || '').trim();
  const clientSecret = (settings.igdbClientSecret || '').trim();
  if (!clientId || !clientSecret) throw new Error('IGDB : renseignez le Client ID et le Client Secret dans les paramètres de l’extension.');
  const cached = settings.igdbToken;
  if (cached?.clientId === clientId && cached.expiresAt > Date.now() + 60000) return { clientId, accessToken: cached.accessToken };
  if (!igdbTokenPending) {
    igdbTokenPending = (async () => {
      const res = await fetch('https://id.twitch.tv/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, grant_type: 'client_credentials' }),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`Authentification IGDB/Twitch refusée (HTTP ${res.status}). Vérifiez vos identifiants.`);
      const token = await res.json();
      if (!token.access_token || !token.expires_in) throw new Error('Réponse d’authentification IGDB invalide.');
      await chrome.storage.local.set({ igdbToken: { clientId, accessToken: token.access_token, expiresAt: Date.now() + token.expires_in * 1000 } });
      return { clientId, accessToken: token.access_token };
    })().finally(() => { igdbTokenPending = null; });
  }
  return igdbTokenPending;
}

function igdbQuery(endpoint, body) {
  const task = igdbRequestQueue.then(async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const { clientId, accessToken } = await getIgdbToken();
      const delay = Math.max(0, 275 - (Date.now() - igdbLastRequestAt));
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      igdbLastRequestAt = Date.now();
      const res = await fetch(`https://api.igdb.com/v4/${endpoint}`, {
        method: 'POST', headers: { 'Client-ID': clientId, Authorization: `Bearer ${accessToken}`, Accept: 'application/json', 'Content-Type': 'text/plain' },
        body, signal: AbortSignal.timeout(15000),
      });
      if (res.status === 401 && attempt === 0) { await chrome.storage.local.remove('igdbToken'); continue; }
      if (res.status === 429 && attempt === 0) { await new Promise(resolve => setTimeout(resolve, 1000)); continue; }
      if (!res.ok) throw new Error(`Recherche IGDB indisponible (HTTP ${res.status}).`);
      const data = await res.json();
      if (!Array.isArray(data)) throw new Error('Réponse IGDB invalide.');
      return data;
    }
  });
  igdbRequestQueue = task.catch(() => {});
  return task;
}

function steamAppIdFromUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (!['store.steampowered.com', 'www.store.steampowered.com'].includes(parsed.hostname)) return null;
    return parsed.pathname.match(/^\/app\/(\d+)(?:\/|$)/)?.[1] || null;
  } catch { return null; }
}

async function searchIgdbSteamGame(rawTitle) {
  const title = cleanIggGameTitle(rawTitle);
  if (!title) return null;
  const normalized = normalizeIgdbTitle(title);
  const key = `lgsp_cache_igdb_steam_v1_${hashString(normalized)}`;
  const cached = await getStorageCache(key);
  if (cached?.appId || cached?.notFound) return cached.notFound ? null : cached;
  if (igdbSearchPending.has(normalized)) return igdbSearchPending.get(normalized);
  const pending = (async () => {
    const games = await igdbQuery('games', `search ${JSON.stringify(title)}; fields name,alternative_names.name,websites.url,external_games.url,external_games.uid,external_games.external_game_source.name; limit 30;`);
    // Éviter d'attribuer les médias d'une suite ou d'un DLC au jeu de base.
    const matches = games.filter(game => [game.name, ...(game.alternative_names || []).map(alias => alias.name)]
      .some(name => normalizeIgdbTitle(name) === normalized));
    for (const game of matches) {
      const links = [...(game.websites || []), ...(game.external_games || [])];
      let appId = links.map(link => steamAppIdFromUrl(link.url)).find(Boolean);
      if (!appId) {
        const steam = (game.external_games || []).find(link => /^steam$/i.test(link.external_game_source?.name || '') && /^\d+$/.test(link.uid));
        appId = steam?.uid;
      }
      if (!appId) continue;
      const result = { appId: String(appId), name: game.name, igdbId: game.id, steamUrl: `https://store.steampowered.com/app/${appId}/`, matchedQuery: title };
      await setStorageCache(key, result);
      return result;
    }
    await setStorageCache(key, { notFound: true }, 60 * 60 * 1000);
    return null;
  })().finally(() => igdbSearchPending.delete(normalized));
  igdbSearchPending.set(normalized, pending);
  return pending;
}

const TTL_STEAM_SEARCH_FOUND = 7 * 24 * 60 * 60 * 1000; // 7 jours
const TTL_STEAM_SEARCH_NOT_FOUND = 60 * 60 * 1000; // 1 heure

async function searchSteamGame(rawTitle) {
  const cleaned = cleanGameTitle(rawTitle);
  if (!cleaned) return null;

  if (steamSearchCache.has(cleaned)) {
    return steamSearchCache.get(cleaned);
  }

  const cacheKey = `lgsp_s_${hashString(cleaned.toLowerCase())}`;
  const persistentData = await getStorageCache(cacheKey);
  if (persistentData !== null && persistentData !== undefined) {
    steamSearchCache.set(cleaned, persistentData);
    return persistentData;
  }

  const candidates = [cleaned];
  const words = cleaned.split(" ").filter(Boolean);
  if (words.length > 3) {
    candidates.push(words.slice(0, 3).join(" "));
  }

  for (const query of candidates) {
    if (!query || query.length < 2) continue;

    // 1. Store Search API
    const url1 = `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(query)}&l=french&cc=fr`;
    try {
      const res = await fetch(url1, {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
      });
      if (res.ok) {
        const data = await res.json();
        if (data.total > 0 && Array.isArray(data.items) && data.items.length > 0) {
          const result = {
            appId: String(data.items[0].id),
            name: data.items[0].name,
            matchedQuery: query,
          };
          steamSearchCache.set(cleaned, result);
          await setStorageCache(cacheKey, result, TTL_STEAM_SEARCH_FOUND);
          return result;
        }
      }
    } catch (e) {}

    // 2. Fallback Community SearchApps
    const url2 = `https://steamcommunity.com/actions/SearchApps/${encodeURIComponent(query)}`;
    try {
      const res = await fetch(url2);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data) && data.length > 0 && data[0].appid) {
          const result = {
            appId: String(data[0].appid),
            name: data[0].name,
            matchedQuery: query,
          };
          steamSearchCache.set(cleaned, result);
          await setStorageCache(cacheKey, result, TTL_STEAM_SEARCH_FOUND);
          return result;
        }
      }
    } catch (e) {}
  }

  steamSearchCache.set(cleaned, null);
  await setStorageCache(cacheKey, null, TTL_STEAM_SEARCH_NOT_FOUND);
  return null;
}

// Analyse et normalise la saisie de l'utilisateur (pseudo, URL ou SteamID64)
function parseSteamInput(input) {
  const trimmed = (input || "").trim();
  if (!trimmed) return null;

  // Si c'est une URL
  const mCustom = trimmed.match(/(?:steamcommunity\.com|store\.steampowered\.com)\/(?:id|wishlist\/id)\/([^/?#]+)/i);
  if (mCustom) return { type: "id", value: mCustom[1] };

  const mProfiles = trimmed.match(/(?:steamcommunity\.com|store\.steampowered\.com)\/(?:profiles|wishlist\/profiles)\/(\d+)/i);
  if (mProfiles) return { type: "profiles", value: mProfiles[1] };

  // Si c'est un SteamID64 numérique (17 chiffres)
  if (/^\d{17}$/.test(trimmed)) {
    return { type: "profiles", value: trimmed };
  }

  // Sinon considéré comme un pseudo personnalisé (Custom URL / Vanity name)
  return { type: "id", value: trimmed };
}

// Récupère la Wishlist, les jeux suivis et la Bibliothèque de l'utilisateur
async function syncSteamUserData(input) {
  const target = parseSteamInput(input);
  if (!target) {
    throw new Error("Veuillez saisir un pseudo ou un lien Steam valide.");
  }

  const { type, value } = target;

  const wishlistAppIds = new Set();
  const ownedAppIds = new Set();

  // 1. Récupération des Jeux Suivis (/followedgames) - flux public
  try {
    let fPage = 1;
    let keepFetchingFollowed = true;
    while (keepFetchingFollowed && fPage <= 5) {
      const followedUrl = `https://steamcommunity.com/${type}/${encodeURIComponent(value)}/followedgames?p=${fPage}`;
      const res = await fetch(followedUrl);
      if (res.ok) {
        const text = await res.text();
        const re = /data-appid="(\d+)"/g;
        let count = 0;
        let m;
        while ((m = re.exec(text)) !== null) {
          wishlistAppIds.add(String(m[1]));
          count++;
        }
        if (count === 0 || fPage >= 5) {
          keepFetchingFollowed = false;
        } else {
          fPage++;
        }
      } else {
        keepFetchingFollowed = false;
      }
    }
  } catch (err) {
    console.warn("[Background] Followed games fetch error:", err);
  }

  // 2. Récupération de la Wishlist officielle (/wishlistdata)
  let page = 0;
  let hasMoreWishlist = true;

  while (hasMoreWishlist && page < 10) {
    const wishlistUrl = `https://store.steampowered.com/wishlist/${type}/${encodeURIComponent(value)}/wishlistdata/?p=${page}`;
    try {
      const res = await fetch(wishlistUrl, {
        headers: { Accept: "application/json" },
      });
      if (!res.ok) {
        hasMoreWishlist = false;
        break;
      }
      const data = await res.json();
      if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length === 0) {
        hasMoreWishlist = false;
        break;
      }
      for (const appId of Object.keys(data)) {
        wishlistAppIds.add(String(appId));
      }
      page++;
    } catch {
      hasMoreWishlist = false;
      break;
    }
  }

  // 3. Récupération des jeux possédés (Bibliothèque) via le flux XML Steam Community public
  try {
    const gamesXmlUrl = `https://steamcommunity.com/${type}/${encodeURIComponent(value)}/games/?tab=all&xml=1`;
    const res = await fetch(gamesXmlUrl);
    if (res.ok) {
      const xmlText = await res.text();
      if (!xmlText.includes("<error>")) {
        const matches = xmlText.matchAll(/<appID>(\d+)<\/appID>/g);
        for (const m of matches) {
          if (m[1]) ownedAppIds.add(String(m[1]));
        }
      }
    }
  } catch (err) {
    console.warn("[Background] Games XML fetch error:", err);
  }

  const wishlistArray = Array.from(wishlistAppIds);
  const ownedArray = Array.from(ownedAppIds);

  if (wishlistArray.length === 0 && ownedArray.length === 0) {
    throw new Error(
      "Aucun jeu trouvé. Vérifiez que votre pseudo est correct et que votre profil Steam (ou vos jeux suivis) est public."
    );
  }

  // Sauvegarde dans chrome.storage.local
  const savePayload = {
    steamUserQuery: input,
    steamUsername: value,
    steamWishlist: wishlistArray,
    steamOwned: ownedArray,
    steamLastSync: Date.now(),
  };

  await chrome.storage.local.set(savePayload);

  return {
    success: true,
    username: value,
    wishlistCount: wishlistArray.length,
    ownedCount: ownedArray.length,
    lastSync: savePayload.steamLastSync,
  };
}

async function fetchSteamFullInfo(appId) {
  const detailsUrl = `https://store.steampowered.com/api/appdetails?appids=${appId}&cc=fr&l=french`;
  const reviewsUrl = `https://store.steampowered.com/appreviews/${appId}?json=1&language=all&purchase_type=all&l=french`;

  const [detailsRes, reviewsRes] = await Promise.all([
    fetch(detailsUrl).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    fetch(reviewsUrl).then((r) => (r.ok ? r.json() : null)).catch(() => null),
  ]);

  const entry = detailsRes ? detailsRes[appId] : null;
  if (!entry || !entry.success || !entry.data) {
    return {
      appId,
      success: false,
      french: { interface: false, audio: false, subtitles: false, status: "unknown" },
      frenchStatus: "unknown",
      reviews: null,
      price: null,
      modes: [],
      screenshots: [],
      movies: [],
    };
  }

  const data = entry.data;
  const revSummary = reviewsRes?.query_summary || {};

  // 1. Langues (Interface, Audio, Sous-titres)
  const langHtml = data.supported_languages || "";
  const french = parseFrenchDetails(langHtml);

  // 2. Évaluations des joueurs
  let reviews = null;
  if (revSummary.total_reviews > 0) {
    const pct = Math.round((revSummary.total_positive / revSummary.total_reviews) * 100);
    let scoreClass = "positive";
    if (pct < 40 || (revSummary.review_score && revSummary.review_score <= 4)) {
      scoreClass = "negative";
    } else if (pct < 70 || (revSummary.review_score && revSummary.review_score <= 6)) {
      scoreClass = "mixed";
    }

    reviews = {
      desc: capitalize(revSummary.review_score_desc || "Avis"),
      percent: pct,
      total: revSummary.total_reviews,
      totalPositive: revSummary.total_positive,
      scoreClass,
    };
  }

  // 3. Prix
  let price = null;
  if (data.is_free) {
    price = { isFree: true, formatted: "Gratuit", discountPercent: 0 };
  } else if (data.price_overview) {
    price = {
      isFree: false,
      formatted: data.price_overview.final_formatted || "",
      initialFormatted: data.price_overview.initial_formatted || "",
      discountPercent: data.price_overview.discount_percent || 0,
    };
  }

  // 4. Modes de jeu (Solo, Multijoueur, Coop, MMO)
  const { modes, modeDetails } = extractGameModes(data);

  // 5. Screenshots Steam HD
  const screenshots = (data.screenshots || []).map((s) => ({
    thumbnail: s.path_thumbnail,
    full: s.path_full,
  }));

  // 6. Vidéos / Trailers Steam
  const movies = (data.movies || []).map((m) => {
    const mp4Url = m.mp4?.max || m.mp4?.["480"] || `https://cdn.cloudflare.steamstatic.com/steam/apps/${m.id}/movie_max.mp4`;
    const webmUrl = m.webm?.max || m.webm?.["480"] || `https://cdn.cloudflare.steamstatic.com/steam/apps/${m.id}/movie_max_vp9.webm`;
    const embedUrl = `https://store.steampowered.com/video_player/browse/${appId}/${m.id}`;
    return {
      id: m.id,
      name: m.name,
      thumbnail: m.thumbnail,
      embedUrl,
      mp4: mp4Url,
      webm: webmUrl,
      dash: m.dash_h264 || null,
      hls: m.hls_h264 || null,
    };
  });

  // 7. Configuration requise PC & Poids du jeu (Espace disque)
  const pcReq = data.pc_requirements || {};
  const requirements = parseSystemRequirements(pcReq);

  return {
    appId,
    success: true,
    name: data.name,
    shortDescription: data.short_description || "",
    description: data.short_description || "",
    french,
    frenchStatus: french.status, // rétro-compatibilité
    reviews,
    price,
    modes,
    modeDetails,
    screenshots,
    movies,
    requirements,
  };
}

function parseSystemRequirements(pcReq) {
  if (!pcReq) return null;
  const minHtml = (typeof pcReq === "object" && !Array.isArray(pcReq)) ? (pcReq.minimum || "") : (typeof pcReq === "string" ? pcReq : "");
  const recHtml = (typeof pcReq === "object" && !Array.isArray(pcReq)) ? (pcReq.recommended || "") : "";

  if (!minHtml && !recHtml) return null;

  const extractStorageAndSpecs = (html) => {
    if (!html) return { storage: null, specs: [], rawHtml: "" };

    const cleanHtml = html.replace(/\u00a0|&nbsp;/g, " ");
    const specs = [];
    let storage = null;

    const itemRegex = /<li>\s*<strong>\s*([^<:]+?)\s*:\s*<\/strong>\s*([\s\S]*?)(?:<br\s*\/?>\s*)?<\/li>/gi;
    let match;
    while ((match = itemRegex.exec(cleanHtml)) !== null) {
      const label = match[1].replace(/<[^>]+>/g, "").trim();
      const value = match[2].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
      if (label && value) {
        specs.push({ label, value });
        const labelLower = label.toLowerCase();
        if (labelLower.includes("espace") || labelLower.includes("stockage") || labelLower.includes("storage") || labelLower.includes("disk")) {
          const sizeMatch = value.match(/(\d+(?:\.\d+)?\s*(?:[KMGT]B|Go|Mo|To|Ko|GB|MB|TB))/i);
          storage = sizeMatch ? sizeMatch[1].toUpperCase().replace("GO", "Go").replace("MO", "Mo").replace("TO", "To").replace("GB", "GB") : value;
        }
      }
    }

    if (!storage) {
      const globalStorageMatch = cleanHtml.match(/(?:Espace disque|Storage|Espace de stockage|Disk space)\s*:\s*([^<]+)/i);
      if (globalStorageMatch) {
        const raw = globalStorageMatch[1].trim();
        const sizeMatch = raw.match(/(\d+(?:\.\d+)?\s*(?:[KMGT]B|Go|Mo|To|Ko|GB|MB|TB))/i);
        storage = sizeMatch ? sizeMatch[1].toUpperCase().replace("GO", "Go").replace("MO", "Mo").replace("TO", "To").replace("GB", "GB") : raw;
      }
    }

    return {
      storage,
      specs,
      rawHtml: html,
    };
  };

  const minimum = extractStorageAndSpecs(minHtml);
  const recommended = extractStorageAndSpecs(recHtml);

  return {
    storage: minimum.storage || recommended.storage || null,
    minimum,
    recommended,
  };
}

function capitalize(s) {
  if (!s) return "";
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// Analyse le champ `supported_languages` pour déterminer le support du français
// pour l'Interface, l'Audio et les Sous-titres.
function parseFrenchDetails(html) {
  if (!html) {
    return { interface: false, audio: false, subtitles: false, status: "none" };
  }

  const legend = html.indexOf("<br>");
  const langList = legend !== -1 ? html.substring(0, legend) : html;
  const entries = langList.split(",").map((s) => s.trim());

  for (const entry of entries) {
    const clean = entry.replace(/<[^>]+>/g, "").trim();
    if (/^French\b|^Français\b/i.test(clean)) {
      const hasFullAudio = clean.includes("*");
      return {
        interface: true,
        audio: hasFullAudio,
        subtitles: true,
        status: hasFullAudio ? "full" : "subtitles",
      };
    }
  }

  return { interface: false, audio: false, subtitles: false, status: "none" };
}

// Extrait les modes de jeu à partir des catégories et genres Steam
function extractGameModes(data) {
  const modes = [];
  const details = [];

  const categories = data.categories || [];
  const catIds = new Set(categories.map((c) => c.id));
  const catDescs = categories.map((c) => (c.description || "").toLowerCase());
  const genres = (data.genres || []).map((g) => (g.description || "").toLowerCase());

  // Solo
  if (catIds.has(2) || catDescs.some((d) => d.includes("solo") || d.includes("single-player"))) {
    modes.push("Solo");
  }

  // Multijoueur (IDs 1, 49, 36, 37, 47, 27)
  const isMulti =
    catIds.has(1) ||
    catIds.has(49) ||
    catIds.has(36) ||
    catIds.has(37) ||
    catIds.has(47) ||
    catIds.has(27) ||
    catDescs.some((d) => d.includes("multijoueur") || d.includes("multi-player") || d.includes("pvp") || d.includes("jcj"));

  if (isMulti) {
    modes.push("Multijoueur");
  }

  // Coop (IDs 9, 38, 39, 48, 24)
  const isCoop =
    catIds.has(9) ||
    catIds.has(38) ||
    catIds.has(39) ||
    catIds.has(48) ||
    catIds.has(24) ||
    catDescs.some((d) => d.includes("coop") || d.includes("coopération") || d.includes("co-op") || d.includes("écran partagé"));

  if (isCoop) {
    modes.push("Coop");
  }

  // MMO (ID 20 ou genre MMO/Massively Multiplayer)
  const isMmo =
    catIds.has(20) ||
    catDescs.some((d) => d.includes("mmo")) ||
    genres.some((g) => g.includes("mmo") || g.includes("massively multiplayer"));

  if (isMmo) {
    modes.push("MMO");
  }

  // Détails pour infobulle
  categories.forEach((c) => {
    if ([1, 2, 9, 20, 24, 27, 36, 37, 38, 39, 47, 48, 49].includes(c.id)) {
      details.push(c.description);
    }
  });

  return { modes, modeDetails: details.join(", ") };
}

// -----------------------------------------------------------------------------
// Vérification automatique des mises à jour (GitHub)
// -----------------------------------------------------------------------------
const GITHUB_RAW_MANIFEST_URL = "https://raw.githubusercontent.com/Traycken/Crack-Game-Screenshots/main/manifest.json";

function compareVersions(v1, v2) {
  const p1 = (v1 || "").replace(/^v/, "").split(".").map((n) => parseInt(n, 10) || 0);
  const p2 = (v2 || "").replace(/^v/, "").split(".").map((n) => parseInt(n, 10) || 0);
  const maxLen = Math.max(p1.length, p2.length);
  for (let i = 0; i < maxLen; i++) {
    const num1 = p1[i] || 0;
    const num2 = p2[i] || 0;
    if (num1 > num2) return 1;
    if (num1 < num2) return -1;
  }
  return 0;
}

function updateBadgeNotification(hasUpdate, remoteVersion = "") {
  if (!chrome.action) return;
  if (hasUpdate) {
    chrome.action.setBadgeText({ text: "MAJ" });
    chrome.action.setBadgeBackgroundColor({ color: "#e11d48" }); // Rouge vif très visible
    if (chrome.action.setBadgeTextColor) {
      chrome.action.setBadgeTextColor({ color: "#ffffff" });
    }
    const titleText = remoteVersion
      ? `Game Sites - Mise à jour disponible (v${remoteVersion})`
      : "Game Sites - Mise à jour disponible !";
    chrome.action.setTitle({ title: titleText });
  } else {
    chrome.action.setBadgeText({ text: "" });
    chrome.action.setTitle({ title: "Game Sites - Aperçu Screenshots" });
    updateWatchBadge();
  }
}

async function checkExtensionUpdates() {
  const manifest = chrome.runtime.getManifest();
  const currentVersion = manifest.version_name || manifest.version || "1.0.0";
  try {
    const res = await fetch(`${GITHUB_RAW_MANIFEST_URL}?t=${Date.now()}`, {
      cache: "no-store",
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const data = await res.json();
    const remoteVersion = data.version_name || data.version;
    const hasUpdate = Boolean(remoteVersion && compareVersions(remoteVersion, currentVersion) > 0);

    await chrome.storage.local.set({
      updateAvailable: hasUpdate,
      latestVersion: remoteVersion || currentVersion,
      currentVersion: currentVersion,
      lastUpdateCheck: Date.now(),
    });

    updateBadgeNotification(hasUpdate, remoteVersion);

    return {
      success: true,
      hasUpdate,
      currentVersion,
      latestVersion: remoteVersion,
    };
  } catch (err) {
    console.warn("[Background] Update check error:", err);
    return {
      success: false,
      error: err.message,
    };
  }
}

// Restauration du badge dès le démarrage du service worker
chrome.storage.local.get(["updateAvailable", "latestVersion"], (data) => {
  if (data.updateAvailable) {
    updateBadgeNotification(true, data.latestVersion);
  }
});

// Planification de la vérification automatique
chrome.runtime.onInstalled.addListener(() => {
  // Alarme toutes les 6 heures (360 min)
  chrome.alarms.create("checkExtensionUpdate", { periodInMinutes: 360 });
  checkExtensionUpdates();
});

chrome.runtime.onStartup.addListener(() => {
  checkExtensionUpdates();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "checkExtensionUpdate") {
    checkExtensionUpdates();
  }
});

// --- Vérificateur de disponibilité et de statut des liens de téléchargement ---

const TTL_LINK_STATUS = 60 * 60 * 1000; // 1 heure

async function checkDownloadLinkStatusWithCache(url, host) {
  if (!url || typeof url !== "string") {
    return { status: "unknown", message: "URL invalide" };
  }

  const cleanUrl = url.trim();
  if (downloadLinkCache.has(cleanUrl)) {
    return downloadLinkCache.get(cleanUrl);
  }

  const cacheKey = `lgsp_link_${hashString(cleanUrl)}`;
  const persistent = await getStorageCache(cacheKey);
  if (persistent && persistent.status) {
    downloadLinkCache.set(cleanUrl, persistent);
    return persistent;
  }

  const result = await checkDownloadLinkStatus(cleanUrl, host);
  if (result && result.status) {
    downloadLinkCache.set(cleanUrl, result);
    await setStorageCache(cacheKey, result, TTL_LINK_STATUS);
  }
  return result || { status: "unknown", message: "Vérification indisponible" };
}

async function checkDownloadLinkStatus(url, host) {
  try {
    // 1. Liens Magnet Torrent (toujours valides par définition)
    if (url.startsWith("magnet:")) {
      return { status: "alive", message: "Lien Magnet Torrent (P2P direct)" };
    }

    const hostLower = (host || "").toLowerCase();
    const urlLower = url.toLowerCase();

    // 2. GoFile
    const gofileMatch = url.match(/gofile\.io\/d\/([a-zA-Z0-9_-]+)/i);
    if (gofileMatch || hostLower.includes("gofile")) {
      const contentId = gofileMatch ? gofileMatch[1] : null;
      if (contentId) {
        try {
          const res = await fetch(`https://api.gofile.io/contents/${encodeURIComponent(contentId)}?wt=4fd6sg89d7s6`, {
            signal: AbortSignal.timeout(7000),
          });
          if (res.ok) {
            const data = await res.json();
            if (data.status === "ok") {
              return { status: "alive", message: "Fichier disponible (GoFile)" };
            }
            if (data.status === "error-notFound" || data.status === "error-notAllowed") {
              return { status: "dead", message: "Fichier introuvable ou supprimé (GoFile)" };
            }
            if (data.status === "error-overloaded") {
              return { status: "blocked", message: "Serveur GoFile temporairement surchargé" };
            }
          }
        } catch (e) {}
      }
    }

    // 3. PixelDrain
    const pixelMatch = url.match(/pixeldrain\.com\/(?:u|l)\/([a-zA-Z0-9_-]+)/i);
    if (pixelMatch || hostLower.includes("pixeldrain")) {
      const fileId = pixelMatch ? pixelMatch[1] : null;
      if (fileId) {
        try {
          const res = await fetch(`https://pixeldrain.com/api/file/${encodeURIComponent(fileId)}/info`, {
            signal: AbortSignal.timeout(7000),
          });
          if (res.ok) {
            const data = await res.json();
            if (data.success === true) {
              return { status: "alive", message: "Fichier disponible (Pixeldrain)" };
            }
            if (data.value === "file_not_found") {
              return { status: "dead", message: "Fichier supprimé (Pixeldrain)" };
            }
            if (data.value === "abuse" || data.value === "copyright") {
              return { status: "blocked", message: "Fichier bloqué pour DMCA/Abus (Pixeldrain)" };
            }
          } else if (res.status === 404) {
            return { status: "dead", message: "Fichier introuvable (Pixeldrain)" };
          }
        } catch (e) {}
      }
    }

    // 4. Buzzheavier
    const buzzMatch = url.match(/buzzheavier\.com\/(?:f\/)?([a-zA-Z0-9_-]+)/i);
    if (buzzMatch || hostLower.includes("buzzheavier") || hostLower.includes("buzz")) {
      const fileId = buzzMatch ? buzzMatch[1] : null;
      if (fileId) {
        try {
          const res = await fetch(`https://buzzheavier.com/api/file/${encodeURIComponent(fileId)}`, {
            signal: AbortSignal.timeout(7000),
          });
          if (res.status === 404) {
            return { status: "dead", message: "Fichier supprimé (Buzzheavier)" };
          }
          if (res.ok) {
            const data = await res.json();
            if (data && (data.id || data.name || data.size)) {
              return { status: "alive", message: "Fichier disponible (Buzzheavier)" };
            }
          }
        } catch (e) {}
      }
    }

    // 5. 1Fichier
    if (urlLower.includes("1fichier.com") || hostLower.includes("1fichier")) {
      try {
        const res = await fetch(url, {
          method: "GET",
          headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
          signal: AbortSignal.timeout(8000),
        });
        if (res.status === 404 || res.status === 410) {
          return { status: "dead", message: "Fichier supprimé (1Fichier)" };
        }
        if (res.status === 403 || res.status === 451) {
          return { status: "blocked", message: "Accès bloqué (1Fichier)" };
        }
        const text = await res.text();
        const lower = text.toLowerCase();
        if (
          lower.includes("the requested file has been deleted") ||
          lower.includes("ce fichier n'existe plus") ||
          lower.includes("fichier introuvable") ||
          lower.includes("fichier inexistant") ||
          lower.includes("the requested file does not exist") ||
          lower.includes("file not found")
        ) {
          return { status: "dead", message: "Fichier supprimé sur 1Fichier" };
        }
        if (
          lower.includes("access to this file is blocked") ||
          lower.includes("le fichier a été bloqué") ||
          lower.includes("bloqué suite à une notification")
        ) {
          return { status: "blocked", message: "Fichier bloqué sur 1Fichier" };
        }
        if (lower.includes("télécharger") || lower.includes("download") || lower.includes("did") || lower.includes("submit") || lower.includes("ok_btn")) {
          return { status: "alive", message: "Fichier disponible sur 1Fichier" };
        }
      } catch (e) {}
    }

    // 6. MediaFire
    if (urlLower.includes("mediafire.com") || hostLower.includes("mediafire")) {
      try {
        const res = await fetch(url, {
          headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
          signal: AbortSignal.timeout(8000),
        });
        if (res.status === 404 || res.status === 410) {
          return { status: "dead", message: "Fichier supprimé (MediaFire)" };
        }
        const text = await res.text();
        const lower = text.toLowerCase();
        if (
          lower.includes("the file you attempted to download has been removed") ||
          lower.includes("invalid or deleted file") ||
          lower.includes("file removed") ||
          lower.includes("key not found")
        ) {
          return { status: "dead", message: "Fichier supprimé sur MediaFire" };
        }
        if (lower.includes("dangerous file blocked") || lower.includes("file has been blocked") || lower.includes("violation of our terms of service")) {
          return { status: "blocked", message: "Fichier bloqué sur MediaFire" };
        }
        if (lower.includes("downloadbutton") || lower.includes("aria-label=\"download file\"") || lower.includes("popsok") || lower.includes("download_link") || lower.includes("download (")) {
          return { status: "alive", message: "Fichier disponible sur MediaFire" };
        }
      } catch (e) {}
    }

    // 7. Mega
    const megaMatch = url.match(/mega\.(?:nz|co\.nz)\/(?:file\/|#!)(\/)?([a-zA-Z0-9]+)/i);
    if (megaMatch || hostLower.includes("mega")) {
      const fileId = megaMatch ? (megaMatch[2] || megaMatch[1]) : null;
      if (fileId) {
        try {
          const res = await fetch("https://g.api.mega.co.nz/cs?id=0", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify([{ a: "g", p: fileId }]),
            signal: AbortSignal.timeout(7000),
          });
          if (res.ok) {
            const data = await res.json();
            if (Array.isArray(data) && data.length > 0) {
              const code = data[0];
              if (code === -9) {
                return { status: "dead", message: "Fichier supprimé sur Mega" };
              }
              if (code === -16) {
                return { status: "blocked", message: "Fichier bloqué (DMCA) sur Mega" };
              }
              if (typeof code === "object" && code !== null && (code.s !== undefined || code.at !== undefined)) {
                return { status: "alive", message: "Fichier disponible sur Mega" };
              }
            }
          }
        } catch (e) {}
      }
    }

    // 8. MegaUp
    if (urlLower.includes("megaup.net") || hostLower.includes("megaup")) {
      try {
        const res = await fetch(url, {
          method: "GET",
          headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
          signal: AbortSignal.timeout(8000),
        });
        if (res.status === 404 || res.status === 410) {
          return { status: "dead", message: "Fichier supprimé (MegaUp)" };
        }
        if (res.status === 403 || res.status === 451) {
          return { status: "blocked", message: "Accès bloqué (MegaUp)" };
        }
        const text = await res.text();
        const lower = text.toLowerCase();
        if (
          lower.includes("the file you are looking for does not exist") ||
          lower.includes("file does not exist") ||
          lower.includes("file was deleted") ||
          lower.includes("file not found")
        ) {
          return { status: "dead", message: "Fichier supprimé sur MegaUp" };
        }
        if (
          lower.includes("blocked due to a copyright infringement") ||
          lower.includes("file has been disabled") ||
          lower.includes("file has been blocked")
        ) {
          return { status: "blocked", message: "Fichier bloqué sur MegaUp" };
        }
        if (
          lower.includes("btn-download") ||
          lower.includes("download now") ||
          lower.includes("download-timer") ||
          lower.includes("countdown") ||
          lower.includes("megaup") ||
          res.ok
        ) {
          return { status: "alive", message: "Fichier disponible sur MegaUp" };
        }
      } catch (e) {}
    }

    // 9. Fallback générique HTTP / HTTPS (DataNodes, SendCM, MultiUp, Rootz, Bowfile, etc.)
    if (url.startsWith("http://") || url.startsWith("https://")) {
      try {
        const res = await fetch(url, {
          method: "GET",
          headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
          signal: AbortSignal.timeout(7000),
        });

        if (res.status === 404 || res.status === 410) {
          return { status: "dead", message: `Fichier introuvable / supprimé (HTTP ${res.status})` };
        }
        if (res.status === 403 || res.status === 451) {
          return { status: "blocked", message: `Accès bloqué ou restreint (HTTP ${res.status})` };
        }

        if (res.ok) {
          const text = await res.text();
          const lower = (text || "").slice(0, 80000).toLowerCase();

          const deadKeywords = [
            "file not found",
            "file has been deleted",
            "file was deleted",
            "file does not exist",
            "file removed",
            "no such file",
            "fichier supprimé",
            "fichier introuvable",
            "fichier n'existe pas",
            "fichier inexistant",
            "404 not found",
            "link has expired",
            "lien expiré",
            "file is no longer available",
            "the file expired",
            "download not found"
          ];

          const blockedKeywords = [
            "file has been blocked",
            "file is blocked",
            "blocked due to copyright",
            "blocked due to a copyright",
            "infringement notification",
            "bloqué pour violation",
            "bloqué suite à une notification",
            "account suspended for copyright",
            "disabled due to copyright"
          ];

          for (const kw of blockedKeywords) {
            if (lower.includes(kw)) {
              return { status: "blocked", message: `Fichier bloqué (${kw})` };
            }
          }

          for (const kw of deadKeywords) {
            if (lower.includes(kw)) {
              return { status: "dead", message: `Fichier supprimé (${kw})` };
            }
          }

          return { status: "alive", message: "Fichier disponible" };
        }
      } catch (err) {
        return { status: "unknown", message: "Vérification indisponible" };
      }
    }

    return { status: "unknown", message: "Protocole non supporté" };
  } catch (e) {
    return { status: "unknown", message: e.message || "Erreur inconnue" };
  }
}



