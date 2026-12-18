/**
 * Spectator game page (/g/{id}) — poll state, moves, eval, chat; drive cm-chessboard.
 */

import { createSpectatorBoard } from "./spectator-board.js";
import { pinScrollToBottom } from "./moves-scroll.js";
import { bindLiveHealthGate } from "./live-health-gate.js";
import { createLivePollLoop } from "./live-poll-loop.js";

import { annotationAt, badgeHtml, analysisSummary, analysisFailure, detailText, savedScore, scoreText, fetchSavedAnalysis } from "./move-annotations.js?v=10";

const QUALITY_POLL_MAX = 40;
const PLAY_RATING_TIP =
  "Move-by-move strength on the Elo scale, from mean accuracy via the calibration accuracy-to-Elo table. Separate from ladder Elo; never changes it.";

function gameIdFromPage() {
  const root = document.body;
  const fromData = root && root.dataset ? root.dataset.gameId : "";
  if (fromData) return fromData;
  const parts = window.location.pathname.replace(/\/+$/, "").split("/");
  const idx = parts.indexOf("g");
  const id = idx >= 0 ? parts[idx + 1] : "";
  // Bare /g/ must not be treated as id "g" (Pages once redirected /g/{id} → /g/).
  if (!id || id === "index.html") return "";
  return id;
}

function escHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function abbreviateName(value) {
  if (window.CVH && typeof window.CVH.abbreviateListName === "function") {
    return window.CVH.abbreviateListName(value);
  }
  return String(value || "");
}

function normalizeGameText(value, state) {
  let text = String(value || "");
  const normalize = window.CVH && window.CVH.normalizeModelDisplayName;
  if (normalize) {
    [state.model_display_name, state.white_display_name, state.black_display_name].filter(Boolean).forEach(name => {
      text = text.split(name).join(normalize(name));
    });
  }
  return text.replace(/^[a-z]/, (c) => c.toUpperCase());
}

function syncHeights() {
  if (window.CVH && typeof window.CVH.syncWatchHeights === "function") {
    window.CVH.syncWatchHeights();
    return;
  }
  const wrap = document.getElementById("board-wrap") || document.getElementById("board");
  const track = document.getElementById("eval-track");
  const movesCol = document.getElementById("moves-col");
  const infoCol = document.querySelector(".info-col");
  const stack = document.querySelector(".board-stack");
  if (wrap && track && wrap.offsetHeight) {
    track.style.height = wrap.offsetHeight + "px";
  }
  if (stack && stack.offsetHeight) {
    const h = stack.offsetHeight + "px";
    if (movesCol) movesCol.style.maxHeight = h;
    if (infoCol) infoCol.style.height = h;
  }
}

function showPollError(message) {
  if (window.CVH && typeof window.CVH.showWatchPollError === "function") {
    window.CVH.showWatchPollError(message);
  }
}

function wireGameShellChrome(gameId) {
  document.title = gameId + " · Chess Vision Harness";
  const dl = document.querySelector("[data-board-download]");
  if (dl) {
    dl.href = "/g/" + encodeURIComponent(gameId) + "/board.png";
    dl.setAttribute("download", gameId + "-board.png");
  }
}

async function main() {
  const GAME_ID = gameIdFromPage();
  if (!GAME_ID) return;
  wireGameShellChrome(GAME_ID);

  const mount = document.getElementById("board");
  if (!mount) return;

  const board = createSpectatorBoard(mount);
  // Phase 7: window board.setViewPly(n) when scrubbing; syncTip always snaps to tip on new moves.
  window.CVH = window.CVH || {};
  window.CVH.spectatorBoard = board;

  let lastRevision = "";
  let lastMoveCount = 0;
  let lastPgn = "";
  let lastMoveRows = null;
  let lastState = null;
  let moveAnalysis = null;
  let lastAnalysisSig = "";
  let analysisLoading = false;
  let selectedPly = 0;
  let qualityWaitAttempts = 0;
  let chatSince = 0;
  let chatPanelMode = "info";
  let isAvhGame = false;
  let pollLoop = null;
  let gamePollingStopped = false;
  let evalDebounceTimer = null;
  let evalFetchGen = 0;
  const EVAL_DEBOUNCE_MS = 150;

  function setInfoPanelMode(mode) {
    chatPanelMode = mode === "chat" ? "chat" : "info";
    const stack = document.getElementById("info-stack");
    const chatPanel = document.getElementById("spec-chat-panel");
    const toggleInfo = document.getElementById("info-panel-toggle");
    const toggleChat = document.getElementById("info-panel-toggle-chat");
    if (stack) stack.classList.toggle("is-covered", chatPanelMode === "chat");
    if (chatPanel) chatPanel.hidden = chatPanelMode !== "chat";
    // Keep a visible control outside the covered info stack so chat is not a dead end.
    if (toggleInfo) {
      toggleInfo.hidden = !isAvhGame || chatPanelMode === "chat";
      toggleInfo.textContent = "Chat";
    }
    if (toggleChat) {
      toggleChat.hidden = !isAvhGame || chatPanelMode !== "chat";
      toggleChat.textContent = "Game";
    }
  }

  function appendChatMessages(messages) {
    const log = document.getElementById("spec-chat-log");
    if (!log || !messages || !messages.length) return;
    const frag = document.createDocumentFragment();
    messages.forEach((msg) => {
      const row = document.createElement("div");
      const kind = msg.from === "agent" ? "agent" : "human";
      row.className = "spec-chat-msg is-" + kind;
      const who = document.createElement("span");
      who.className = "spec-chat-who";
      who.textContent = kind === "agent" ? abbreviateName(msg.from_label || "Agent") : (msg.from_label || "Human");
      const text = document.createElement("span");
      text.className = "spec-chat-text";
      text.textContent = msg.text || "";
      row.appendChild(who);
      row.appendChild(text);
      frag.appendChild(row);
      if (msg.seq != null) chatSince = Math.max(chatSince, Number(msg.seq) || 0);
    });
    log.appendChild(frag);
    log.scrollTop = log.scrollHeight;
  }

  async function pollChat() {
    if (!isAvhGame) return;
    try {
      const r = await fetch(
        "/api/games/" + encodeURIComponent(GAME_ID) + "/chat?since=" + chatSince
      );
      if (!r.ok) return;
      const data = await r.json();
      if (data && data.ok && data.messages) appendChatMessages(data.messages);
    } catch (e) {
      /* ignore */
    }
  }

  function syncAvhChatUi(s) {
    const wasAvh = isAvhGame;
    isAvhGame = s.game_type === "human_vs_agent";
    if (!isAvhGame && chatPanelMode === "chat") setInfoPanelMode("info");
    else if (isAvhGame && !wasAvh) setInfoPanelMode(chatPanelMode);
    else setInfoPanelMode(chatPanelMode);
  }

  function formatAccuracy(v) {
    if (v == null || v === "") return "—";
    return String(v) + "%";
  }

  function formatPlayRating(v) {
    if (v == null || v === "") return "—";
    return String(Math.round(v));
  }

  function sideNamesFromState(s, tags) {
    tags = tags || {};
    let whiteName = "",
      blackName = "";
    if (s.game_type === "agent_vs_agent") {
      whiteName = s.white_display_name || tags.White || "White";
      blackName = s.black_display_name || tags.Black || "Black";
    } else if (s.game_type === "human_vs_agent") {
      whiteName = s.white_display_name || tags.White || "White";
      blackName = s.black_display_name || tags.Black || "Black";
    } else {
      const opponentName =
        nameWithoutElo(s.opponent_label || s.engine_label) ||
        tags.EngineName ||
        s.engine_name ||
        "Opponent";
      const model = s.model_display_name || s.model_name || "Agent";
      if (s.agent_color === "WHITE") {
        whiteName = model;
        blackName = opponentName;
      } else {
        whiteName = opponentName;
        blackName = model;
      }
    }
    return {
      whiteName: abbreviateName(whiteName),
      blackName: abbreviateName(blackName),
    };
  }

  function hasQualityMetrics(s) {
    return (
      s.white_accuracy != null ||
      s.black_accuracy != null ||
      s.agent_accuracy != null ||
      s.white_play_rating != null ||
      s.black_play_rating != null ||
      s.agent_play_rating != null
    );
  }

  function isQualityPending(s) {
    return (
      s.game_over &&
      !s.quality_at &&
      s.result &&
      s.result !== "*" &&
      !hasQualityMetrics(s)
    );
  }

  function renderQualityMetrics(s, tags) {
    const pending = isQualityPending(s);
    const show =
      hasQualityMetrics(s) || pending || (s.game_over && s.result && s.result !== "*");
    const rows = document.querySelectorAll(".quality-row");
    rows.forEach((el) => {
      el.hidden = !show;
    });
    if (!show) return;
    const wAccLbl = document.getElementById("state-acc-white-label");
    const bAccLbl = document.getElementById("state-acc-black-label");
    const wPrLbl = document.getElementById("state-pr-white-label");
    const bPrLbl = document.getElementById("state-pr-black-label");
    if (wAccLbl) wAccLbl.textContent = "White Accuracy";
    if (bAccLbl) bAccLbl.textContent = "Black Accuracy";
    if (wPrLbl) {
      wPrLbl.textContent = "White Performance";
      wPrLbl.title = PLAY_RATING_TIP;
    }
    if (bPrLbl) {
      bPrLbl.textContent = "Black Performance";
      bPrLbl.title = PLAY_RATING_TIP;
    }
    const accWhite = document.getElementById("state-acc-white");
    const accBlack = document.getElementById("state-acc-black");
    const prWhite = document.getElementById("state-pr-white");
    const prBlack = document.getElementById("state-pr-black");
    let wAcc = s.white_accuracy,
      bAcc = s.black_accuracy,
      wPr = s.white_play_rating,
      bPr = s.black_play_rating;
    if (wAcc == null && bAcc == null && s.agent_accuracy != null) {
      if (s.agent_color === "WHITE") wAcc = s.agent_accuracy;
      else bAcc = s.agent_accuracy;
    }
    if (wPr == null && bPr == null && s.agent_play_rating != null) {
      if (s.agent_color === "WHITE") wPr = s.agent_play_rating;
      else bPr = s.agent_play_rating;
    }
    const valueEls = [accWhite, accBlack, prWhite, prBlack];
    if (pending) {
      valueEls.forEach((el) => {
        if (!el) return;
        el.textContent = "Analysing…";
        el.classList.add("quality-pending");
      });
      return;
    }
    valueEls.forEach((el) => {
      if (el) el.classList.remove("quality-pending");
    });
    if (accWhite) accWhite.textContent = formatAccuracy(wAcc);
    if (accBlack) accBlack.textContent = formatAccuracy(bAcc);
    if (prWhite) {
      prWhite.textContent = formatPlayRating(wPr);
      prWhite.title = PLAY_RATING_TIP;
    }
    if (prBlack) {
      prBlack.textContent = formatPlayRating(bPr);
      prBlack.title = PLAY_RATING_TIP;
    }
  }

  function shouldKeepPolling(s) {
    if (!s.game_over) return true;
    if (s.result === "*") return false;
    if (analysisLoading || (moveAnalysis && moveAnalysis.status === "pending")) return qualityWaitAttempts < QUALITY_POLL_MAX;
    if (s.quality_at) return false;
    return qualityWaitAttempts < QUALITY_POLL_MAX;
  }

  function playerLine(name, elo) {
    if (elo == null) return name;
    return name + " (" + elo + ")";
  }

  function renderGameState(s, ev) {
    const result = document.getElementById("state-result");
    const term = document.getElementById("state-termination");
    const evalEl = document.getElementById("state-eval");
    const evalLabel = document.getElementById("state-eval-label");
    const eloEl = document.getElementById("state-elo");
    const eloLabel = document.getElementById("state-elo-label");
    const showEval = s.show_eval !== false;
    const showElo = showEval && s.game_type !== "human_vs_agent";
    const evalCol = document.getElementById("eval-col");
    if (evalCol) evalCol.style.display = showEval ? "" : "none";
    if (evalLabel) evalLabel.hidden = !showEval;
    if (evalEl) evalEl.hidden = !showEval;
    if (eloLabel) eloLabel.hidden = !showElo;
    if (eloEl) eloEl.hidden = !showElo;
    if (result) result.textContent = s.game_over ? s.result || "—" : "In progress";
    if (term) term.textContent = normalizeGameText(s.end_reason_label || "—", s);
    if (evalEl && showEval) {
      const t = ev && ev.text && ev.text !== "—" ? ev.text : "—";
      evalEl.textContent = t;
    }
    if (eloEl && showElo) eloEl.textContent = normalizeGameText(s.elo_change || "—", s).replace(/\s*\([+-]\d+\)/g, "");
  }

  function setLabels(ev, s) {
    const showEval = s.show_eval !== false;
    if (ev && showEval) {
      document.getElementById("lbl-black").textContent = abbreviateName(
        ev.black_label || ev.top_label || "Black"
      );
      document.getElementById("lbl-white").textContent = abbreviateName(
        ev.white_label || ev.bottom_label || "White"
      );
      const bar = document.getElementById("eval-black");
      bar.style.height = ev.black_pct || "50%";
      bar.style.top = "0";
      bar.style.bottom = "auto";
    } else if (s.white_display_name || s.black_display_name) {
      document.getElementById("lbl-black").textContent = abbreviateName(
        s.black_display_name || "Black"
      );
      document.getElementById("lbl-white").textContent = abbreviateName(
        s.white_display_name || "White"
      );
    }
    renderGameState(s, ev);
  }

  function nameWithoutElo(name) {
    if (window.CVH && typeof window.CVH.nameWithoutElo === "function") {
      return window.CVH.nameWithoutElo(name);
    }
    if (!name) return "";
    return String(name).replace(/\s*\(\d+\)\s*$/, "").trim();
  }

  function renderMeta(pgn, s) {
    const dl = document.getElementById("meta");
    const tags = {};
    (pgn || "").split("\n").forEach((line) => {
      const m = line.match(/^\[(\w+)\s+"(.*)"\]/);
      if (m) tags[m[1]] = m[2];
    });
    let whiteName = "",
      blackName = "",
      whiteElo = null,
      blackElo = null;
    if (s.game_type === "agent_vs_agent") {
      whiteName = s.white_display_name || tags.White || "White";
      blackName = s.black_display_name || tags.Black || "Black";
      whiteElo = s.white_elo;
      blackElo = s.black_elo;
    } else if (s.game_type === "human_vs_agent") {
      whiteName = s.white_display_name || tags.White || "White";
      blackName = s.black_display_name || tags.Black || "Black";
      if (s.agent_color === "WHITE") {
        whiteElo = s.agent_elo;
        blackElo = null;
      } else {
        whiteElo = null;
        blackElo = s.agent_elo;
      }
    } else {
      const opponentName =
        nameWithoutElo(s.opponent_label || s.engine_label) ||
        tags.EngineName ||
        s.engine_name ||
        "Opponent";
      const model = s.model_display_name || s.model_name || "Agent";
      if (s.agent_color === "WHITE") {
        whiteName = model;
        blackName = opponentName;
        whiteElo = s.agent_elo;
        blackElo = s.opponent_elo != null ? s.opponent_elo : s.engine_elo;
      } else {
        whiteName = opponentName;
        blackName = model;
        whiteElo = s.opponent_elo != null ? s.opponent_elo : s.engine_elo;
        blackElo = s.agent_elo;
      }
    }
    whiteName = abbreviateName(whiteName);
    blackName = abbreviateName(blackName);
    const dateLabel = formatSpectatorDate(s, tags);
    const rows = [
      ["Event", tags.Event],
      ["Date", dateLabel],
      ["White", playerLine(whiteName, whiteElo)],
      ["Black", playerLine(blackName, blackElo)],
    ];
    if (s.game_type === "agent_vs_agent")
      rows.splice(0, 0, ["Type", "Agent vs agent"]);
    if (s.game_type === "human_vs_agent")
      rows.splice(0, 0, ["Type", "Agent vs Human"]);
    dl.innerHTML = rows
      .filter((r) => r[1] != null && r[1] !== "")
      .map((r) => "<dt>" + escHtml(r[0]) + "</dt><dd>" + escHtml(r[1]) + "</dd>")
      .join("");
    renderQualityMetrics(s, tags);
  }

  function formatSpectatorDate(s, tags) {
    const raw = s && s.last_activity;
    if (raw) {
      const ms = Date.parse(raw);
      if (Number.isFinite(ms)) {
        try {
          return new Intl.DateTimeFormat(undefined, {
            year: "numeric",
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          }).format(new Date(ms));
        } catch (_) {
          return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
        }
      }
    }
    return tags.Date || "";
  }

  function applyEvalResponse(e, s) {
    const showEval = s && s.show_eval !== false && e && e.show_eval !== false;
    const ev =
      showEval && e && e.ok && e.eval_ui
        ? e.eval_ui
        : showEval
          ? (s && s.eval_ui) || null
          : null;
    if (ev) setLabels(ev, s);
    else setLabels(null, s);
  }

  function evalFromState(s) {
    if (!s || s.show_eval === false) return null;
    return { ok: true, eval_ui: s.eval_ui, show_eval: s.show_eval };
  }

  function applySavedEval(ply) {
    const score = savedScore(moveAnalysis, ply);
    if (!score || !lastState || lastState.show_eval === false) return false;
    evalFetchGen++;
    if (evalDebounceTimer) { clearTimeout(evalDebounceTimer); evalDebounceTimer = null; }
    const cp = score.mate != null ? (score.winner === "white" ? 10000 : -10000) : score.cp;
    const bar = document.getElementById("eval-black");
    if (bar) {
      bar.style.height = Math.max(4, Math.min(96, 50 - cp / 25)) + "%";
      bar.style.top = "0";
      bar.style.bottom = "auto";
    }
    const context = (annotationAt(moveAnalysis, ply) || {}).terminal_context;
    renderGameState(lastState, {text: scoreText(score) + (context && context.kind === "unclaimed_draw" ? " · Draw claim available" : "")});
    return true;
  }

  async function loadMoveAnalysis(s) {
    if (analysisLoading) return;
    const sig =
      (s.game_over ? "done" : "live") + "|" + (s.quality_at || "") + "|" + (s.move_count != null ? s.move_count : "");
    if (sig === lastAnalysisSig && moveAnalysis) return;
    analysisLoading = true;
    try {
      const payload = await fetchSavedAnalysis("/api/games/" + encodeURIComponent(GAME_ID) + "/annotations");
      lastAnalysisSig = sig;
      if (payload.status === "complete" || payload.status === "live" || !moveAnalysis) {
        moveAnalysis = payload;
      }
    } catch (error) {
      lastAnalysisSig = sig;
      if (!moveAnalysis) {
        moveAnalysis = {status: "unavailable", reason: analysisFailure(error)};
      }
    } finally {
      analysisLoading = false;
    }
    const heading = document.getElementById("moves-heading");
    if (heading) heading.title = analysisSummary(moveAnalysis);
    if (lastMoveRows) renderMoves(lastMoveRows, selectedPly);
    applySavedEval(selectedPly);
  }

  function fetchEvalForPly(ply, immediate) {
    if (applySavedEval(Number(ply) || 0)) { evalFetchGen++; return; }
    const tipPly = board.getTipPly();
    const n = Math.max(0, Math.min(Number(ply) || 0, tipPly));
    const atTip = n >= tipPly;
    const run = async () => {
      const gen = ++evalFetchGen;
      try {
        let url = "/api/games/" + encodeURIComponent(GAME_ID) + "/eval";
        if (!atTip) url += "?ply=" + n;
        const e = await (await fetch(url)).json();
        if (gen !== evalFetchGen) return;
        applyEvalResponse(e, lastState || {});
      } catch (_) {
        /* ignore */
      }
    };
    if (immediate) {
      if (evalDebounceTimer) {
        clearTimeout(evalDebounceTimer);
        evalDebounceTimer = null;
      }
      return run();
    }
    if (evalDebounceTimer) clearTimeout(evalDebounceTimer);
    evalDebounceTimer = setTimeout(() => {
      evalDebounceTimer = null;
      run();
    }, EVAL_DEBOUNCE_MS);
  }

  function scrubToPly(ply, animate) {
    const tipPly = board.getTipPly();
    const n = Math.max(0, Math.min(Number(ply) || 0, tipPly));
    selectedPly = n;
    board.setViewPly(n, animate);
    if (lastMoveRows) renderMoves(lastMoveRows, selectedPly);
    fetchEvalForPly(n, false);
  }

  function pinMovesIfAtTip() {
    if (selectedPly < board.getTipPly()) return;
    pinScrollToBottom(document.getElementById("mv"));
  }

  function syncMovesScroll(el, viewPly, tipPly) {
    if (!el) return;
    const atTip = viewPly >= tipPly;
    if (atTip) {
      pinScrollToBottom(el);
    } else {
      const on = el.querySelector(".on");
      if (on) on.scrollIntoView({ block: "center", inline: "nearest" });
    }
  }

  function renderMoves(rows, viewPly) {
    const el = document.getElementById("mv");
    lastMoveRows = rows;
    if (!rows || !rows.length) {
      el.innerHTML =
        '<p style="color:var(--faint);margin:0">No moves yet.</p>';
      return;
    }
    const sel = viewPly != null ? viewPly : selectedPly;
    const tipPly = board.getTipPly();
    el.innerHTML = rows
      .map((r) => {
        const wPly = "white_ply" in r ? r.white_ply : r.num * 2 - 1;
        const bPly = "black_ply" in r ? r.black_ply : r.num * 2;
        const wOn = wPly === sel;
        const bOn = bPly === sel;
        const black = r.black || "";
        return (
          '<div class="move-row"><span class="mn">' +
          escHtml(r.num) +
          '.</span><span class="w' +
          (wOn ? " on" : "") +
          '" data-ply="' +
          wPly +
          '">' +
          escHtml(r.white || "") + badgeHtml(annotationAt(moveAnalysis, wPly)) +
          "</span>" +
          (black
            ? '<span class="b' +
              (bOn ? " on" : "") +
              '" data-ply="' +
              bPly +
              '">' +
              escHtml(black) + badgeHtml(annotationAt(moveAnalysis, bPly)) +
              "</span>"
            : '<span class="b"></span>') +
          "</div>"
        );
      })
      .join("");
    el.querySelectorAll("[data-ply]").forEach((cell) => {
      cell.addEventListener("click", () => {
        const ply = Number(cell.getAttribute("data-ply"));
        if (!Number.isFinite(ply)) return;
        scrubToPly(ply, true);
      });
    });
    const detail = document.getElementById("move-detail");
    if (detail) {
      const row = annotationAt(moveAnalysis, sel);
      if (row) {
        const label = row.label ? row.label[0].toUpperCase() + row.label.slice(1) : "";
        detail.textContent =
          (moveAnalysis.status === "live" ? "Live estimate — " : "") +
          (label ? label + " · " : "") +
          detailText(row) +
          (row.best_move_san ? " · Best: " + row.best_move_san : "");
        detail.hidden = false;
      } else {
        detail.textContent = "";
        detail.hidden = true;
      }
    }
    syncMovesScroll(el, sel, tipPly);
  }

  function hint(msg) {
    const h = document.getElementById("action-hint");
    if (h) {
      h.textContent = msg;
      setTimeout(() => {
        if (h.textContent === msg) h.textContent = "";
      }, 2000);
    }
  }

  document.getElementById("copy-pgn").onclick = () => {
    if (!lastPgn) return hint("PGN not loaded yet");
    navigator.clipboard.writeText(lastPgn).then(() => hint("PGN copied"));
  };

  const copyIdBtn = document.getElementById("copy-game-id");
  if (copyIdBtn) {
    copyIdBtn.onclick = () => {
      if (!GAME_ID) return hint("No game ID");
      navigator.clipboard.writeText(GAME_ID).then(() => hint("ID copied"));
    };
  }

  const panelToggle = document.getElementById("info-panel-toggle");
  const panelToggleChat = document.getElementById("info-panel-toggle-chat");
  function onPanelToggle() {
    setInfoPanelMode(chatPanelMode === "chat" ? "info" : "chat");
    if (chatPanelMode === "chat") pollChat();
  }
  if (panelToggle) panelToggle.onclick = onPanelToggle;
  if (panelToggleChat) panelToggleChat.onclick = onPanelToggle;

  async function poll() {
    try {
      const s = await (
        await fetch("/api/games/" + encodeURIComponent(GAME_ID) + "/state")
      ).json();
      lastState = s;
      loadMoveAnalysis(s);
      syncAvhChatUi(s);
      const rev = s.revision || "";
      const stateMoveCount =
        s.move_count != null && s.move_count !== ""
          ? Number(s.move_count)
          : null;
      const plies =
        stateMoveCount != null && Number.isFinite(stateMoveCount)
          ? stateMoveCount
          : 0;
      const moveIncreased = plies > lastMoveCount;
      const firstLoad = lastMoveRows === null;

      const m = await (
        await fetch("/api/games/" + encodeURIComponent(GAME_ID) + "/moves")
      ).json();
      const pliesDetail = Array.isArray(m.plies_detail) ? m.plies_detail : [];
      const movesPlyCount = pliesDetail.length;
      const effectiveMoveCount =
        stateMoveCount != null && Number.isFinite(stateMoveCount)
          ? stateMoveCount
          : movesPlyCount;
      const metaChanged =
        firstLoad ||
        rev !== lastRevision ||
        effectiveMoveCount !== lastMoveCount;
      const needsBoardSync =
        firstLoad ||
        moveIncreased ||
        movesPlyCount !== board.getTipPly();
      const animate = !firstLoad && moveIncreased && lastMoveCount > 0;

      if (metaChanged) {
        lastRevision = rev;
        lastMoveCount = effectiveMoveCount;
      }

      if (needsBoardSync) {
        await board.syncTip(m.start_fen, pliesDetail, animate);
        selectedPly = board.getTipPly();
        renderMoves(m.move_rows || [], selectedPly);
        applyEvalResponse(evalFromState(s), s);
        syncHeights();
        pinMovesIfAtTip();
      } else {
        renderMoves(m.move_rows || [], selectedPly);
        if (selectedPly >= board.getTipPly()) {
          applyEvalResponse(evalFromState(s), s);
        }
      }
      // Mid-game Copy PGN: refresh whenever meta/moves change (and on first load).
      if (metaChanged || firstLoad || s.game_over) {
        try {
          const p = await (
            await fetch("/api/games/" + encodeURIComponent(GAME_ID) + "/pgn")
          ).json();
          if (p.pgn) lastPgn = p.pgn;
        } catch (_) {
          /* keep prior lastPgn */
        }
      }
      renderMeta(lastPgn, s);
      applySavedEval(selectedPly);
      if (isAvhGame) await pollChat();
      syncHeights();
      pinMovesIfAtTip();
      if (
        s.game_over &&
        (!s.quality_at || analysisLoading || (moveAnalysis && moveAnalysis.status === "pending")) &&
        s.result !== "*" &&
        qualityWaitAttempts < QUALITY_POLL_MAX
      ) {
        qualityWaitAttempts++;
      }
      if (!shouldKeepPolling(s)) {
        gamePollingStopped = true;
        stopPolling();
      }
      showPollError("");
    } catch (e) {
      showPollError("Could not refresh game state — is the server online?");
    }
  }

  function stopPolling() {
    if (pollLoop) pollLoop.stop();
  }

  function startPolling() {
    if (gamePollingStopped) return;
    if (!pollLoop) {
      pollLoop = createLivePollLoop({ intervalMs: 3000, poll });
    }
    pollLoop.start();
  }

  bindLiveHealthGate({
    onOnline: () => startPolling(),
    onOffline: () => {
      stopPolling();
      showPollError(
        "Game server is offline — try again when the operator is online."
      );
    },
  });

  window.addEventListener("resize", () => {
    syncHeights();
    pinMovesIfAtTip();
  });
  // ResizeObserver keeps eval bar aligned when cm-chessboard finishes layout.
  if (typeof ResizeObserver !== "undefined") {
    const wrap = document.getElementById("board-wrap");
    if (wrap) {
      const ro = new ResizeObserver(() => {
        syncHeights();
        pinMovesIfAtTip();
      });
      ro.observe(wrap);
    }
  }
}

main();
