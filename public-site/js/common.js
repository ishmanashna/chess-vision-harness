(function () {
  "use strict";

  var HEALTH_URL = "/api/edge-health";
  /** Must stay above edge-health.js probe (~3s class); used only for /api/edge-health. */
  var HEALTH_FETCH_TIMEOUT_MS = 3500;
  var FETCH_TIMEOUT_MS = 12000;
  var HEALTH_POLL_MS = 15000;
  var HEALTH_POLL_SLEEPING_MS = 4000;
  var HEALTH_STORAGE_KEY = "cvh-edge-health-v1";
  /** Optimistic Online paint if last probe was within this window (ms). */
  var HEALTH_FRESH_MS = 90000;
  var LIVE_LEADERBOARD_URL = "/api/leaderboard/live";
  var SNAPSHOT_LEADERBOARD_URL = "/data/leaderboard.json";
  var EDGE_SNAPSHOT_LEADERBOARD_URL = "/api/leaderboard/snapshot";
  var THEME_KEY = "chess-harness-theme";
  var PROVISIONAL_HINT =
    "Provisional — K has not returned to the stable factor (24) yet. Ratings stabilize after 100 rated games.";
  var PERFORMANCE_TIP =
    "Performance estimates playing strength from mean Accuracy using the engine calibration table. It is separate from game Elo, never changes it, and is not an official human rating.";
  var OBSERVATION_TEXT_TIP =
    "Text-only agent — plays from the board.txt grid, not the PNG image.";
  var ENGINES_JS_VERSION = "4";
  var SITE_JS_VERSION = "5";
  /** Public Pages host — Umami tracker loads only here (never localhost/tunnel). */
  var UMAMI_PAGES_HOST = "chessvisionharness.pages.dev";
  /** Paste your Umami Cloud website id here; empty skips tracker injection. */
  var UMAMI_WEBSITE_ID = "";
  var UMAMI_SCRIPT_URL = "https://cloud.umami.is/script.js";
  var HOME_SORT_KEY = "cvh-home-ladder-sort";
  var AGENTS_SORT_KEY = "cvh-leaderboard-agents-sort";
  var healthCache = null;
  var healthInflight = null;
  var healthPollTimer = null;
  var healthPollStarted = false;
  var lastPaintedOnline = null;
  var healthUiListeners = [];
  var liveLeaderboardListeners = [];
  var latestLiveLeaderboard = null;

  function navPath() {
    var path = window.location.pathname.replace(/\/+$/, "") || "/";
    return path;
  }

  function setActiveNav() {
    var current = navPath();
    var map = {
      "/": "nav-home",
      "/leaderboard": "nav-leaderboard",
      "/contact": "nav-contact",
      "/launch": "nav-create",
      "/create": "nav-create",
      "/spectator": "nav-spectator",
      "/active": "nav-spectator",
      "/completed": "nav-spectator",
      "/calibration": "nav-calibration",
    };
    var activeId = map[current];
    if (!activeId && current.indexOf("/g/") === 0) activeId = "nav-spectator";
    if (!activeId && current.indexOf("/p/") === 0) activeId = "nav-spectator";
    if (!activeId && current.indexOf("/i/") === 0) activeId = "nav-spectator";
    if (!activeId && current.indexOf("/play/") === 0) activeId = "nav-create";
    if (!activeId && current.indexOf("/puzzle-set/") === 0) activeId = "nav-puzzle-set";
    if (!activeId && current === "/puzzle-set") activeId = "nav-puzzle-set";
    if (!activeId && current === "/ops") activeId = "nav-ops";
    var link = document.getElementById(activeId);
    if (link) link.classList.add("active");
  }

  /** Localhost only: show Calibration after Leaderboards (never on Pages). */
  function isLoopbackHost(hostname) {
    var host = typeof hostname === "string" ? hostname : window.location.hostname;
    return (
      host === "127.0.0.1" ||
      host === "localhost" ||
      host === "::1" ||
      host === "[::1]"
    );
  }

  /** True when the Umami tracker should load (Pages host + configured website id). */
  function shouldLoadUmamiTracker(hostname, websiteId, pagesHost) {
    var host = typeof hostname === "string" ? hostname : window.location.hostname;
    var siteHost = typeof pagesHost === "string" ? pagesHost : UMAMI_PAGES_HOST;
    var id = typeof websiteId === "string" ? websiteId : UMAMI_WEBSITE_ID;
    if (!id) return false;
    if (isLoopbackHost(host)) return false;
    return host === siteHost;
  }

  function maybeLoadUmamiTracker() {
    if (!shouldLoadUmamiTracker(window.location.hostname, UMAMI_WEBSITE_ID, UMAMI_PAGES_HOST)) {
      return;
    }
    if (document.querySelector('script[src="' + UMAMI_SCRIPT_URL + '"]')) return;
    var script = document.createElement("script");
    script.defer = true;
    script.src = UMAMI_SCRIPT_URL;
    script.setAttribute("data-website-id", UMAMI_WEBSITE_ID);
    document.head.appendChild(script);
  }

  function ensureCalibrationNav() {
    if (document.getElementById("nav-calibration")) {
      if (navPath() === "/calibration") {
        document.getElementById("nav-calibration").classList.add("active");
      }
      return;
    }
    if (!isLoopbackHost()) return;
    var leaderboard = document.getElementById("nav-leaderboard");
    if (!leaderboard || !leaderboard.parentNode) return;
    var a = document.createElement("a");
    a.href = "/calibration";
    a.id = "nav-calibration";
    a.textContent = "Calibration";
    leaderboard.parentNode.insertBefore(a, leaderboard.nextSibling);
    if (navPath() === "/calibration") a.classList.add("active");
  }

  function ensurePuzzleSetNav() {
    if (document.getElementById("nav-puzzle-set")) {
      if (navPath() === "/puzzle-set") {
        document.getElementById("nav-puzzle-set").classList.add("active");
      }
      return;
    }
    if (!isLoopbackHost()) return;
    var calibration = document.getElementById("nav-calibration");
    var anchor = calibration || document.getElementById("nav-leaderboard");
    if (!anchor || !anchor.parentNode) return;
    var a = document.createElement("a");
    a.href = "/puzzle-set";
    a.id = "nav-puzzle-set";
    a.textContent = "Puzzle set";
    anchor.parentNode.insertBefore(a, calibration ? calibration.nextSibling : anchor.nextSibling);
    if (navPath() === "/puzzle-set") a.classList.add("active");
  }

  function ensureOpsNav() {
    if (document.getElementById("nav-ops")) {
      if (navPath() === "/ops") {
        document.getElementById("nav-ops").classList.add("active");
      }
      return;
    }
    if (!isLoopbackHost()) return;
    var puzzleSet = document.getElementById("nav-puzzle-set");
    var anchor = puzzleSet || document.getElementById("nav-calibration");
    if (!anchor || !anchor.parentNode) return;
    var a = document.createElement("a");
    a.href = "/ops/";
    a.id = "nav-ops";
    a.textContent = "Ops";
    anchor.parentNode.insertBefore(a, puzzleSet ? puzzleSet.nextSibling : anchor.nextSibling);
    if (navPath() === "/ops") a.classList.add("active");
  }

  var THEME_ICONS =
    '<svg class="theme-icon-moon" viewBox="0 0 24 24" aria-hidden="true"><path class="moon-body" d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>' +
    '<svg class="theme-icon-sun" viewBox="0 0 24 24" aria-hidden="true"><circle class="sun-core" cx="12" cy="12" r="4.05"/><g class="sun-rays" fill="none" stroke-width="1.85" stroke-linecap="round"><path d="M12 3.1v2.15M12 18.75v2.15M3.1 12h2.15M18.75 12h2.15M5.95 5.95l1.52 1.52M16.53 16.53l1.52 1.52M5.95 18.05l1.52-1.52M16.53 7.47l1.52-1.52"/></g></svg>';

  function currentTheme() {
    return document.documentElement.getAttribute("data-theme") === "dark"
      ? "dark"
      : "light";
  }

  function applyTheme(theme) {
    var t = theme === "dark" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", t);
    try {
      localStorage.setItem(THEME_KEY, t);
    } catch (_err) {}
    document.querySelectorAll("[data-theme-toggle]").forEach(function (btn) {
      btn.innerHTML =
        THEME_ICONS + "<span>" + (t === "dark" ? "Light mode" : "Dark mode") + "</span>";
      btn.setAttribute(
        "aria-label",
        t === "dark" ? "Switch to light mode" : "Switch to dark mode"
      );
    });
  }

  function initThemeToggle() {
    applyTheme(currentTheme());
    document.querySelectorAll("[data-theme-toggle]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        applyTheme(currentTheme() === "dark" ? "light" : "dark");
      });
    });
  }

  function formatElo(agent) {
    var elo = agent.elo;
    var provisional = isProvisional(agent);
    if (elo == null || elo === "") return "—";
    return provisional ? String(elo) + "*" : String(elo);
  }

  function isProvisional(agent) {
    // Prefer server boolean; never derive from display Games (scored includes AvH).
    if (typeof agent.provisional === "boolean") return agent.provisional;
    return true;
  }

  function sortAgents(agents) {
    return agents.slice().sort(function (a, b) {
      var eloA = Number(a.elo) || 0;
      var eloB = Number(b.elo) || 0;
      if (eloB !== eloA) return eloB - eloA;
      return String(a.name || a.id).localeCompare(String(b.name || b.id));
    });
  }


  var COST_PER_GAME_TIP =
    "Rough estimated API dollars for one typical harness chess game (~50 ply), using public list prices and an assumed token mix. Not metered usage or a provider invoice; excludes subscriptions and included token pools.";

  var AA_INDEX_TIP =
    "Artificial Analysis Intelligence Index (live artificialanalysis.ai, highest reasoning effort). Composer 2.5 set equal to GLM 5.1 by assumption.";

  // Experimental API ~$/game. Looked up by inscribed id only, so a display
  // rename cannot attach the wrong SKU. Footprint is ~3.7M cache / 82k input /
  // 64k output tokens; output scales by that SKU's AA "Output tokens from
  // Intelligence Index" over a 120M peg. Result is public list price, rounded
  // to cents. Exact SKU only; gaps stay null (displayed as \u2014).
  // Refreshed 2026-12-18 to current AA Intelligence Index (v5.0.2) at each
  // model's highest published effort; $/game recomputed with the same
  // footprint formula. Models AA no longer scores (Spark 1.2, Gemini 3.6
  // Flash, Grok 4.5, MiMo-V2.5, Sonnet 4.5, DeepSeek inferx) keep their
  // last scored values from older index versions.
  var AGENT_COST_USD_BY_ID = {
    "muse-spark-1-3-xcaw72": 0.86,
    "muse-spark-1.2": 0.95,
    "mimo-v2.5": 0.036,
    "mimo-v2.6-flash": 0.04,
    "mimo-2-6-pro-4ocw6x": 0.11,
    "gpt5.6-luna-max": 0.13,
    "gpt-6-luna-1figzl": 0.07,
    "gpt-5.6terra-high": 1.32,
    "gpt-6-sol-b9p1bc": 1.19,
    // Estimated with the same fixed token footprint as other entries. AA lists
    // 67M output tokens for GPT-6.1 Sol (Max): $0.37 cached input + $0.164
    // input + ($0.64 * 67M / 120M) output = $0.89 at OpenAI standard prices.
    // Sources: https://artificialanalysis.ai/models/releases/gpt-6-1-sol/
    // and https://developers.openai.com/api/docs/models/gpt-6.1-sol
    "gpt-6-1-sol-4otlbn": 0.89,
    "grok-4.5-high": 1.52,
    "grok-4-6-high-ysqi2d": 2.2,
    "gemini-3.6-flash-high": 0.8,
    "gemini-3-8-flash-high-v0up9w": 0.53,
    "glm-5-3-flash-max-euw2qw": 0.16,
    "claude-sonnet-4.5": 1.88,
    "composer-2.5": 0.94,
    "deepseek-v4-1-flash-inferx": 0.21,
    "jev-latest": 0.01,
    // Same footprint formula as above (AA output tokens/120M peg):
    // GPT-6.1 Terra: $0.37→$0.185 cached (3.7M*$0.05) + $0.082 input ($1/M)
    // + $0.32 output base ($5/M * 64k) * ~0.49 scale (59.9k/task) = $0.42.
    "gpt-6-1-terra-p6wzkv": 0.42,
    // GPT-6.2 Sol: pricing unchanged from 6.1 Sol ($2/$10, cache $0.10);
    // 40.4k out/task -> ~0.33 scale: $0.37 + $0.164 + $0.64*0.33 = $0.75.
    "gpt-6-2-sol-hlic6q": 0.75,
    // Muse Ember 1.1 (Meta list $0.07/$0.35, cached $0.002/M; 95.9k/task
    // -> ~0.79 scale): $0.0074 + $0.0057 + $0.0224*0.79 = $0.03.
    "muse-ember-1-1-xak64c": 0.03,
    // DeepSeek V4.1 Flash 1214 ($0.30/$1.20, cache $0.006/M at 98% discount;
    // 208k/task -> ~1.71 scale): $0.0222 + $0.0246 + $0.0768*1.71 = $0.18.
    "deepseek-v4-1-flash-1214-opencode-free": 0.18,
    // Space Bunny = MiniMax-M3.1-Flash ($0.15/$0.60, cache $0.015/M at 90%
    // discount; 138k/task -> ~1.14 scale): $0.0555 + $0.0123 + $0.0384*1.14
    // = $0.11.
    "space-bunny-f411qe": 0.11,
  };

  // AA Intelligence Index from live artificialanalysis.ai (highest reasoning).
  // Composer 2.5 AA = GLM 5.1 Reasoning (26) by Jordi assumption.
  // Id only, same rule as $/game.
  var AGENT_AA_INDEX_BY_ID = {
    "muse-spark-1-3-xcaw72": 37,
    "muse-spark-1.2": 40,
    "gemini-3-8-flash-high-v0up9w": 31,
    "gemini-3.6-flash-high": 34,
    "gpt5.6-luna-max": 24,
    "gpt-6-luna-1figzl": 28,
    "gpt-5.6terra-high": 32,
    "gpt-6-sol-b9p1bc": 44,
    // Highest published reasoning effort, matching this map's convention.
    // Registry currently has no effort metadata for this model ID.
    // Source: https://artificialanalysis.ai/models/releases/gpt-6-1-sol/
    "gpt-6-1-sol-4otlbn": 55,
    "grok-4.5-high": 39,
    "grok-4-6-high-ysqi2d": 31,
    "mimo-v2.5": 22,
    "mimo-v2.6-flash": 27,
    "mimo-2-6-pro-4ocw6x": 30,
    "glm-5-3-flash-max-euw2qw": 28,
    "claude-sonnet-4.5": 21,
    "composer-2.5": 26,
    "deepseek-v4-1-flash-inferx": 40,
    // Highest published reasoning effort, AA Intelligence Index (live
    // artificialanalysis.ai). Sources: /models/gpt-6-1-terra/ (51 max),
    // /models/gpt-6-2-sol/ (57 max), /models/muse-ember-1-1/ (41 max),
    // /models/deepseek-v4-1-flash/ (41 max, "1214" SKU),
    // /models/minimax-m3-1-flash/ (29; Space Bunny stealth = M3.1-Flash).
    "gpt-6-1-terra-p6wzkv": 51,
    "gpt-6-2-sol-hlic6q": 57,
    "muse-ember-1-1-xak64c": 41,
    "deepseek-v4-1-flash-1214-opencode-free": 41,
    "space-bunny-f411qe": 29,
  };

  function lookupAgentCostUsd(agent) {
    if (!agent) return null;
    var id = String(agent.id || "").trim();
    if (id && Object.prototype.hasOwnProperty.call(AGENT_COST_USD_BY_ID, id)) {
      return AGENT_COST_USD_BY_ID[id];
    }
    return null;
  }

  function formatCostUsd(value) {
    if (value == null || value === "") return "\u2014";
    var n = Number(value);
    if (isNaN(n)) return "\u2014";
    return "$" + n.toFixed(2);
  }

  function lookupAgentAaIndex(agent) {
    if (!agent) return null;
    var id = String(agent.id || "").trim();
    if (id && Object.prototype.hasOwnProperty.call(AGENT_AA_INDEX_BY_ID, id)) {
      return AGENT_AA_INDEX_BY_ID[id];
    }
    return null;
  }

  function formatAaIndex(value) {
    if (value == null || value === "") return "\u2014";
    var n = Number(value);
    if (isNaN(n)) return "\u2014";
    return String(Math.round(n));
  }

  var AGENT_NUMERIC_KEYS = [
    "elo",
    "mean_accuracy",
    "mean_play_rating",
    "games",
    "puzzle_rating",
    "puzzle_attempts",
    "puzzle_solves",
    "puzzle_solve_ratio",
    "identify_attempts",
    "identify_full",
    "identify_full_ratio",
    "identify_mean_accuracy",
    "identify_full_position_rate",
    "cost_usd",
    "aa_index",
  ];

  function normalizeAgentRow(agent) {
    return {
      id: agent.id || "",
      name: normalizeModelDisplayName(agent.name || agent.id || "—", agent.id),
      elo: agent.elo,
      mean_accuracy: agent.mean_accuracy,
      mean_play_rating: agent.mean_play_rating,
      games: Number(agent.games) || 0,
      provisional: agent.provisional,
      puzzle_rating: agent.puzzle_rating,
      puzzle_attempts: Number(agent.puzzle_attempts) || 0,
      puzzle_solves: Number(agent.puzzle_solves) || 0,
      puzzle_solve_ratio: puzzleSolveRatio(
        agent.puzzle_solves,
        agent.puzzle_attempts
      ),
      identify_attempts: Number(agent.identify_attempts) || 0,
      identify_full: Number(agent.identify_full) || 0,
      identify_full_ratio: identifyFullRatio(
        agent.identify_full,
        agent.identify_attempts
      ),
      identify_mean_accuracy: agent.identify_mean_accuracy,
      identify_full_position_rate: agent.identify_full_position_rate,
      observation: agent.observation || "vision",
      cost_usd: lookupAgentCostUsd(agent),
      aa_index: lookupAgentAaIndex(agent),
      _raw: agent,
    };
  }

  function sortAgentRows(rows, key, dir) {
    var ts = window.CVH && window.CVH.tableSort;
    if (!ts || !key) {
      return sortAgents(
        rows.map(function (r) {
          return r._raw || r;
        })
      ).map(normalizeAgentRow);
    }
    var sorted = ts.sortRows(rows, key, dir, {
      numericKeys: AGENT_NUMERIC_KEYS,
      tieKey: "id",
    });
    // Missing Performance is unavailable, not a very weak score; keep it last
    // in either direction (zero and negative ratings are valid).
    if (key === "mean_play_rating") {
      return sorted.filter(function (row) {
        return ts.firstNumber(row[key]) != null;
      }).concat(sorted.filter(function (row) {
        return ts.firstNumber(row[key]) == null;
      }));
    }
    return sorted;
  }

  function defaultAgentSortDir(key) {
    if (AGENT_NUMERIC_KEYS.indexOf(key) !== -1) return "desc";
    return "asc";
  }

  function normalizeLeaderboardPayload(data, live) {
    data.agents = Array.isArray(data.agents) ? data.agents : [];
    data.opponents = Array.isArray(data.opponents) ? data.opponents : [];
    data.live = live === true;
    return data;
  }

  function fetchWithTimeout(url, options, timeoutMs) {
    options = options || {};
    var ms = typeof timeoutMs === "number" ? timeoutMs : FETCH_TIMEOUT_MS;
    var controller = new AbortController();
    var timer = setTimeout(function () {
      controller.abort();
    }, ms);
    var fetchOptions = Object.assign({}, options, { signal: controller.signal });
    return fetch(url, fetchOptions).then(
      function (res) {
        clearTimeout(timer);
        return res;
      },
      function (err) {
        clearTimeout(timer);
        throw err;
      }
    );
  }

  function snapshotGeneratedAtMs(data) {
    if (!data || typeof data.generated_at !== "string") return 0;
    var ms = Date.parse(data.generated_at);
    return isNaN(ms) ? 0 : ms;
  }

  function preferNewerSnapshot(a, b) {
    if (!a) return b;
    if (!b) return a;
    return snapshotGeneratedAtMs(a) >= snapshotGeneratedAtMs(b) ? a : b;
  }

  function parseSnapshotResponse(res, label) {
    if (!res.ok) throw new Error(label);
    return res.json();
  }

  function fetchRemoteLeaderboardSnapshot() {
    return fetchWithTimeout(
      EDGE_SNAPSHOT_LEADERBOARD_URL,
      { cache: "no-cache" },
      FETCH_TIMEOUT_MS
    )
      .then(function (res) {
        return parseSnapshotResponse(res, "leaderboard snapshot fetch failed");
      })
      .catch(function () {
        return fetchWithTimeout(
          SNAPSHOT_LEADERBOARD_URL,
          { cache: "no-cache" },
          FETCH_TIMEOUT_MS
        ).then(function (res) {
          return parseSnapshotResponse(res, "leaderboard snapshot fetch failed");
        });
      });
  }

  function fetchLeaderboardSnapshot() {
    var inline = window.CVH_INLINE_SNAPSHOT || null;
    return fetchRemoteLeaderboardSnapshot()
      .then(function (remote) {
        return preferNewerSnapshot(inline, remote);
      })
      .catch(function () {
        if (inline) return inline;
        throw new Error("leaderboard snapshot fetch failed");
      });
  }

  function fetchLeaderboard() {
    return checkEdgeHealth().then(function (health) {
      if (!health.online) {
        return fetchLeaderboardSnapshot().then(function (data) {
          return normalizeLeaderboardPayload(data, false);
        });
      }
      return fetch(LIVE_LEADERBOARD_URL, { cache: "no-cache" })
        .then(function (res) {
          if (!res.ok) throw new Error("live leaderboard fetch failed");
          return res.json();
        })
        .then(function (data) {
          var live = normalizeLeaderboardPayload(data, true);
          notifyLiveLeaderboard(live);
          return live;
        })
        .catch(function () {
          return fetchLeaderboardSnapshot().then(function (data) {
            return normalizeLeaderboardPayload(data, false);
          });
        });
    });
  }

  function notifyLiveLeaderboard(payload) {
    latestLiveLeaderboard = payload;
    liveLeaderboardListeners.slice().forEach(function (cb) {
      try {
        cb(payload);
      } catch (_err) {}
    });
  }

  function onLiveLeaderboard(cb) {
    if (typeof cb === "function") liveLeaderboardListeners.push(cb);
    return function () {
      var i = liveLeaderboardListeners.indexOf(cb);
      if (i !== -1) liveLeaderboardListeners.splice(i, 1);
    };
  }

  function getLatestLiveLeaderboard() {
    return latestLiveLeaderboard;
  }

  var SPECIALTY_CACHE_TTL_MS = 60000;
  var specialtyLeaderboardCache = { puzzles: null, identify: null };

  function fetchSpecialtyLeaderboard(kind) {
    var now = Date.now();
    var hit = specialtyLeaderboardCache[kind];
    if (hit && now - hit.ts < SPECIALTY_CACHE_TTL_MS) {
      return Promise.resolve(hit.data);
    }
    var liveUrl =
      kind === "puzzles"
        ? "/api/leaderboard/puzzles/live"
        : "/api/leaderboard/identify/live";
    var snapApiUrl =
      kind === "puzzles"
        ? "/api/leaderboard/puzzles/snapshot"
        : "/api/leaderboard/identify/snapshot";
    var snapUrl =
      kind === "puzzles"
        ? "/data/puzzles_leaderboard.json"
        : "/data/identify_leaderboard.json";
    function fetchSpecialtySnapshot() {
      return fetchWithTimeout(snapApiUrl, { cache: "no-cache" }, FETCH_TIMEOUT_MS)
        .then(function (res) {
          if (!res.ok) throw new Error("specialty snapshot fetch failed");
          return res.json();
        })
        .catch(function () {
          return fetchWithTimeout(snapUrl, { cache: "no-cache" }, FETCH_TIMEOUT_MS).then(
            function (res) {
              if (!res.ok) throw new Error("specialty snapshot fetch failed");
              return res.json();
            }
          );
        });
    }
    return checkEdgeHealth().then(function (health) {
      if (!health.online) {
        return fetchSpecialtySnapshot();
      }
      return fetch(liveUrl, { cache: "no-cache" })
        .then(function (res) {
          if (!res.ok) throw new Error("specialty live fetch failed");
          return res.json();
        })
        .catch(function () {
          return fetchSpecialtySnapshot();
        });
    }).then(function (data) {
      specialtyLeaderboardCache[kind] = { ts: Date.now(), data: data };
      return data;
    });
  }

  function formatQualityMean(value, suffix) {
    if (value == null || value === "") return "—";
    var n = Number(value);
    if (isNaN(n)) return "—";
    if (suffix === "%") return n.toFixed(2) + "%";
    if (suffix) return String(n) + suffix;
    // Performance (and other bare ratings): whole numbers only.
    return String(Math.round(n));
  }

  /** Fraction (0..1) displayed as a percentage, or "—" when absent. */
  function formatRatePct(value) {
    if (value == null || value === "") return "—";
    var n = Number(value);
    if (isNaN(n)) return "—";
    return (n * 100).toFixed(2) + "%";
  }
  function leaderboardColCount(fullColumns, showModelId, unified, homeBenchmark) {
    // Full base: # Agent Accuracy Performance Games (+ Elo outside Home).
    // Home substitutes Puzzles for Elo; both bases have six columns.
    var n = fullColumns ? 6 : 4;
    if (unified) n += 5;
    if (showModelId) n += 1;
    // ≈$/game on Leaderboards (unified) and Home benchmark.
    if (unified || homeBenchmark) n += 1;
    // AA Intelligence Index on Home benchmark only.
    if (homeBenchmark) n += 1;
    return n;
  }

  function formatCount(value) {
    if (value == null || value === "") return "—";
    var n = Number(value);
    return isNaN(n) ? "—" : String(n);
  }

  function puzzleSolveRatio(solves, attempts) {
    var a = Number(attempts) || 0;
    var s = Number(solves) || 0;
    if (a <= 0) return null;
    return s / a;
  }

  function formatPuzzleRatio(solves, attempts) {
    var a = Number(attempts) || 0;
    var s = Number(solves) || 0;
    if (a <= 0) return "—";
    return s + "/" + a;
  }

  function identifyFullRatio(full, attempts) {
    var a = Number(attempts) || 0;
    var f = Number(full) || 0;
    if (a <= 0) return null;
    return f / a;
  }

  function formatIdentifyRatio(full, attempts) {
    var a = Number(attempts) || 0;
    var f = Number(full) || 0;
    if (a <= 0) return "—";
    return f + "/" + a;
  }

  function formatAgentNameCell(name, observation) {
    var label = escapeHtml(name || "—");
    if (observation === "text") {
      return (
        label +
        ' <span class="observation-mark" title="' +
        escapeHtml(OBSERVATION_TEXT_TIP) +
        '">text</span>'
      );
    }
    return label;
  }

  function renderLeaderboardRows(
    agents,
    limit,
    fullColumns,
    showModelId,
    unified,
    homeBenchmark,
    sortKey,
    sortDir
  ) {
    var rows = (Array.isArray(agents) ? agents : []).map(normalizeAgentRow);
    var sorted = sortAgentRows(rows, sortKey, sortDir);
    var slice = typeof limit === "number" ? sorted.slice(0, limit) : sorted;
    var colCount = leaderboardColCount(fullColumns, showModelId, unified, homeBenchmark);
    if (!slice.length) {
      return (
        '<tr><td colspan="' +
        colCount +
        '" class="empty-state">No rated agents yet. When games finish, the ladder snapshot will appear here.</td></tr>'
      );
    }
    return slice
      .map(function (row, index) {
        var agent = row._raw || row;
        var rank = index + 1;
        var name = row.name || "—";
        var games = row.games;
        var provisional = isProvisional(agent);
        var eloClass = provisional ? "elo provisional" : "elo";
        var titleAttr =
          !homeBenchmark && provisional
            ? ' title="' + escapeHtml(PROVISIONAL_HINT) + '"'
            : "";
        var eloCell = homeBenchmark ? "" : "<td class=\"" + eloClass + "\"" +
          titleAttr + ">" + escapeHtml(formatElo(agent)) + "</td>";
        var accCell = fullColumns
          ? "<td class=\"num\">" +
            escapeHtml(formatQualityMean(agent.mean_accuracy, "%")) +
            "</td>"
          : "";
        var playCell = fullColumns
          ? (homeBenchmark
              ? "<td class=\"num\">" +
                escapeHtml(formatQualityMean(agent.mean_play_rating)) +
                "</td>"
              : '<td class="num" title="' +
                escapeHtml(PERFORMANCE_TIP) +
                '">' +
                escapeHtml(formatQualityMean(agent.mean_play_rating)) +
                "</td>")
          : "";
        var gamesCell = homeBenchmark
          ? ""
          : "<td class=\"num\">" + games + "</td>";
        var homeBenchmarkCells = homeBenchmark
          ? "<td class=\"num\">" +
            escapeHtml(
              row.puzzle_rating == null ? "—" : formatQualityMean(row.puzzle_rating)
            ) +
            "</td>" +
            '<td class="num" title="' +
            escapeHtml(
              "Finished games with a real result — agent vs engine, agent vs agent, and agent vs human — in one count. Idle timeouts (no result) are excluded."
            ) +
            '">' +
            games +
            "</td>"
          : "";
        var unifiedCells = unified
          ? '<td class="num" title="' +
            escapeHtml("Glicko-2 puzzle rating from finished attempts — separate from ladder Elo and never affects it.") +
            '">' +
            escapeHtml(row.puzzle_rating == null ? "—" : formatQualityMean(row.puzzle_rating)) +
            "</td>" +
            "<td class=\"num\" title=\"" +
            escapeHtml("Puzzle solves over finished attempts (e.g. 2/5). Sorted by solve rate.") +
            '">' +
            escapeHtml(formatPuzzleRatio(row.puzzle_solves, row.puzzle_attempts)) +
            "</td>" +
            "<td class=\"num\" title=\"" +
            escapeHtml("Full-position identifications over finished attempts (e.g. 1/4). Sorted by rate.") +
            '">' +
            escapeHtml(formatIdentifyRatio(row.identify_full, row.identify_attempts)) +
            "</td>" +
            "<td class=\"num\">" +
            escapeHtml(formatRatePct(row.identify_mean_accuracy)) +
            "</td>" +
            "<td class=\"num\">" +
            escapeHtml(formatRatePct(row.identify_full_position_rate)) +
            "</td>"
          : "";
        var modelCell = showModelId
          ? "<td><code>" + escapeHtml(agent.id || "") + "</code></td>"
          : "";
        var costCell =
          unified || homeBenchmark
            ? '<td class="num">' +
              escapeHtml(formatCostUsd(row.cost_usd)) +
              "</td>"
            : "";
        var aaCell = homeBenchmark
          ? '<td class="aa-index">' +
            escapeHtml(formatAaIndex(row.aa_index)) +
            "</td>"
          : "";
        return (
          "<tr>" +
          '<td class="rank">' +
          rank +
          "</td>" +
          "<td class=\"agent\">" +
          formatAgentNameCell(name, agent.observation) +
          "</td>" +
          eloCell +
          accCell +
          playCell +
          gamesCell +
          homeBenchmarkCells +
          costCell +
          aaCell +
          unifiedCells +
          modelCell +
          "</tr>"
        );
      })
      .join("");
  }

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatGeneratedAt(iso) {
    if (!iso) return "";
    try {
      var d = new Date(iso);
      if (isNaN(d.getTime())) return "";
      return d.toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      });
    } catch (_err) {
      return "";
    }
  }

  function mountLeaderboardTable(container, options) {
    options = options || {};
    var limit = options.limit;
    var showMeta = options.showMeta !== false;
    var fullColumns =
      options.fullColumns === true ||
      container.hasAttribute("data-leaderboard-full");
    var showModelId =
      options.showModelId === true ||
      container.hasAttribute("data-show-model-id");
    var unified =
      options.unified === true ||
      container.hasAttribute("data-show-unified-stats");
    var homeBenchmark =
      options.homeBenchmark === true ||
      container.hasAttribute("data-show-home-benchmark");
    var table = container.querySelector("table");
    var tbody = container.querySelector("tbody");
    var ts = window.CVH && window.CVH.tableSort;
    var storageKey = homeBenchmark ? HOME_SORT_KEY : AGENTS_SORT_KEY;
    var defaultSort = homeBenchmark ? "mean_play_rating" : "elo";
    var state = ts
      ? ts.loadState(storageKey, { key: defaultSort, dir: "desc" }, { estimatedElo: "mean_play_rating" })
      : { key: defaultSort, dir: "desc" };
    if (homeBenchmark && state.key === "elo") {
      state = { key: "mean_play_rating", dir: "desc" };
      if (ts) ts.saveState(storageKey, state.key, state.dir);
    }
    // Map legacy Performance key name if someone stored "performance".
    if (state.key === "performance" || state.key === "estimatedElo") {
      state.key = "mean_play_rating";
    }
    if (state.key === "accuracy") state.key = "mean_accuracy";
    var sortKey = state.key || "elo";
    var sortDir = state.dir;
    var cache = [];
    var HOME_PREVIEW_ROWS = 15;
    var previewExpanded = false;
    var moreBtn = null;
    if (homeBenchmark) {
      moreBtn = document.createElement("button");
      moreBtn.type = "button";
      moreBtn.className = "benchmark-more";
      moreBtn.hidden = true;
      moreBtn.setAttribute("aria-expanded", "false");
      if (table && table.id) moreBtn.setAttribute("aria-controls", table.id);
      moreBtn.addEventListener("click", function () {
        previewExpanded = !previewExpanded;
        paint();
      });
      var headingRow = container.querySelector("[data-benchmark-heading]");
      if (headingRow) {
        headingRow.appendChild(moreBtn);
      } else {
        container.appendChild(moreBtn);
      }
    }

    function rowLimit() {
      if (homeBenchmark && !previewExpanded) return HOME_PREVIEW_ROWS;
      return limit;
    }

    function syncMoreButton() {
      if (!moreBtn) return;
      var count = cache.length;
      if (count <= HOME_PREVIEW_ROWS) {
        moreBtn.hidden = true;
        return;
      }
      moreBtn.hidden = false;
      moreBtn.setAttribute("aria-expanded", previewExpanded ? "true" : "false");
      moreBtn.textContent = previewExpanded
        ? "Show first 15"
        : "Show all (" + count + ")";
    }

    function paint() {
      if (!tbody) return;
      tbody.innerHTML = renderLeaderboardRows(
        cache,
        rowLimit(),
        fullColumns,
        showModelId,
        unified,
        homeBenchmark,
        sortKey,
        sortDir
      );
      if (ts) ts.paintHeaders(table, sortKey, sortDir);
      syncMoreButton();
    }

    if (table && ts && !table._cvhSortBound) {
      table._cvhSortBound = true;
      ts.bindHeaders(table, {
        getKey: function () {
          return sortKey;
        },
        getDir: function () {
          return sortDir;
        },
        setSort: function (key, dir) {
          sortKey = key;
          sortDir = dir;
          ts.saveState(storageKey, sortKey, sortDir);
        },
        defaultDirForKey: defaultAgentSortDir,
        onChange: paint,
      });
    }

    function updateLeaderboardMeta(data) {
      if (homeBenchmark) {
        var heading = container.querySelector("[data-benchmark-heading] h2");
        if (heading) {
          var homeWhen = formatGeneratedAt(data.generated_at);
          heading.title = data.live
            ? (homeWhen ? "Live ladder · updated " + homeWhen + "." : "Live ladder.")
            : (homeWhen ? "Benchmark snapshot from " + homeWhen + "." : "Benchmark snapshot.");
        }
        return;
      }
      if (!showMeta) return;
      var meta = container.querySelector("[data-snapshot-meta]");
      if (!meta) return;
      var when = formatGeneratedAt(data.generated_at);
      if (data.live) {
        meta.textContent = when
          ? "Live ladder · updated " + when + "."
          : "Live ladder.";
      } else {
        meta.textContent = when
          ? "Snapshot from " + when + "."
          : "Leaderboards snapshot.";
      }
    }

    function paintData(data) {
      cache = Array.isArray(data.agents) ? data.agents : [];
      paint();
      updateLeaderboardMeta(data);
    }

    function showLiveUpgradeError() {
      if (homeBenchmark) {
        var heading = container.querySelector("[data-benchmark-heading] h2");
        if (heading) {
          heading.title =
            "Live ladder update failed — puzzle and identify cells may be stale. Refresh or try again.";
        }
        return;
      }
      if (!showMeta) return;
      var meta = container.querySelector("[data-snapshot-meta]");
      if (!meta) return;
      meta.textContent =
        "Live ladder update failed — puzzle and identify cells may be stale. Refresh or try again.";
    }

    function upgradeToLive() {
      var controller = new AbortController();
      var timeout = setTimeout(function () {
        controller.abort();
      }, 6000);
      checkEdgeHealth()
        .then(function (health) {
          if (!health.online) return null;
          return fetch(LIVE_LEADERBOARD_URL, {
            cache: "no-cache",
            signal: controller.signal,
          })
            .then(function (res) {
              if (!res.ok) throw new Error("live leaderboard fetch failed");
              return res.json();
            })
            .then(function (raw) {
              return normalizeLeaderboardPayload(raw, true);
            })
            .then(function (data) {
              paintData(data);
              notifyLiveLeaderboard(data);
            })
            .catch(function () {
              showLiveUpgradeError();
              return null;
            });
        })
        .catch(function () {
          return null;
        })
        .then(function () {
          clearTimeout(timeout);
        });
    }

    onHealthUi(function (health, meta) {
      if (health && health.online && meta && meta.becameOnline) upgradeToLive();
    });

    var inline = window.CVH_INLINE_SNAPSHOT;
    if (inline) {
      paintData(normalizeLeaderboardPayload(inline, false));
    }

    fetchLeaderboardSnapshot()
      .then(function (raw) {
        return normalizeLeaderboardPayload(raw, false);
      })
      .then(function (data) {
        paintData(data);
        upgradeToLive();
      })
      .catch(function () {
        if (inline) {
          upgradeToLive();
          return;
        }
        if (tbody) {
          var colCount = leaderboardColCount(fullColumns, showModelId, unified, homeBenchmark);
          tbody.innerHTML =
            '<tr><td colspan="' +
            colCount +
            '" class="empty-state">Could not load benchmark snapshot.</td></tr>';
        }
      });
  }

  function setStatusChip(state, detail) {
    document.querySelectorAll("[data-status-chip]").forEach(function (chip) {
      chip.dataset.state = state;
      var label = chip.querySelector("[data-status-label]");
      if (label) {
        label.textContent =
          state === "online"
            ? "Online"
            : state === "checking"
              ? "Checking…"
              : "Sleeping";
      }
      chip.title =
        detail ||
        (state === "online"
          ? "Game server online"
          : state === "checking"
            ? "Checking whether the game server is reachable…"
            : "Game server offline — leaderboard uses the last snapshot");
    });
  }

  function applyHealthVisibility(online, healthKnown) {
    var known = healthKnown !== false;
    document.querySelectorAll("[data-requires-origin]").forEach(function (el) {
      el.hidden = !(known && online);
    });
    document.querySelectorAll("[data-offline-only]").forEach(function (el) {
      el.hidden = !(known && !online);
    });
  }

  function paintHealth(health) {
    var online = !!(health && health.online);
    setStatusChip(
      online ? "online" : "sleeping",
      online
        ? "Game server online — Create Game and live boards available"
        : "Game server offline — leaderboard uses the last snapshot"
    );
    applyHealthVisibility(online);
  }

  function isHealthStorageFresh(ts, nowMs) {
    if (typeof ts !== "number") return false;
    var now = typeof nowMs === "number" ? nowMs : Date.now();
    return now - ts <= HEALTH_FRESH_MS;
  }

  function shouldForceHealthProbeOnLoad(storedHealth) {
    return storedHealth == null;
  }

  function shouldPauseHealthPollWhenHidden(hidden) {
    return !!hidden;
  }

  function shouldFetchLive(health) {
    return !!(health && health.online);
  }

  function readStoredHealth() {
    try {
      var raw = sessionStorage.getItem(HEALTH_STORAGE_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.ts !== "number") return null;
      if (!isHealthStorageFresh(parsed.ts)) return null;
      return {
        online: !!parsed.online,
        raw: parsed.raw || null,
        fromStorage: true,
      };
    } catch (_err) {
      return null;
    }
  }

  function writeStoredHealth(health) {
    try {
      sessionStorage.setItem(
        HEALTH_STORAGE_KEY,
        JSON.stringify({
          online: !!(health && health.online),
          raw: health && health.raw ? health.raw : null,
          ts: Date.now(),
        })
      );
    } catch (_err) {
      /* private mode / quota — ignore */
    }
  }

  function fetchEdgeHealthNetwork() {
    var url = HEALTH_URL + "?_=" + Date.now();
    return fetchWithTimeout(url, { cache: "no-store" }, HEALTH_FETCH_TIMEOUT_MS)
      .then(function (res) {
        if (!res.ok) throw new Error("health unavailable");
        return res.json();
      })
      .then(function (data) {
        var online =
          data && (data.status === "online" || data.online === true);
        healthCache = { online: online, raw: data };
        writeStoredHealth(healthCache);
        return healthCache;
      })
      .catch(function () {
        // Do not stamp offline on fetch/timeout blips — keep last good Online in memory and storage.
        if (healthCache && healthCache.online) return healthCache;
        healthCache = { online: false, raw: null };
        return healthCache;
      });
  }

  function notifyHealthUiListeners(health, meta) {
    healthUiListeners.slice().forEach(function (cb) {
      try {
        cb(health, meta || {});
      } catch (_err) {}
    });
  }

  function onHealthUi(cb) {
    if (typeof cb !== "function") return;
    healthUiListeners.push(cb);
    if (healthCache) {
      try {
        cb(healthCache, { becameOnline: false });
      } catch (_err) {}
    }
  }

  function wakeLiveSurfaces() {
    if (window.CVH.refreshGamesList) {
      window.CVH.refreshGamesList("active");
      window.CVH.refreshGamesList("completed");
    }
    if (window.CVH.refreshAttemptsList) {
      window.CVH.refreshAttemptsList("puzzles");
      window.CVH.refreshAttemptsList("identify");
    }
    if (window.CVH.refreshHumanGamesLists) {
      window.CVH.refreshHumanGamesLists();
    }
  }

  function applyHealthResult(health) {
    var online = !!(health && health.online);
    var becameOnline = online && lastPaintedOnline === false;
    paintHealth(health);
    notifyHealthUiListeners(health, { becameOnline: becameOnline });
    if (becameOnline) wakeLiveSurfaces();
    lastPaintedOnline = online;
    return health;
  }

  function tickHealthPoll() {
    return checkEdgeHealth({ force: true }).then(applyHealthResult);
  }

  function healthPollDelayMs() {
    if (healthCache && healthCache.online) return HEALTH_POLL_MS;
    return HEALTH_POLL_SLEEPING_MS;
  }

  function scheduleHealthPoll() {
    if (healthPollTimer) {
      clearTimeout(healthPollTimer);
      healthPollTimer = null;
    }
    if (!healthPollStarted) return;
    if (shouldPauseHealthPollWhenHidden(document.hidden)) return;
    healthPollTimer = setTimeout(function () {
      healthPollTimer = null;
      tickHealthPoll()
        .catch(function () {})
        .then(function () {
          scheduleHealthPoll();
        });
    }, healthPollDelayMs());
  }

  function onHealthVisibilityChange() {
    if (document.hidden) {
      if (healthPollTimer) {
        clearTimeout(healthPollTimer);
        healthPollTimer = null;
      }
      return;
    }
    if (!healthPollStarted) return;
    tickHealthPoll()
      .catch(function () {})
      .then(function () {
        scheduleHealthPoll();
      });
  }

  function onHealthPageShow(ev) {
    if (!healthPollStarted) return;
    if (ev && ev.persisted === false) return;
    tickHealthPoll()
      .catch(function () {})
      .then(function () {
        scheduleHealthPoll();
      });
  }

  function startHealthPoll() {
    if (healthPollStarted) return;
    healthPollStarted = true;
    document.addEventListener("visibilitychange", onHealthVisibilityChange);
    window.addEventListener("pageshow", onHealthPageShow);
    scheduleHealthPoll();
  }

  function checkEdgeHealth(options) {
    options = options || {};
    if (!options.force && healthCache) {
      return Promise.resolve(healthCache);
    }
    if (!options.force && healthInflight) {
      return healthInflight;
    }
    healthInflight = fetchEdgeHealthNetwork().then(
      function (health) {
        healthInflight = null;
        return health;
      },
      function (err) {
        healthInflight = null;
        throw err;
      }
    );
    return healthInflight;
  }

  function applyHealthUi(options) {
    options = options || {};
    if (typeof options.onHealth === "function") {
      onHealthUi(options.onHealth);
    }
    var stored = readStoredHealth();
    if (stored) {
      healthCache = { online: stored.online, raw: stored.raw };
      lastPaintedOnline = !!stored.online;
      paintHealth(stored);
      notifyHealthUiListeners(stored, { becameOnline: false });
    } else {
      setStatusChip(
        "checking",
        "Checking whether the game server is reachable…"
      );
      applyHealthVisibility(false, false);
    }
    if (document.querySelector("[data-status-chip]")) startHealthPoll();
    if (!shouldForceHealthProbeOnLoad(stored)) {
      return Promise.resolve(stored);
    }
    return checkEdgeHealth({ force: true }).then(applyHealthResult);
  }

  function loadScriptOnce(src) {
    if (document.querySelector('script[src="' + src + '"]')) return;
    var script = document.createElement("script");
    script.src = src;
    document.body.appendChild(script);
  }

  function loadEnginesOnce() {
    var src = "/js/engines.js?v=" + ENGINES_JS_VERSION;
    if (document.querySelector('script[src^="/js/engines.js"]')) return;
    var script = document.createElement("script");
    script.src = src;
    script.onload = function () {
      document.querySelectorAll("[data-engines-leaderboard]").forEach(function (root) {
        if (window.CVH && typeof window.CVH.mountEnginesTable === "function") {
          window.CVH.mountEnginesTable(root);
        }
      });
    };
    document.body.appendChild(script);
  }

  function nameWithoutElo(value) {
    return normalizeModelDisplayName(
      String(value || "").replace(/\s*\(\d+\)\s*$/, "").trim()
    );
  }

  /** Normalize historical effort-bearing model labels for display only. */
  function normalizeModelDisplayName(value, modelId) {
    var raw = String(value || "").trim();
    if (!raw) return raw;

    var rating = "";
    var ratingMatch = raw.match(/\s*(\(\s*\d+(?:\.\d+)?\s*\))\s*$/);
    if (ratingMatch) {
      rating = ratingMatch[1];
      raw = raw.slice(0, ratingMatch.index).trim();
    }

    var byId = {
      "gemini-3-8-flash-high-v0up9w": "Gemini 3.8 Flash",
      "gpt5.6-luna-max": "GPT-5.6 Luna",
      "gpt-6-1-sol-4otlbn": "GPT-6.1 Sol",
    };
    var canonical = modelId && byId[String(modelId).trim()];
    if (!canonical) {
      var compact = raw.toLowerCase().replace(/[^a-z0-9]/g, "");
      var aliases = {
        gemini38flashhigh: "Gemini 3.8 Flash",
        gemini38flash: "Gemini 3.8 Flash",
        gpt56lunamax: "GPT-5.6 Luna",
        gpt56luna: "GPT-5.6 Luna",
        gpt61sol: "GPT-6.1 Sol",
      };
      canonical = aliases[compact];
    }

    if (!canonical && /^(?:gpt|gemini|grok|claude|deepseek|mimo|kimi|muse|composer|qwen|llama|o[134])(?:\b|[-\s\d])/i.test(raw)) {
      raw = raw
        .replace(/\s*\(\s*(?:low|medium|high|xhigh|max)\s*\)\s*$/i, "")
        .replace(/[\s-]+(?:low|medium|high|xhigh|max)\s*$/i, "")
        .trim();
    }

    return (canonical || raw) + (rating ? " " + rating : "");
  }

  /** Shorten Stockfish catalog tag inside parentheses; leave other tags alone. */
  function shortenEngineTag(tag) {
    var t = String(tag || "").trim();
    var depthNoise = t.match(/^depth\s+(\d+)\s*\+\s*(\d+)%\s*noise$/i);
    if (depthNoise) return "d" + depthNoise[1] + "+" + depthNoise[2] + "%";
    var depthOnly = t.match(/^depth\s+(\d+)$/i);
    if (depthOnly) return "d" + depthOnly[1];
    var noiseOnly = t.match(/^(\d+)%\s*noise$/i);
    if (noiseOnly) return noiseOnly[1] + "% noise";
    var skill = t.match(/^Skill\s+(-?\d+)$/i);
    if (skill) return "Skill " + skill[1];
    return t;
  }

  /** Shorten Stockfish catalog labels for lists and /g/; leave agent names alone. */
  function abbreviateListName(value) {
    var s = normalizeModelDisplayName(nameWithoutElo(value));
    var tagged = s.match(/^Stockfish\s+\d+(?:\.\d+)?\s*\((.+)\)$/i);
    if (tagged) return shortenEngineTag(tagged[1]);
    var bare = s.match(/^Stockfish\s+(\d+(?:\.\d+)?)$/i);
    if (bare) return "SF " + bare[1];
    return s;
  }

  /** Shared height sync for /g/, /p/, /i/ watch layouts. */
  function syncWatchHeights(options) {
    options = options || {};
    var wrap = document.getElementById(options.boardWrapId || "board-wrap");
    var track = document.getElementById(options.evalTrackId || "eval-track");
    var movesCol = document.getElementById(options.movesColId || "moves-col");
    var infoCol = document.querySelector(options.infoColSelector || ".info-col");
    var stack = document.querySelector(options.stackSelector || ".board-stack");
    if (wrap && track && wrap.offsetHeight) {
      track.style.height = wrap.offsetHeight + "px";
    }
    var ref = (stack && stack.offsetHeight) ? stack : wrap;
    if (ref && ref.offsetHeight) {
      var h = ref.offsetHeight + "px";
      if (movesCol) {
        movesCol.style.height = h;
        movesCol.style.maxHeight = h;
      }
      if (infoCol) infoCol.style.height = h;
    }
  }

  function showWatchPollError(message) {
    var el = document.getElementById("poll-error");
    if (!el) return;
    if (message) {
      el.textContent = message;
      el.classList.add("is-visible");
    } else {
      el.textContent = "";
      el.classList.remove("is-visible");
    }
  }

  window.CVH = window.CVH || {};
  window.CVH.applyHealthUi = applyHealthUi;
  window.CVH.onHealthUi = onHealthUi;
  window.CVH.checkEdgeHealth = checkEdgeHealth;
  window.CVH.mountLeaderboardTable = mountLeaderboardTable;
  window.CVH.fetchLeaderboard = fetchLeaderboard;
  window.CVH.fetchLeaderboardSnapshot = fetchLeaderboardSnapshot;
  window.CVH.onLiveLeaderboard = onLiveLeaderboard;
  window.CVH.getLatestLiveLeaderboard = getLatestLiveLeaderboard;
  window.CVH.fetchSpecialtyLeaderboard = fetchSpecialtyLeaderboard;
  window.CVH.formatElo = formatElo;
  window.CVH.formatQualityMean = formatQualityMean;
  window.CVH.isProvisional = isProvisional;
  window.CVH.formatAgentNameCell = formatAgentNameCell;
  window.CVH.nameWithoutElo = nameWithoutElo;
  window.CVH.normalizeModelDisplayName = normalizeModelDisplayName;
  window.CVH.abbreviateListName = abbreviateListName;
  window.CVH.syncWatchHeights = syncWatchHeights;
  window.CVH.showWatchPollError = showWatchPollError;
  window.CVH.UMAMI_PAGES_HOST = UMAMI_PAGES_HOST;
  window.CVH.UMAMI_WEBSITE_ID = UMAMI_WEBSITE_ID;
  window.CVH.shouldLoadUmamiTracker = shouldLoadUmamiTracker;
  window.CVH.HEALTH_FETCH_TIMEOUT_MS = HEALTH_FETCH_TIMEOUT_MS;
  window.CVH.HEALTH_FRESH_MS = HEALTH_FRESH_MS;
  window.CVH.isHealthStorageFresh = isHealthStorageFresh;
  window.CVH.shouldForceHealthProbeOnLoad = shouldForceHealthProbeOnLoad;
  window.CVH.shouldPauseHealthPollWhenHidden = shouldPauseHealthPollWhenHidden;
  window.CVH.shouldFetchLive = shouldFetchLive;

  document.addEventListener("DOMContentLoaded", function () {
    setActiveNav();
    ensureCalibrationNav();
    ensurePuzzleSetNav();
    ensureOpsNav();
    initThemeToggle();
    maybeLoadUmamiTracker();
    if (document.querySelector("[data-status-chip]")) {
      applyHealthUi();
    }
    document.querySelectorAll("[data-leaderboard]").forEach(function (root) {
      var limitAttr = root.getAttribute("data-limit");
      var limit = limitAttr ? parseInt(limitAttr, 10) : undefined;
      mountLeaderboardTable(root, { limit: limit, showMeta: true });
    });
    if (document.querySelector("[data-engines-leaderboard]")) {
      loadEnginesOnce();
    }
    // Pages OAuth only — skip on origin operator pages to avoid /auth/me 404 noise.
    if (
      navPath() !== "/calibration" &&
      navPath() !== "/puzzle-set" &&
      navPath() !== "/ops"
    ) {
      loadScriptOnce("/js/auth.js");
    }
  });
})();
