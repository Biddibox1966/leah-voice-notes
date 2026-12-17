/* Voice Notes: one big record button (speech-to-text), a tick box per note, "Delete ticked".
   Notes live in localStorage under KEY. Speech handling reuses the lessons from Leah's Calendar. */
(() => {
  "use strict";

  const KEY = "leahvoicenotes:v1";
  const START_WATCHDOG_MS = 2000;   // no sign the recogniser started -> retry once with a fresh recogniser, then give up
  const SETTLE_MS = 400;            // iOS can refuse a start() that comes too soon after the previous recogniser ended
  const RETRY_GAP_MS = 450;         // pause before the single automatic retry with a fresh recogniser
  const STOP_GRACE_MS = 2500;       // asked to stop but no end event -> force-reset and still save
  const DRAFT_KEY = "leahvoicenotes:draft:v1";   // text heard in an unfinished note, so nothing is lost if the app is closed

  const $ = (id) => document.getElementById(id);
  const recordBtn = $("recordBtn"), recordLabel = $("recordLabel"), statusEl = $("status"), liveEl = $("live");
  const typeInput = $("typeInput"), typeAddBtn = $("typeAddBtn"), doneBtn = $("doneBtn");
  const deleteBtn = $("deleteBtn"), emptyEl = $("empty"), listEl = $("noteList"), notesTitle = $("notesTitle");

  /* ---------- storage ---------- */
  let notes = [];   // newest first: { id, text, created, ticked }
  function loadNotes() {
    try {
      const raw = localStorage.getItem(KEY);
      if (!raw) return [];
      const data = JSON.parse(raw);
      const arr = Array.isArray(data) ? data : (data && Array.isArray(data.notes) ? data.notes : []);
      return arr
        .filter((n) => n && typeof n.text === "string" && n.text.trim())
        .map((n) => ({
          id: String(n.id || newId()),
          text: n.text,
          created: Number(n.created) || Date.now(),
          ticked: !!n.ticked
        }));
    } catch { return []; }
  }
  function saveNotes() {
    try { localStorage.setItem(KEY, JSON.stringify({ v: 1, notes })); return true; }
    catch { setStatus("Couldn't save on this phone (storage is full or blocked).", { error: true }); return false; }
  }
  function newId() {
    try { if (crypto && crypto.randomUUID) return crypto.randomUUID(); } catch { /* ignore */ }
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }

  const clean = (t) => String(t || "").replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
  function tidySentence(t) {
    t = clean(t);
    return t ? t.charAt(0).toUpperCase() + t.slice(1) : t;
  }

  function addNote(text) {
    const t = tidySentence(text);
    if (!t) return null;
    const n = { id: newId(), text: t, created: Date.now(), ticked: false };
    notes.unshift(n);
    saveNotes();
    render();
    return n;
  }

  /* ---------- rendering ---------- */
  const fmt = new Intl.DateTimeFormat("en-AU", { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  function whenText(ts) {
    try { return fmt.format(new Date(ts)).replace(/\u202f/g, " "); } catch { return new Date(ts).toLocaleString(); }
  }

  function render() {
    listEl.textContent = "";
    for (const n of notes) {
      const li = document.createElement("li");
      li.className = "note" + (n.ticked ? " ticked" : "");
      li.dataset.id = n.id;

      const label = document.createElement("label");
      label.className = "tick-wrap";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = n.ticked;
      cb.setAttribute("aria-label", "Tick note: " + n.text.slice(0, 60));
      const box = document.createElement("span");
      box.className = "tick-box";
      box.setAttribute("aria-hidden", "true");
      box.innerHTML = '<svg viewBox="0 0 24 24" focusable="false"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="#fff" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      label.append(cb, box);
      cb.addEventListener("change", () => {
        n.ticked = cb.checked;
        li.classList.toggle("ticked", n.ticked);
        saveNotes();
        updateDeleteBtn();
      });

      const body = document.createElement("div");
      body.className = "note-body";
      const p = document.createElement("p");
      p.className = "note-text";
      p.textContent = n.text;
      const time = document.createElement("time");
      time.className = "note-time";
      time.dateTime = new Date(n.created).toISOString();
      time.textContent = whenText(n.created);
      body.append(p, time);

      li.append(label, body);
      listEl.append(li);
    }
    emptyEl.hidden = notes.length > 0;
    notesTitle.textContent = notes.length ? `My notes (${notes.length})` : "My notes";
    updateDeleteBtn();
  }

  function updateDeleteBtn() {
    const k = notes.filter((n) => n.ticked).length;
    deleteBtn.disabled = k === 0;
    deleteBtn.textContent = k ? `Delete ticked (${k})` : "Delete ticked";
  }

  deleteBtn.addEventListener("click", () => {
    const k = notes.filter((n) => n.ticked).length;
    if (!k) return;
    const ok = window.confirm(k === 1 ? "Delete the ticked note?" : `Delete the ${k} ticked notes?`);
    if (!ok) return;
    notes = notes.filter((n) => !n.ticked);
    saveNotes();
    render();
    setStatus(k === 1 ? "Deleted 1 note." : `Deleted ${k} notes.`);
  });

  /* ---------- status + live transcript ---------- */
  function setStatus(msg, opts) {
    statusEl.textContent = msg || "";
    statusEl.classList.toggle("error", !!(opts && opts.error));
  }
  function setLive(text, show) {
    liveEl.hidden = !show;
    if (!show) { liveEl.textContent = ""; return; }
    if (text) { liveEl.textContent = text; liveEl.classList.remove("placeholder"); }
    else { liveEl.textContent = "Listening… your words will appear here"; liveEl.classList.add("placeholder"); }
  }

  /* ---------- speech ---------- */
  const TIPS = "Check Settings > Safari > Microphone is set to Allow, and that Siri & Dictation are on in Settings. You can also type below, or use the microphone key on your keyboard.";
  const SPEECH_ERRORS = {
    "not-allowed": "The microphone is blocked. " + TIPS,
    "service-not-allowed": "Voice isn't available here. " + TIPS,
    "no-start": "Voice didn't start. If your iPhone asked to use the microphone, tap Allow and try again. " + TIPS,
    "start-failed": "Voice couldn't start. " + TIPS,
    "network": "Couldn't reach the speech service. Check your internet, or type your note below.",
    "no-speech": "I didn't hear anything. Tap the button and try again.",
    "audio-capture": "I can't find a microphone. You can type your note below, or use the microphone key on your keyboard.",
    "language-not-supported": "This device can't do Australian English speech. Type your note below, or use the microphone key on your keyboard.",
    "default": "Speech didn't work this time. You can still type below, or use the microphone key on your keyboard."
  };
  const UNSUPPORTED = "Voice isn't available in this browser. Type your note below, or use the microphone key on your keyboard. [unsupported]";
  const speechCtor = () => window.SpeechRecognition || window.webkitSpeechRecognition;
  const speechSupported = () => !!speechCtor();
  const speechMessage = (code) => (SPEECH_ERRORS[code] || SPEECH_ERRORS.default) + (code && code !== "no-speech" && code !== "default" ? ` [${code}]` : "");
  const speechLog = (window.__speechLog = []);
  const logSpeech = (ev) => { speechLog.push(ev); if (speechLog.length > 60) speechLog.shift(); try { diagEvent(ev); } catch { /* ignore */ } };

  // UI state of the big button: "idle" | "starting" | "listening" | "paused" | "saving"
  function setRecordUi(state) {
    recordBtn.classList.toggle("starting", state === "starting");
    recordBtn.classList.toggle("listening", state === "listening");
    recordBtn.classList.toggle("paused", state === "paused");
    recordBtn.classList.toggle("saving", state === "saving");
    recordBtn.setAttribute("aria-pressed", String(state === "starting" || state === "listening"));
    recordLabel.textContent =
      state === "starting" ? "Starting… tap to cancel" :
      state === "listening" ? "Tap to stop" :
      state === "paused" ? "Tap to keep going" :
      state === "saving" ? "Saving…" : "Tap to talk";
    if (doneBtn) doneBtn.hidden = state !== "paused";
  }

  /* A recording "session" lasts from the tap that starts it until it is saved.
     iOS often ends recognition by itself after a pause. We never restart the microphone
     without a tap (iOS may refuse or ask again). Instead the note waits, "paused":
     everything heard so far stays on screen, the button says "Tap to keep going", and
     the next tap starts a fresh recogniser whose words are added to the same note.
     "Done – save note" (or tapping to stop while listening) saves it. */
  let session = null;

  function joinParts(a, b) {
    a = clean(a); b = clean(b);
    if (!a) return b;
    if (!b) return a;
    return a + " " + b;
  }

  function newSession() {
    return {
      committed: "",      // final text from earlier recogniser instances in this session
      current: "",        // text (final + interim) from the current instance
      rec: null,
      instance: 0,
      started: false,     // current instance has signalled it started
      everStarted: false,
      userStopped: false,
      finished: false,
      paused: false,      // recogniser ended by itself; waiting for "Tap to keep going" or Done
      betweenInstances: false,
      code: "",
      retried: false,     // this start attempt already had its one automatic retry
      deferred: false,    // start is waiting for the previous recogniser to finish
      startTimer: null, silenceTimer: null, graceTimer: null, deferTimer: null
    };
  }
  const sessionText = (s) => joinParts(s.committed, s.current);
  // One place that clears every timer a session can own.
  const clearTimers = (s) => {
    clearTimeout(s.startTimer); clearTimeout(s.silenceTimer); clearTimeout(s.graceTimer); clearTimeout(s.deferTimer);
    s.startTimer = s.silenceTimer = s.graceTimer = s.deferTimer = null;
  };
  // One place that puts every per-instance flag back to its starting value.
  function resetInstanceFlags(s) {
    s.started = false;
    s.betweenInstances = false;
    s.code = "";
  }

  /* Recogniser instances are never reused. "live" is the instance currently in use (if any).
     Every instance carries its own id (liveId); handlers ignore events unless they come from
     the live id, so a late event from an earlier take can never change the current one. */
  let live = null;          // { rec, id, ended }
  let liveId = 0;
  let lastEndedAt = 0;      // when the previous recogniser last ended (onend/onerror), or was given up on

  const HANDLERS = ["onstart", "onaudiostart", "onsoundstart", "onspeechstart", "onresult", "onerror", "onend"];
  function detach(rec) {
    if (!rec) return;
    for (const h of HANDLERS) { try { rec[h] = null; } catch { /* ignore */ } }
  }
  // Retire the current instance: detach its handlers, abort it if still running, and remember
  // when it finished so the next start can wait for iOS to settle.
  function retireLive(abort) {
    const L = live;
    live = null;
    liveId++;                                   // anything still arriving from L is now stale
    if (!L) return;
    if (L.ended) { detach(L.rec); return; }
    settling = { until: Date.now() + SETTLE_MS + 150, ended: false, endedAt: 0 };
    // still running: abort, and watch (only) for its end so we know when the mic is free
    for (const h of HANDLERS) { if (h !== "onend" && h !== "onerror") { try { L.rec[h] = null; } catch { /* ignore */ } } }
    const mark = () => { if (!L.ended) { L.ended = true; lastEndedAt = Date.now(); if (settling) { settling.ended = true; settling.endedAt = lastEndedAt; } } detach(L.rec); };
    try { L.rec.onend = mark; } catch { /* ignore */ }
    try { L.rec.onerror = mark; } catch { /* ignore */ }
    if (abort) { try { L.rec.abort(); } catch { /* ignore */ } }
    // if it never reports its end, stop counting on it after the settle time
    setTimeout(() => { if (!L.ended) { L.ended = true; lastEndedAt = Date.now(); if (settling) { settling.ended = true; settling.endedAt = lastEndedAt; } detach(L.rec); } }, SETTLE_MS + 150);
  }
  // Pending starts call this: true once the previous recogniser has ended and SETTLE_MS has
  // passed since then, or once the short cap (SETTLE_MS + 150) has run out.
  let settling = null;      // { since, until } while a retired instance may still be winding down
  function settledNow() {
    const now = Date.now();
    if (settling) {
      if (now >= settling.until) { settling = null; return true; }
      if (settling.ended && now - settling.endedAt >= SETTLE_MS) { settling = null; return true; }
      return false;
    }
    return now - lastEndedAt >= SETTLE_MS;
  }

  // Safety copy of the unfinished text (not a saved note). Removed once the note is saved.
  function writeDraft(s) {
    try {
      const t = sessionText(s);
      if (t) localStorage.setItem(DRAFT_KEY, JSON.stringify({ text: t, at: Date.now() }));
      else localStorage.removeItem(DRAFT_KEY);
    } catch { /* ignore */ }
  }
  function clearDraft() { try { localStorage.removeItem(DRAFT_KEY); } catch { /* ignore */ } }

  function pauseSession(s, problem) {
    if (s.finished) return;
    clearTimers(s);
    s.paused = true;
    s.rec = null;
    // the instance has ended by itself; retire it (no abort needed) so nothing late leaks in
    if (live) { live.ended = true; lastEndedAt = Date.now(); detach(live.rec); live = null; liveId++; }
    writeDraft(s);
    writePause(s);
    const text = sessionText(s);
    logSpeech("paused:" + (problem || "ok") + ":" + text.length);
    setRecordUi("paused");
    setLive(text, true);
    const tail = text ? "Tap the button to keep going, or tap \"Done – save note\"." : "Tap the button to try again, or tap \"Done – save note\".";
    if (problem) setStatus(speechMessage(problem).replace(/ Tap the button and try again\./, "") + " " + tail, { error: true });
    else setStatus("Paused. " + tail);
  }

  function finishSession(s, why) {
    if (s.finished) return;
    s.finished = true;
    clearTimers(s);
    if (live && live.rec === s.rec) {
      if (live.ended) { detach(live.rec); live = null; liveId++; }
      else retireLive(true);
    }
    s.rec = null;
    const endCode = s.code;
    resetInstanceFlags(s);
    s.code = endCode;
    s.paused = false;
    s.deferred = false;
    if (session === s) session = null;            // never leave the controller stuck
    setRecordUi("idle");
    setLive("", false);
    const text = sessionText(s);
    logSpeech("finish:" + why + ":" + (s.code || "ok") + ":" + text.length);
    if (session === null) clearDraft();
    if (session === null) clearPause();
    diagEnd(why, s.code, !!text);
    if (text) {
      const n = addNote(text);
      if (n) {
        if (s.code && !["no-speech", "aborted"].includes(s.code)) setStatus("Saved what I heard. " + speechMessage(s.code), { error: true });
        else if (why === "stop-timeout") setStatus("Saved your note.");
        else setStatus("Saved your note.");
      }
      scheduleFreshPage(why);
      return;
    }
    // nothing heard
    if (s.code && s.code !== "aborted") {
      setStatus(speechMessage(s.code), { error: true });
      if (["no-start", "start-failed", "not-allowed", "service-not-allowed", "audio-capture", "network", "language-not-supported"].includes(s.code)) {
        try { typeInput.focus({ preventScroll: true }); } catch { /* ignore */ }
      }
    } else if (s.userStopped) {
      setStatus("Nothing was saved. Tap the button and try again.");
    } else {
      setStatus(speechMessage("no-speech"), { error: true });
    }
    scheduleFreshPage(why);
  }

  // A start failed (threw, ended straight away without starting, or never signalled a start).
  // Retry once with a brand-new instance after a short gap; after that, give up cleanly.
  function startFailed(s, isRestart, code) {
    if (s.finished) return;
    clearTimeout(s.startTimer);
    if (!s.retried && !s.userStopped) {
      s.retried = true;
      logSpeech("retry:" + code);
      retireLive(true);
      s.rec = null;
      resetInstanceFlags(s);
      setRecordUi("starting");
      setStatus("Starting…");
      s.deferTimer = setTimeout(() => {
        s.deferTimer = null;
        if (s.finished || session !== s) return;
        if (s.userStopped) { finishSession(s, "stopped-before-retry"); return; }
        startInstance(s, isRestart, true);
      }, RETRY_GAP_MS);
      return;
    }
    s.code = s.code || code;
    retireLive(true);
    if (isRestart && sessionText(s)) { pauseSession(s, s.code === "start-failed" ? "start-failed" : "no-start"); return; }
    finishSession(s, "start-failed");
  }

  // Starts one NEW recogniser instance for the session. For the first instance this MUST run
  // synchronously inside the tap handler (iOS needs the user gesture) unless the previous
  // recogniser has not settled yet; then it waits briefly first.
  function startInstance(s, isRestart, isRetry) {
    if (s.finished) return;
    if (!isRetry) s.retried = false;
    // fresh take / fresh continue: make sure no earlier instance is still attached
    if (live) retireLive(true);
    const Ctor = speechCtor();
    const myId = ++s.instance;
    resetInstanceFlags(s);
    s.current = "";
    s.instanceAt = Date.now();
    let rec;
    const stale = () => s.finished || myId !== s.instance || !live || live.id !== myLiveId;
    let myLiveId = 0;
    try {
      rec = new Ctor();
      rec.lang = "en-AU";
      rec.continuous = true;
      rec.interimResults = true;
      rec.maxAlternatives = 1;
      myLiveId = ++liveId;
      live = { rec, id: myLiveId, ended: false };

      const markStarted = (why) => {
        if (stale()) return;
        logSpeech(why);
        if (!s.started) {
          s.started = true; s.everStarted = true;
          clearTimeout(s.startTimer);
          if (!s.userStopped) { setRecordUi("listening"); setLive(sessionText(s), true); setStatus("Listening… tap the button to stop"); }
        }
      };

      rec.onstart = () => markStarted("start");
      rec.onaudiostart = () => markStarted("audiostart");
      rec.onsoundstart = () => markStarted("soundstart");
      rec.onspeechstart = () => markStarted("speechstart");

      rec.onresult = (e) => {
        if (stale()) return;
        let fin = "", interim = "";
        for (let i = 0; i < e.results.length; i++) {
          const r = e.results[i];
          const t = (r[0] && r[0].transcript) || "";
          if (r.isFinal) fin += t + " "; else interim += t + " ";
        }
        s.current = joinParts(fin, interim);
        markStarted("result");
        setLive(sessionText(s), true);
        writeDraft(s);
      };

      rec.onerror = (e) => {
        if (stale()) return;
        const c = (e && e.error) || "unknown";
        logSpeech("error:" + c + (e && e.message ? " (" + String(e.message).slice(0, 60) + ")" : ""));
        // iOS refusing a start that came too soon: retry once with a fresh instance
        if (!s.started && !s.userStopped && (c === "audio-capture" || c === "aborted") && !s.retried) {
          s.instance++;
          startFailed(s, isRestart, c);
          return;
        }
        if (c === "aborted" || c === "no-speech") return;   // not real failures; onend decides
        s.code = s.code || c;
      };

      rec.onend = () => {
        if (stale()) return;
        logSpeech("onend");
        if (live) { live.ended = true; lastEndedAt = Date.now(); }
        s.committed = joinParts(s.committed, s.current);
        s.current = "";
        if (!s.started && !s.userStopped && !sessionText(s) && !s.retried && (!s.code || s.code === "aborted" || s.code === "audio-capture")) {
          // ended straight away without ever starting: typically iOS not ready yet
          s.instance++;
          startFailed(s, isRestart, s.code || "no-start");
          return;
        }
        if (s.userStopped) { finishSession(s, "stopped"); return; }
        // Ended by itself while the user still wants to record: wait for her tap, never restart on our own.
        const fatal = s.code && !["no-speech"].includes(s.code);
        if (fatal || (!s.everStarted && !sessionText(s))) {
          if (!s.everStarted && !s.code && !sessionText(s)) s.code = "no-start";
          finishSession(s, "ended-itself");
          return;
        }
        const problem = !s.everStarted ? "no-start" : (s.code === "no-speech" && !sessionText(s)) ? "no-speech" : "";
        s.code = "";
        pauseSession(s, problem);
      };

      s.rec = rec;
      const begin = () => {
        if (stale()) return;
        s.deferred = false;
        logSpeech(isRetry ? "start() retry" : isRestart ? "start() continue" : "start()");
        try {
          rec.start();                                // synchronous with the tap unless deferred
        } catch (err) {
          logSpeech("throw:" + (err && err.name));
          s.instance++;
          startFailed(s, isRestart, "start-failed");
          return;
        }
        s.betweenInstances = false;
        if (s.userStopped) { try { rec.stop(); } catch { /* ignore */ } }
        clearTimeout(s.startTimer);
        s.startTimer = setTimeout(() => {
          if (stale() || s.started) return;
          logSpeech("watchdog");
          s.instance++;                               // ignore late events from this instance
          startFailed(s, isRestart, "no-start");
        }, START_WATCHDOG_MS);
      };

      if (isRetry) {
        // retrying: wait for the previous recogniser to settle
        if (settledNow()) begin();
        else {
          s.deferred = true;
          logSpeech("wait-settle");
          const poll = () => {
            s.deferTimer = null;
            if (s.finished || session !== s) return;
            if (settledNow()) begin();
            else s.deferTimer = setTimeout(poll, 50);
          };
          s.deferTimer = setTimeout(poll, 50);
        }
      } else {
        // new take from a tap: start synchronously so iOS sees the user gesture.
        // (If the previous take ended moments ago and iOS refuses, the retry above handles it.)
        begin();
      }
    } catch (err) {
      logSpeech("throw:" + (err && err.name));
      s.code = s.code || "start-failed";
      finishSession(s, "throw");
    }
  }

  function stopSession(s) {
    if (s.finished || s.userStopped) return;
    s.userStopped = true;
    setRecordUi("saving");
    setStatus("Saving…");
    logSpeech("stop()");
    if (!s.rec || s.deferred) { finishSession(s, "stopped-no-rec"); return; }
    try { s.rec.stop(); } catch { /* ignore */ }
    clearTimeout(s.graceTimer);
    s.graceTimer = setTimeout(() => {
      if (s.finished) return;
      logSpeech("stop-grace");
      s.instance++;                                 // ignore late events
      try { s.rec.abort(); } catch { /* ignore */ }
      s.committed = joinParts(s.committed, s.current);
      s.current = "";
      finishSession(s, "stop-timeout");
    }, STOP_GRACE_MS);
  }

  // Continue a paused note: fresh recogniser, started synchronously inside the tap.
  function resumeSession(s) {
    s.paused = false;
    s.code = "";
    setRecordUi("starting");
    setLive(sessionText(s), true);
    setStatus("Starting…");
    logSpeech("resume");
    startInstance(s, true);
  }

  // Save the paused note as it is.
  function doneSession(s) {
    if (!s || s.finished || !s.paused) return;
    s.userStopped = true;
    logSpeech("done");
    finishSession(s, "done");
  }
  if (doneBtn) doneBtn.addEventListener("click", () => { if (session) doneSession(session); });

  recordBtn.addEventListener("click", () => {
    if (session && session.paused) { diagBegin("keep going"); resumeSession(session); return; }
    if (session) { stopSession(session); return; }
    if (!speechSupported()) {
      setStatus(UNSUPPORTED, { error: true });
      try { typeInput.focus(); } catch { /* ignore */ }
      return;
    }
    diagBegin("tap");
    const s = newSession();
    session = s;
    setRecordUi("starting");
    setLive("", true);
    setStatus("Starting…");
    startInstance(s, false);                        // synchronous: no awaits before rec.start()
  });

  // If the app is closed or sent to the background mid-recording, keep what was heard.
  function saveOnLeave() {
    const s = session;
    if (!s || s.finished) return;
    s.userStopped = true;
    try { s.rec && s.rec.abort(); } catch { /* ignore */ }
    s.committed = joinParts(s.committed, s.current);
    s.current = "";
    finishSession(s, "page-hidden");
  }
  // If the app was closed before that could happen, the safety copy is saved as a note on the next open.
  function recoverDraft() {
    let d = null;
    try { d = JSON.parse(localStorage.getItem(DRAFT_KEY) || "null"); } catch { d = null; }
    clearDraft();
    const t = d && typeof d.text === "string" ? tidySentence(d.text) : "";
    if (!t) return;
    if (notes.some((n) => n.text === t && Date.now() - n.created < 24 * 3600 * 1000)) return;   // already saved
    notes.unshift({ id: newId(), text: t, created: Number(d.at) || Date.now(), ticked: false });
    saveNotes();
  }
  // Leaving the app also saves anything typed in the typing box as a real note.
  let leavingByReload = false;
  function leaveAll(e) {
    const s = session;
    if (s && !s.finished && s.paused && (leavingByReload || (e && (e.type === "pagehide" || e.type === "beforeunload")))) {
      // paused ("Tap to keep going") and the page is going away: keep it paused for the next open
      writePause(s);
      writeDraft(s);
      diagStore();
    } else {
      saveOnLeave();
    }
    if (clean(typeInput.value) || typedAutoId) autoSaveTyped();
  }
  window.addEventListener("pagehide", leaveAll);
  window.addEventListener("beforeunload", leaveAll);
  let hiddenSaveTimer = null;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      const s0 = session;
      if (s0 && !s0.finished && s0.paused) {
        // paused: keep the note paused in case the page is being reloaded or closed (it comes back
        // paused, or is saved as a note if it was closed). If the app was only sent to the
        // background and is still open a moment later, save it as a note as before.
        writePause(s0);
        writeDraft(s0);
        diagStore();
        if (clean(typeInput.value) || typedAutoId) autoSaveTyped();
        clearTimeout(hiddenSaveTimer);
        hiddenSaveTimer = setTimeout(() => {
          hiddenSaveTimer = null;
          const s1 = session;
          if (s1 && !s1.finished && s1.paused) { clearPause(); saveOnLeave(); diagStore(); }
        }, 400);
        return;
      }
      leaveAll();
      return;
    }
    clearTimeout(hiddenSaveTimer);
  });
  window.addEventListener("freeze", leaveAll);

  /* ---------- auto-save of the typing box ----------
     Text in "Or type a note" is saved as a real note when she leaves it without pressing Add:
     leaving the box, the app being hidden or closed, or shortly after she stops typing.
     The note made this way is remembered (typedAutoId) so more typing UPDATES it, and pressing
     Add / Enter finishes that same note instead of adding a second copy. */
  const TYPED_AUTO_KEY = "leahvoicenotes:typedauto:v1";   // { id, raw } of the note auto-saved from the typing box
  const TYPED_DEBOUNCE_MS = 1500;
  let typedAutoId = null, typedTimer = null;

  function rememberTypedAuto(id) {
    typedAutoId = id;
    try {
      if (id) localStorage.setItem(TYPED_AUTO_KEY, JSON.stringify({ id, raw: typeInput.value }));
      else localStorage.removeItem(TYPED_AUTO_KEY);
    } catch { /* ignore */ }
  }
  // On open: if the box still holds the same unsaved text (e.g. the page was reloaded), keep
  // updating the note that was auto-saved from it instead of adding another.
  function restoreTypedAuto() {
    let d = null;
    try { d = JSON.parse(localStorage.getItem(TYPED_AUTO_KEY) || "null"); } catch { d = null; }
    if (d && d.id && typeof d.raw === "string" && typeInput.value === d.raw && clean(typeInput.value) && notes.some((n) => n.id === d.id)) typedAutoId = String(d.id);
    else rememberTypedAuto(null);
  }
  const typedAutoNote = () => (typedAutoId ? notes.find((n) => n.id === typedAutoId) || null : null);

  function autoSaveTyped() {
    clearTimeout(typedTimer);
    const t = tidySentence(typeInput.value);
    const existing = typedAutoNote();
    if (!t) {
      // box emptied: never create a blank note. A note already auto-saved from this box is kept
      // (she can delete it with the tick box); later typing starts a new note.
      rememberTypedAuto(null);
      return null;
    }
    if (existing) {
      if (existing.text !== t) { existing.text = t; saveNotes(); render(); }
      rememberTypedAuto(existing.id);
      return existing;
    }
    if (typedAutoId) rememberTypedAuto(null);      // auto-saved copy was deleted meanwhile
    const n = { id: newId(), text: t, created: Date.now(), ticked: false };
    notes.unshift(n);
    saveNotes();
    render();
    rememberTypedAuto(n.id);
    return n;
  }

  typeInput.addEventListener("input", () => {
    clearTimeout(typedTimer);
    typedTimer = setTimeout(autoSaveTyped, TYPED_DEBOUNCE_MS);
  });
  typeInput.addEventListener("blur", () => { if (clean(typeInput.value) || typedAutoId) autoSaveTyped(); });
  // Tapping somewhere else on the page counts as leaving the box (iPhone doesn't always blur it).
  document.addEventListener("pointerdown", (e) => {
    const t = e.target;
    if (t === typeInput || (t.closest && t.closest(".typebox"))) return;
    if (document.activeElement === typeInput && (clean(typeInput.value) || typedAutoId)) autoSaveTyped();
  }, true);
  document.addEventListener("touchstart", (e) => {
    const t = e.target;
    if (t === typeInput || (t.closest && t.closest(".typebox"))) return;
    if (document.activeElement === typeInput && (clean(typeInput.value) || typedAutoId)) autoSaveTyped();
  }, true);

  /* ---------- type-a-note fallback ---------- */
  function submitTyped() {
    const t = clean(typeInput.value);
    if (!t) { setStatus("Type something first."); typeInput.focus(); return; }
    const wasRecording = !!session;
    if (session) saveOnLeave();                     // finish (and save) any voice recording first, synchronously
    clearTimeout(typedTimer);
    let n;
    const auto = typedAutoNote();
    const hadAuto = !!typedAutoId;
    rememberTypedAuto(null);
    if (hadAuto && auto) {
      // this box's text was already auto-saved: finish that same note (no duplicate), newest first
      notes = notes.filter((x) => x !== auto);
      auto.text = tidySentence(t);
      notes.unshift(auto);
      saveNotes();
      render();
      n = auto;
    } else {
      n = addNote(t);
    }
    if (wasRecording && n) setStatus("Saved your voice note and your typed note.");
    typeInput.value = "";
    rememberTypedAuto(null);
    autosize();
    if (n) setStatus("Saved your note.");
  }
  function autosize() {
    typeInput.style.height = "auto";
    typeInput.style.height = Math.min(typeInput.scrollHeight, 220) + "px";
  }
  typeAddBtn.addEventListener("click", submitTyped);
  typeInput.addEventListener("input", autosize);
  typeInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submitTyped(); }
  });

  /* ---------- v6: fresh page after every take ----------
     iOS can leave speech recognition unable to hear anything after the first session on a page.
     After a take is saved (or fails) the page reloads itself, so the next tap starts like the
     first recording after opening the app. Paused notes ("Tap to keep going") are not reloaded
     mid-note, but if the page is reloaded while paused, the paused note comes back paused. */
  const PAUSE_KEY = "leahvoicenotes:paused:v1";     // { text, at } while a note waits, paused
  const BOX_KEY = "leahvoicenotes:typebox:v1";      // typing box contents to put back after our reload
  const FLASH_KEY = "leahvoicenotes:flash:v1";      // status message to show again after our reload
  const RELOAD_DELAY_MS = 1400;                     // let her read "Saved your note." first
  let freshTimer = null;

  function writePause(s) {
    try {
      const t = sessionText(s);
      localStorage.setItem(PAUSE_KEY, JSON.stringify({ text: t, at: Date.now() }));
    } catch { /* ignore */ }
  }
  function clearPause() { try { localStorage.removeItem(PAUSE_KEY); } catch { /* ignore */ } }
  const navType = () => { try { return (performance.getEntriesByType("navigation")[0] || {}).type || ""; } catch { return ""; } };
  function restorePause() {
    let d = null;
    try { d = JSON.parse(localStorage.getItem(PAUSE_KEY) || "null"); } catch { d = null; }
    if (!d || typeof d.text !== "string") return false;
    clearPause();
    if (navType() !== "reload") {
      // the app was closed while paused: save the paused text as a note, as before
      try { if (!localStorage.getItem(DRAFT_KEY) && d.text) localStorage.setItem(DRAFT_KEY, JSON.stringify({ text: d.text, at: Number(d.at) || Date.now() })); } catch { /* ignore */ }
      return false;
    }
    const s = newSession();
    s.committed = clean(d.text);
    s.everStarted = true;
    s.paused = true;
    session = s;
    // the safety copy belongs to this paused note; keep it until the note is saved
    setRecordUi("paused");
    setLive(s.committed, true);
    const text = s.committed;
    const tail = text ? "Tap the button to keep going, or tap \"Done – save note\"." : "Tap the button to try again, or tap \"Done – save note\".";
    setStatus("Paused. " + tail);
    return true;
  }

  function scheduleFreshPage(why) {
    if (why === "page-hidden") return;              // the app is going away anyway
    clearTimeout(freshTimer);
    freshTimer = setTimeout(freshPage, RELOAD_DELAY_MS);
  }
  function freshPage() {
    freshTimer = null;
    if (session) return;                            // she already started another take
    try {
      if (typeInput.value) localStorage.setItem(BOX_KEY, typeInput.value); else localStorage.removeItem(BOX_KEY);
      localStorage.setItem(FLASH_KEY, JSON.stringify({ msg: statusEl.textContent, error: statusEl.classList.contains("error"), at: Date.now() }));
    } catch { /* ignore */ }
    diagStore();
    leavingByReload = true;
    try {
      const u = new URL(location.href);
      u.searchParams.set("fresh", Date.now().toString(36));
      location.replace(u.toString());
    } catch { location.reload(); }
  }
  function cleanFreshQuery() {
    try {
      const u = new URL(location.href);
      if (u.searchParams.has("fresh")) { u.searchParams.delete("fresh"); history.replaceState(null, "", u.pathname + (u.search || "") + u.hash); }
    } catch { /* ignore */ }
    // show the message from before the reload
    try {
      const f = JSON.parse(localStorage.getItem(FLASH_KEY) || "null");
      localStorage.removeItem(FLASH_KEY);
      if (f && f.msg && Date.now() - (Number(f.at) || 0) < 60000 && !(session && session.paused)) setStatus(f.msg, { error: !!f.error });
    } catch { /* ignore */ }
  }
  function restoreTypedBox() {
    try {
      const v = localStorage.getItem(BOX_KEY);
      localStorage.removeItem(BOX_KEY);
      if (v && !typeInput.value) {
        typeInput.value = v;
        autosize();
      }
    } catch { /* ignore */ }
  }

  /* ---------- v6: on-screen diagnostics ---------- */
  const DIAG_KEY = "leahvoicenotes:diag:v1";        // last attempts, newest first
  const diagEl = $("diag"), diagListEl = $("diagList");
  let diagCur = null;                               // current attempt { at, events: [] }
  let diagHist = [];
  function diagLoad() {
    try { const a = JSON.parse(localStorage.getItem(DIAG_KEY) || "[]"); return Array.isArray(a) ? a : []; } catch { return []; }
  }
  function diagSave() { try { localStorage.setItem(DIAG_KEY, JSON.stringify(diagHist.slice(0, 5))); } catch { /* ignore */ } }
  function diagBegin(kind) {
    if (diagCur && !diagCur.done) diagStore();
    diagCur = { at: Date.now(), kind, events: [], done: false };
  }
  function diagEvent(ev) {
    if (!diagCur || diagCur.done) return;
    diagCur.events.push(String(ev));
    if (diagCur.events.length > 40) diagCur.events.shift();
  }
  function diagStore() {
    if (!diagCur) return;
    const copy = { at: diagCur.at, kind: diagCur.kind, events: diagCur.events.slice(), done: diagCur.done };
    diagHist = [copy].concat(diagHist.filter((h) => h.at !== copy.at)).slice(0, 5);
    diagSave();
    diagRender();
  }
  function diagEnd(why, code, saved) {
    if (!diagCur) return;
    diagCur.events.push("saved" === (saved ? "saved" : "") ? "saved" : "nothing saved");
    diagCur.done = true;
    diagStore();
  }
  function diagWords(h) {
    const out = [];
    let results = 0;
    const flush = () => { if (results) { out.push(results > 1 ? "result×" + results : "result"); results = 0; } };
    for (const e of h.events) {
      if (e === "result") { results++; continue; }
      flush();
      if (e === "start()" || e === "start() continue" || e === "start() retry") out.push(e === "start()" ? "start" : e.replace("start() ", "start "));
      else if (e === "start" || e === "audiostart" || e === "soundstart" || e === "speechstart") out.push(e);
      else if (e === "onend") out.push("end");
      else if (e.startsWith("error:")) out.push(e.replace("error:", "error "));
      else if (e === "watchdog") out.push("no onstart in 2s");
      else if (e.startsWith("retry:")) out.push("retry");
      else if (e === "stop()") out.push("tap stop");
      else if (e.startsWith("paused")) out.push("paused");
      else if (e === "resume") out.push("keep going");
      else if (e === "done") out.push("Done");
      else if (e === "saved" || e === "nothing saved") out.push(e);
      else if (e === "wait-settle") out.push("waited");
    }
    flush();
    return out.join(" → ");
  }
  const diagTime = (ts) => { try { return new Intl.DateTimeFormat("en-AU", { hour: "numeric", minute: "2-digit", second: "2-digit" }).format(new Date(ts)).replace(/\u202f/g, " "); } catch { return ""; } };
  function diagRender() {
    if (!diagEl) return;
    const h = diagHist[0];
    diagEl.hidden = !h;
    diagEl.textContent = h ? "Last try: " + (diagWords(h) || "no events") : "";
    if (diagListEl && !diagListEl.hidden) diagRenderList();
  }
  function diagRenderList() {
    diagListEl.textContent = "";
    diagHist.forEach((h, i) => {
      const li = document.createElement("li");
      li.textContent = (i + 1) + ". " + diagTime(h.at) + " – " + (diagWords(h) || "no events");
      diagListEl.append(li);
    });
  }
  function diagInit() {
    diagHist = diagLoad();
    // an attempt that was cut off by a reload or close
    diagRender();
    if (!diagEl) return;
    diagEl.addEventListener("click", () => {
      if (!diagListEl) return;
      diagListEl.hidden = !diagListEl.hidden;
      if (!diagListEl.hidden) diagRenderList();
    });
  }

  /* ---------- boot ---------- */
  notes = loadNotes();
  const restoredPause = restorePause();
  if (!restoredPause) recoverDraft();
  restoreTypedBox();
  restoreTypedAuto();
  diagInit();
  cleanFreshQuery();
  render();
  if ("serviceWorker" in navigator) {
    // When an updated version takes over, reload once so the page and its code always match.
    // Only when an older version was already controlling the page, never while recording,
    // and never twice in a row.
    const hadController = !!navigator.serviceWorker.controller;
    let reloaded = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadController || reloaded) return;
      const go = () => {
        if (session) return false;                       // wait until the note is finished
        if (clean(typeInput.value)) autoSaveTyped();
        try {
          if (sessionStorage.getItem("leahvoicenotes:swreload") === "1") return true;
          sessionStorage.setItem("leahvoicenotes:swreload", "1");
        } catch { /* ignore */ }
        reloaded = true;
        location.reload();
        return true;
      };
      if (!go()) {
        const t = setInterval(() => { if (go()) clearInterval(t); }, 1000);
      }
    });
    navigator.serviceWorker.register("./sw.js").then((reg) => {
      try { reg.update(); } catch { /* ignore */ }
    }).catch(() => {});
    // once the page has been up a while, allow a future update to reload again
    setTimeout(() => { try { sessionStorage.removeItem("leahvoicenotes:swreload"); } catch { /* ignore */ } }, 15000);
  }

  // small hook for tests / debugging
  window.__voiceNotes = {
    get state() { return session ? (session.userStopped ? "saving" : session.paused ? "paused" : session.started ? "listening" : "starting") : "idle"; },
    get notes() { return notes.slice(); },
    KEY
  };
})();
