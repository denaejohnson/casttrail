/* CastTrail: find your next binge through the cast.
   Data: TVmaze public API (https://www.tvmaze.com/api). Requests are only sent
   when the user searches or selects something. */
"use strict";

/* ------------------------------------------------------------------ */
/* 1. Settings and app state                                           */
/* ------------------------------------------------------------------ */
const API = "https://api.tvmaze.com";
const REQUEST_TIMEOUT_MS = 10000;
const CAST_PAGE_SIZE = 12;
const MAX_RESULTS = 5;
const MAX_CREDITS = 10;

const state = {
  show: null,            // the show the user selected
  seasons: [],           // [{season, count, minutes, missing}]
  seasonFocus: "all",    // "all" or a season number (as a string)
  hoursPerDay: 2,
  cast: [],              // de-duplicated cast entries for the selected show
  castShown: CAST_PAGE_SIZE,
  activePersonId: null,
  selectToken: 0,        // changes every time a new show is selected
  creditToken: 0,        // changes every time an actor is chosen
  searchToken: 0,
  controllers: {},       // one AbortController per kind of request
  simulateFailure: false
};

const $ = (selector) => document.querySelector(selector);

/* ------------------------------------------------------------------ */
/* 2. Small helpers                                                    */
/* ------------------------------------------------------------------ */

/* Build DOM nodes with textContent only, so API data is never parsed as HTML. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat()) {
    if (child !== null && child !== undefined) node.append(child);
  }
  return node;
}

/* TVmaze summaries contain HTML tags. Turn them into plain text. */
function htmlToText(html) {
  if (!html) return "";
  const doc = new DOMParser().parseFromString(html, "text/html");
  return (doc.body.textContent || "").trim();
}

function secureUrl(url) {
  return url ? url.replace(/^http:\/\//i, "https://") : "";
}

function initials(name) {
  const parts = String(name || "?").trim().split(/\s+/);
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase();
}

/* An image with a fallback if the URL is missing or fails to load. */
function makeImage(url, name, className) {
  const placeholder = () => el("div", { class: `placeholder ${className}`, "aria-hidden": "true", text: initials(name) });
  if (!url) return placeholder();
  const img = el("img", { class: className, src: secureUrl(url), alt: "", loading: "lazy" });
  img.addEventListener("error", () => img.replaceWith(placeholder()), { once: true });
  return img;
}

function yearOf(show) {
  return show && show.premiered ? show.premiered.slice(0, 4) : "Year unknown";
}

function showMetaLine(show) {
  const genres = show.genres && show.genres.length ? show.genres.join(", ") : "No genres listed";
  return [yearOf(show), show.language || "Language unknown", genres].join("  \u2022  ");
}

function formatMinutes(totalMinutes) {
  const hours = Math.floor(totalMinutes / 60);
  const minutes = Math.round(totalMinutes % 60);
  if (hours === 0) return `${minutes} min`;
  return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} min`;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ */
/* 3. Talking to TVmaze                                                */
/* ------------------------------------------------------------------ */
class ApiError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind; // "network" | "timeout" | "rate" | "notfound" | "http" | "aborted"
  }
}

/* One fetch wrapper for every request: timeout, status checks, cancel-on-replace. */
async function fetchJson(path, key) {
  if (state.simulateFailure) {
    await delay(500);
    throw new ApiError("network", "Simulated failure");
  }

  if (state.controllers[key]) state.controllers[key].abort();   // a newer request replaces the old one
  const controller = new AbortController();
  state.controllers[key] = controller;
  const timer = setTimeout(() => { controller.timedOut = true; controller.abort(); }, REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(API + path, { signal: controller.signal, headers: { Accept: "application/json" } });
    if (response.status === 429) throw new ApiError("rate", "Rate limited");
    if (response.status === 404) throw new ApiError("notfound", "Not found");
    if (!response.ok) throw new ApiError("http", `HTTP ${response.status}`);
    return await response.json();
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (err.name === "AbortError") throw new ApiError(controller.timedOut ? "timeout" : "aborted", "Request stopped");
    throw new ApiError("network", err.message);
  } finally {
    clearTimeout(timer);
  }
}

function friendlyError(err, what) {
  switch (err.kind) {
    case "timeout":  return `TVmaze took too long to send ${what}.`;
    case "rate":     return `TVmaze says there have been too many requests. Wait a few seconds, then try again.`;
    case "notfound": return `TVmaze has no ${what} for this show.`;
    case "http":     return `TVmaze had a problem sending ${what} (${err.message}).`;
    default:         return `Could not reach TVmaze to load ${what}. Check your internet connection.`;
  }
}

/* ------------------------------------------------------------------ */
/* 4. Status messages (loading, empty, error with retry)               */
/* ------------------------------------------------------------------ */
function showLoading(container, message) {
  container.replaceChildren(
    el("div", { class: "status", role: "status" },
      el("span", { class: "spinner-border spinner-border-sm", "aria-hidden": "true" }),
      el("span", { text: message }))
  );
}

function showNotice(container, message) {
  container.replaceChildren(el("div", { class: "alert alert-secondary mb-0", role: "status", text: message }));
}

function showError(container, message, onRetry) {
  const alert = el("div", { class: "alert alert-danger mb-0", role: "alert" }, el("span", { text: message }));
  if (onRetry) alert.append(el("button", { type: "button", class: "btn btn-sm btn-outline-danger", onclick: onRetry, text: "Try again" }));
  container.replaceChildren(alert);
}

/* ------------------------------------------------------------------ */
/* 5. SEARCH: GET /search/shows?q=                                     */
/* ------------------------------------------------------------------ */
async function runSearch(query) {
  const token = ++state.searchToken;
  const section = $("#resultsSection");
  const status = $("#resultsStatus");
  const list = $("#resultsList");

  $("#welcome").hidden = true;
  section.hidden = false;
  list.replaceChildren();
  showLoading(status, `Searching TVmaze for "${query}"...`);

  try {
    const data = await fetchJson(`/search/shows?q=${encodeURIComponent(query)}`, "search");
    if (token !== state.searchToken) return;                       // an even newer search is running

    const shows = data.map((entry) => entry.show).filter(Boolean).slice(0, MAX_RESULTS);
    if (shows.length === 0) {
      showNotice(status, `No shows found for "${query}". Check the spelling or try a shorter title.`);
      return;
    }
    status.replaceChildren(el("p", { class: "meta", text: `${shows.length} match${shows.length === 1 ? "" : "es"} for "${query}". Choose one:` }));
    renderResults(shows);
  } catch (err) {
    if (err.kind === "aborted" || token !== state.searchToken) return;
    showError(status, friendlyError(err, "search results"), () => runSearch(query));
  }
}

function renderResults(shows) {
  const list = $("#resultsList");
  list.replaceChildren(...shows.map((show) => {
    const isSelected = state.show && state.show.id === show.id;
    return el("li", { class: "result-item", "data-id": String(show.id), "data-selected": isSelected ? "true" : "false" },
      makeImage(show.image && show.image.medium, show.name, "thumb"),
      el("div", { class: "result-body" },
        el("p", { class: "result-title", text: show.name }),
        el("p", { class: "meta", text: showMetaLine(show) }),
        el("p", { class: "meta", text: show.status ? `Status: ${show.status}` : "Status unknown" })),
      el("button", {
        type: "button", class: "btn btn-outline-secondary",
        "aria-label": `Choose ${show.name}, ${yearOf(show)}`,
        onclick: () => selectShow(show), text: "Choose"
      }));
  }));
}

/* ------------------------------------------------------------------ */
/* 6. SELECT A SHOW: two requests tied to the show's ID                */
/*    GET /shows/{id}/cast      and      GET /shows/{id}/episodes     */
/* ------------------------------------------------------------------ */
function selectShow(show) {
  state.selectToken++;
  state.show = show;
  state.seasons = [];
  state.seasonFocus = "all";
  state.cast = [];
  state.castShown = CAST_PAGE_SIZE;
  state.activePersonId = null;
  state.creditToken++;

  // mark the chosen result
  document.querySelectorAll(".result-item").forEach((item) => {
    item.dataset.selected = item.dataset.id === String(show.id) ? "true" : "false";
  });

  renderShowHeader(show);
  $("#showSection").hidden = false;
  $("#creditsSection").hidden = true;
  $("#plannerBody").hidden = true;
  $("#castList").replaceChildren();
  $("#castMore").hidden = true;

  $("#showTitle").focus();

  loadEpisodes(show.id);
  loadCast(show.id);
}

function renderShowHeader(show) {
  $("#showTitle").textContent = show.name;
  $("#showMeta").textContent = showMetaLine(show);
  $("#showSummary").textContent = htmlToText(show.summary) || "No description is available for this show.";
  $("#showPoster").replaceChildren(makeImage(show.image && show.image.medium, show.name, "poster"));
  const link = $("#showLink");
  if (show.url) { link.href = show.url; link.hidden = false; } else { link.hidden = true; }
}

/* ---- Episodes ---- */
async function loadEpisodes(showId) {
  const token = state.selectToken;
  const status = $("#episodesStatus");
  $("#plannerBody").hidden = true;
  showLoading(status, "Loading episodes...");

  try {
    const episodes = await fetchJson(`/shows/${showId}/episodes`, "episodes");
    if (token !== state.selectToken) return;                       // user already picked another show

    if (!Array.isArray(episodes) || episodes.length === 0) {
      showNotice(status, "TVmaze has no episode list for this show yet, so the binge planner is not available.");
      return;
    }
    const fallback = state.show.averageRuntime || state.show.runtime || null;
    state.seasons = summariseSeasons(episodes, fallback);
    status.replaceChildren();
    $("#plannerBody").hidden = false;
    renderPlanner();
  } catch (err) {
    if (err.kind === "aborted" || token !== state.selectToken) return;
    showError(status, friendlyError(err, "the episode list"), () => loadEpisodes(showId));
  }
}

/* Group episodes by season and add up runtimes. Missing runtimes use the show's average. */
function summariseSeasons(episodes, fallbackRuntime) {
  const bySeason = new Map();
  for (const ep of episodes) {
    const seasonNumber = Number(ep.season);
    if (!Number.isFinite(seasonNumber)) continue;
    const entry = bySeason.get(seasonNumber) || { season: seasonNumber, count: 0, minutes: 0, missing: 0 };
    entry.count += 1;
    let runtime = Number(ep.runtime);
    if (!Number.isFinite(runtime) || runtime <= 0) {
      runtime = fallbackRuntime || 0;
      entry.missing += 1;
    }
    entry.minutes += runtime;
    bySeason.set(seasonNumber, entry);
  }
  return [...bySeason.values()].sort((a, b) => a.season - b.season);
}

/* Which seasons does the "Season focus" control currently include? */
function focusedSeasons() {
  if (state.seasonFocus === "all") return state.seasons;
  return state.seasons.filter((s) => String(s.season) === state.seasonFocus);
}

function bingeTotals() {
  const chosen = focusedSeasons();
  return {
    episodes: chosen.reduce((sum, s) => sum + s.count, 0),
    minutes: chosen.reduce((sum, s) => sum + s.minutes, 0),
    missing: chosen.reduce((sum, s) => sum + s.missing, 0)
  };
}

/* Redraws the whole planner: select options, summary, text version and Canvas. */
function renderPlanner() {
  const select = $("#seasonSelect");
  if (select.options.length !== state.seasons.length + 1 || select.dataset.showId !== String(state.show.id)) {
    select.replaceChildren(
      el("option", { value: "all", text: "All seasons" }),
      ...state.seasons.map((s) => el("option", { value: String(s.season), text: `Season ${s.season} (${s.count} episode${s.count === 1 ? "" : "s"})` }))
    );
    select.dataset.showId = String(state.show.id);
  }
  select.value = state.seasonFocus;
  renderBingeSummary();
  renderSeasonText();
  drawSeasonChart();
}

function renderBingeSummary() {
  const totals = bingeTotals();
  const target = $("#bingeSummary");
  const scope = state.seasonFocus === "all" ? "All seasons" : `Season ${state.seasonFocus}`;

  if (totals.minutes <= 0) {
    target.textContent = `${scope}: ${totals.episodes} episodes. TVmaze has no runtime for these episodes, so watch time cannot be calculated.`;
    return;
  }
  const days = Math.ceil(totals.minutes / (state.hoursPerDay * 60));
  let text = `${scope}: ${totals.episodes} episode${totals.episodes === 1 ? "" : "s"}, ${formatMinutes(totals.minutes)} in total. ` +
             `At ${state.hoursPerDay} hour${state.hoursPerDay === 1 ? "" : "s"} a day you could finish in ${days} day${days === 1 ? "" : "s"}.`;
  if (totals.missing > 0) text += ` (${totals.missing} episode${totals.missing === 1 ? "" : "s"} had no runtime, so the show's average was used.)`;
  target.textContent = text;
}

/* The text equivalent of the Canvas graphic. */
function renderSeasonText() {
  $("#seasonText").replaceChildren(...state.seasons.map((s) => {
    const focused = state.seasonFocus === String(s.season);
    return el("li", { text: `Season ${s.season}: ${s.count} episode${s.count === 1 ? "" : "s"}, ${s.minutes > 0 ? formatMinutes(s.minutes) : "runtime unknown"}${focused ? " (selected)" : ""}` });
  }));
  $("#chartCaption").textContent = `Episodes per season for ${state.show.name}` +
    (state.seasonFocus === "all" ? "" : `, with Season ${state.seasonFocus} highlighted`);
}

/* ---- Canvas bar chart: episodes per season ---- */
function drawSeasonChart() {
  const canvas = $("#seasonChart");
  const cssWidth = canvas.clientWidth || 600;
  const cssHeight = 260;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(cssWidth * ratio);
  canvas.height = Math.round(cssHeight * ratio);
  const ctx = canvas.getContext("2d");
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, cssWidth, cssHeight);

  const seasons = state.seasons;
  canvas.setAttribute("aria-label", seasons.length
    ? `Bar chart of episodes per season: ${seasons.map((s) => `season ${s.season} has ${s.count}`).join(", ")}.`
    : "Bar chart with no season data.");

  const font = "system-ui, -apple-system, 'Segoe UI', Arial, sans-serif";
  const accent = "#7d4a68", faded = "#dcc3d3", axis = "#566170", grid = "#e3e7ec";
  const margin = { top: 28, right: 16, bottom: 38, left: 40 };
  const plotW = cssWidth - margin.left - margin.right;
  const plotH = cssHeight - margin.top - margin.bottom;

  if (seasons.length === 0) {
    ctx.fillStyle = axis; ctx.font = `14px ${font}`; ctx.textAlign = "center";
    ctx.fillText("No season data to draw", cssWidth / 2, cssHeight / 2);
    return;
  }

  const maxCount = Math.max(...seasons.map((s) => s.count));
  const step = maxCount <= 10 ? 2 : maxCount <= 30 ? 5 : 10;
  const top = Math.ceil(maxCount / step) * step;

  // gridlines and y labels
  ctx.font = `12px ${font}`; ctx.textAlign = "right"; ctx.textBaseline = "middle";
  for (let v = 0; v <= top; v += step) {
    const y = margin.top + plotH - (v / top) * plotH;
    ctx.strokeStyle = grid; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(margin.left, y); ctx.lineTo(cssWidth - margin.right, y); ctx.stroke();
    ctx.fillStyle = axis; ctx.fillText(String(v), margin.left - 8, y);
  }

  // bars
  const slot = plotW / seasons.length;
  const barW = Math.min(56, slot * 0.64);
  const everyOther = slot < 26;
  seasons.forEach((s, i) => {
    const focused = state.seasonFocus === "all" || state.seasonFocus === String(s.season);
    const h = (s.count / top) * plotH;
    const x = margin.left + slot * i + (slot - barW) / 2;
    const y = margin.top + plotH - h;
    ctx.fillStyle = focused ? accent : faded;
    ctx.fillRect(x, y, barW, h);

    ctx.textAlign = "center";
    if (!everyOther || i % 2 === 0) {
      ctx.textBaseline = "top"; ctx.fillStyle = axis; ctx.font = `12px ${font}`;
      ctx.fillText(`S${s.season}`, x + barW / 2, margin.top + plotH + 8);
    }
    if (slot >= 26) {
      ctx.textBaseline = "bottom"; ctx.fillStyle = "#1f2937"; ctx.font = `bold 12px ${font}`;
      ctx.fillText(String(s.count), x + barW / 2, y - 4);
    }
  });
}

/* ---- Cast ---- */
async function loadCast(showId) {
  const token = state.selectToken;
  const status = $("#castStatus");
  showLoading(status, "Loading cast...");

  try {
    const cast = await fetchJson(`/shows/${showId}/cast`, "cast");
    if (token !== state.selectToken) return;

    // TVmaze can list one actor more than once, so keep the first entry per person.
    const seen = new Set();
    state.cast = cast.filter((entry) => {
      if (!entry.person || seen.has(entry.person.id)) return false;
      seen.add(entry.person.id);
      return true;
    });

    if (state.cast.length === 0) {
      showNotice(status, "TVmaze has no cast list for this show yet.");
      return;
    }
    status.replaceChildren(el("p", { class: "meta", text: `${state.cast.length} cast member${state.cast.length === 1 ? "" : "s"}. Choose an actor to see their other shows.` }));
    renderCast();
  } catch (err) {
    if (err.kind === "aborted" || token !== state.selectToken) return;
    showError(status, friendlyError(err, "the cast list"), () => loadCast(showId));
  }
}

function renderCast() {
  const visible = state.cast.slice(0, state.castShown);
  $("#castList").replaceChildren(...visible.map((entry) => {
    const person = entry.person;
    const character = entry.character && entry.character.name ? `as ${entry.character.name}` : "Role not listed";
    return el("li", { class: "cast-card", "data-active": String(person.id === state.activePersonId) },
      makeImage(person.image && person.image.medium, person.name, "portrait"),
      el("p", { class: "name", text: person.name || "Name not listed" }),
      el("p", { class: "role", text: character }),
      el("button", {
        type: "button", class: "btn btn-sm btn-outline-secondary",
        "aria-label": `Find other shows with ${person.name}`,
        onclick: () => loadCredits(person), text: "Their other shows"
      }));
  }));

  const more = $("#castMore");
  more.hidden = state.castShown >= state.cast.length;
  more.textContent = `Show more cast (${state.cast.length - state.castShown} left)`;
}

/* ------------------------------------------------------------------ */
/* 7. CHOSEN FEATURE: an actor's other shows                           */
/*    GET /people/{id}/castcredits?embed=show                          */
/* ------------------------------------------------------------------ */
async function loadCredits(person) {
  const token = ++state.creditToken;
  const showId = state.show.id;
  state.activePersonId = person.id;
  renderCast();

  const section = $("#creditsSection");
  const status = $("#creditsStatus");
  section.hidden = false;
  $("#creditsHeading").textContent = `Other shows with ${person.name}`;
  $("#creditsInsight").textContent = "";
  $("#creditsList").replaceChildren();
  showLoading(status, `Finding shows with ${person.name}...`);
  $("#creditsHeading").focus();

  try {
    const credits = await fetchJson(`/people/${person.id}/castcredits?embed=show`, "credits");
    if (token !== state.creditToken || showId !== state.show.id) return;   // results must belong to the current selection

    const others = otherShowsFromCredits(credits, showId);
    if (others.length === 0) {
      showNotice(status, `TVmaze lists no other shows for ${person.name}.`);
      return;
    }
    const shown = others.slice(0, MAX_CREDITS);
    status.replaceChildren(el("p", { class: "meta", text:
      `${others.length} other show${others.length === 1 ? "" : "s"}, newest first.` + (others.length > shown.length ? ` Showing the first ${shown.length}.` : "") }));
    $("#creditsInsight").textContent = genreInsight(others);

    $("#creditsList").replaceChildren(...shown.map((show) =>
      el("li", { class: "result-item" },
        makeImage(show.image && show.image.medium, show.name, "thumb"),
        el("div", { class: "result-body" },
          el("p", { class: "result-title", text: show.name }),
          el("p", { class: "meta", text: showMetaLine(show) })),
        el("button", {
          type: "button", class: "btn btn-outline-secondary",
          "aria-label": `Open ${show.name}, ${yearOf(show)}`,
          onclick: () => selectShow(show), text: "Open this show"
        }))));
  } catch (err) {
    if (err.kind === "aborted" || token !== state.creditToken) return;
    showError(status, friendlyError(err, `credits for ${person.name}`), () => loadCredits(person));
  }
}

/* Pull the embedded shows out, drop the current show and duplicates, newest first. */
function otherShowsFromCredits(credits, currentShowId) {
  const byId = new Map();
  for (const credit of credits) {
    const show = credit && credit._embedded && credit._embedded.show;
    if (!show || show.id === currentShowId || byId.has(show.id)) continue;
    byId.set(show.id, show);
  }
  return [...byId.values()].sort((a, b) => {
    if (!a.premiered && !b.premiered) return 0;
    if (!a.premiered) return 1;          // shows with no date go last
    if (!b.premiered) return -1;
    return b.premiered.localeCompare(a.premiered);
  });
}

function genreInsight(shows) {
  const counts = new Map();
  for (const show of shows) for (const genre of show.genres || []) counts.set(genre, (counts.get(genre) || 0) + 1);
  if (counts.size === 0) return "";
  const [genre, n] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return `Most common genre in this list: ${genre} (${n} of ${shows.length} shows).`;
}

/* ------------------------------------------------------------------ */
/* 8. Wiring up the page                                               */
/* ------------------------------------------------------------------ */
$("#searchForm").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = $("#searchInput");
  const query = input.value.trim();
  const error = $("#searchError");

  if (!query) {                                   // empty search: no request is sent
    error.textContent = "Type a show title first, for example P-Valley.";
    input.setAttribute("aria-invalid", "true");
    input.focus();
    return;
  }
  error.textContent = "";
  input.removeAttribute("aria-invalid");
  runSearch(query);
});

document.querySelectorAll("[data-example]").forEach((chip) => {
  chip.addEventListener("click", () => {
    $("#searchInput").value = chip.dataset.example;
    $("#searchError").textContent = "";
    $("#searchInput").removeAttribute("aria-invalid");
    runSearch(chip.dataset.example);
  });
});

$("#seasonSelect").addEventListener("change", (event) => {
  state.seasonFocus = event.target.value;
  renderPlanner();                                // summary, text version and Canvas all update
});

$("#hoursInput").addEventListener("input", (event) => {
  const value = Number(event.target.value);
  const error = $("#hoursError");
  if (!Number.isFinite(value) || value < 0.5 || value > 16) {
    error.textContent = "Enter between 0.5 and 16 hours.";
    return;                                       // keep the last valid value
  }
  error.textContent = "";
  state.hoursPerDay = value;
  renderBingeSummary();
});

$("#castMore").addEventListener("click", () => {
  state.castShown += CAST_PAGE_SIZE;
  renderCast();
});

$("#simulateFail").addEventListener("change", (event) => { state.simulateFailure = event.target.checked; });

let resizeTimer;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (state.seasons.length) drawSeasonChart(); }, 120);
});
