// Mode compact : page chargée dans l'onglet du popup
const COMPACT = new URLSearchParams(location.search).has("compact");
if (COMPACT) {
  document.documentElement.classList.add("compact");
  // Réorganise pour gagner de la hauteur : actions dans l'en-tête, options repliées
  const header = document.querySelector(".wl-header");
  const full = document.getElementById("openFullBtn");
  const run = document.getElementById("watchRunBtn");
  const opts = document.querySelector(".wl-opts");
  const details = document.createElement("details");
  details.className = "wl-compact-opts";
  details.innerHTML = "<summary>⚙ Options</summary>";
  const pop = document.createElement("div");
  pop.className = "wl-compact-opts-pop";
  [...opts.querySelectorAll("label")].forEach((l) => pop.appendChild(l));
  details.appendChild(pop);
  document.addEventListener("click", (e) => { if (!details.contains(e.target)) details.open = false; });
  header.insertBefore(details, full);
  header.insertBefore(run, full);
  header.insertBefore(document.getElementById("watchMarkReadBtn"), full);
  document.querySelector(".wl-panel h2").remove(); // « Ajouter un jeu »
}
// Page dédiée de la wishlist surveillée (ouverte depuis le popup).
const $id = (id) => document.getElementById(id);
const SITE_LABELS = { "www.skidrowreloaded.com": "SkidrowReloaded", "igg-games.com": "IGG-Games", "pcgamestorrents.com": "PCGamesTorrents", "online-fix.me": "Online-Fix" };
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const input = $id("watchSearchInput");
const cands = $id("watchCandidates");
let currentHits = [];

const msg = (type, text) => { const el = $id("watchMsg"); el.className = "wl-msg " + type; el.textContent = text; el.hidden = !text; };
const getList = async () => (await chrome.storage.local.get(["watchList"])).watchList || [];
const setList = (list) => chrome.storage.local.set({ watchList: list });

// Image Steam : URL enregistrée, puis header/capsule classiques par appid, sinon icône.
function steamImage(item) {
  const urls = [item.image];
  if (item.appId) {
    urls.push(
      "https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/" + item.appId + "/header.jpg",
      "https://cdn.cloudflare.steamstatic.com/steam/apps/" + item.appId + "/header.jpg",
      "https://cdn.cloudflare.steamstatic.com/steam/apps/" + item.appId + "/capsule_231x87.jpg"
    );
  }
  const list = urls.filter(Boolean);
  const img = document.createElement("img");
  img.className = "wl-img";
  img.alt = "";
  img.referrerPolicy = "no-referrer";
  img.loading = "lazy";
  let i = 0;
  const placeholder = () => { const d = document.createElement("div"); d.className = "wl-img placeholder"; d.textContent = "🎮"; img.replaceWith(d); };
  img.onerror = () => { i++; if (i < list.length) img.src = list[i]; else placeholder(); };
  if (list.length) img.src = list[0]; else setTimeout(placeholder);
  return img;
}

async function addItem(item) {
  const list = await getList();
  if (list.some((i) => (item.appId && i.appId === item.appId) || i.name.toLowerCase() === item.name.toLowerCase())) {
    msg("error", "« " + item.name + " » est déjà dans la liste.");
    return;
  }
  // Récupère la vraie image d'en-tête Steam (les URL récentes contiennent un hash)
  if (item.appId) {
    const app = await chrome.runtime.sendMessage({ type: "WATCH_STEAM_APP", appId: item.appId }).catch(() => null);
    if (app?.image) item = { ...item, image: app.image, name: item.name || app.name };
  }
  list.push({ id: (item.appId || "c") + "-" + Date.now(), name: item.name, appId: item.appId || null, image: item.image || "", aliases: [], addedAt: Date.now() });
  await setList(list);
  cands.hidden = true;
  cands.innerHTML = "";
  input.value = "";
  msg("success", "✅ « " + item.name + " » ajouté.");
}

async function search() {
  const q = input.value.trim();
  if (q.length < 2) return;
  const appMatch = q.match(/store\.steampowered\.com\/(?:agecheck\/)?app\/(\d+)/i) || q.match(/steamcommunity\.com\/app\/(\d+)/i) || q.match(/^(\d{3,8})$/);
  if (appMatch) {
    msg("loading", "Lecture de la fiche Steam…");
    const app = await chrome.runtime.sendMessage({ type: "WATCH_STEAM_APP", appId: appMatch[1] }).catch(() => null);
    if (!app || !app.name) return msg("error", "Jeu Steam introuvable pour cet identifiant.");
    return addItem(app);
  }
  msg("loading", "Recherche Steam…");
  const res = await chrome.runtime.sendMessage({ type: "WATCH_STEAM_CANDIDATES", query: q }).catch(() => []);
  msg("", "");
  cands.innerHTML = "";
  cands.hidden = false;
  (res || []).forEach((c) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "wl-cand";
    b.appendChild(steamImage(c));
    const s = document.createElement("span");
    s.textContent = c.name;
    b.appendChild(s);
    b.addEventListener("click", () => addItem(c));
    cands.appendChild(b);
  });
  const raw = document.createElement("button");
  raw.type = "button";
  raw.className = "wl-cand raw";
  raw.textContent = "➕ Ajouter « " + q + " » tel quel";
  raw.addEventListener("click", () => addItem({ name: q }));
  cands.appendChild(raw);
}

// Infos Steam détaillées (même source que les cards enrichies sur les sites)
const steamInfoCache = new Map();
function getSteamInfo(appId) {
  if (!steamInfoCache.has(appId)) {
    steamInfoCache.set(appId, chrome.runtime.sendMessage({ type: "STEAM_GAME_INFO", appId }).catch(() => null));
  }
  return steamInfoCache.get(appId);
}

function el(tag, cls, html) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
}

function openLightbox(shots, index) {
  const box = el("div", "wl-lightbox");
  const img = el("img");
  img.referrerPolicy = "no-referrer";
  const show = (i) => { index = (i + shots.length) % shots.length; img.src = shots[index].full; };
  const prev = el("button", "wl-lb-nav prev", "‹");
  const next = el("button", "wl-lb-nav next", "›");
  prev.onclick = (e) => { e.stopPropagation(); show(index - 1); };
  next.onclick = (e) => { e.stopPropagation(); show(index + 1); };
  img.onclick = (e) => e.stopPropagation();
  const close = () => { box.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); if (e.key === "ArrowLeft") show(index - 1); if (e.key === "ArrowRight") show(index + 1); };
  box.onclick = close;
  document.addEventListener("keydown", onKey);
  box.append(prev, img, next);
  document.body.appendChild(box);
  show(index);
}

function playMovie(container, movie) {
  container.innerHTML = "";
  const video = el("video", "wl-video");
  video.controls = true;
  video.autoplay = true;
  video.poster = movie.thumbnail || "";
  const directMp4 = movie.mp4 && !/movie_max\.mp4$/.test(movie.mp4) ? movie.mp4 : null;
  if (movie.hls && window.Hls && Hls.isSupported() && !directMp4) {
    const hls = new Hls();
    hls.loadSource(movie.hls);
    hls.attachMedia(video);
  } else {
    video.src = directMp4 || movie.mp4;
  }
  video.onerror = () => { container.innerHTML = '<a class="wl-link" target="_blank" rel="noopener noreferrer" href="' + esc(movie.embedUrl) + '">Ouvrir la vidéo sur Steam ↗</a>'; };
  container.appendChild(video);
}

function badge(text, cls) { return '<span class="wl-badge ' + (cls || "") + '">' + text + "</span>"; }

function fillSteamDetails(card, info) {
  const meta = card.querySelector(".wl-meta");
  const extra = card.querySelector(".wl-extra");
  if (!info || !info.success) { meta.innerHTML = badge("Infos Steam indisponibles", "muted"); return; }
  const b = [];
  if (info.reviews) b.push(badge("👍 " + esc(info.reviews.desc) + " · " + info.reviews.percent + "% (" + info.reviews.total.toLocaleString("fr-FR") + ")", info.reviews.scoreClass));
  if (info.price) b.push(badge(info.price.discountPercent ? "💰 <s>" + esc(info.price.initialFormatted) + "</s> " + esc(info.price.formatted) + " −" + info.price.discountPercent + "%" : "💰 " + esc(info.price.formatted), info.price.discountPercent ? "positive" : ""));
  const fr = info.french || {};
  b.push(badge(fr.status === "full" ? "🇫🇷 VF complète" : fr.status === "subtitles" ? "🇫🇷 Sous-titres FR" : "🇫🇷 Pas de français", fr.status === "full" ? "positive" : fr.status === "subtitles" ? "mixed" : "negative"));
  (info.modes || []).forEach((m) => b.push(badge(esc(typeof m === "string" ? m : m.label || m.name || ""), "muted")));
  if (info.requirements?.storage) b.push(badge("💾 " + esc(info.requirements.storage), "muted"));
  meta.innerHTML = b.join("");

  if (info.shortDescription) extra.appendChild(el("p", "wl-desc", esc(info.shortDescription.replace(/<[^>]+>/g, ""))));

  // Galerie : trailer + captures
  const shots = info.screenshots || [];
  const movies = info.movies || [];
  if (shots.length || movies.length) {
    const gallery = el("div", "wl-gallery");
    const player = el("div", "wl-player");
    movies.slice(0, 2).forEach((m) => {
      const t = el("button", "wl-thumb wl-thumb-video", '<img referrerpolicy="no-referrer" loading="lazy" src="' + esc(m.thumbnail) + '" alt=""><span>▶</span>');
      t.title = m.name || "Trailer";
      t.onclick = () => playMovie(player, m);
      gallery.appendChild(t);
    });
    // Une seule rangée de 6 vignettes ; la dernière indique combien de captures restent.
    const shotSlots = Math.max(0, (COMPACT ? 4 : 6) - Math.min(movies.length, 2));
    shots.slice(0, shotSlots).forEach((s, i) => {
      const rest = shots.length - shotSlots;
      const last = i === shotSlots - 1 && rest > 0;
      const t = el("button", "wl-thumb" + (last ? " wl-thumb-more" : ""), '<img referrerpolicy="no-referrer" loading="lazy" src="' + esc(s.thumbnail) + '" alt="">' + (last ? "<span>+" + rest + "</span>" : ""));
      t.onclick = () => openLightbox(shots, i);
      gallery.appendChild(t);
    });
    extra.append(gallery, player);
  }

  // Configuration requise
  const req = info.requirements;
  if (req && (req.minimum?.specs?.length || req.recommended?.specs?.length)) {
    const d = el("details", "wl-req");
    const col = (title, part) => part?.specs?.length
      ? '<div><h4>' + title + "</h4><dl>" + part.specs.map((s) => "<dt>" + esc(s.label) + "</dt><dd>" + esc(s.value) + "</dd>").join("") + "</dl></div>"
      : "";
    d.innerHTML = "<summary>🖥️ Configuration requise</summary><div class=\"wl-req-cols\">" + col("Minimum", req.minimum) + col("Recommandée", req.recommended) + "</div>";
    extra.appendChild(d);
  }
}


// --- Liens de téléchargement (même extraction que sur les cards des sites) ---
function cleanDownloadUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return rawUrl;
  let url = rawUrl.trim();

  const extractNestedUrl = (u) => {
    try {
      const parsed = new URL(u);
      const searchParams = parsed.searchParams;
      const paramKeys = ["url", "to", "link", "dest", "target", "redirect", "href", "download", "d", "r", "goto", "out", "src"];

      for (const key of paramKeys) {
        const val = searchParams.get(key);
        if (val) {
          if (val.startsWith("http://") || val.startsWith("https://") || val.startsWith("magnet:")) {
            return decodeURIComponent(val);
          }
          try {
            const decodedBase64 = atob(val);
            if (decodedBase64.startsWith("http://") || decodedBase64.startsWith("https://") || decodedBase64.startsWith("magnet:")) {
              return decodedBase64;
            }
          } catch {}
        }
      }

      const queryMatch = u.match(/(?:[?&][^=]+=)(https?%3A%2F%2F[^\s&"'>]+|https?:\/\/[^\s&"'>]+|magnet%3A%3F[^\s&"'>]+|magnet:\?[^\s&"'>]+)/i);
      if (queryMatch) {
        return decodeURIComponent(queryMatch[1]);
      }
    } catch {}
    return null;
  };

  let nested = extractNestedUrl(url);
  let depth = 0;
  while (nested && nested !== url && depth < 3) {
    url = nested;
    nested = extractNestedUrl(url);
    depth++;
  }

  try {
    const parsed = new URL(url);
    const trackingParams = [
      "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
      "aff", "affiliate", "ref", "referer", "referrer", "subid", "click_id",
      "ad_id", "ad_track", "source", "fbclid", "gclid"
    ];
    let changed = false;
    trackingParams.forEach((tp) => {
      if (parsed.searchParams.has(tp)) {
        parsed.searchParams.delete(tp);
        changed = true;
      }
    });
    if (changed) {
      url = parsed.toString();
    }
  } catch {}

  return url;
}

function extractPageDownloads(doc, rawHtml, isIgg) {
  const downloadLinks = [];
  let pageGameSize = null;

  if (rawHtml) {
    const sizeMatch = rawHtml.match(/Size\s*:\s*([0-9.]+\s*(?:[KMGT]?B|Go|Mo|To))/i);
    if (sizeMatch) {
      pageGameSize = sizeMatch[1].trim();
    }
  }

  const processedKeys = new Set();
  if (isIgg) {
    // IGG utilise <b>Link Hébergeur:</b>, avec les liens dans le même paragraphe.
    doc.querySelectorAll("article p > b.uk-heading-bullet").forEach((label) => {
      const text = (label.textContent || "").trim();
      if (!/^Link\s+/i.test(text)) return;
      const host = /\bTORRENT\s*:/i.test(text) ? "Torrent" : text.replace(/^Link\s+/i, "").replace(/:\s*$/, "");
      label.parentElement.querySelectorAll("a[href]").forEach((link) => {
        const rawUrl = link.getAttribute("href");
        if (!/^https?:\/\//i.test(rawUrl) || processedKeys.has(rawUrl)) return;
        processedKeys.add(rawUrl);
        downloadLinks.push({ host, url: cleanDownloadUrl(rawUrl), rawUrl, filename: (link.textContent || "").trim(), isUploading: false });
      });
    });
    if (downloadLinks.length) return { pageGameSize, downloadLinks };
  }
  const strongs = doc.querySelectorAll("div.post strong, .entry-content strong, #main-content strong, p strong, span strong, strong");

  strongs.forEach((st) => {
    const hostText = (st.textContent || "").replace(/\u00a0|&nbsp;/g, " ").trim();
    if (!hostText || hostText.length > 50) return;
    const lower = hostText.toLowerCase();
    if (
      lower.includes("support") ||
      lower.includes("buy it") ||
      lower.includes("about") ||
      lower.includes("trailer") ||
      lower.includes("screenshot") ||
      lower.includes("system requirement") ||
      lower.includes("configuration") ||
      lower.includes("note") ||
      lower.includes("install") ||
      lower.includes("nfo") ||
      lower.includes("release date") ||
      lower.includes("genre") ||
      lower.includes("title") ||
      lower.includes("enjoy") ||
      lower.includes("changelog")
    ) {
      return;
    }

    let p = st.closest("p") || st.parentElement;
    let linkEl = null;
    let fileName = "";

    // A. Dans le même paragraphe
    const aInP = p ? p.querySelectorAll("a[href]") : [];
    for (const a of aInP) {
      const h = a.getAttribute("href") || "";
      if (h && !h.includes("store.steampowered.com") && h !== "#" && !h.startsWith("javascript:")) {
        linkEl = a;
        break;
      }
    }

    // B. Dans les frères suivants
    let cur = p ? p.nextElementSibling : null;
    let depth = 0;
    while (cur && depth < 5) {
      if (cur.tagName === "P" && cur.querySelector("strong")) {
        break; // Début de l'hébergeur suivant
      }
      if (cur.tagName === "A" && cur.getAttribute("href")) {
        const h = cur.getAttribute("href") || "";
        if (h && !h.includes("store.steampowered.com") && h !== "#" && !h.startsWith("javascript:")) {
          linkEl = cur;
          const code = cur.querySelector(".codecolorer, .text, div");
          if (code && !fileName) fileName = code.textContent.trim();
          break;
        }
      }
      const aInside = cur.querySelectorAll ? cur.querySelectorAll("a[href]") : [];
      for (const a of aInside) {
        const h = a.getAttribute("href") || "";
        if (h && !h.includes("store.steampowered.com") && h !== "#" && !h.startsWith("javascript:")) {
          linkEl = a;
          const code = a.querySelector(".codecolorer, .text, div");
          if (code && !fileName) fileName = code.textContent.trim();
          break;
        }
      }
      if (linkEl) break;
      cur = cur.nextElementSibling;
      depth++;
    }

    if (linkEl) {
      const rawHref = linkEl.getAttribute("href") || "";
      if (!fileName) {
        const codeEl = linkEl.querySelector(".codecolorer, .text, div") || (p ? p.querySelector(".codecolorer") : null);
        fileName = codeEl ? codeEl.textContent.trim() : (linkEl.textContent || "").trim();
      }

      const isUploading = fileName.toLowerCase().includes("uploading") || (rawHref.includes("skidrowreloaded.com") && !rawHref.includes("/download/"));
      const cleanedUrl = isUploading ? null : cleanDownloadUrl(rawHref);
      const cleanKey = `${hostText}_${cleanedUrl || rawHref}_${fileName}`;
      if (!processedKeys.has(cleanKey)) {
        processedKeys.add(cleanKey);
        downloadLinks.push({
          host: hostText,
          url: cleanedUrl,
          rawUrl: rawHref,
          filename: fileName,
          isUploading,
        });
      }
    }
  });

  // Fallback regex sur le HTML brut
  if (downloadLinks.length === 0 && rawHtml) {
    const regex = /<p[^>]*>(?:<span[^>]*>)?\s*<strong>\s*([^<]+?)\s*<\/strong>\s*(?:<\/span>)?\s*(?:<br\s*\/?>)?\s*(?:<a[^>]*><\/a>)?\s*<\/p>\s*<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = regex.exec(rawHtml)) !== null) {
      const host = m[1].replace(/&nbsp;|\u00a0/g, " ").trim();
      const href = m[2].trim();
      const inner = m[3];
      const lower = host.toLowerCase();
      if (
        lower.includes("support") ||
        lower.includes("buy it") ||
        lower.includes("about") ||
        lower.includes("trailer") ||
        lower.includes("screenshot")
      ) {
        continue;
      }
      const codeMatch = inner.match(/<div class="[^"]*codecolorer[^"]*">([\s\S]*?)<\/div>/i);
      const textLabel = codeMatch ? codeMatch[1].replace(/<[^>]+>/g, "").trim() : "";
      const isUploading = textLabel.toLowerCase().includes("uploading") || href.includes("skidrowreloaded.com");
      const cleanedUrl = isUploading ? null : cleanDownloadUrl(href);

      const cleanKey = `${host}_${cleanedUrl || href}`;
      if (!processedKeys.has(cleanKey)) {
        processedKeys.add(cleanKey);
        downloadLinks.push({
          host,
          url: cleanedUrl,
          rawUrl: href,
          filename: textLabel,
          isUploading,
        });
      }
    }
  }

  return { pageGameSize, downloadLinks };
}

// Notes des hébergeurs (identiques aux cards des sites)
const HOST_EVALUATIONS = {
  gofile: { name: "GoFile", safety: 10.0, speed: 10.0, tier: "S", desc: "Top DDL : Vitesse max illimitée, 1 clic, aucune pub" },
  pixeldrain: { name: "Pixeldrain", safety: 9.5, speed: 9.5, tier: "S", desc: "Ultra rapide, direct et très propre" },
  buzz: { name: "Buzzheavier", safety: 9.0, speed: 9.5, tier: "S", desc: "Très haut débit, direct, sans pub agressive" },
  buzzheavier: { name: "Buzzheavier", safety: 9.0, speed: 9.5, tier: "S", desc: "Très haut débit, direct, sans pub agressive" },
  mediafire: { name: "MediaFire", safety: 9.5, speed: 8.5, tier: "S", desc: "Très propre et fiable, débit rapide" },
  mega: { name: "Mega", safety: 9.0, speed: 8.5, tier: "A", desc: "Rapide et sécurisé (quota de 5 Go/IP)" },
  "1fichier": { name: "1Fichier", safety: 8.0, speed: 9.0, tier: "A", desc: "Vitesse max fibre (attente entre 2 fichiers gratuits)" },
  torrent: { name: "Torrent", safety: 8.5, speed: 8.5, tier: "A", desc: "P2P direct sans pub (dépend des seeders)" },
  datanodes: { name: "Datanodes", safety: 7.5, speed: 8.0, tier: "B", desc: "Bon débit, navigation simple" },
  rootz: { name: "Rootz", safety: 7.5, speed: 8.0, tier: "B", desc: "Bon débit, simple d'accès" },
  multi: { name: "Multi Links", safety: 8.0, speed: 7.5, tier: "B", desc: "Multi-hébergeurs (permet de choisir son miroir)" },
  multiup: { name: "MultiUp", safety: 8.0, speed: 7.5, tier: "B", desc: "Multi-hébergeurs (permet de choisir son miroir)" },
  megaup: { name: "MegaUp", safety: 6.5, speed: 7.5, tier: "B", desc: "Bon débit mais compte à rebours 5s et popups" },
  send: { name: "SendCM", safety: 7.0, speed: 7.0, tier: "B", desc: "Vitesse correcte, quelques redirections" },
  sendcm: { name: "SendCM", safety: 7.0, speed: 7.0, tier: "B", desc: "Vitesse correcte, quelques redirections" },
  bowfile: { name: "Bowfile", safety: 6.5, speed: 6.5, tier: "C", desc: "Débit moyen, pubs modérées" },
  mirage: { name: "FileMirage", safety: 6.0, speed: 6.5, tier: "C", desc: "Pages intermédiaires, débit moyen" },
  filemirage: { name: "FileMirage", safety: 6.0, speed: 6.5, tier: "C", desc: "Pages intermédiaires, débit moyen" },
  "1cloudfile": { name: "1CloudFile", safety: 5.5, speed: 6.0, tier: "C", desc: "Débit moyen, publicités" },
  freedlink: { name: "Freedlink", safety: 5.0, speed: 5.0, tier: "C", desc: "Débit limité, publicités" },
  frdl: { name: "Freedlink", safety: 5.0, speed: 5.0, tier: "C", desc: "Débit limité, publicités" },
  vikingfile: { name: "VikingFile", safety: 5.0, speed: 5.0, tier: "C", desc: "Débit modéré" },
  wdho: { name: "WDHO", safety: 4.5, speed: 4.5, tier: "D", desc: "Site avec compteurs et débit variable" },
  wdfiles: { name: "WDHO", safety: 4.5, speed: 4.5, tier: "D", desc: "Site avec compteurs et débit variable" },
  hexload: { name: "Hexload", safety: 4.0, speed: 4.5, tier: "D", desc: "Nombreuses pubs et débit limité" },
  usersdrive: { name: "Usersdrive", safety: 3.5, speed: 4.0, tier: "D", desc: "Faux boutons et captchas" },
  clicknupload: { name: "Clicknupload", safety: 3.0, speed: 4.0, tier: "D", desc: "Redirections agressives et popups" },
  dailyupload: { name: "DailyUploads", safety: 3.0, speed: 3.5, tier: "D", desc: "Publicités trompeuses et redirections" },
  mixdrop: { name: "Mixdrop", safety: 3.0, speed: 3.0, tier: "D", desc: "Lent et popups fréquents" },
  downmediaload: { name: "DownMediaLoad", safety: 2.5, speed: 3.0, tier: "D", desc: "Redirections multiples et captchas invasifs" },
  chomikuj: { name: "Chomikuj", safety: 2.0, speed: 2.0, tier: "D", desc: "Payant au Mo ou débit bloqué" },
  rapidgator: { name: "Rapidgator", safety: 3.0, speed: 1.5, tier: "D", desc: "Vitesse très bridée (50 Ko/s en gratuit)" },
  nitroflare: { name: "Nitroflare", safety: 3.0, speed: 1.5, tier: "D", desc: "Vitesse très bridée sans abonnement" },
  ddownload: { name: "DDownload", safety: 3.0, speed: 1.5, tier: "D", desc: "Vitesse très bridée en gratuit" },
};

function getHostEvaluation(hostName, urlStr) {
  const raw = `${hostName || ""} ${urlStr || ""}`.toLowerCase();
  // Clé la plus longue d'abord : « megaup » ne doit pas être pris pour « mega »
  for (const [key, val] of Object.entries(HOST_EVALUATIONS).sort((x, y) => y[0].length - x[0].length)) {
    if (raw.includes(key)) {
      const score = (val.safety * 0.5) + (val.speed * 0.5);
      return { ...val, score };
    }
  }
  return {
    name: hostName || "Hébergeur",
    safety: 5.0,
    speed: 5.0,
    score: 5.0,
    tier: "C",
    desc: "Hébergeur standard",
  };
}

let favoriteHosts = new Set();
chrome.storage.local.get(["favoriteHosts"], (r) => { favoriteHosts = new Set((r.favoriteHosts || []).map((h) => String(h).toUpperCase().trim())); });

const DL_CACHE_KEY = "watchDownloads";
const DL_TTL = 6 * 60 * 60 * 1000;
const dlPending = new Map();

async function getHitDownloads(hit) {
  if (dlPending.has(hit.url)) return dlPending.get(hit.url);
  const job = (async () => {
    const store = (await chrome.storage.local.get([DL_CACHE_KEY]))[DL_CACHE_KEY] || {};
    const cached = store[hit.url];
    if (cached && Date.now() - cached.at < DL_TTL) return cached;
    const res = await chrome.runtime.sendMessage({ type: "WATCH_FETCH_HTML", url: hit.url }).catch((e) => ({ error: e.message }));
    if (!res || res.error) return { error: (res && res.error) || "Page inaccessible", downloadLinks: [] };
    const doc = new DOMParser().parseFromString(res.html, "text/html");
    const { pageGameSize, downloadLinks } = extractPageDownloads(doc, res.html, /igg-games\.com/.test(hit.url));
    const entry = { at: Date.now(), size: pageGameSize, downloadLinks: downloadLinks.filter((l) => l.url || l.isUploading).slice(0, 30) };
    const fresh = (await chrome.storage.local.get([DL_CACHE_KEY]))[DL_CACHE_KEY] || {};
    fresh[hit.url] = entry;
    // Garde le cache léger : uniquement les posts encore affichés
    const keep = new Set(currentHits.map((h) => h.url));
    for (const u of Object.keys(fresh)) if (!keep.has(u)) delete fresh[u];
    await chrome.storage.local.set({ [DL_CACHE_KEY]: fresh });
    return entry;
  })().finally(() => dlPending.delete(hit.url));
  dlPending.set(hit.url, job);
  return job;
}

function linkHostName(l) {
  try { return l.host || new URL(l.url).hostname.replace(/^www\./, ""); } catch (e) { return l.host || "Lien"; }
}

function renderDownloads(container, hit, data) {
  container.innerHTML = "";
  const links = data.downloadLinks || [];
  if (data.error) {
    container.innerHTML = '<span class="wl-dl-empty">⚠️ ' + esc(data.error) + ' — <a href="' + esc(hit.url) + '" target="_blank" rel="noopener noreferrer">ouvrir la page</a></span>';
    return;
  }
  if (!links.length) {
    container.innerHTML = '<span class="wl-dl-empty">Aucun lien détecté — <a href="' + esc(hit.url) + '" target="_blank" rel="noopener noreferrer">ouvrir la page</a></span>';
    return;
  }
  if (data.size) container.appendChild(el("span", "wl-dl-size", "💾 " + esc(data.size)));
  const VISIBLE = COMPACT ? 5 : 8;
  let moreBtn = null;
  // Les liens morts passent en fin de liste dès que leur statut est connu
  const reorder = () => {
    const nodes = [...container.querySelectorAll(".wl-dl")];
    // Favoris ⭐ d'abord, puis liens morts / en upload à la fin, puis meilleure note
    const group = (n) => (n.classList.contains("st-dead") ? 2 : n.classList.contains("wl-dl-uploading") ? 1 : 0);
    nodes.sort((a, b) => (b.dataset.fav - a.dataset.fav) || (group(a) - group(b)) || (b.dataset.score - a.dataset.score)).forEach((n, i) => {
      container.insertBefore(n, moreBtn);
      n.hidden = !container.classList.contains("expanded") && i >= VISIBLE;
    });
  };
  links.forEach((l) => {
    if (l.isUploading || !l.url) {
      const up = el("span", "wl-dl wl-dl-uploading", esc(linkHostName(l)) + " · en cours d'upload");
      up.dataset.score = getHostEvaluation(l.host, l.rawUrl).score;
      up.dataset.fav = 0;
      container.appendChild(up);
      return;
    }
    const ev = getHostEvaluation(l.host, l.url);
    const fav = favoriteHosts.has(String(l.host || "").toUpperCase().trim());
    const a = el("a", "wl-dl tier-" + ev.tier, (fav ? '<span class="wl-dl-fav">★</span>' : '<span class="wl-dl-dot"></span>') + esc(linkHostName(l)) + '<span class="wl-dl-tier">' + ev.tier + "</span>");
    a.dataset.score = ev.score;
    a.dataset.fav = fav ? 1 : 0;
    a.href = l.url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.title = ev.name + " — note " + ev.score.toFixed(1) + "/10 (sécurité " + ev.safety + ", vitesse " + ev.speed + ")\n" + ev.desc + "\n" + (l.filename ? l.filename + "\n" : "") + l.url;
    container.appendChild(a);
    if (!l.url.startsWith("magnet:")) {
      chrome.runtime.sendMessage({ type: "CHECK_DOWNLOAD_LINK", url: l.url, host: l.host }).then((st) => {
        if (!st || !st.status) return;
        a.classList.add("st-" + st.status);
        if (st.message) a.title += "\n" + st.message;
        reorder();
      }).catch(() => {});
    } else {
      a.classList.add("st-alive");
    }
  });
  if (links.length > VISIBLE) {
    moreBtn = el("button", "wl-dl-more", "+" + (links.length - VISIBLE) + " liens");
    moreBtn.type = "button";
    moreBtn.onclick = () => {
      container.classList.toggle("expanded");
      moreBtn.textContent = container.classList.contains("expanded") ? "Réduire" : "+" + (links.length - VISIBLE) + " liens";
      reorder();
    };
    container.appendChild(moreBtn);
  }
  reorder();
}

const ICONS = {
  steam: '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M12 2a10 10 0 0 0-9.96 9.04l5.35 2.21a2.83 2.83 0 0 1 1.6-.49l2.39-3.46v-.05a3.78 3.78 0 1 1 3.78 3.78h-.09l-3.4 2.43a2.84 2.84 0 0 1-5.62.6L2.22 14.5A10 10 0 1 0 12 2Zm-4.53 15.2-1.23-.51a2.13 2.13 0 1 0 1.17-2.92l1.27.53a1.57 1.57 0 1 1-1.21 2.9Zm9.28-7.42a2.52 2.52 0 1 0-2.52 2.52 2.52 2.52 0 0 0 2.52-2.52Zm-4.4 0a1.89 1.89 0 1 1 1.89 1.89 1.89 1.89 0 0 1-1.9-1.89Z"/></svg>',
  tag: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8Z"/><circle cx="7.5" cy="7.5" r="1.5"/><path d="M15 14h4M17 12v4"/></svg>',
  trash: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6"/></svg>',
};

function timeAgo(t) {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return "à l'instant";
  if (m < 60) return "il y a " + m + " min";
  const h = Math.round(m / 60);
  if (h < 24) return "il y a " + h + " h";
  return "il y a " + Math.round(h / 24) + " j";
}

function renderList(list) {
  const root = $id("watchList");
  const hitIds = new Set(currentHits.map((h) => h.id));
  list = [...list].sort((a, b) => (hitIds.has(b.id) - hitIds.has(a.id)) || (b.addedAt || 0) - (a.addedAt || 0));
  const found = list.filter((i) => hitIds.has(i.id)).length;
  $id("watchSummary").innerHTML = list.length ? "<strong>" + found + "</strong> disponible(s) sur <strong>" + list.length + "</strong>" : "";
  $id("watchCount").textContent = list.length ? "(" + list.length + ")" : "";
  root.innerHTML = list.length ? "" : '<p class="wl-empty">Aucun jeu suivi.</p>';
  list.forEach((item) => {
    const hits = currentHits.filter((h) => h.id === item.id);
    const card = el("article", "wl-card" + (hits.length ? " is-found" : ""));
    const media = el("div", "wl-card-media");
    media.appendChild(steamImage(item));
    media.appendChild(el("span", "wl-ribbon " + (hits.length ? "ok" : "wait"), hits.length ? "✔ Disponible" : "⏳ En attente"));
    const body = el("div", "wl-card-body");
    body.innerHTML =
      '<div class="wl-card-top"><h3 class="wl-name">' + (item.appId ? '<a href="https://store.steampowered.com/app/' + esc(item.appId) + '/" target="_blank" rel="noopener noreferrer">' + esc(item.name) + "</a>" : esc(item.name)) + "</h3>" +
      '<div class="wl-card-actions">' + (item.appId ? '<a class="wl-icon-btn steam" href="https://store.steampowered.com/app/' + esc(item.appId) + '/" target="_blank" rel="noopener noreferrer" title="Voir sur Steam" aria-label="Voir sur Steam">' + ICONS.steam + "</a>" : "") + '<button type="button" class="wl-icon-btn" data-act="alias" title="Ajouter un autre nom à reconnaître" aria-label="Ajouter un autre nom">' + ICONS.tag + '</button><button type="button" class="wl-icon-btn danger" data-act="del" title="Retirer de la wishlist" aria-label="Retirer">' + ICONS.trash + "</button></div></div>" +
      (item.aliases?.length ? '<div class="wl-alias">Aussi : ' + esc(item.aliases.join(", ")) + "</div>" : "") +
      '<div class="wl-meta">' + (item.appId ? badge("Chargement des infos Steam…", "muted") : "") + "</div>" +
      '<div class="wl-sites">' + (hits.length
        ? hits.map((h, idx) => '<div class="wl-site-block"><a class="wl-site-link' + (h.unread ? " unread" : "") + '" href="' + esc(h.url) + '" target="_blank" rel="noopener noreferrer"><strong>' + esc(h.site) + '</strong><span class="wl-site-title">' + esc(h.title) + "</span>" + (h.unread ? '<span class="wl-new">NOUVEAU</span>' : "") + '<small>' + timeAgo(h.foundAt) + '</small></a><div class="wl-dls" data-hit="' + idx + '"><span class="wl-dl-empty">Chargement des liens…</span></div></div>').join("")
        : '<span class="wl-empty">Pas encore trouvé sur les sites.</span>') + "</div>" +
      '<div class="wl-extra"></div>';
    body.querySelector('[data-act="del"]').addEventListener("click", async () => setList((await getList()).filter((i) => i.id !== item.id)));
    body.querySelector('[data-act="alias"]').addEventListener("click", async () => {
      const alias = prompt("Autre nom à reconnaître pour « " + item.name + " » :");
      if (!alias || !alias.trim()) return;
      setList((await getList()).map((i) => (i.id === item.id ? { ...i, aliases: [...(i.aliases || []), alias.trim()] } : i)));
    });
    card.append(media, body);
    root.appendChild(card);
    if (item.appId) getSteamInfo(item.appId).then((info) => fillSteamDetails(card, info));
    hits.forEach((h, idx) => {
      const box = body.querySelector('.wl-dls[data-hit="' + idx + '"]');
      getHitDownloads(h).then((data) => renderDownloads(box, h, data));
    });
  });
}

function renderHits(allHits) {
  const seenKeys = new Set();
  const hits = allHits.filter((h) => { const k = h.id + "|" + h.host; if (seenKeys.has(k)) return false; seenKeys.add(k); return true; });
  currentHits = hits;
}

function renderStatus(st) {
  const el = $id("watchStatus");
  if (!st || !st.lastRun) { el.textContent = "Pas encore de vérification."; return; }
  const date = new Date(st.lastRun).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" });
  const errs = Object.entries(st.sites || {}).filter(([, s]) => s.errorCount)
    .map(([h, s]) => '<span class="err">⚠️ ' + esc(SITE_LABELS[h] || h) + " : " + esc(s.errors[0]) + (s.errorCount > 1 ? " (+" + (s.errorCount - 1) + ")" : "") + "</span>");
  el.title = "Dernière vérification : " + date + " — " + (st.newHits || 0) + " nouveau(x)" + Object.entries(st.sites || {}).filter(([, s]) => s.errorCount).map(([h, s]) => "\n⚠️ " + (SITE_LABELS[h] || h) + " : " + s.errors[0]).join("");
  el.innerHTML = "Dernière vérification : " + date + " — " + (st.newHits || 0) + " nouveau(x)" + errs.join("");
}

// Répare les images des jeux ajoutés avant ce correctif (ancienne URL capsule).
async function repairImages(list) {
  const broken = list.filter((i) => i.appId && (!i.image || /capsule_sm_120\.jpg$/.test(i.image)));
  if (!broken.length) return;
  const fixes = {};
  for (const i of broken) {
    const app = await chrome.runtime.sendMessage({ type: "WATCH_STEAM_APP", appId: i.appId }).catch(() => null);
    if (app?.image) fixes[i.id] = app.image;
  }
  if (Object.keys(fixes).length) setList((await getList()).map((i) => (fixes[i.id] ? { ...i, image: fixes[i.id] } : i)));
}

chrome.storage.local.get(["watchList", "watchHits", "watchSettings", "watchStatus"], (d) => {
  renderHits(d.watchHits || []);
  renderList(d.watchList || []);
  const s = { enabled: true, frontPage: true, search: true, onlineFix: false, ...(d.watchSettings || {}) };
  $id("watchEnabled").checked = s.enabled;
  $id("watchFrontPage").checked = s.frontPage;
  $id("watchSearch").checked = s.search;
  $id("watchOnlineFix").checked = s.onlineFix;
  renderStatus(d.watchStatus);
  repairImages(d.watchList || []);
});

["watchEnabled", "watchFrontPage", "watchSearch", "watchOnlineFix"].forEach((id) => $id(id).addEventListener("change", () => {
  chrome.storage.local.set({ watchSettings: { enabled: $id("watchEnabled").checked, frontPage: $id("watchFrontPage").checked, search: $id("watchSearch").checked, onlineFix: $id("watchOnlineFix").checked } });
}));
$id("watchSearchBtn").addEventListener("click", search);
input.addEventListener("keydown", (e) => { if (e.key === "Enter") search(); });
$id("watchRunBtn").addEventListener("click", async () => {
  const btn = $id("watchRunBtn");
  btn.disabled = true;
  $id("watchStatus").textContent = "Vérification en cours…";
  try { await chrome.runtime.sendMessage({ type: "WATCH_RUN_NOW" }); } finally { btn.disabled = false; }
});
$id("watchMarkReadBtn").addEventListener("click", () => chrome.runtime.sendMessage({ type: "WATCH_MARK_READ" }));
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "local") return;
  if (changes.watchHits) renderHits(changes.watchHits.newValue || []);
  if (changes.watchList || changes.watchHits) renderList(changes.watchList ? changes.watchList.newValue || [] : await getList());
  if (changes.watchStatus) renderStatus(changes.watchStatus.newValue);
  if (changes.watchSettings) {
    const s = { enabled: true, frontPage: true, search: true, onlineFix: false, ...(changes.watchSettings.newValue || {}) };
    $id("watchEnabled").checked = s.enabled;
    $id("watchFrontPage").checked = s.frontPage;
    $id("watchSearch").checked = s.search;
    $id("watchOnlineFix").checked = s.onlineFix;
  }
});
